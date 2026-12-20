import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { auditLog } from '@/lib/utils/audit';
import {
  getDetailedConsentStatus,
  getScheduledPayment,
  normaliseInstalmentStatus,
  totalCountComplete,
  type InstalmentOutcome,
} from './setpay-client';
import { recordSystemError } from '@/lib/errors/system-errors';
import { collectedInstalments } from './collection-mapping';
import { nzToday } from './schedule-installments';
import { sendConsentRevokedNotice } from '@/lib/loan/consent-revoked-notice';
import { syncLoanRecord } from '@/lib/loan/loan-record';
import type {
  PaymentConsent,
  QippayInstalmentSnapshot,
  ScheduledPayment,
} from '@/types/application';

/** Most instalments read individually from Qippay in one reconciliation. */
const MAX_INSTALMENT_CHECKS = 6;
/** An attempt left in an interim state this long means Qippay's retry stalled. */
const STALLED_AFTER_MS = 24 * 60 * 60 * 1000;
const INTERIM_ATTEMPT_STATUSES = new Set(['executing', 'pending', 'processing', 'scheduled']);

type InstalmentCheck = { snapshot: QippayInstalmentSnapshot; outcome: InstalmentOutcome };

/**
 * Read each due, still-unpaid instalment individually (GET /v1/setpay/{id}).
 *
 * The consent status only reports counts, so a bank rejection, a stalled retry
 * and an instalment not yet attempted are indistinguishable there. This is
 * what lets the lender see *why* an instalment has not been collected. Only
 * instalments lodged since the `epU_` id has been stored can be checked.
 * Best-effort: a failed read is logged and that instalment is skipped.
 */
