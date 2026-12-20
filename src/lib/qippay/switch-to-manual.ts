import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { AppError } from '@/lib/utils/api-error';
import { auditLog } from '@/lib/utils/audit';
import { deriveLoanSummary } from '@/lib/loan/active-loan';
import { syncLoanRecord } from '@/lib/loan/loan-record';
import { isSwitchedToManual, SWITCHED_TO_MANUAL } from '@/lib/loan/collection-mode';
import { reconcilePaymentStatus } from './reconcile-payments';
import { cancelEnduring, getMandateStatus, normaliseStatus } from './setpay-client';
import type { LoanApplication, PaymentConsent, ScheduledPayment } from '@/types/application';

/**
 * Cancel a loan's SetPay mandate and hand the rest of the loan to manual
 * collection.
 *
 * For a loan where bank collection can no longer be relied on — a consent the
 * bank keeps erroring on, one the borrower cannot re-authorise, or one they
 * revoked — the lender stops Qippay and records the remaining repayments by
 * hand. The order is what keeps the borrower from being charged twice:
 *
 *   1. Reconcile once more, so anything Qippay has already collected is
 *      recorded as paid before the schedule is handed over.
 *   2. Cancel the consent at Qippay. Cancelling a consent also cancels every
 *      instalment lodged against it, including one still in a retry cycle.
 *   3. Read the consent back and require Qippay to report it cancelled.
 *      **Fail closed:** if the cancel cannot be confirmed nothing changes on
 *      our side — a loan must never look hand-collected while the bank
 *      authority is still live.
 *   4. Only then mark the consent cancelled (`switched_to_manual`) and return
 *      every unpaid instalment to `pending`, which is what the manual panel,
 *      the arrears engine and the reminders work from.
 *
 * `loanCollectionMode()` reports such a loan as `manual` from then on, so the
 * Qippay sweeps and the scheduler leave it alone. The Qippay ids stay on the
 * instalments as a record of what was lodged.
 *
 * Idempotent: a loan already switched returns its current state.
 */

export type SwitchToManualInput = {
  applicationId: string;
  reason: string;
  actor: { uid: string; name?: string };
  ip?: string;
};

export type SwitchToManualResult = {
  payments: ScheduledPayment[];
  /** False when the loan had already been switched. */
  switched: boolean;
  /** Unpaid instalments handed to manual collection. */
  handedOverCount: number;
  /** Raw consent status Qippay reported after the cancel. */
  providerStatus: string | null;
};

const LIVE_STATUSES = new Set(['disbursed', 'active']);

function assertSwitchable(app: LoanApplication, actorUid: string): PaymentConsent {
  if (!app.assignedLenderId || app.assignedLenderId !== actorUid) {
    throw new AppError('FORBIDDEN', 403, 'Only the assigned lender can change how this loan is collected');
  }
  if (!LIVE_STATUSES.has(app.status)) {
    throw new AppError(
      'BAD_REQUEST',
      400,
      `Collection can only be changed on a disbursed loan (status: ${app.status})`,
    );
  }
  const consent = app.paymentConsent as PaymentConsent | undefined;
  if (!consent?.mandateId) {
    throw new AppError('CONFLICT', 409, 'This loan has no bank repayment authority to cancel');
  }
  if (consent.status !== 'active' && consent.status !== 'cancelled') {
    throw new AppError(
      'CONFLICT',
      409,
      `The bank repayment authority is not in a state that can be cancelled (status: ${consent.status})`,
    );
  }
  return consent;
}

