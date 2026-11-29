import type { SystemErrorArea, SystemErrorContext } from '@/lib/errors/system-error-types';

/**
 * Browser-side error reporting. Fire-and-forget: tells the server that a
 * request failed in a way the server could not have seen itself — the fetch
 * threw (connection dropped, timeout, CORS/edge failure) or the response was
 * not a readable API error (Vercel payload-too-large / function-timeout pages).
 *
 * Safe to call from any client component. Never throws, never awaits.
 * Do not pass file names or profile fields in `context` — IDs and technical
 * metadata (sizes, MIME types, document types) only.
 */
export interface ClientErrorReport {
  area: SystemErrorArea;
  message: string;
  code?: string;
  httpStatus?: number | null;
  applicationId?: string;
  route?: string;
  context?: SystemErrorContext;
}

export function reportClientError(report: ClientErrorReport): void {
  if (typeof window === 'undefined') return;
  try {
    const context: SystemErrorContext = {
      ...(report.context ?? {}),
      online: typeof navigator !== 'undefined' ? navigator.onLine : null,
      page: window.location.pathname.slice(0, 200),
    };
    const body = JSON.stringify({ ...report, context });
    void fetch('/api/client-errors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {
      /* reporting is best-effort */
    });
  } catch {
    /* never let reporting break the page */
  }
}

/** Human-readable summary of a thrown value, for the `message` field. */
export function describeClientError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}
