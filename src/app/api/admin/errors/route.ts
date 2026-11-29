import { type NextRequest, NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { withAuth } from '@/lib/auth/middleware';
import { AppError, errorResponse, internalError } from '@/lib/utils/api-error';
import { checkRateLimit, defaultLimiter } from '@/lib/rate-limit/limiter';
import { adminErrorsQuerySchema } from '@/lib/validation/schemas';
import { listSystemErrors } from '@/lib/errors/system-errors';

export const dynamic = 'force-dynamic';

const RANGE_MS = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
} as const;

/**
 * GET /api/admin/errors?range=24h|7d|30d&area=…&source=client|server
 *
 * System errors in the window, newest first, plus the customers impacted
 * (joined from `users` — name, email, TERE ID). Admin only.
 */
export async function GET(request: NextRequest): Promise<Response> {
  try {
    const auth = await withAuth(request, ['admin']);
    const allowed = await checkRateLimit(defaultLimiter, auth.uid);
    if (!allowed) throw new AppError('RATE_LIMITED', 429, 'Too many requests');

    const url = new URL(request.url);
    const query = adminErrorsQuerySchema.parse({
      range: url.searchParams.get('range') ?? undefined,
      area: url.searchParams.get('area') || undefined,
      source: url.searchParams.get('source') || undefined,
    });

    const sinceMs = Date.now() - RANGE_MS[query.range];
    const data = await listSystemErrors({
      sinceMs,
      area: query.area ?? null,
      source: query.source ?? null,
    });

    return NextResponse.json({ data: { ...data, sinceMs } });
  } catch (err) {
    if (err instanceof ZodError) {
      return errorResponse(new AppError('VALIDATION_ERROR', 422, 'Invalid filter'));
    }
    if (err instanceof AppError) return errorResponse(err);
    console.error('[admin/errors] Unexpected error', err);
    return internalError();
  }
}
