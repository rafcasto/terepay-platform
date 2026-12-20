import { type NextRequest, NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { adminDb } from '@/lib/firebase/admin';
import { withAuth } from '@/lib/auth/middleware';
import { switchToManualCollectionSchema } from '@/lib/validation/schemas';
import { AppError, errorResponse, internalError } from '@/lib/utils/api-error';
import { checkRateLimit, paymentLimiter } from '@/lib/rate-limit/limiter';
import { auditLog, getClientIp } from '@/lib/utils/audit';
import { assertQippayEnabled } from '@/lib/qippay/feature';
import { switchLoanToManualCollection } from '@/lib/qippay/switch-to-manual';
import { toPlainScheduledPayments } from '@/lib/loan/active-loan';

export const dynamic = 'force-dynamic';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * POST /api/applications/[id]/consent/cancel
 *
 * The assigned lender cancels the loan's SetPay mandate at Qippay and moves
 * the remaining instalments to manual collection (recorded through
 * POST /api/applications/[id]/payments/record). Nothing changes on our side
 * unless Qippay confirms the mandate is cancelled — see
 * `switchLoanToManualCollection()`.
 *
 * Body: { reason: string } — why bank collection is being stopped (audited).
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const ip = getClientIp(request);
  let applicationId = '';
  let actorUid = 'unknown';

  try {
    // Qippay is behind a feature flag — 404 while it is off.
    await assertQippayEnabled();
    const auth = await withAuth(request, ['lender']);
    actorUid = auth.uid;

    const allowed = await checkRateLimit(paymentLimiter, auth.uid);
    if (!allowed) throw new AppError('RATE_LIMITED', 429, 'Too many requests');

    const { id } = await params;
    applicationId = id;

    const parsed = switchToManualCollectionSchema.parse(await request.json().catch(() => ({})));

    const lenderSnap = await adminDb.collection('users').doc(auth.uid).get();
    const lenderData = lenderSnap.data();
    const lenderName = lenderData
      ? `${lenderData.firstName ?? ''} ${lenderData.lastName ?? ''}`.trim() || undefined
      : undefined;

    const result = await switchLoanToManualCollection({
      applicationId: id,
      reason: parsed.reason,
      actor: { uid: auth.uid, name: lenderName },
      ip,
    });

    return NextResponse.json({
      data: {
        switched: result.switched,
        handedOverCount: result.handedOverCount,
        scheduledPayments: toPlainScheduledPayments(result.payments),
      },
    });
  } catch (err) {
    if (err instanceof ZodError) {
      return errorResponse(
        new AppError('VALIDATION_ERROR', 422, 'Invalid request', err.flatten().fieldErrors),
      );
    }
    if (err instanceof AppError) return errorResponse(err);

    console.error('[consent/cancel] unexpected error', err);
    await auditLog({
      userId: actorUid,
      action: 'setpay_manual_switch_failed',
      targetId: applicationId,
      targetType: 'application',
      outcome: 'failure',
      ipAddress: ip,
    });
    return internalError();
  }
}