export async function switchLoanToManualCollection(
  input: SwitchToManualInput,
): Promise<SwitchToManualResult> {
  const { applicationId, reason, actor, ip } = input;
  const appRef = adminDb.collection('loanApplications').doc(applicationId);

  const snap = await appRef.get();
  if (!snap.exists) throw new AppError('NOT_FOUND', 404, 'Application not found');
  const app = snap.data() as LoanApplication;
  const consent = assertSwitchable(app, actor.uid);

  if (isSwitchedToManual(app)) {
    return {
      payments: Array.isArray(app.scheduledPayments) ? (app.scheduledPayments as ScheduledPayment[]) : [],
      switched: false,
      handedOverCount: 0,
      providerStatus: consent.lastStatusFromProvider ?? null,
    };
  }

  const failAudit = async (action: string, errorDetail: string) =>
    auditLog({
      userId: actor.uid,
      action,
      targetId: applicationId,
      targetType: 'application',
      outcome: 'failure',
      ipAddress: ip,
      errorDetail,
      changes: { mandateId: consent.mandateId },
    });

  // 1. Pick up anything Qippay has collected that we have not recorded yet.
  //    (No upstream call when the consent is already cancelled locally.)
  try {
    await reconcilePaymentStatus({
      applicationId,
      callerUid: actor.uid,
      ipAddress: ip,
      auditAction: 'setpay_payment_status_pre_cancel',
    });
  } catch (err) {
    await failAudit(
      'setpay_manual_switch_failed',
      `pre-cancel reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw new AppError(
      'QIPPAY_UNAVAILABLE',
      502,
      'Could not check with Qippay which instalments have been collected. Nothing was changed — try again shortly.',
    );
  }

  // 2 + 3. Cancel at Qippay and confirm it took.
  let providerStatus: string | null = null;
  try {
    let upstream = await getMandateStatus(consent.mandateId, { stubHint: 'success' });
    providerStatus = upstream.status;
    if (normaliseStatus(upstream.status) !== 'cancelled') {
      const cancelled = await cancelEnduring(consent.mandateId);
      providerStatus = cancelled.status;
      if (normaliseStatus(cancelled.status) !== 'cancelled') {
        // The cancel response was not conclusive — ask Qippay directly.
        upstream = await getMandateStatus(consent.mandateId, { stubHint: 'success' });
        providerStatus = upstream.status;
      }
    }
  } catch (err) {
    await failAudit(
      'setpay_manual_switch_failed',
      `cancel at Qippay failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw new AppError(
      'QIPPAY_UNAVAILABLE',
      502,
      'Qippay did not confirm the cancellation, so nothing was changed and the bank authority may still be live. Try again, or contact Qippay before recording any payment by hand.',
    );
  }

  if (normaliseStatus(providerStatus) !== 'cancelled') {
    await failAudit(
      'setpay_manual_switch_failed',
      `Qippay reports the consent as "${providerStatus ?? 'unknown'}" after cancel`,
    );
    throw new AppError(
      'QIPPAY_CANCEL_UNCONFIRMED',
      502,
      'Qippay still reports the bank authority as live, so nothing was changed. Contact Qippay before recording any payment by hand.',
    );
  }

  // 4. Hand the unpaid instalments over.
  const result = await adminDb.runTransaction(async (tx) => {
    const fresh = await tx.get(appRef);
    if (!fresh.exists) throw new AppError('NOT_FOUND', 404, 'Application not found');
    const data = fresh.data() as LoanApplication;
    const current: ScheduledPayment[] = Array.isArray(data.scheduledPayments)
      ? (data.scheduledPayments as ScheduledPayment[])
      : [];

    let handedOver = 0;
    const payments = current.map((p) => {
      if (p.status === 'success') return p;
      handedOver += 1;
      // Lodging/collection state no longer applies; the Qippay ids and the
      // missed-collection marker stay as history.
      const { failureReason: _f, failedAt: _fa, ...rest } = p;
      void _f;
      void _fa;
      return { ...rest, status: 'pending' as const };
    });

    const summary = deriveLoanSummary({ ...data, scheduledPayments: payments });
    const now = FieldValue.serverTimestamp();
    const updates: Record<string, unknown> = {
      scheduledPayments: payments,
      'paymentConsent.status': 'cancelled',
      'paymentConsent.cancelledReason': SWITCHED_TO_MANUAL,
      'paymentConsent.lastStatusFromProvider': providerStatus,
      'paymentConsent.lastStatusCheckedAt': now,
      'paymentConsent.manualSwitch': {
        switchedBy: actor.uid,
        ...(actor.name ? { switchedByName: actor.name } : {}),
        switchedAt: Timestamp.now(),
        reason,
      },
      'timeline.updatedAt': now,
    };
    // Everything was already collected: nothing left to hand over.
    if (summary.isFullyPaid && data.status !== 'closed_repaid') {
      updates.status = 'closed_repaid';
      updates['timeline.closedAt'] = now;
    }
    tx.update(appRef, updates);
    return { payments, handedOver, closed: Boolean(updates.status) };
  });

  await auditLog({
    userId: actor.uid,
    action: 'setpay_consent_cancelled_manual_collection',
    targetId: applicationId,
    targetType: 'application',
    outcome: 'success',
    ipAddress: ip,
    changes: {
      mandateId: consent.mandateId,
      previousConsentStatus: consent.status,
      providerStatus,
      handedOverCount: result.handedOver,
      paidCount: result.payments.length - result.handedOver,
      reason,
      ...(result.closed ? { statusTo: 'closed_repaid' } : {}),
    },
  });

  await syncLoanRecord(applicationId);

  return {
    payments: result.payments,
    switched: true,
    handedOverCount: result.handedOver,
    providerStatus,
  };
}
