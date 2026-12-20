import { type NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { auditLog } from '@/lib/utils/audit';
import { getQippayWebhookConfig } from '@/lib/qippay/webhook-config';
import {
  verifyWebhookSignature,
  WEBHOOK_SIG_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from '@/lib/qippay/verify-webhook';
import { reconcileConsent } from '@/lib/qippay/reconcile-consent';
import { reconcilePaymentStatus } from '@/lib/qippay/reconcile-payments';
import { nzToday } from '@/lib/qippay/schedule-installments';
import type { ScheduledPayment } from '@/types/application';
import { syncLoanRecord } from '@/lib/loan/loan-record';
import { isQippayEnabled } from '@/lib/qippay/feature';
import { sendConsentRevokedNotice } from '@/lib/loan/consent-revoked-notice';
import { recordSystemError } from '@/lib/errors/system-errors';

export const dynamic = 'force-dynamic';

// Always return 200 — non-2xx responses cause Qippay to retry indefinitely.
// We return { received: true } on success, { received: false, reason } on
// soft-skip (disabled, unknown event etc.) and 401 only for invalid signatures
// (Qippay retrying on 401 is acceptable — it means our secret is wrong).

type QippayWebhookBody = {
  event: string;
  payload: { epcId: string };
};

/**
 * Put a webhook we could not act on in front of an admin. An event that
 * matches no loan used to leave a console line at most, so a payment notice
 * could go nowhere without anyone knowing. Stores the event name, ids and the
 * payload's field NAMES only — never its values.
 */
async function reportUnprocessedWebhook(opts: {
  code: 'WEBHOOK_NO_CONSENT_ID' | 'WEBHOOK_UNMATCHED_CONSENT' | 'WEBHOOK_UNKNOWN_EVENT' | 'WEBHOOK_PROCESSING_ERROR';
  message: string;
  event: string;
  epcId?: string | null;
  applicationId?: string | null;
  payloadKeys?: string;
}): Promise<void> {
  await recordSystemError({
    source: 'server',
    area: 'qippay_webhook',
    code: opts.code,
    message: opts.message,
    httpStatus: 200,
    applicationId: opts.applicationId ?? null,
    route: '/api/webhooks/qippay',
    context: {
      event: opts.event.slice(0, 64),
      epcId: opts.epcId ? opts.epcId.slice(0, 64) : null,
      ...(opts.payloadKeys ? { payloadKeys: opts.payloadKeys } : {}),
    },
  });
}

/**
 * An event named a consent that is not the current mandate of any loan. If a
 * loan replaced that consent with a newer one, say so — an authorised consent
 * nobody is using has to be cancelled with Qippay.
 */
async function reportUnmatchedConsent(epcId: string, event: string): Promise<void> {
  let applicationId: string | null = null;
  try {
    const snap = await adminDb
      .collection('loanApplications')
      .where('supersededMandateIds', 'array-contains', epcId)
      .limit(1)
      .get();
    applicationId = snap.empty ? null : snap.docs[0].id;
  } catch {
    // Lookup is diagnostic only.
  }

  console.warn('[webhooks/qippay] no application for epcId', { event, epcId, applicationId });
  await auditLog({
    userId: 'system:qippay_webhook',
    action: 'qippay_webhook_unmatched_consent',
    targetId: applicationId ?? epcId,
    targetType: 'application',
    outcome: 'failure',
    errorDetail: applicationId
      ? 'event is for a consent this application replaced'
      : 'no application for epcId',
    changes: { epcId, event },
  });
  await reportUnprocessedWebhook({
    code: 'WEBHOOK_UNMATCHED_CONSENT',
    message: applicationId
      ? `Qippay "${event}" is for a bank authority this loan replaced — check it is cancelled at Qippay`
      : `Qippay "${event}" names a bank authority that matches no loan`,
    event,
    epcId,
    applicationId,
  });
}

async function findApplicationByMandateId(epcId: string) {
  const snap = await adminDb
    .collection('loanApplications')
    .where('paymentConsent.mandateId', '==', epcId)
    .limit(1)
    .get();
  if (snap.empty) return null;
  return { ref: snap.docs[0].ref, data: snap.docs[0].data() };
}

export async function POST(request: NextRequest) {
  // 1. Read raw body before anything else (needed for signature verification)
  const rawBody = await request.text();

  // 2. Load webhook config from Firestore
  const config = await getQippayWebhookConfig();

  // 3. Verify signature — return 401 if invalid so Qippay knows something is wrong
  if (config.webhookSecret) {
    const sig = request.headers.get(WEBHOOK_SIG_HEADER);
    const timestamp = request.headers.get(WEBHOOK_TIMESTAMP_HEADER);
    if (!verifyWebhookSignature(rawBody, sig, config.webhookSecret, timestamp)) {
      console.warn('[webhooks/qippay] Invalid signature — rejecting request');
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }
  }

  // 4. If webhook receiver is disabled, acknowledge but do not process
  if (!config.webhookEnabled) {
    // Never drop a payment event silently: with the receiver off, TerePay only
    // learns about collections from the daily poll. Surface every dropped
    // event in the audit trail and the admin Error Log so it is noticed.
    await recordDroppedWebhook(rawBody);
    return NextResponse.json({ received: false, reason: 'webhook_disabled' });
  }
  // 4b. Qippay feature flag off → same soft-skip (200 so Qippay stops retrying).
  if (!(await isQippayEnabled())) {
    return NextResponse.json({ received: false, reason: 'qippay_disabled' });
  }

  // 5. Parse body
  let body: QippayWebhookBody;
  try {
    body = JSON.parse(rawBody) as QippayWebhookBody;
  } catch {
    console.warn('[webhooks/qippay] Non-JSON body received');
    return NextResponse.json({ received: false, reason: 'invalid_json' });
  }

  const { event, payload } = body;
  const epcId = payload?.epcId;

  if (!epcId) {
    // Qippay sends a consent-less `payment.status.success` next to every
    // `setpay.status.success` (and for PayBy payoffs, which the hourly
    // early-repayment sweep reconciles). Nothing to act on here.
    if (event !== 'payment.status.success') {
      console.warn('[webhooks/qippay] Missing epcId in payload', { event });
      const eventName = typeof event === 'string' ? event : 'unknown';
      const payloadKeys =
        payload && typeof payload === 'object'
          ? Object.keys(payload).slice(0, 20).join(',').slice(0, 200)
          : '';
      await auditLog({
        userId: 'system:qippay_webhook',
        action: 'qippay_webhook_no_consent_id',
        targetType: 'application',
        outcome: 'failure',
        changes: { event: eventName, payloadKeys },
      });
      await reportUnprocessedWebhook({
        code: 'WEBHOOK_NO_CONSENT_ID',
        message: `Qippay "${eventName}" carried no consent id, so it could not be matched to a loan`,
        event: eventName,
        payloadKeys,
      });
    }
    return NextResponse.json({ received: false, reason: 'missing_epc_id' });
  }

  // 6. Dispatch by event type
  try {
    switch (event) {
      // Qippay sends `setpay.status.*` for SetPay instalments (observed in
      // production, Dec 2026); the `payment.status.success` / `.failure`
      // names are kept for the older documented contract.
      case 'setpay.status.success':
      case 'payment.status.success':
        await handlePaymentSuccess(epcId, event);
        break;

      case 'setpay.status.retry':
      case 'setpay.status.retrying':
        await handlePaymentRetry(epcId, event);
        break;

      case 'setpay.status.failed':
      case 'setpay.status.failure':
        await handlePaymentFailure(epcId, event);
        break;

      case 'enduring.status.revoked':
        await handleConsentRevoked(epcId);
        break;

      case 'enduring.status.success':
      case 'enduring.status.cancelled':
        // Authoritative server-to-server signal that the consent reached a
        // terminal state. We used to log these and rely on the applicant's
        // browser (return page / poller) to flip the consent — which left
        // lenders seeing "Awaiting Bank Authorisation" for mandates the
        // customer had approved but never bounced back from. Now we reconcile
        // against Qippay immediately (the payload is a hint, the GET is truth).
        await handleConsentOutcome(epcId, event);
        break;

      default:
        console.warn('[webhooks/qippay] Unknown event type', { event, epcId });
        await auditLog({
          userId: 'system:qippay_webhook',
          action: 'qippay_webhook_unknown_event',
          targetType: 'application',
          outcome: 'failure',
          changes: { epcId, event },
        });
        await reportUnprocessedWebhook({
          code: 'WEBHOOK_UNKNOWN_EVENT',
          message: `Qippay sent an event type TerePay does not handle: "${String(event).slice(0, 64)}"`,
          event: String(event),
          epcId,
        });
    }
  } catch (err) {
    // Log but still return 200 — we don't want Qippay to retry a processing error
    console.error('[webhooks/qippay] Error processing event', { event, epcId, err });
    await auditLog({
      userId: 'system:qippay_webhook',
      action: 'qippay_webhook_processing_error',
      targetType: 'application',
      outcome: 'failure',
      errorDetail: err instanceof Error ? err.message : String(err),
      changes: { epcId, event },
    });
    await reportUnprocessedWebhook({
      code: 'WEBHOOK_PROCESSING_ERROR',
      message: `Qippay "${String(event).slice(0, 64)}" was received but could not be processed`,
      event: String(event),
      epcId,
    });
  }

  return NextResponse.json({ received: true });
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------

/**
 * Record a webhook that arrived while the receiver is disabled. Best-effort:
 * never throws, and stores only the event name + mandate/application IDs.
 */
async function recordDroppedWebhook(rawBody: string): Promise<void> {
  let event = 'unknown';
  let epcId: string | null = null;
  try {
    const parsed = JSON.parse(rawBody) as Partial<QippayWebhookBody>;
    if (typeof parsed.event === 'string') event = parsed.event.slice(0, 64);
    if (typeof parsed.payload?.epcId === 'string') epcId = parsed.payload.epcId.slice(0, 64);
  } catch {
    // Non-JSON body — still worth recording that something was dropped.
  }

  let applicationId: string | null = null;
  if (epcId) {
    try {
      const app = await findApplicationByMandateId(epcId);
      applicationId = app?.ref.id ?? null;
    } catch {
      // Lookup is diagnostic only.
    }
  }

  console.warn('[webhooks/qippay] Receiver disabled — event dropped', { event, epcId, applicationId });

  await auditLog({
    userId: 'system:qippay_webhook',
    action: 'qippay_webhook_dropped_disabled',
    targetId: applicationId ?? epcId ?? 'unknown',
    targetType: 'application',
    outcome: 'failure',
    errorDetail: 'Qippay webhook receiver is disabled (Admin → Integrations → Qippay)',
    changes: { event, epcId },
  });

  await recordSystemError({
    source: 'server',
    area: 'qippay_webhook',
    code: 'WEBHOOK_DISABLED',
    message: `Qippay "${event}" event dropped — webhook receiver is disabled`,
    httpStatus: 200,
    applicationId,
    route: '/api/webhooks/qippay',
    context: { event, epcId },
  });
}

async function handleConsentOutcome(epcId: string, event: string): Promise<void> {
  const app = await findApplicationByMandateId(epcId);
  if (!app) {
    await reportUnmatchedConsent(epcId, event);
    return;
  }

  const result = await reconcileConsent({
    applicationId: app.ref.id,
    caller: 'webhook',
    callerUid: 'system:qippay_webhook',
    // Qippay just told us the state changed — never serve the 10 s cache.
    force: true,
  });

  await auditLog({
    userId: 'system:qippay_webhook',
    action: `qippay_webhook_${event.replace(/\./g, '_')}`,
    targetId: app.ref.id,
    targetType: 'application',
    outcome: 'success',
    changes: { epcId, event, consentStatus: result.status, providerStatus: result.providerStatus },
  });
}

/**
 * A collection settled. Qippay's notice says which consent, not which
 * instalment, so re-read the consent status and let the shared reconciler map
 * the per-period counts onto the schedule (it also re-syncs the loan record).
 */
async function handlePaymentSuccess(epcId: string, event: string): Promise<void> {
  const app = await findApplicationByMandateId(epcId);
  if (!app) {
    await reportUnmatchedConsent(epcId, event);
    return;
  }

  const result = await reconcilePaymentStatus({
    applicationId: app.ref.id,
    callerUid: 'system:qippay_webhook',
    auditAction: 'setpay_payment_success_reconciled',
  });

  await auditLog({
    userId: 'system:qippay_webhook',
    action: 'setpay_payment_success',
    targetId: app.ref.id,
    targetType: 'application',
    outcome: 'success',
    changes: {
      epcId,
      event,
      changed: result.changed,
      paidCount: result.scheduledPayments.filter((p) => p.status === 'success').length,
    },
  });
}

/**
 * The instalment a retry / failure notice is about: the earliest one still
 * with Qippay that has fallen due. Qippay collects in the early hours of the
 * NZ due date, so a future-dated instalment is never the one that failed.
 * Returns -1 when nothing is due (stale or duplicate notice).
 */
function dueInstalmentIndex(payments: ScheduledPayment[]): number {
  const today = nzToday();
  const now = Date.now();
  let best = -1;
  payments.forEach((p, i) => {
    if (p.manualRecord) return;
    if (p.status !== 'scheduled' && p.status !== 'retrying') return;
    const due = p.dueAt ? Date.parse(p.dueAt) <= now : p.dueDate <= today;
    if (!due) return;
    if (best === -1 || p.installmentNumber < payments[best].installmentNumber) best = i;
  });
  return best;
}

async function handlePaymentRetry(epcId: string, event: string): Promise<void> {
  const app = await findApplicationByMandateId(epcId);
  if (!app) {
    await reportUnmatchedConsent(epcId, event);
    return;
  }

  const installmentNumber = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(app.ref);
    if (!snap.exists) return null;
    const payments: ScheduledPayment[] = Array.isArray(snap.data()!.scheduledPayments)
      ? [...(snap.data()!.scheduledPayments as ScheduledPayment[])]
      : [];
    const idx = dueInstalmentIndex(payments);
    if (idx === -1) return null;
    payments[idx] = {
      ...payments[idx],
      status: 'retrying',
      retryCount: (payments[idx].retryCount ?? 0) + 1,
    };
    tx.update(app.ref, {
      scheduledPayments: payments,
      'timeline.updatedAt': FieldValue.serverTimestamp(),
    });
    return payments[idx].installmentNumber;
  });

  if (installmentNumber !== null) await syncLoanRecord(app.ref.id);

  await auditLog({
    userId: 'system:qippay_webhook',
    action: 'setpay_payment_retry',
    targetId: app.ref.id,
    targetType: 'application',
    outcome: 'success',
    changes: { epcId, event, installmentNumber },
  });
}

async function handlePaymentFailure(epcId: string, event: string): Promise<void> {
  const app = await findApplicationByMandateId(epcId);
  if (!app) {
    await reportUnmatchedConsent(epcId, event);
    return;
  }

  const installmentNumber = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(app.ref);
    if (!snap.exists) return null;
    const payments: ScheduledPayment[] = Array.isArray(snap.data()!.scheduledPayments)
      ? [...(snap.data()!.scheduledPayments as ScheduledPayment[])]
      : [];
    const idx = dueInstalmentIndex(payments);
    if (idx === -1) return null;
    payments[idx] = {
      ...payments[idx],
      status: 'failed',
      failedAt: Timestamp.now(),
      failureReason: `Qippay reported the collection failed (${event})`,
    };
    tx.update(app.ref, {
      scheduledPayments: payments,
      'timeline.updatedAt': FieldValue.serverTimestamp(),
    });
    return payments[idx].installmentNumber;
  });

  if (installmentNumber !== null) {
    await syncLoanRecord(app.ref.id);
    // A failed collection is customer-impacting: surface it in the Error Log.
    await recordSystemError({
      source: 'server',
      area: 'qippay_collection',
      code: 'COLLECTION_FAILED',
      message: `Qippay could not collect instalment #${installmentNumber}`,
      applicationId: app.ref.id,
      route: '/api/webhooks/qippay',
      context: { event, epcId, installmentNumber },
    });
  }

  await auditLog({
    userId: 'system:qippay_webhook',
    action: 'setpay_payment_failed',
    targetId: app.ref.id,
    targetType: 'application',
    outcome: 'failure',
    changes: { epcId, event, installmentNumber },
  });
}

