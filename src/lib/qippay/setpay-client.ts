import { AppError } from '@/lib/utils/api-error';
import { qippayFetch } from './http';

// Qippay SetPay (Integrated v1.0, rev 1 May 2026) — open-banking enduring
// payment consent (NZ direct-debit replacement). This client uses the
// Hosted-style entry point: a single POST /v1/enduring_initiation returns
// a `url` that the applicant is redirected to for bank selection and
// approval, then bounces back to our success/failure URLs. The fully
// embedded flow (separate /v1/approve_enduring + CIBA polling) is not
// used here — we want a one-redirect UX matching our applicant flow.
//
// Spec: https://www.qippay.com/setpay (developer doc, rev 1)

export type SetPayMode = 'live' | 'stub';

export type SetPayInstallment = {
  dueDate: string; // YYYY-MM-DD
  amountCents: number;
};

export type SetPayFrequencyPeriod =
  | 'Daily'
  | 'Weekly'
  | 'Fortnightly'
  | 'Monthly'
  | 'Annual';

export type SetPayCreateMandateInput = {
  beneficiaryId: string;
  successUrl: string;
  failureUrl: string;
  customerIp: string;
  customerUserAgent: string;
  merchantCustomerIdentification: string;
  metadata?: Record<string, string>;

  // SetPay consent terms (mirror /v1/enduring_initiation body fields).
  frequencyPeriod: SetPayFrequencyPeriod;
  frequencyTotalAmountCents: number;
  totalAmountCents?: number;
  totalCount?: number;
  fromDateTime?: string; // ISO 8601 with TZ
  toDateTime?: string; // ISO 8601 with TZ

  // Retained for our own bookkeeping & UI rendering (not sent to Qippay
  // outside the consent terms above).
  installments: SetPayInstallment[];
};

export type SetPayMandate = {
  id: string; // epcId
  hostedUrl: string;
  status: string; // upstream raw status string
  expiresAt?: string;
  verifiedBankAccount?: {
    accountNumber: string;
    accountName?: string;
    bankName?: string; // provider_id (e.g. pp_purple) — bank name lookup is a future enhancement
  };
};

type EnvConfig = {
  baseUrl: string;
  clientSecret: string;
  beneficiaryId: string;
  mode: SetPayMode;
  returnBaseUrl: string;
};

function readEnv(): EnvConfig {
  const baseUrl = process.env.QIPPAY_BASE_URL ?? '';
  const clientSecret = process.env.QIPPAY_CLIENT_SECRET ?? '';
  const beneficiaryId = process.env.QIPPAY_BENEFICIARY_ID ?? '';
  const rawMode = (process.env.QIPPAY_MODE ?? 'stub').toLowerCase();
  const mode: SetPayMode = rawMode === 'live' ? 'live' : 'stub';
  const returnBaseUrl = process.env.QIPPAY_RETURN_BASE_URL ?? '';

  const isProd = process.env.NEXT_PUBLIC_ENVIRONMENT === 'production';
  if (mode === 'stub' && isProd) {
    throw new AppError(
      'QIPPAY_STUB_FORBIDDEN_IN_PROD',
      500,
      'Qippay stub mode cannot be used in production. Set QIPPAY_MODE=live.',
    );
  }

  return { baseUrl, clientSecret, beneficiaryId, mode, returnBaseUrl };
}

export function getBeneficiaryId(): string {
  const { beneficiaryId, mode } = readEnv();
  if (beneficiaryId) return beneficiaryId;
  if (mode === 'stub') return 'bfy_stub_terepay';
  throw new AppError(
    'QIPPAY_NOT_CONFIGURED',
    500,
    'QIPPAY_BENEFICIARY_ID is not configured',
  );
}

export function getReturnBaseUrl(): string {
  const { returnBaseUrl, mode } = readEnv();
  if (returnBaseUrl) return returnBaseUrl.replace(/\/$/, '');
  if (mode === 'stub') {
    return process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, '') ?? 'http://localhost:3000';
  }
  throw new AppError(
    'QIPPAY_NOT_CONFIGURED',
    500,
    'QIPPAY_RETURN_BASE_URL is not configured',
  );
}