async function readDueInstalments(
  payments: ScheduledPayment[],
  today: string,
): Promise<Map<number, InstalmentCheck>> {
  const out = new Map<number, InstalmentCheck>();
  const due = payments
    .filter(
      (p) =>
        Boolean(p.qippayEnduringPaymentId) &&
        !p.manualRecord &&
        (p.status === 'scheduled' || p.status === 'retrying' || p.status === 'failed') &&
        (p.dueAt ? Date.parse(p.dueAt) <= Date.now() : p.dueDate <= today),
    )
    .sort((a, b) => a.installmentNumber - b.installmentNumber)
    .slice(0, MAX_INSTALMENT_CHECKS);

  for (const p of due) {
    try {
      const upstream = await getScheduledPayment(p.qippayEnduringPaymentId!);
      if (!upstream) continue; // stub mode
      const outcome = normaliseInstalmentStatus(upstream.status);
      const last = upstream.attempts[upstream.attempts.length - 1];
      const lastAt = last?.updatedAt ? Date.parse(last.updatedAt) : NaN;
      const stalled =
        outcome !== 'collected' &&
        Boolean(last) &&
        INTERIM_ATTEMPT_STATUSES.has(last.status.toLowerCase()) &&
        Number.isFinite(lastAt) &&
        Date.now() - lastAt > STALLED_AFTER_MS;
      out.set(p.installmentNumber, {
        outcome,
        snapshot: {
          status: upstream.status.slice(0, 64),
          attemptCount: upstream.attempts.length,
          ...(last ? { lastAttemptStatus: last.status.slice(0, 64) } : {}),
          ...(last?.updatedAt ? { lastAttemptAt: last.updatedAt } : {}),
          ...(stalled ? { stalled: true } : {}),
          checkedAt: new Date().toISOString(),
        },
      });
    } catch (err) {
      console.error('[reconcile-payments] instalment status read failed', {
        installmentNumber: p.installmentNumber,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

/** True when the two snapshots differ in anything but the time they were read. */
function snapshotChanged(
  a: QippayInstalmentSnapshot | undefined,
  b: QippayInstalmentSnapshot,
): boolean {
  return (
    !a ||
    a.status !== b.status ||
    a.attemptCount !== b.attemptCount ||
    a.lastAttemptStatus !== b.lastAttemptStatus ||
    a.lastAttemptAt !== b.lastAttemptAt ||
    Boolean(a.stalled) !== Boolean(b.stalled)
  );
}

type OverallStatus = Awaited<
  ReturnType<typeof getDetailedConsentStatus>
>['consentOverallStatus'];

export type ReconcilePaymentsResult = {
  scheduledPayments: ScheduledPayment[];
  consentStatus: PaymentConsent['status'];
  consentOverallStatus: OverallStatus | null;
  /** True when the reconciliation wrote a change to Firestore. */
  changed: boolean;
};

/**
 * Refresh an application's `scheduledPayments` against the upstream Qippay
 * SetPay detailed status endpoint (real-time bank check with count_complete).
 *
 * Shared by the on-demand "Check Status" API route and the daily cron sweep:
 *   - advances 'scheduled'/'retrying' instalments to 'success' once
 *     count_complete has caught up to their installmentNumber
 *   - marks pending/scheduled/retrying instalments 'cancelled' and the consent
 *     'cancelled' when the provider reports the mandate revoked
 *
 * Only calls upstream when the consent is `active`; otherwise returns the
 * stored state untouched. Never throws for a missing app/consent — callers
 * treat that as "nothing to do".
 */
export async function reconcilePaymentStatus(params: {
  applicationId: string;
  callerUid: string;
  ipAddress?: string;
  /** Audit action label. Defaults to the on-demand check label. */
  auditAction?: string;
}): Promise<ReconcilePaymentsResult> {
  const {
    applicationId,
    callerUid,
    ipAddress,
    auditAction = 'setpay_payment_status_checked',
  } = params;

  const appRef = adminDb.collection('loanApplications').doc(applicationId);
  const appSnap = await appRef.get();
  if (!appSnap.exists) {
    return { scheduledPayments: [], consentStatus: 'not_started', consentOverallStatus: null, changed: false };
  }

  const appData = appSnap.data()!;
  const consent = appData.paymentConsent as PaymentConsent | undefined;

  const storedPayments: ScheduledPayment[] = Array.isArray(appData.scheduledPayments)
    ? (appData.scheduledPayments as ScheduledPayment[])
    : [];

  // Nothing to poll unless there is an active mandate.
  if (!consent || !consent.mandateId || consent.status !== 'active') {
    return {
      scheduledPayments: storedPayments,
      consentStatus: consent?.status ?? 'not_started',
      consentOverallStatus: null,
      changed: false,
    };
  }

  // Lodged instalments, passed through so stub mode can simulate collection
  // once each scheduled time passes (no effect in live mode).
  const stubLodged = storedPayments
    .filter(
      (p) =>
        !p.manualRecord &&
        (p.status === 'scheduled' || p.status === 'retrying' || p.status === 'success'),
    )
    .map((p) => ({
      scheduledFor: p.dueAt ?? `${p.dueDate}T00:00:00.000Z`,
      amountCents: p.amountCents,
    }));

  const detailed = await getDetailedConsentStatus(consent.mandateId, { stubLodged });
  const countComplete = totalCountComplete(detailed);

  const providerRevoked =
    detailed.providerStatus?.status?.toLowerCase() === 'revoked' ||
    detailed.status?.toLowerCase() === 'revoked';

  const today = nzToday();
  const consentWasActive = consent.status === 'active';

  // Per-instalment truth for anything due and unpaid (no-op in stub mode).
  const checks = providerRevoked
    ? new Map<number, InstalmentCheck>()
    : await readDueInstalments(storedPayments, today);
  const newlyStalled: number[] = [];

  // Read-modify-write in a transaction: the lender can record a missed
  // instalment by hand on this loan while a sweep is reconciling it.
  const changed = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(appRef);
    if (!snap.exists) return false;
    const data = snap.data()!;
    const current: ScheduledPayment[] = Array.isArray(data.scheduledPayments)
      ? (data.scheduledPayments as ScheduledPayment[])
      : [];

    let dirty = false;
    const updates: Record<string, unknown> = {
      'timeline.updatedAt': FieldValue.serverTimestamp(),
    };

    if (current.length > 0) {
      newlyStalled.length = 0; // the transaction body may run more than once
      // Apply what Qippay said about each instalment individually first, so
      // the count mapping below sees a collection it confirmed as already paid.
      const staged = current.map((p) => {
        const check = checks.get(p.installmentNumber);
        if (!check || p.manualRecord) return p;
        if (p.status !== 'scheduled' && p.status !== 'retrying' && p.status !== 'failed') return p;
        let next: ScheduledPayment = p;
        if (snapshotChanged(p.qippayInstalment, check.snapshot)) {
          if (check.snapshot.stalled && !p.qippayInstalment?.stalled) {
            newlyStalled.push(p.installmentNumber);
          }
          next = { ...next, qippayInstalment: check.snapshot };
          dirty = true;
        }
        if (check.outcome === 'collected') {
          dirty = true;
          return { ...next, status: 'success' as const, completedAt: Timestamp.now() };
        }
        if (check.outcome === 'retrying' && next.status === 'scheduled') {
          dirty = true;
          return { ...next, status: 'retrying' as const };
        }
        if (check.outcome === 'failed' && next.status !== 'failed') {
          dirty = true;
          return {
            ...next,
            status: 'failed' as const,
            failedAt: Timestamp.now(),
            failureReason: 'Qippay reported the collection failed',
          };
        }
        return next;
      });

      const collected = providerRevoked
        ? new Set<number>()
        : collectedInstalments(staged, detailed, today);
      const reconciled = staged.map((p) => {
        if (p.status === 'success') return p; // already terminal
        if (providerRevoked && (p.status === 'pending' || p.status === 'scheduled' || p.status === 'retrying')) {
          dirty = true;
          return { ...p, status: 'cancelled' as const };
        }
        if (collected.has(p.installmentNumber)) {
          dirty = true;
          // Timestamp.now(), not FieldValue.serverTimestamp() — sentinels are
          // rejected inside array elements by Firestore.
          return { ...p, status: 'success' as const, completedAt: Timestamp.now() };
        }
        return p;
      });
      if (dirty) updates.scheduledPayments = reconciled;
    }

    if (providerRevoked && data.paymentConsent?.status === 'active') {
      dirty = true;
      updates['paymentConsent.status'] = 'cancelled';
      updates['paymentConsent.failureReason'] = 'revoked_by_customer';
    }

    if (dirty) tx.update(appRef, updates);
    return dirty;
  });

  // A stalled retry will never collect on its own: put it in front of ops once.
  for (const installmentNumber of newlyStalled) {
    await recordSystemError({
      source: 'server',
      area: 'qippay_collection',
      code: 'COLLECTION_STALLED',
      message: `Qippay's retry for instalment #${installmentNumber} has stalled — contact Qippay`,
      applicationId,
      route: '/api/applications/[id]/payment-status',
      context: {
        installmentNumber,
        mandateId: consent.mandateId,
        qippayStatus: checks.get(installmentNumber)?.snapshot.status ?? null,
        lastAttemptStatus: checks.get(installmentNumber)?.snapshot.lastAttemptStatus ?? null,
      },
    });
  }

  if (changed) {
    // Keep the canonical loan record (portfolio + statements) in step, as the
    // webhook path does — otherwise a poll-confirmed payment shows paid on the
    // application but not on the loan.
    await syncLoanRecord(applicationId);
  }

  // Revocation seen by the poll rather than the webhook: notify the borrower
  // once (same de-dupe key as the webhook path).
  if (providerRevoked && consentWasActive) {
    await sendConsentRevokedNotice({
      applicationId,
      mandateId: consent.mandateId,
      actor: callerUid,
      ip: ipAddress,
    });
  }

  const finalSnap = await appRef.get();
  const finalData = finalSnap.data()!;
  const finalPayments: ScheduledPayment[] = Array.isArray(finalData.scheduledPayments)
    ? (finalData.scheduledPayments as ScheduledPayment[])
    : [];

  await auditLog({
    userId: callerUid,
    action: auditAction,
    targetId: applicationId,
    targetType: 'application',
    outcome: 'success',
    ipAddress,
    changes: {
      mandateId: consent.mandateId,
      countComplete,
      // Raw upstream figures, so a mismatch is diagnosable from the audit log.
      overallCountComplete: detailed.consentOverallStatus?.countComplete ?? null,
      overallPeriodIndex: detailed.consentOverallStatus?.periodIndex ?? null,
      periodCountComplete: detailed.periodStatus.map((per) => per.countComplete),
      periodBounds: detailed.periodStatus.map((per) => [per.periodStart, per.periodEnd]),
      providerRevoked,
      ...(changed
        ? { reconciledCount: finalPayments.filter((p) => p.status === 'success').length }
        : {}),
    },
  });

  return {
    scheduledPayments: finalPayments,
    consentStatus: (finalData.paymentConsent?.status as PaymentConsent['status']) ?? consent.status,
    consentOverallStatus: detailed.consentOverallStatus,
    changed,
  };
}
