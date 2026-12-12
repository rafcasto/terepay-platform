import { adminDb } from '@/lib/firebase/admin';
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
};

/** YYYY-MM-DD `days` before the given NZ date. */
function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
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

  return result;
}
