import { FieldValue, type Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import {
  SYSTEM_ERROR_AREAS,
  SYSTEM_ERROR_COLLECTION,
  type ImpactedCustomer,
  type SystemErrorArea,
  type SystemErrorContext,
  type SystemErrorReport,
  type SystemErrorSource,
  type SystemErrorView,
} from '@/lib/errors/system-error-types';

export * from '@/lib/errors/system-error-types';

/**
 * System error log — operational failures that impacted a customer, recorded
 * so an admin can see *what* broke and *who* was affected without trawling
 * Vercel logs.
 *
 * Two sources feed the same collection:
 *   - `server`: an API route caught an unexpected error (or a 5xx `AppError`)
 *     after authenticating the caller.
 *   - `client`: the browser reported a request that never produced a readable
 *     API response — a fetch that threw ("Network error"), or a non-JSON
 *     response from the platform edge (Vercel 413 payload-too-large, 504
 *     function timeout). Those never reach our route handlers, so the server
 *     side alone would miss them.
 *
 * Privacy: records hold IDs and technical context only (status, document
 * type, file size, MIME type) — never file names, document contents or
 * profile fields. Customer identity is joined at read time for admins.
 *
 * Writes never throw: a failed error-log write must not mask the original
 * failure or block the user.
 */

export interface SystemErrorInput {
  source: SystemErrorSource;
  area: SystemErrorArea;
  /** Short machine code, e.g. `FETCH_FAILED`, `DRIVE_UPLOAD_FAILED`, `INTERNAL_ERROR`. */
  code: string;
  /** Human-readable description. Truncated to 500 chars on write. */
  message: string;
  /** HTTP status the caller saw / we returned, when known. */
  httpStatus?: number | null;
  /** Firebase UID of the affected user (null when unauthenticated). */
  userId?: string | null;
  /** TERE customer ID, when already known. Resolved from `users` otherwise. */
  customerId?: string | null;
  applicationId?: string | null;
  /** API route path (no query string). */
  route?: string | null;
  context?: SystemErrorContext;
  userAgent?: string | null;
  ipAddress?: string | null;
}

const MESSAGE_MAX = 500;
const CONTEXT_MAX_KEYS = 20;

function clampMessage(message: string): string {
  const trimmed = message.trim();
  return trimmed.length > MESSAGE_MAX ? `${trimmed.slice(0, MESSAGE_MAX - 1)}…` : trimmed;
}

function sanitiseContext(context: SystemErrorContext | undefined): SystemErrorContext {
  if (!context) return {};
  const out: SystemErrorContext = {};
  let n = 0;
  for (const [key, value] of Object.entries(context)) {
    if (n >= CONTEXT_MAX_KEYS) break;
    if (value === undefined) continue;
    if (typeof value === 'string') out[key.slice(0, 64)] = value.slice(0, 200);
    else if (typeof value === 'number' && Number.isFinite(value)) out[key.slice(0, 64)] = value;
    else if (typeof value === 'boolean' || value === null) out[key.slice(0, 64)] = value;
    n += 1;
  }
  return out;
}

/** Best-effort description of a caught value for the `message` field. */
export function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

async function resolveCustomerId(userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  try {
    const snap = await adminDb.collection('users').doc(userId).get();
    const customerId = snap.data()?.customerId;
    return typeof customerId === 'string' && customerId ? customerId : null;
  } catch {
    return null;
  }
}

/**
 * Persist a system error. Never throws.
 */
export async function recordSystemError(input: SystemErrorInput): Promise<void> {
  try {
    const customerId = input.customerId ?? (await resolveCustomerId(input.userId));
    await adminDb.collection(SYSTEM_ERROR_COLLECTION).add({
      source: input.source,
      area: input.area,
      code: input.code.slice(0, 64),
      message: clampMessage(input.message),
      httpStatus: typeof input.httpStatus === 'number' ? input.httpStatus : null,
      userId: input.userId ?? null,
      customerId,
      applicationId: input.applicationId ?? null,
      route: input.route ? input.route.slice(0, 200) : null,
      context: sanitiseContext(input.context),
      userAgent: input.userAgent ? input.userAgent.slice(0, 300) : null,
      ipAddress: input.ipAddress ?? null,
      timestamp: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error('[system-errors] Failed to record error', { area: input.area, code: input.code }, err);
  }
}

// ── Admin read side ─────────────────────────────────────────────────────────

function toMillis(value: unknown): number | null {
  const v = value as Timestamp | undefined;
  return typeof v?.toMillis === 'function' ? v.toMillis() : null;
}

function isArea(value: unknown): value is SystemErrorArea {
  return typeof value === 'string' && (SYSTEM_ERROR_AREAS as readonly string[]).includes(value);
}

const LIST_CAP = 500;

/**
 * Errors recorded since `sinceMs`, newest first, with the affected customers
 * joined from `users`. Area / source filters are applied in memory so the
 * query needs no composite index.
 */
export async function listSystemErrors(options: {
  sinceMs: number;
  area?: SystemErrorArea | null;
  source?: SystemErrorSource | null;
  limit?: number;
}): Promise<SystemErrorReport> {
  const cap = Math.min(Math.max(options.limit ?? LIST_CAP, 1), LIST_CAP);
  const snap = await adminDb
    .collection(SYSTEM_ERROR_COLLECTION)
    .where('timestamp', '>=', new Date(options.sinceMs))
    .orderBy('timestamp', 'desc')
    .limit(cap)
    .get();

  const errors: SystemErrorView[] = [];
  for (const doc of snap.docs) {
    const d = doc.data();
    const area: SystemErrorArea = isArea(d.area) ? d.area : 'other';
    const source: SystemErrorSource = d.source === 'client' ? 'client' : 'server';
    if (options.area && area !== options.area) continue;
    if (options.source && source !== options.source) continue;
    errors.push({
      id: doc.id,
      source,
      area,
      code: typeof d.code === 'string' ? d.code : 'UNKNOWN',
      message: typeof d.message === 'string' ? d.message : '',
      httpStatus: typeof d.httpStatus === 'number' ? d.httpStatus : null,
      userId: typeof d.userId === 'string' ? d.userId : null,
      customerId: typeof d.customerId === 'string' ? d.customerId : null,
      applicationId: typeof d.applicationId === 'string' ? d.applicationId : null,
      route: typeof d.route === 'string' ? d.route : null,
      context: sanitiseContext(d.context as SystemErrorContext | undefined),
      userAgent: typeof d.userAgent === 'string' ? d.userAgent : null,
      timestamp: toMillis(d.timestamp),
    });
  }

  const customers = await joinImpactedCustomers(errors);
  return { errors, customers, truncated: snap.size >= cap };
}

async function joinImpactedCustomers(errors: SystemErrorView[]): Promise<ImpactedCustomer[]> {
  const byUser = new Map<string, ImpactedCustomer>();
  let anon = 0;

  for (const e of errors) {
    const key = e.userId ?? `anon:${++anon}`;
    const existing = byUser.get(key);
    if (existing) {
      existing.errorCount += 1;
      if ((e.timestamp ?? 0) > (existing.lastSeen ?? 0)) existing.lastSeen = e.timestamp;
      if (!existing.areas.includes(e.area)) existing.areas.push(e.area);
      if (!existing.customerId && e.customerId) existing.customerId = e.customerId;
      continue;
    }
    byUser.set(key, {
      userId: key,
      customerId: e.customerId,
      email: null,
      name: null,
      errorCount: 1,
      lastSeen: e.timestamp,
      areas: [e.area],
      known: false,
    });
  }

  const uids = Array.from(byUser.keys()).filter((k) => !k.startsWith('anon:'));
  // getAll() accepts many refs; chunk defensively to keep each call modest.
  for (let i = 0; i < uids.length; i += 100) {
    const chunk = uids.slice(i, i + 100);
    const snaps = await adminDb.getAll(...chunk.map((uid) => adminDb.collection('users').doc(uid)));
    for (const snap of snaps) {
      const entry = byUser.get(snap.id);
      if (!entry || !snap.exists) continue;
      const d = snap.data() ?? {};
      entry.known = true;
      entry.email = typeof d.email === 'string' ? d.email : null;
      const name = `${typeof d.firstName === 'string' ? d.firstName : ''} ${typeof d.lastName === 'string' ? d.lastName : ''}`.trim();
      entry.name = name || null;
      if (!entry.customerId && typeof d.customerId === 'string') entry.customerId = d.customerId;
    }
  }

  return Array.from(byUser.values()).sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0));
}
