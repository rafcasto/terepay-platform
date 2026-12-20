import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { auditLog } from '@/lib/utils/audit';
import { getDetailedConsentStatus, totalCountComplete } from './setpay-client';
import { collectedInstalments } from './collection-mapping';
import { nzToday } from './schedule-installments';
import { sendConsentRevokedNotice } from '@/lib/loan/consent-revoked-notice';
import { syncLoanRecord } from '@/lib/loan/loan-record';
import type { PaymentConsent, ScheduledPayment } from '@/types/application';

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
      const collected = providerRevoked
        ? new Set<number>()
        : collectedInstalments(current, detailed, today);
      const reconciled = current.map((p) => {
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
