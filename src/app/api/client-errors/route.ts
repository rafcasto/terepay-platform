import { type NextRequest, NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { withAuth } from '@/lib/auth/middleware';
import { clientErrorReportSchema } from '@/lib/validation/schemas';
import { AppError, errorResponse, internalError } from '@/lib/utils/api-error';
import { auditLog, getClientIp } from '@/lib/utils/audit';
import { checkRateLimit, clientErrorLimiter } from '@/lib/rate-limit/limiter';
import { recordSystemError } from '@/lib/errors/system-errors';

export const dynamic = 'force-dynamic';

/**
 * POST /api/client-errors
 *
 * The browser reports a request that failed without a readable API response
 * (fetch threw, or the platform edge answered with a non-JSON 413/504). The
 * record lands in `systemErrors` tagged `source: 'client'` so admins can see
 * which customers hit "Network error" and on what.
 *
 * Any signed-in user may report. The caller's identity comes from the
 * session — the body never names a user. Rate-limited per user.
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    const auth = await withAuth(request);

    const allowed = await checkRateLimit(clientErrorLimiter, auth.uid);
    if (!allowed) throw new AppError('RATE_LIMITED', 429, 'Too many error reports');

    const body = clientErrorReportSchema.parse(await request.json().catch(() => ({})));

    await recordSystemError({
      source: 'client',
      area: body.area,
      code: body.code ?? 'CLIENT_REQUEST_FAILED',
      message: body.message,
      httpStatus: body.httpStatus ?? null,
      userId: auth.uid,
      applicationId: body.applicationId ?? null,
      route: body.route ?? null,
      context: body.context,
      userAgent: request.headers.get('user-agent'),
      ipAddress: getClientIp(request),
    });

    return NextResponse.json({ data: { recorded: true } });
  } catch (err) {
    if (err instanceof ZodError) {
      return errorResponse(new AppError('VALIDATION_ERROR', 422, 'Invalid error report'));
    }
    if (err instanceof AppError) return errorResponse(err);
    // Reporting is best-effort; a failure here is still worth an audit trail.
    await auditLog({
      userId: 'unknown',
      action: 'client_error_report',
      targetType: 'system',
      outcome: 'failure',
      errorDetail: err instanceof Error ? err.message : String(err),
      ipAddress: getClientIp(request),
    });
    return internalError();
  }
}