export function getMode(): SetPayMode {
  return readEnv().mode;
}

function stubHostedUrl(successUrl: string): string {
  const u = new URL(successUrl);
  u.searchParams.set('stub', 'success');
  return u.toString();
}


type EnduringInitiationResponse = {
  id: string;
  url: string;
  status: string;
  expires_at?: string;
  beneficiary?: {
    id?: string[];
    name?: string[];
    account_name?: string[];
    account_number?: string[];
  };
  debtor_account_number?: string | null;
  provider_id?: string | null;
};

function mapInitiationResponseToMandate(
  data: EnduringInitiationResponse,
): SetPayMandate {
  const debtor = data.debtor_account_number ?? undefined;
  return {
    id: data.id,
    hostedUrl: data.url,
    status: data.status,
    expiresAt: data.expires_at,
    verifiedBankAccount: debtor
      ? {
          accountNumber: debtor,
          bankName: data.provider_id ?? undefined,
        }
      : undefined,
  };
}

export async function createMandate(
  input: SetPayCreateMandateInput,
): Promise<SetPayMandate> {
  const env = readEnv();

  if (env.mode === 'stub') {
    const ts = Date.now();
    return {
      id: `stub_mandate_${input.merchantCustomerIdentification}_${ts}`,
      hostedUrl: stubHostedUrl(input.successUrl),
      status: 'awaiting_redirect',
      expiresAt: new Date(ts + 60 * 60 * 1000).toISOString(),
    };
  }

  const body: Record<string, unknown> = {
    beneficiary_id: [input.beneficiaryId],
    success_url: input.successUrl,
    failure_url: input.failureUrl,
    customer_ip_address: input.customerIp,
    customer_user_agent: input.customerUserAgent,
    merchant_customer_identification: input.merchantCustomerIdentification,
    frequency_period: input.frequencyPeriod,
    frequency_total_amount: {
      currency: 'NZD',
      value: input.frequencyTotalAmountCents,
    },
  };
  if (input.totalAmountCents !== undefined) {
    body.total_amount = { currency: 'NZD', value: input.totalAmountCents };
  }
  if (input.totalCount !== undefined) {
    body.total_count = input.totalCount;
  }
  if (input.fromDateTime) body.from_date_time = input.fromDateTime;
  if (input.toDateTime) body.to_date_time = input.toDateTime;
  if (input.metadata && Object.keys(input.metadata).length > 0) {
    body.metadata = input.metadata;
  }

  const data = await qippayFetch<EnduringInitiationResponse>(
    '/v1/enduring_initiation',
    { method: 'POST', body },
  );
  return mapInitiationResponseToMandate(data);
}

export type GetMandateStatusOptions = {
  stubHint?: 'success' | 'failure' | 'pending';
};

export async function getMandateStatus(
  id: string,
  options: GetMandateStatusOptions = {},
): Promise<SetPayMandate> {
  const env = readEnv();

  if (env.mode === 'stub') {
    const hint = options.stubHint ?? 'success';
    if (hint === 'pending') {
      return { id, hostedUrl: '', status: 'pending' };
    }
    if (hint === 'failure') {
      return { id, hostedUrl: '', status: 'failed' };
    }
    return {
      id,
      hostedUrl: '',
      status: 'success',
      verifiedBankAccount: {
        accountNumber: '01-2345-6789012-00',
        accountName: 'Stub Customer',
        bankName: 'pp_purple',
      },
    };
  }

  const data = await qippayFetch<EnduringInitiationResponse>(
    `/v1/enduring_initiation/${encodeURIComponent(id)}`,
    { method: 'GET' },
  );
  return mapInitiationResponseToMandate(data);
}

export type NormalisedConsentStatus = 'active' | 'failed' | 'expired' | 'cancelled' | 'initiated';

