import { type NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { withAuth } from '@/lib/auth/middleware';
import { AppError, errorResponse, internalError } from '@/lib/utils/api-error';
import { checkRateLimit, paymentLimiter } from '@/lib/rate-limit/limiter';
import { auditLog, getClientIp } from '@/lib/utils/audit';
import {
  cancelEnduring,
  createMandate,
  getMandateStatus,
  normaliseStatus,
  getBeneficiaryId,
  getReturnBaseUrl,
  listProviders,
} from '@/lib/qippay/setpay-client';
import type { PaymentConsent, PaymentConsentAttempt } from '@/types/application';
import { buildSchedule } from '@/lib/loan/repayment';
import {
  buildTestCadenceTimes,
  getSetPayTestSettings,
} from '@/lib/admin/setpay-test-settings';
import { assertQippayEnabled } from '@/lib/qippay/feature';
import { consentWindow } from '@/lib/qippay/consent-window';
import { recordSystemError } from '@/lib/errors/system-errors';

export const dynamic = 'force-dynamic';

type RouteParams = { params: Promise<{ id: string }> };

const REINITIABLE: ReadonlySet<PaymentConsent['status']> = new Set([
  'failed',
  'expired',
  'cancelled',
]);

/** SetPay consents are created `Fortnightly`: one instalment per 14-day period. */
const FORTNIGHT_DAYS = 14;

/**
 * Cancel a consent at Qippay that this application will never use — one a
 * newer consent replaced, or a duplicate created by a concurrent request.
 *
 * Left alone, such a consent can still be authorised in the borrower's banking
 * app: a live bank authority that no loan points at. Best-effort and never
 * throws (the applicant's flow must not fail over housekeeping), but a consent
 * that could not be cancelled AND is authorised goes to the admin Error Log,
 * because someone has to cancel it by hand.
 */
async function retireMandate(opts: {
  applicationId: string;
  mandateId: string;
  why: 'superseded' | 'duplicate';
  actor: string;
  ip: string;
}): Promise<void> {
  const { applicationId, mandateId, why, actor, ip } = opts;
  try {
    const res = await cancelEnduring(mandateId);
    await auditLog({
      userId: actor,
      action: `payment_consent_${why}_cancelled`,
      targetId: applicationId,
      targetType: 'application',
      outcome: 'success',
      ipAddress: ip,
      changes: { mandateId, providerStatus: res.status },
    });
    return;
  } catch (err) {
    // Qippay refuses to cancel a consent that already expired or failed —
    // harmless. What matters is whether it is still usable.
    let upstream: string | null = null;
    try {
      upstream = (await getMandateStatus(mandateId, { stubHint: 'failure' })).status;
    } catch {
      // Unknown — treated as possibly live below.
    }
    const state = upstream === null ? null : normaliseStatus(upstream);
    const dead = state === 'failed' || state === 'expired' || state === 'cancelled';

    await auditLog({
      userId: actor,
      action: `payment_consent_${why}_cancel_failed`,
      targetId: applicationId,
      targetType: 'application',
      outcome: dead ? 'success' : 'failure',
      ipAddress: ip,
      errorDetail: err instanceof Error ? err.message : String(err),
      changes: { mandateId, providerStatus: upstream },
    });

    if (!dead) {
      await recordSystemError({
        source: 'server',
        area: 'qippay_consent',
        code: 'ORPHAN_CONSENT',
        message:
          state === 'active'
            ? 'A replaced SetPay consent is authorised at Qippay and could not be cancelled — cancel it with Qippay'
            : 'A replaced SetPay consent could not be cancelled at Qippay and may still be authorised',
        applicationId,
        route: '/api/applications/[id]/consent/initiate',
        context: { mandateId, why, providerStatus: upstream },
      });
    }
  }
}

/**
 * POST /api/applications/[id]/consent/initiate
 * Applicant kicks off the Qippay SetPay mandate that gates disbursement.
 * - Only allowed when status === 'awaiting_payment_consent'.
 * - Idempotent: if a non-terminal mandate already exists, returns its hostedUrl
 *   instead of creating a duplicate.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const ip = getClientIp(request);
  const userAgent = request.headers.get('user-agent') ?? '';

  try {
    // Qippay is behind a feature flag — 404 while it is off.
    await assertQippayEnabled();
    const auth = await withAuth(request, ['applicant']);

    const allowed = await checkRateLimit(paymentLimiter, auth.uid);
    if (!allowed) {
      throw new AppError('RATE_LIMITED', 429, 'Too many requests');
    }

    const { id } = await params;
    const appRef = adminDb.collection('loanApplications').doc(id);

    const beneficiaryId = getBeneficiaryId();
    const returnBaseUrl = getReturnBaseUrl();
    // Admin-controlled, non-production only: compress the instalment cadence
    // from fortnightly to minutes apart so a full cycle can be tested.
    const testSettings = await getSetPayTestSettings();
    const testCadence = testSettings.enabled
      ? {
          intervalMinutes: testSettings.intervalMinutes,
          enabledBy: testSettings.updatedBy ?? 'admin',
        }
      : undefined;
    const successUrl = `${returnBaseUrl}/applicant/applications/${id}/consent/return?outcome=success`;
    const failureUrl = `${returnBaseUrl}/applicant/applications/${id}/consent/return?outcome=failure`;

    // ---- 1. Read and decide (no writes, no Qippay call) ---------------------
    const appSnap = await appRef.get();
    if (!appSnap.exists) {
      throw new AppError('NOT_FOUND', 404, 'Application not found');
    }
    const app = appSnap.data()!;

    if (app.applicantId !== auth.uid) {
      throw new AppError('FORBIDDEN', 403, 'You do not have access to this application');
    }

    if (app.status !== 'awaiting_payment_consent') {
      throw new AppError(
        'BAD_REQUEST',
        400,
        `Cannot start payment consent from status: ${app.status}`,
      );
    }

    const phoneHint: string | undefined = app.personalInfo?.phone;
    const existing = app.paymentConsent as PaymentConsent | undefined;

    /** Response for a mandate that is already on the application. */
    const fromStored = (consent: PaymentConsent) => ({
      mandateId: consent.mandateId,
      alreadyActive: consent.status === 'active',
      reused: consent.status !== 'active',
      phoneHint,
      totalAmountCents: consent.scheduleSummary?.totalAmountCents,
      installments: consent.scheduleSummary?.installments ?? [],
    });

    /** True when the stored consent must be used as-is rather than replaced. */
    const mustReuse = (consent: PaymentConsent | undefined): boolean =>
      consent !== undefined &&
      (consent.status === 'active' ||
        (consent.status !== 'not_started' && !REINITIABLE.has(consent.status)));

    let result: {
      mandateId: string;
      alreadyActive: boolean;
      reused: boolean;
      phoneHint: string | undefined;
      totalAmountCents: number | undefined;
      installments: PaymentConsent['scheduleSummary']['installments'];
    };

    if (existing && mustReuse(existing)) {
      // Already-active mandate, or one still in flight: never create a
      // duplicate SetPay consent. The caller collects bank + phone and calls
      // /consent/approve.
      result = fromStored(existing);
    } else {
      // Build the schedule from already-computed loan details where present.
      const approvedAmount: number | undefined = app.loanDetails?.approvedAmount;
      const applicationFee: number = app.loanDetails?.applicationFee ?? 0;
      const fortnightlyPayment: number | undefined = app.loanDetails?.fortnightlyPayment;
      const totalRepayment: number | undefined = app.loanDetails?.totalRepayment;

      if (typeof approvedAmount !== 'number') {
        throw new AppError('BAD_REQUEST', 400, 'Application is missing an approved amount');
      }

      // TerePay product is 4 × fortnightly on a reducing balance, so the final
      // instalment differs from the first three by a few cents. Build the real
      // amortisation rather than splitting a total four ways.
      const today = new Date();
      const schedule = buildSchedule({ principal: approvedAmount, startDate: today });
      const installmentCount = schedule.rows.length;

      // Test cadence keeps the real amortised amounts and only compresses the
      // timing. These times are provisional — scheduleInstallments re-anchors
      // the minute clock at disbursement, when instalments are first lodged.
      const testTimes = testCadence
        ? buildTestCadenceTimes(installmentCount, testCadence.intervalMinutes, today)
        : undefined;

      const installments = schedule.rows.map((row, i) => ({
        dueDate: testTimes ? testTimes[i].dueDate : row.dueDate,
        amountCents: Math.round(row.amount * 100),
        ...(testTimes ? { dueAt: testTimes[i].dueAt } : {}),
      }));

      // Per-period limit must cover the LARGEST instalment actually lodged.
      // The amortised final instalment can round a few cents above the
      // regular one (e.g. $157.13 vs $157.11); a limit set to the regular
      // figure makes Qippay reject it with "Consent max_amount value exceeded".
      // Prefer the figure agreed at approval as a floor; older applications
      // fall back to this schedule.
      const perInstallmentCents = Math.max(
        Math.round((fortnightlyPayment ?? schedule.fortnightlyPayment) * 100),
        ...installments.map((i) => i.amountCents),
      );
      const totalAmountCents =
        typeof totalRepayment === 'number'
          ? Math.round(totalRepayment * 100)
          : installments.reduce((acc, i) => acc + i.amountCents, 0);

      // Consent window. Real schedules open on the first instalment's due
      // date so each fortnightly period holds exactly one instalment at its
      // start and gets the whole period for bank retries (see consentWindow).
      // Test cadence lodges everything within one Daily period from "now",
      // with a 7-day window so the lender has time to disburse.
      let fromDateTime: string;
      let toDateTime: string;
      if (testCadence) {
        const end = new Date(today);
        end.setDate(today.getDate() + 7);
        fromDateTime = today.toISOString();
        toDateTime = end.toISOString();
      } else {
        ({ fromDateTime, toDateTime } = consentWindow(
          installments.map((i) => i.dueDate),
          FORTNIGHT_DAYS,
        ));
      }

      // ---- 2. Create the consent at Qippay ---------------------------------
      // Deliberately OUTSIDE the Firestore transaction below: a transaction
      // body is re-run on contention (the consent sweep and the lender page
      // both write this document), and re-running this call would leave a
      // second, unrecorded consent at Qippay.
      const mandate = await createMandate({
        beneficiaryId,
        successUrl,
        failureUrl,
        customerIp: ip,
        customerUserAgent: userAgent,
        merchantCustomerIdentification: auth.uid,
        metadata: { applicationId: id },
        // Test cadence lodges every instalment within one day, so the
        // per-period limit must cover the whole loan, not one instalment.
        frequencyPeriod: testCadence ? 'Daily' : 'Fortnightly',
        frequencyTotalAmountCents: testCadence ? totalAmountCents : perInstallmentCents,
        totalAmountCents,
        totalCount: installmentCount,
        fromDateTime,
        toDateTime,
        installments,
      });

      // ---- 3. Record it — unless another request got there first -----------
      const seenMandateId = existing?.mandateId ?? null;
      const stored = await adminDb.runTransaction(async (tx) => {
        const fresh = await tx.get(appRef);
        if (!fresh.exists) throw new AppError('NOT_FOUND', 404, 'Application not found');
        const freshApp = fresh.data()!;
        const current = freshApp.paymentConsent as PaymentConsent | undefined;

        const changedUnderUs =
          freshApp.status !== 'awaiting_payment_consent' ||
          (current?.mandateId ?? null) !== seenMandateId ||
          mustReuse(current);
        if (changedUnderUs) {
          return { won: false as const, current, status: freshApp.status as string };
        }

        const now = FieldValue.serverTimestamp();
        const attempts: PaymentConsentAttempt[] = [...(current?.attempts ?? [])];
        const superseded = current && REINITIABLE.has(current.status) ? current : null;
        if (superseded) {
          attempts.push({
            mandateId: superseded.mandateId,
            initiatedAt: superseded.initiatedAt,
            finalStatus: superseded.status,
            ...(superseded.failureReason ? { failureReason: superseded.failureReason } : {}),
          });
        }

        const nextConsent: Record<string, unknown> = {
          provider: 'qippay_setpay',
          status: 'initiated',
          mandateId: mandate.id,
          hostedUrl: mandate.hostedUrl,
          beneficiaryId,
          scheduleSummary: {
            currency: 'NZD',
            totalAmountCents,
            installments,
          },
          initiatedAt: now,
          initiatedBy: auth.uid,
          attempts,
          ...(testCadence ? { testCadence } : {}),
        };
        if (mandate.expiresAt) {
          nextConsent.expiresAt = Timestamp.fromDate(new Date(mandate.expiresAt));
        }

        tx.update(appRef, {
          paymentConsent: nextConsent,
          // Lets a late webhook for a replaced consent be traced to this loan.
          ...(superseded
            ? { supersededMandateIds: FieldValue.arrayUnion(superseded.mandateId) }
            : {}),
          'timeline.updatedAt': now,
          // Application fee was implicitly $0; preserve the explicit number so
          // downstream disburse math doesn't surprise the lender.
          'loanDetails.applicationFee': applicationFee,
        });

        return { won: true as const, supersededMandateId: superseded?.mandateId ?? null };
      });

      if (!stored.won) {
        // A concurrent request recorded a consent first (double submit, second
        // tab). Ours must not be left live and unrecorded at Qippay.
        await retireMandate({
          applicationId: id,
          mandateId: mandate.id,
          why: 'duplicate',
          actor: auth.uid,
          ip,
        });
        if (stored.status !== 'awaiting_payment_consent' || !stored.current?.mandateId) {
          throw new AppError(
            'CONFLICT',
            409,
            'This application changed while the bank authorisation was being set up. Reload the page and try again.',
          );
        }
        result = fromStored(stored.current);
      } else {
        // The consent this one replaces can still be authorised in the
        // borrower's banking app — cancel it so only one authority can exist.
        if (stored.supersededMandateId) {
          await retireMandate({
            applicationId: id,
            mandateId: stored.supersededMandateId,
            why: 'superseded',
            actor: auth.uid,
            ip,
          });
        }
        result = {
          mandateId: mandate.id,
          alreadyActive: false,
          reused: false,
          phoneHint,
          totalAmountCents,
          installments,
        };
      }
    }

    if (!result.alreadyActive) {
      await auditLog({
        userId: auth.uid,
        action: 'payment_consent_initiated',
        targetId: id,
        targetType: 'application',
        outcome: 'success',
        ipAddress: ip,
        changes: {
          mandateId: result.mandateId,
          reused: result.reused,
          scheduleTotalCents: result.totalAmountCents,
          testCadence: testCadence ? testCadence.intervalMinutes : false,
        },
      });
    }

    // Fetch available banks for the applicant's bank-picker UI. Cheap & idempotent
    // so we just call it here rather than introducing a separate endpoint.
    const providers = await listProviders().catch(() => []);

    return NextResponse.json({
      data: {
        mandateId: result.mandateId,
        providers,
        phoneHint: result.phoneHint,
        scheduleSummary: {
          currency: 'NZD' as const,
          totalAmountCents: result.totalAmountCents,
          installments: result.installments,
        },
      },
    });
  } catch (err) {
    if (err instanceof AppError) {
      await auditLog({
        userId: 'unknown',
        action: 'payment_consent_initiation_failed',
        targetType: 'application',
        outcome: 'failure',
        errorDetail: err.message,
        changes: { code: err.code, statusCode: err.statusCode },
        ipAddress: ip,
      });
      return errorResponse(err);
    }
    console.error('[consent/initiate] unexpected error', err);
    return internalError();
  }
}
