import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import {
  DEFAULT_LENDING_SETTINGS,
  MAX_ACTIVE_PER_LENDER_MAX,
  MAX_ACTIVE_PER_LENDER_MIN,
  type LendingSettings,
} from '@/types/admin';

const COLLECTION = 'systemConfig';
const DOC_ID = 'lending';

function isValidCap(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isInteger(v) &&
    v >= MAX_ACTIVE_PER_LENDER_MIN &&
    v <= MAX_ACTIVE_PER_LENDER_MAX
  );
}

/**
 * Read the lender-workload settings. A missing document, or a stored value
 * outside the allowed range, yields the default cap so the claim route always
 * has a sane number to enforce. Read errors propagate — the caller decides.
 */
export async function getLendingSettings(): Promise<LendingSettings> {
  const snap = await adminDb.collection(COLLECTION).doc(DOC_ID).get();
  if (!snap.exists) return DEFAULT_LENDING_SETTINGS;
  const data = snap.data()!;
  return {
    maxActiveApplicationsPerLender: isValidCap(data.maxActiveApplicationsPerLender)
      ? data.maxActiveApplicationsPerLender
      : DEFAULT_LENDING_SETTINGS.maxActiveApplicationsPerLender,
    updatedAt: data.updatedAt,
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : undefined,
  };
}

/** Persist the cap. Call from admin API routes only, after validation. */
export async function setLendingSettings(
  patch: Pick<LendingSettings, 'maxActiveApplicationsPerLender'>,
  updatedBy: string,
): Promise<void> {
  await adminDb
    .collection(COLLECTION)
    .doc(DOC_ID)
    .set({ ...patch, updatedAt: FieldValue.serverTimestamp(), updatedBy }, { merge: true });
}