// Normalises the upstream raw SetPay consent status string into our
// PaymentConsentStatus vocabulary. SetPay statuses per the spec:
// awaiting_redirect, pending, expired*, success, revoked (post-approval),
// cancelled (post-approval). Casing, spacing and a few synonyms observed on
// other Qippay surfaces are tolerated so a wording change upstream can never
// leave a mandate the customer did authorise stuck in "pending" on our side.
// Anything still unrecognised maps to `initiated` and is reported by
// `isRecognisedConsentStatus()` so the reconciler can escalate it.
export function normaliseStatus(raw: string | null | undefined): NormalisedConsentStatus {
  const s = (raw ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  if (!s) return 'initiated';
  if (
    s === 'success' ||
    s === 'succeeded' ||
    s === 'successful' ||
    s === 'authorised' ||
    s === 'authorized' ||
    s === 'approved' ||
    s === 'active' ||
    s === 'consented' ||
    s === 'complete' ||
    s === 'completed'
  ) {
    return 'active';
  }
  if (s.startsWith('expired') || s === 'timeout' || s === 'timedout') return 'expired';
  if (s === 'cancelled' || s === 'canceled' || s === 'revoked') return 'cancelled';
  if (s === 'failed' || s === 'failure' || s === 'declined' || s === 'rejected' || s === 'error') {
    return 'failed';
  }
  return 'initiated';
}

/**
 * True when `raw` is a consent status we positively know how to interpret —
 * including the genuinely in-flight ones. An unknown string normalises to
 * `initiated` too, but callers should treat it as a vocabulary gap, not a
 * confirmed "still waiting".
 */
export function isRecognisedConsentStatus(raw: string | null | undefined): boolean {
  const s = (raw ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  if (!s) return false;
  if (normaliseStatus(raw) !== 'initiated') return true;
  return (
    s === 'awaitingredirect' ||
    s === 'awaitingauthorisation' ||
    s === 'awaitingauthorization' ||
    s === 'pending' ||
    s === 'initiated' ||
    s === 'redirected' ||
    s === 'processing' ||
    s === 'inprogress'
  );
}

/**
 * Normalises the bank-side consent status Qippay relays in
 * `providerStatus.Status` on GET /v1/enduring_initiation/{id}/status. These
 * follow the NZ open-banking enduring-consent vocabulary (AwaitingAuthorisation,
 * Authorised, Rejected, Revoked, Expired). Used as the second opinion when the
 * top-level consent status is unrecognised.
 */
export function normaliseProviderStatus(
  raw: string | null | undefined,
): NormalisedConsentStatus | null {
  const s = (raw ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  if (!s) return null;
  if (s === 'authorised' || s === 'authorized' || s === 'consumed') return 'active';
  if (s === 'rejected' || s === 'declined' || s === 'failed') return 'failed';
  if (s === 'revoked' || s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s.startsWith('expired')) return 'expired';
  if (s === 'awaitingauthorisation' || s === 'awaitingauthorization' || s === 'pending') {
    return 'initiated';
  }
  return null;
}

// --- Embedded flow primitives ---------------------------------------------

export type SetPayProvider = {
  id: string;
  name: string;
  logoUrl?: string;
  website?: string;
};

type PaymentProviderResponseItem = {
  id: string;
  name: string;
  logo_url?: string;
  website?: string;
};

/**
 * Qippay Merchant Brand Guidelines §6: bank logos, names and instructions
 * should be refreshed daily or weekly, not on every transaction. The provider
 * list is cached per warm instance for a day; a cold start simply refetches.
 */
const PROVIDERS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
let providersCache: { fetchedAt: number; providers: SetPayProvider[] } | null = null;

export async function listProviders(): Promise<SetPayProvider[]> {
  const env = readEnv();

  if (env.mode === 'stub') {
    return [
      { id: 'pp_orange', name: 'The Orange Bank' },
      { id: 'pp_purple', name: 'The Purple Bank' },
      { id: 'pp_grey', name: 'The Grey Bank' },
    ];
  }

  if (providersCache && Date.now() - providersCache.fetchedAt < PROVIDERS_CACHE_TTL_MS) {
    return providersCache.providers;
  }

  const data = await qippayFetch<PaymentProviderResponseItem[]>(
    '/v1/payment_providers',
    { method: 'GET' },
  );
  const providers = data.map((d) => ({
    id: d.id,
    name: d.name,
    logoUrl: d.logo_url,
    website: d.website,
  }));
  providersCache = { fetchedAt: Date.now(), providers };
  return providers;
}

export type SetPayApproveMethod = 'redirect' | 'phone' | 'login_hint_token' | 'username';

export type SetPayApproveInput = {
  epcId: string;
  providerId: string;
  phone: string; // +64-XXXXXXXXX format
  method?: SetPayApproveMethod;
  username?: string;
};

export type SetPayApproveResponse = {
  paymentId?: string;
  method: 'CIBA' | 'redirect' | string;
  redirectUri?: string;
  message?: string;
};

type ApproveEnduringResponse = {
  paymentId?: string;
  method?: string;
  redirect_uri?: string;
  message?: string;
};

export async function approveEnduring(
  input: SetPayApproveInput,
): Promise<SetPayApproveResponse> {
  const env = readEnv();

  if (env.mode === 'stub') {
    // In stub mode we simulate a redirect-style approval that points back
    // to our return page with stub=success so the existing reconciliation
    // path still works end-to-end without internet.
    return {
      method: 'redirect',
      redirectUri: '', // route handler fills this with our success_url+stub=success
      message: 'stubbed redirect',
    };
  }

  const body: Record<string, unknown> = {
    epcId: input.epcId,
    provider_id: input.providerId,
    phone: input.phone,
  };
  if (input.method) body.method = input.method;
  if (input.username) body.username = input.username;

  const data = await qippayFetch<ApproveEnduringResponse>('/v1/approve_enduring', {
    method: 'POST',
    body,
  });

  return {
    paymentId: data.paymentId,
    method: (data.method ?? '').toUpperCase() === 'CIBA' ? 'CIBA' : 'redirect',
    redirectUri: data.redirect_uri || undefined,
    message: data.message,
  };
}

// --- Scheduled-payment primitives ----------------------------------------
// SetPay requires each individual instalment to be scheduled via POST
// /v1/setpay (docs rev 1, p.19). The enduring consent only authorises
// limits — Qippay does not auto-fire payments on its own.
//
// Undocumented (confirmed by Qippay support, Sep 2026): `success_url` is now
// MANDATORY on /v1/setpay. Qippay added a fallback that lets the end-user
// resolve a failed instalment by paying via a different account/bank on the
// default Hosted Payment Page, and that page needs somewhere to bounce back
// to. Omitting it makes the whole call fail with a 500.

export type SetPaySchedulePaymentInput = {
  epcId: string;
  beneficiaryId: string;
  amountCents: number;
  scheduledFor: string; // ISO 8601 with TZ. Must be a future date (Pacific/Auckland).
  statementParticulars: string; // max 12 chars, alphanumeric + space/-/'/?
  statementCode: string;
  statementReference: string;
  maxRetry?: number; // optional Qippay-side retry on failure
  /** Where Qippay's Hosted fallback page returns the payer after success. Required. */
  successUrl: string;
  /** Where the Hosted fallback page returns the payer after failure/cancel. */
  failureUrl?: string;
};

export type SetPayScheduledPayment = {
  paymentId: string; // `pmU_...` — what webhook events reference
  enduringPaymentId: string; // `epU_...` — the schedule instance id
  scheduledDate: string; // ISO 8601
  status: string; // upstream raw status (e.g. "Scheduled")
};

type SchedulePaymentResponse = {
  id: string; // epU_...
  scheduled_date: string;
  scheduled_desc?: string;
  payment: {
    id: string; // pmU_...
    status: string;
    [k: string]: unknown;
  };
  consent_overall_status?: unknown;
  scheduled_period_status?: unknown;
};

// Qippay-permitted chars for statement_* fields: alphanumeric, space, -, ', ?
// Trim/strip anything else and clamp to 12 chars to avoid 422 from Qippay.
function sanitiseStatementField(input: string, fallback: string): string {
  const cleaned = input.replace(/[^a-zA-Z0-9 \-'?]/g, '').trim().slice(0, 12);
  return cleaned || fallback.slice(0, 12);
}

export async function schedulePayment(
  input: SetPaySchedulePaymentInput,
): Promise<SetPayScheduledPayment> {
  const env = readEnv();
  const particulars = sanitiseStatementField(input.statementParticulars, 'TerePay');
  const code = sanitiseStatementField(input.statementCode, 'LOAN');
  const reference = sanitiseStatementField(input.statementReference, 'PMT');

  if (env.mode === 'stub') {
    // Deterministic IDs derived from the epcId + scheduled date so re-runs in
    // tests are stable and idempotent retries don't produce new IDs.
    const tag = `${input.epcId.slice(-8)}_${input.scheduledFor.slice(0, 10)}`;
    return {
      paymentId: `stub_pmt_${tag}`,
      enduringPaymentId: `stub_ep_${tag}`,
      scheduledDate: input.scheduledFor,
      status: 'Scheduled',
    };
  }

  const body: Record<string, unknown> = {
    beneficiary_id: input.beneficiaryId,
    epcId: input.epcId,
    amount: { currency: 'NZD', value: input.amountCents },
    statement_particulars: particulars,
    statement_code: code,
    statement_reference: reference,
    scheduled_for: input.scheduledFor,
    success_url: input.successUrl,
  };
  if (input.failureUrl) body.failure_url = input.failureUrl;
  if (input.maxRetry !== undefined) body.max_retry = input.maxRetry;

  const data = await qippayFetch<SchedulePaymentResponse>('/v1/setpay', {
    method: 'POST',
    body,
  });

  return {
    paymentId: data.payment.id,
    enduringPaymentId: data.id,
    scheduledDate: data.scheduled_date,
    status: data.payment.status,
  };
}

// --- Single instalment status ----------------------------------------------
// GET /v1/setpay/{id} (confirmed by Qippay support, Dec 2026 — docs pending).
// `id` is the `epU_`/`epy_` id from the POST /v1/setpay response, NOT the
// `pmt_` payment id. The consent status endpoint only reports counts, where a
// rejected, a stalled and a not-yet-attempted instalment all read as
// "0 complete"; this is the only place the attempt history is visible.

export type SetPayInstalmentAttempt = {
  id: string;
  status: string;
  updatedAt: string | null;
  scheduledFor: string | null;
};

export type SetPayInstalmentStatus = {
  id: string;
  /** Master status of the instalment (observed: `success`, `Retry`). */
  status: string;
  attempts: SetPayInstalmentAttempt[];
};

type InstalmentStatusResponse = {
  id?: string;
  status?: string;
  attempts?: Array<{
    id?: string;
    status?: string;
    updated_at?: string;
    scheduled_for?: string;
  }>;
};

/**
 * Read one lodged instalment from Qippay. Returns null in stub mode (the stub
 * simulates collection through the consent status instead).
 */
export async function getScheduledPayment(epId: string): Promise<SetPayInstalmentStatus | null> {
  const env = readEnv();
  if (env.mode === 'stub') return null;

  const data = await qippayFetch<InstalmentStatusResponse>(
    `/v1/setpay/${encodeURIComponent(epId)}`,
    { method: 'GET' },
  );
  return {
    id: data.id ?? epId,
    status: typeof data.status === 'string' ? data.status : 'unknown',
    attempts: (Array.isArray(data.attempts) ? data.attempts : []).map((a) => ({
      id: a.id ?? '',
      status: typeof a.status === 'string' ? a.status : 'unknown',
      updatedAt: a.updated_at ?? null,
      scheduledFor: a.scheduled_for ?? null,
    })),
  };
}

export type InstalmentOutcome = 'collected' | 'retrying' | 'failed' | 'in_flight' | 'unknown';

/** Interpret Qippay's master status for a single instalment. */
export function normaliseInstalmentStatus(raw: string | null | undefined): InstalmentOutcome {
  const s = (raw ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  if (!s) return 'unknown';
  if (s === 'success' || s === 'succeeded' || s === 'completed' || s === 'complete') {
    return 'collected';
  }
  if (s === 'retry' || s === 'retrying') return 'retrying';
  if (s === 'failed' || s === 'failure') return 'failed';
  if (s === 'scheduled' || s === 'pending' || s === 'executing' || s === 'processing') {
    return 'in_flight';
  }
  return 'unknown';
}

// Normalise an NZ phone string into Qippay's required +[cc]-[digits] format.
// Accepts common shapes ("021 123 4567", "+64 21 123 4567", "+64-21-123-4567").
export function normaliseNzPhoneForQippay(input: string): string {
  const raw = input.replace(/[^\d+]/g, '');
  if (raw.startsWith('+64')) return `+64-${raw.slice(3)}`;
  if (raw.startsWith('64')) return `+64-${raw.slice(2)}`;
  if (raw.startsWith('+')) {
    // Already in +cc form for another country — split at the country code length.
    // For simplicity, treat first 1-3 digits after + as the country code.
    const m = raw.match(/^\+(\d{1,3})(.*)$/);
    if (m) return `+${m[1]}-${m[2]}`;
    return raw;
  }
  if (raw.startsWith('0')) return `+64-${raw.slice(1)}`;
  return `+64-${raw}`;
}


// --- Detailed consent status (real-time bank check + payment history) ----

export type SetPayConsentOverallStatus = {
  periodIndex: number;
  periodStart: string | null;
  periodEnd: string | null;
  amountComplete: number;
  amountScheduled: number;
  amountAvailable: number | null;
  countComplete: number;
  countScheduled: number;
  countAvailable: number | null;
};

export type SetPayDetailedStatus = {
  epcId: string;
  status: string;
  providerStatus: { status: string; statusUpdateDateTime: string; error: unknown } | null;
  consentOverallStatus: SetPayConsentOverallStatus | null;
  periodStatus: SetPayConsentOverallStatus[];
};

type DetailedStatusResponse = {
  enduringConsent?: {
    id: string;
    status: string;
  };
  providerStatus?: {
    Status: string;
    StatusUpdateDateTime: string;
    Error: unknown;
  } | null;
  consent_overall_status?: {
    period_index: number;
    period_start: string | null;
    period_end: string | null;
    amount_complete: number;
    amount_scheduled: number;
    amount_available: number | null;
    count_complete: number;
    count_scheduled: number;
    count_available: number | null;
  } | null;
  period_status?: Array<{
    period_index: number;
    period_start: string | null;
    period_end: string | null;
    amount_complete: number;
    amount_scheduled: number;
    amount_available: number | null;
    count_complete: number;
    count_scheduled: number;
    count_available: number | null;
  }>;
};

function mapOverallStatus(
  raw: DetailedStatusResponse['consent_overall_status'],
): SetPayConsentOverallStatus | null {
  if (!raw) return null;
  return {
    periodIndex: raw.period_index,
    periodStart: raw.period_start,
    periodEnd: raw.period_end,
    amountComplete: raw.amount_complete,
    amountScheduled: raw.amount_scheduled,
    amountAvailable: raw.amount_available,
    countComplete: raw.count_complete,
    countScheduled: raw.count_scheduled,
    countAvailable: raw.count_available,
  };
}

/**
 * Instalments Qippay has collected over the WHOLE consent.
 *
 * `consent_overall_status` carries a `period_index` / `period_start` /
 * `period_end`, i.e. it can describe only the current rolling period. Our
 * instalments are due right at the end of their fortnight, so the period
 * rolls over within hours of a collection — reading `count_complete` from
 * that one object alone then reports 0 and the payment never shows as paid.
 *
 * Sum `count_complete` across every reported period and take the larger of
 * that and the overall figure, so this is correct whether Qippay reports the
 * overall block per-period or cumulatively.
 */
export function totalCountComplete(
  detailed: Pick<SetPayDetailedStatus, 'consentOverallStatus' | 'periodStatus'>,
): number {
  const overall = detailed.consentOverallStatus?.countComplete ?? 0;
  const byPeriod = detailed.periodStatus.reduce(
    (acc, p) => acc + (Number.isFinite(p.countComplete) ? p.countComplete : 0),
    0,
  );
  return Math.max(overall, byPeriod);
}

export type GetDetailedConsentStatusOptions = {
  /**
   * Stub mode only (ignored when live): the instalments we have lodged, so the
   * stub can simulate the bank collecting each one once its time has passed.
   * Lets the scheduling → verification loop be exercised without internet,
   * including the admin test cadence (instalments minutes apart).
   */
  stubLodged?: Array<{ scheduledFor: string; amountCents?: number }>;
};

export async function getDetailedConsentStatus(
  epcId: string,
  options: GetDetailedConsentStatusOptions = {},
): Promise<SetPayDetailedStatus> {
  const env = readEnv();

  if (env.mode === 'stub') {
    const now = Date.now();
    const lodged = options.stubLodged ?? [];
    const complete = lodged.filter((l) => Date.parse(l.scheduledFor) <= now);
    const pending = lodged.filter((l) => Date.parse(l.scheduledFor) > now);
    const sum = (xs: typeof lodged) => xs.reduce((acc, l) => acc + (l.amountCents ?? 0), 0);
    return {
      epcId,
      status: 'success',
      providerStatus: { status: 'Authorised', statusUpdateDateTime: new Date().toISOString(), error: null },
      consentOverallStatus: {
        periodIndex: 0,
        periodStart: null,
        periodEnd: null,
        amountComplete: sum(complete),
        amountScheduled: sum(pending),
        amountAvailable: null,
        countComplete: complete.length,
        countScheduled: pending.length,
        countAvailable: null,
      },
      periodStatus: [],
    };
  }

  const data = await qippayFetch<DetailedStatusResponse>(
    `/v1/enduring_initiation/${encodeURIComponent(epcId)}/status`,
    { method: 'GET' },
  );

  return {
    epcId: data.enduringConsent?.id ?? epcId,
    status: data.enduringConsent?.status ?? 'unknown',
    providerStatus: data.providerStatus
      ? {
          status: data.providerStatus.Status,
          statusUpdateDateTime: data.providerStatus.StatusUpdateDateTime,
          error: data.providerStatus.Error,
        }
      : null,
    consentOverallStatus: mapOverallStatus(data.consent_overall_status),
    periodStatus: (data.period_status ?? [])
      .map((p) => mapOverallStatus(p))
      .filter((p): p is SetPayConsentOverallStatus => p !== null),
  };
}


// --- Cancel an enduring consent -------------------------------------------
// POST /v1/enduring_initiation/cancel (SetPay Integrated, rev 1, p.24).
// Cancelling a consent ALSO cancels any payments previously scheduled against
// it — "any payments previously scheduled will not be processed" (p.6). So a
// single cancel call is enough to stop the recurring direct debit, including
// instalments already lodged via POST /v1/setpay. Used when a loan is settled
// early via PayBy so the borrower is not double-charged.

export type SetPayCancelResult = {
  id: string;
  status: string; // upstream raw status, expected "cancelled"
};

export async function cancelEnduring(epcId: string): Promise<SetPayCancelResult> {
  const env = readEnv();
  if (env.mode === 'stub') {
    return { id: epcId, status: 'cancelled' };
  }
  const data = await qippayFetch<{ id: string; status: string }>(
    '/v1/enduring_initiation/cancel',
    { method: 'POST', body: { epcId } },
  );
  return { id: data.id, status: data.status };
}
