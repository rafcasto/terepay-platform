import { type NextRequest, NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { withAuth } from '@/lib/auth/middleware';
import { adminLendingSettingsSchema } from '@/lib/validation/schemas';
import { AppError, errorResponse, internalError } from '@/lib/utils/api-error';
import { auditLog, getClientIp } from '@/lib/utils/audit';
import { defaultLimiter, checkRateLimit } from '@/lib/rate-limit/limiter';
import { getLendingSettings, setLendingSettings } from '@/lib/admin/lending-settings';
import { MAX_ACTIVE_PER_LENDER_MAX, MAX_ACTIVE_PER_LENDER_MIN } from '@/types/admin';

export const dynamic = 'force-dynamic';

const AUDIT_ACTION = 'admin_update_lending_settings';
const AUDIT_TARGET = { targetId: 'lending', targetType: 'systemConfig' } as const;

function toMillis(v: unknown): number | null {
  return v && typeof (v as { toMillis?: () => number }).toMillis === 'function'
    ? (v as { toMillis: () => number }).toMillis()
    : null;
}

async function buildResponse() {
  const settings = await getLendingSettings();
  return {
    maxActiveApplicationsPerLender: settings.maxActiveApplicationsPerLender,
    min: MAX_ACTIVE_PER_LENDER_MIN,
    max: MAX_ACTIVE_PER_LENDER_MAX,
    updatedAt: toMillis(settings.updatedAt),
    updatedBy: settings.updatedBy ?? null,
  };
}

// GET /api/admin/lending — lender workload settings
export async function GET(request: NextRequest): Promise<Response> {
  try {
    const auth = await withAuth(request, ['admin']);
    const allowed = await checkRateLimit(defaultLimiter, auth.uid);
    if (!allowed) throw new AppError('RATE_LIMITED', 429, 'Too many requests.');

    return NextResponse.json({ data: await buildResponse() });
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err);
    console.error('[admin/lending GET]', err);
    return internalError();
  }
}

// PATCH /api/admin/lending — set the per-lender active application cap (admin only)
export async function PATCH(request: NextRequest): Promise<Response> {
  const ip = getClientIp(request);
  let uid = 'unknown';

  try {
    const allowed = await checkRateLimit(defaultLimiter, ip);
    if (!allowed) {
      return errorResponse(new AppError('RATE_LIMITED', 429, 'Too many requests.'));
    }

    const auth = await withAuth(request, ['admin']);
    uid = auth.uid;

    const body = await request.json();
    const patch = adminLendingSettingsSchema.parse(body);

    const previous = (await getLendingSettings()).maxActiveApplicationsPerLender;
    await setLendingSettings(patch, uid);

    await auditLog({
      userId: uid,
      action: AUDIT_ACTION,
      ...AUDIT_TARGET,
      outcome: 'success',
      changes: { maxActiveApplicationsPerLender: { from: previous, to: patch.maxActiveApplicationsPerLender } },
      ipAddress: ip,
      userAgent: request.headers.get('user-agent') ?? '',
    });

    return NextResponse.json({ data: await buildResponse() });
  } catch (err) {
    if (err instanceof ZodError) {
      return errorResponse(
        new AppError('VALIDATION_ERROR', 422, 'Invalid request', err.flatten().fieldErrors),
      );
    }
    if (err instanceof AppError) {
      await auditLog({
        userId: uid,
        action: AUDIT_ACTION,
        ...AUDIT_TARGET,
        outcome: 'failure',
        errorDetail: err.code,
        ipAddress: ip,
      });
      return errorResponse(err);
    }

    console.error('[admin/lending PATCH]', err);
    await auditLog({
      userId: uid,
      action: AUDIT_ACTION,
      ...AUDIT_TARGET,
      outcome: 'failure',
      errorDetail: err instanceof Error ? err.message : 'unknown',
      ipAddress: ip,
    });
    return internalError();
  }
}
