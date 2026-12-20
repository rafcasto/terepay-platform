/**
 * Client-safe types and constants for the system error log. Importable from
 * browser code — the Firestore read/write side lives in `system-errors.ts`.
 */

export const SYSTEM_ERROR_COLLECTION = 'systemErrors';

export const SYSTEM_ERROR_AREAS = [
  'kyc_upload',
  'kyc_upload_delete',
  'kyc_submit',
  'application_document_upload',
  'qippay_webhook',
  'qippay_collection',
  'qippay_consent',
  'other',
] as const;
export type SystemErrorArea = (typeof SYSTEM_ERROR_AREAS)[number];

export const SYSTEM_ERROR_AREA_LABELS: Record<SystemErrorArea, string> = {
  kyc_upload: 'KYC document upload',
  kyc_upload_delete: 'KYC document removal',
  kyc_submit: 'KYC submission',
  application_document_upload: 'Application document upload',
  qippay_webhook: 'Qippay webhook',
  qippay_collection: 'Qippay instalment collection',
  qippay_consent: 'Qippay bank authority',
  other: 'Other',
};

export type SystemErrorSource = 'client' | 'server';

/** Technical, non-PII context attached to an error record. */
export type SystemErrorContext = Record<string, string | number | boolean | null>;

export interface SystemErrorView {
  id: string;
  source: SystemErrorSource;
  area: SystemErrorArea;
  code: string;
  message: string;
  httpStatus: number | null;
  userId: string | null;
  customerId: string | null;
  applicationId: string | null;
  route: string | null;
  context: SystemErrorContext;
  userAgent: string | null;
  /** Epoch millis. */
  timestamp: number | null;
}

export interface ImpactedCustomer {
  /** Firebase UID, or `anon:<n>` when the error had no authenticated user. */
  userId: string;
  customerId: string | null;
  email: string | null;
  name: string | null;
  errorCount: number;
  /** Epoch millis of the most recent error. */
  lastSeen: number | null;
  areas: SystemErrorArea[];
  /** Whether the user record still exists (deleted accounts show as unknown). */
  known: boolean;
}

export interface SystemErrorReport {
  errors: SystemErrorView[];
  customers: ImpactedCustomer[];
  /** True when the query hit its row cap — older errors in range were omitted. */
  truncated: boolean;
}