async function handleConsentRevoked(epcId: string): Promise<void> {
  const app = await findApplicationByMandateId(epcId);
  if (!app) {
    await reportUnmatchedConsent(epcId, 'enduring.status.revoked');
    return;
  }

  const now = FieldValue.serverTimestamp();
  await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(app.ref);
    if (!snap.exists) return;
    const data = snap.data()!;

    // Cancel any pending/scheduled payments
    const payments: Record<string, unknown>[] = Array.isArray(data.scheduledPayments)
      ? (data.scheduledPayments as Record<string, unknown>[])
      : [];
    const updated = payments.map((p) =>
      p.status === 'pending' || p.status === 'scheduled' || p.status === 'retrying'
        ? { ...p, status: 'cancelled' }
        : p,
    );

    tx.update(app.ref, {
      'paymentConsent.status': 'cancelled',
      'paymentConsent.failureReason': 'revoked_by_customer',
      'paymentConsent.lastStatusCheckedAt': now,
      scheduledPayments: updated,
      'timeline.updatedAt': now,
    });
  });

  await syncLoanRecord(app.ref.id);

  // Tell the borrower once (de-duped on the mandate id) and point them at the
  // ways to keep repaying — the loan and its due dates are unchanged.
  await sendConsentRevokedNotice({
    applicationId: app.ref.id,
    mandateId: epcId,
    actor: 'system:qippay_webhook',
  });

  await auditLog({
    userId: 'system:qippay_webhook',
    action: 'payment_consent_revoked',
    targetId: app.ref.id,
    targetType: 'application',
    outcome: 'success',
    changes: { epcId, source: 'webhook' },
  });
}
