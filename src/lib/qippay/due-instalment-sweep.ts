import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { auditLog } from '@/lib/utils/audit';
import { recordSystemError } from '@/lib/errors/system-errors';
import { isQippayEnabled } from '@/lib/qippay/feature';
import { isQippayManagedLoan } from '@/lib/loan/collection-mode';
import { reconcilePaymentStatus } from '@/lib/qippay/reconcile-payments';
import { nzToday } from '@/lib/qippay/schedule-installments';
import type { LoanApplication, ScheduledPayment } from '@/types/application';

const MAX_APPLICATIONS = 500;

/**
 * How long after its due date an unconfirmed instalment keeps being checked
 * hourly. Covers Qippay's auto-retry window (max 4 days) plus slack; after
 * that the daily payment-refresh sweep still picks it up.
 */
const WINDOW_DAYS = 7;

export type DueInstalmentSweepResult = {
  total: number;
  processed: number;
  changed: number;
  errored: number;
  applications: string[];
  /** Instalments newly flagged as not collected (application id + number). */
  missed: { applicationId: string; installmentNumber: number }[];
};

/** YYYY-MM-DD `days` before the given NZ date. */
function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * True when a lodged instalment is still uncollected the day after it fell
 * due and has not been flagged yet. Qippay collects in the early hours of the
 * NZ due date, so by the next day the collection has failed or never ran.
 */
function isNewlyMissed(p: ScheduledPayment, today: string): boolean {
  return (
    (p.status === 'scheduled' || p.status === 'retrying') &&
    !p.manualRecord &&
    !p.collectionMissedOn &&
    !p.dueAt && // test cadence: minutes apart, never flagged
    p.dueDate < today
  );
}

/** True when a lodged instalment has fallen due and is not yet confirmed. */
function hasDueUnconfirmed(payments: ScheduledPayment[], today: string, from: string): boolean {
  return payments.some(
    (p) =>
      (p.status === 'scheduled' || p.status === 'retrying') &&
      p.dueDate <= today &&
      p.dueDate >= from,
  );
}

/**
 * Hourly, ungated: reconcile every Qippay-collected loan with an instalment
 * that is due (today or within the last WINDOW_DAYS) but not yet marked paid.
 *
 * The daily payment-refresh sweep runs once at midnight NZT — before that
 * day's collections — so without this a deduction stays invisible for up to
 * 24h, and longer if the webhook is missed. Idempotent; no-op while the
 * Qippay flag is off.
 */
export async function runDueInstalmentSweep(opts: {
  actor: string;
  ip?: string;
}): Promise<DueInstalmentSweepResult> {
  const result: DueInstalmentSweepResult = {
    total: 0,
    processed: 0,
    changed: 0,
    errored: 0,
    applications: [],
    missed: [],
  };
  if (!(await isQippayEnabled())) return result;

  const today = nzToday();
  const from = shiftDate(today, WINDOW_DAYS);

  const snap = await adminDb
    .collection('loanApplications')
    .where('status', 'in', ['disbursed', 'active'])
    .limit(MAX_APPLICATIONS)
    .get();

  const candidates = snap.docs.filter((d) => {
    const app = d.data() as LoanApplication;
    if (!isQippayManagedLoan(app)) return false;
    const payments = Array.isArray(app.scheduledPayments)
      ? (app.scheduledPayments as ScheduledPayment[])
      : [];
    return hasDueUnconfirmed(payments, today, from);
  });
  result.total = candidates.length;

  for (const doc of candidates) {
    try {
      const r = await reconcilePaymentStatus({
        applicationId: doc.id,
        callerUid: opts.actor,
        ipAddress: opts.ip,
        auditAction: 'setpay_payment_status_due_refresh',
      });
      result.processed += 1;
      if (r.changed) result.changed += 1;
      result.applications.push(doc.id);
    } catch (err) {
      result.errored += 1;
      console.error('[due-instalment-sweep] failed to reconcile', doc.id, err);
    }
  }

  // Flag instalments that are still uncollected the day after their due date
  // — across every live Qippay loan, not just the reconcile window, so a miss
  // from before this check existed is surfaced too. Without this a missed
  // collection just sat as "Scheduled" with no error anywhere.
  const missCandidates = snap.docs.filter((d) => {
    const app = d.data() as LoanApplication;
    if (!isQippayManagedLoan(app)) return false;
    const payments = Array.isArray(app.scheduledPayments)
      ? (app.scheduledPayments as ScheduledPayment[])
      : [];
    return payments.some((p) => isNewlyMissed(p, today));
  });

  for (const doc of missCandidates) {
    try {
      const flagged = await adminDb.runTransaction(async (tx) => {
        const fresh = await tx.get(doc.ref);
        if (!fresh.exists) return [] as ScheduledPayment[];
        const payments: ScheduledPayment[] = Array.isArray(fresh.data()!.scheduledPayments)
          ? [...(fresh.data()!.scheduledPayments as ScheduledPayment[])]
          : [];
        const hit: ScheduledPayment[] = [];
        for (let i = 0; i < payments.length; i++) {
          if (!isNewlyMissed(payments[i], today)) continue;
          payments[i] = { ...payments[i], collectionMissedOn: today };
          hit.push(payments[i]);
        }
        if (hit.length > 0) {
          tx.update(doc.ref, {
            scheduledPayments: payments,
            'timeline.updatedAt': FieldValue.serverTimestamp(),
          });
        }
        return hit;
      });

      for (const p of flagged) {
        result.missed.push({ applicationId: doc.id, installmentNumber: p.installmentNumber });
        await auditLog({
          userId: opts.actor,
          action: 'setpay_collection_missed',
          targetId: doc.id,
          targetType: 'application',
          outcome: 'failure',
          ipAddress: opts.ip,
          errorDetail: 'Instalment still uncollected the day after its due date',
          changes: {
            installmentNumber: p.installmentNumber,
            dueDate: p.dueDate,
            amountCents: p.amountCents,
            qippayPaymentId: p.qippayPaymentId ?? null,
            status: p.status,
          },
        });
        await recordSystemError({
          source: 'server',
          area: 'qippay_collection',
          code: 'COLLECTION_MISSED',
          message: `Instalment #${p.installmentNumber} (due ${p.dueDate}) was not collected by Qippay`,
          applicationId: doc.id,
          route: '/api/cron/payment-refresh',
          context: {
            installmentNumber: p.installmentNumber,
            dueDate: p.dueDate,
            qippayPaymentId: p.qippayPaymentId ?? null,
          },
        });
      }
    } catch (err) {
      result.errored += 1;
      console.error('[due-instalment-sweep] failed to flag missed instalment', doc.id, err);
    }
  }

  return result;
}
