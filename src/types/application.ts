import type { Timestamp } from 'firebase-admin/firestore';
import type { LoanPurposeValue } from '@/lib/constants/loan-purposes';
import type { DocumentRequestItem } from '@/lib/loan/document-requests';
import type { CreditAssessmentSummary } from '@/types/credit-assessment';

// ---------------------------------------------------------------------------
// LMS Application Statuses (CCCFA-aligned workflow)
// ---------------------------------------------------------------------------
export type ApplicationStatus =
  | 'draft'
  | 'pending_review'
  | 'under_assessment'
  | 'waiting_for_docs'
  | 'credit_check'
  | 'approved'
  | 'loan_accepted'
  | 'awaiting_payment_consent'
  | 'offer_declined'
  | 'disbursed'
  | 'active'
  | 'closed_repaid'
  | 'declined'
  | 'withdrawn'
  | 'expired';

// ---------------------------------------------------------------------------
// Payment Consent (Qippay SetPay mandate — open-banking direct-debit replacement)
// ---------------------------------------------------------------------------
export type PaymentConsentStatus =
  | 'not_started'
  | 'initiated'
  | 'redirected'
  | 'active'
  | 'failed'
  | 'expired'
  | 'cancelled';

export interface PaymentConsentAttempt {
  mandateId: string;
  initiatedAt: Timestamp;
  finalStatus: string;
  failureReason?: string;
}

export interface PaymentConsentVerifiedBank {
  accountNumber: string; // stored encrypted via @/lib/encryption/crypto
  accountName?: string;
  bankName?: string;
}

export interface PaymentConsent {
  provider: 'qippay_setpay';
  status: PaymentConsentStatus;
  mandateId: string;
  hostedUrl: string;
  beneficiaryId: string;
  scheduleSummary: {
    currency: 'NZD';
    totalAmountCents: number;
    installments: Array<{
      dueDate: string;
      amountCents: number;
      /** ISO datetime — only set for test-cadence schedules (minutes apart). */
      dueAt?: string;
    }>;
  };
  /**
   * Present when this consent was created with the admin SetPay test cadence
   * on (non-production only). Instalments are re-anchored `intervalMinutes`
   * apart from the moment they are first lodged, instead of fortnightly.
   */
  testCadence?: {
    intervalMinutes: number;
    enabledBy: string;
    /** Set when instalments are first lodged (the minute clock starts here). */
    anchoredAt?: string;
  };
  verifiedBankAccount?: PaymentConsentVerifiedBank;
  initiatedAt: Timestamp;
  initiatedBy: string;
  activatedAt?: Timestamp;
  lastStatusCheckedAt?: Timestamp;
  lastStatusFromProvider?: string;
  expiresAt?: Timestamp;
  failureReason?: string;
  /**
   * Why the mandate was cancelled, e.g. 'settled_early' after an early payoff
   * or 'switched_to_manual' when the lender cancelled it to collect by hand.
   */
  cancelledReason?: string;
  /** Set when the lender cancelled the mandate and moved the loan to manual collection. */
  manualSwitch?: {
    switchedBy: string;
    switchedByName?: string;
    switchedAt: Timestamp;
    /** The lender's written reason (required). */
    reason: string;
  };
  attempts: PaymentConsentAttempt[];
}

// ---------------------------------------------------------------------------
// Scheduled Payments (Qippay SetPay recurring instalment tracking)
// Each entry corresponds to one instalment from paymentConsent.scheduleSummary.
// Created when the lender schedules a payment via POST /v1/setpay;
// status is updated by either the webhook receiver or the manual poll route.
// ---------------------------------------------------------------------------
export type ScheduledPaymentStatus =
  | 'pending'    // not yet submitted to Qippay
  | 'scheduled'  // submitted — Qippay will collect on dueDate
  | 'success'    // collected successfully
  | 'retrying'   // failed, Qippay retrying next day (max_retry)
  | 'failed'     // failed and will not be retried
  | 'cancelled'; // consent was revoked/cancelled before collection

export interface ScheduledPayment {
  installmentNumber: number;        // 1-based index
  dueDate: string;                  // YYYY-MM-DD (NZ calendar date the instalment falls on)
  /** ISO datetime sent as scheduled_for — only set for test-cadence schedules. */
  dueAt?: string;
  amountCents: number;
  /**
   * pmU_... returned by POST /v1/setpay. Absent on a `scheduled` instalment the
   * scheduler adopted from GET /v1/enduring_initiation/{epcId}/status after an
   * earlier lodgement attempt failed on our side but was accepted by Qippay.
   */
  qippayPaymentId?: string;
  /**
   * epU_/epy_... — the SetPay instance id returned by POST /v1/setpay. This is
   * the id Qippay's per-instalment endpoints take (GET /v1/setpay/{id},
   * POST /v1/setpay/cancel). Absent on instalments lodged before it was stored.
   */
  qippayEnduringPaymentId?: string;
  /** Last per-instalment status read from GET /v1/setpay/{id}. */
  qippayInstalment?: QippayInstalmentSnapshot;
  status: ScheduledPaymentStatus;
  scheduledAt?: Timestamp;          // when we called POST /v1/setpay
  completedAt?: Timestamp;          // when payment.status.success confirmed
  failedAt?: Timestamp;
  failureReason?: string;
  /** Last time we attempted to schedule this instalment with Qippay (POST /v1/setpay). */
  lastAttemptAt?: Timestamp;
  /** How many times we have attempted to schedule this instalment with Qippay. */
  scheduleAttempts?: number;
  retryCount: number;               // incremented on each setpay.status.retry event
  /**
   * Present when the lender recorded this instalment by hand (Qippay feature
   * flag off — see `qippayEnabled`). Absent on instalments Qippay collected.
   */
  manualRecord?: ManualPaymentRecord;
  /**
   * NZ date (YYYY-MM-DD) the instalment was first seen still uncollected the
   * day after it fell due. Set once by the hourly due-instalment sweep; kept
   * even if a later Qippay retry or a recorded transfer settles it.
   */
  collectionMissedOn?: string;
  /**
   * Amount on the borrower's schedule before a rounding write-off. Present only
   * when `writtenOffCents` is set: the final amortised instalment exceeded the
   * SetPay consent's per-period limit by a few cents and was lodged at the
   * limit instead (`amountCents`), the difference waived in the borrower's favour.
   */
  originalAmountCents?: number;
  /** Cents waived on this instalment (see `originalAmountCents`). */
  writtenOffCents?: number;
}

/**
 * What Qippay last reported for one lodged instalment (GET /v1/setpay/{id}).
 * Plain strings only, so it serialises to Client Components as-is.
 */
export interface QippayInstalmentSnapshot {
  /** Qippay's master status for the instalment, as sent (e.g. `Retry`, `success`). */
  status: string;
  /** Number of collection attempts Qippay has made. */
  attemptCount: number;
  /** Bank-side status of the latest attempt (e.g. `Rejected`, `Executing`). */
  lastAttemptStatus?: string;
  /** ISO datetime the latest attempt was last updated. */
  lastAttemptAt?: string;
  /**
   * True when the latest attempt has sat in an interim state for over a day —
   * Qippay's retry process has stalled and needs chasing.
   */
  stalled?: boolean;
  /** ISO datetime we read this from Qippay. */
  checkedAt: string;
}

/**
 * A repayment the lender recorded manually while Qippay is disabled. The
 * borrower pays TerePay directly (bank transfer etc.) and the lender marks the
 * instalment as received from the application page.
 */
export interface ManualPaymentRecord {
  /**
   * True when the loan is collected by Qippay but this instalment was missed
   * there and the borrower paid TerePay directly instead. Such instalments are
   * excluded when mapping Qippay's collected count onto the schedule.
   */
  outsideQippay?: boolean;
  /** NZ calendar date the money was received (YYYY-MM-DD). */
  paidOn: string;
  /** Free-text reference — bank transfer reference, receipt number, etc. */
  reference?: string;
  recordedBy: string;              // lender uid
  recordedByName?: string;
  /** Omitted when the array is serialised for a Client Component. */
  recordedAt?: Timestamp;
}

// ---------------------------------------------------------------------------
// Early Repayment (Qippay PayBy — one-off open-banking payment to settle the
// loan ahead of its scheduled term). Distinct from the SetPay `paymentConsent`
// mandate that gates disbursement: PayBy is a single Hosted payment the
// borrower approves at their bank, used only for a voluntary advance payoff.
// ---------------------------------------------------------------------------
export type EarlyRepaymentStatus =
  | 'not_started'
  | 'initiated'   // PayBy payment created, borrower redirected to Hosted page
  | 'pending'     // borrower reached their bank but hasn't approved yet
  | 'paid'        // approved — loan settled in full
  | 'expired'
  | 'failed'
  | 'cancelled';

/**
 * Snapshot of the payoff quote taken at initiation. All amounts in cents (NZD).
 * Recomputed server-side at initiate time — never trusted from the client.
 */
export interface EarlyRepaymentQuote {
  currency: 'NZD';
  /** Gross outstanding: sum of not-yet-paid instalments (principal + interest). */
  outstandingBalanceCents: number;
  /** Unearned interest refunded on early settlement. */
  unearnedInterestRebateCents: number;
  /** outstandingBalanceCents − unearnedInterestRebateCents. */
  netOutstandingCents: number;
  /** Fixed prepayment/administrative fee (EARLY_REPAYMENT_FEE). */
  prepaymentFeeCents: number;
  /** netOutstandingCents + prepaymentFeeCents — the amount charged via PayBy. */
  totalPayoffCents: number;
  /** installmentNumbers this payoff clears. */
  installmentsCleared: number[];
  /**
   * Late payment fees, the payment default fee and post-default interest
   * outstanding at initiation and collected as part of the payoff. Absent on
   * payoffs initiated before arrears charges were included in the quote.
   */
  arrearsChargesCents?: number;
  /**
   * Snapshot of the interest-rebate working at initiation time, retained for
   * audit / dispute resolution. Mirrors EarlyPayoffBreakdown (amounts in NZD).
   */
  rebateBreakdown?: {
    method: string;
    totalInterest: number;
    totalInstalments: number;
    remainingInstalments: number;
    grossFutureInterest: number;
    termDays: number;
    elapsedDays: number;
    remainingDays: number;
    loanStartDate: string;
    finalDueDate: string;
    settlementDate: string;
    /** Actuarial (amortised) loans only. */
    outstandingPrincipal?: number;
    accruedInterest?: number;
    accrualFromDate?: string;
    accrualDays?: number;
    /** Arrears charges folded into the payoff (NZD). */
    arrearsLateFees?: number;
    arrearsDefaultFee?: number;
    arrearsOverdueInterest?: number;
  };
}

export interface EarlyRepayment {
  provider: 'qippay_payby';
  status: EarlyRepaymentStatus;
  /** Qippay PayBy payment id (`pmU_...`) from POST /v1/payment_initiation. */
  paymentId: string;
  /** Qippay Hosted payment page URL (fallback only — embedded flow is primary). */
  hostedUrl: string;
  beneficiaryId: string;
  /** Embedded flow: bank the borrower selected (Qippay provider id). */
  providerId?: string;
  /** Embedded flow: how the bank approval was delivered ('CIBA' | 'redirect'). */
  approvalMethod?: string;
  quote: EarlyRepaymentQuote;
  /** Records the borrower's acceptance of the advance-payment terms. */
  disclaimerAcceptedAt: Timestamp;
  disclaimerVersion: string;
  initiatedAt: Timestamp;
  initiatedBy: string;
  paidAt?: Timestamp;
  appliedAt?: Timestamp; // when instalments were cleared + loan closed
  lastStatusCheckedAt?: Timestamp;
  lastStatusFromProvider?: string;
  expiresAt?: Timestamp;
  failureReason?: string;
}

// ---------------------------------------------------------------------------
// Arrears — default fees + post-default interest assessed by the arrears engine
// (src/lib/loan/arrears.ts), driven daily by the payment-refresh cron. Applies
// only to loans stamped with `feePolicyVersion` (future loans).
// ---------------------------------------------------------------------------
export type FeeType = 'late_payment' | 'payment_default';

/** A single default-fee charge. Append-only; `id` is the idempotency key. */
export interface FeeAssessment {
  /** Deterministic dedup key: `late:<installmentNumber>` or `default`. */
  id: string;
  type: FeeType;
  amountCents: number;
  /** Which instalment triggered the fee (late-payment fees only). */
  installmentNumber?: number;
  reason: string;
  assessedAt: Timestamp;
}

/** Running post-default interest accrual state, recomputed each arrears run. */
export interface ArrearsState {
  /** Cumulative additional interest accrued on the overdue balance (cents). */
  accruedInterestCents: number;
  /** Daily rate applied (annual / 365), snapshotted for audit. */
  dailyRate: number;
  /** Earliest currently-overdue instalment due date (YYYY-MM-DD). */
  earliestMissDate: string;
  /** NZ calendar date the arrears engine last accrued interest (YYYY-MM-DD). */
  lastAssessedDate: string;
}

/**
 * Borrower notifications sent via email (Resend): the dunning-reminder stages,
 * plus `consent_revoked` — sent once when the bank reports the SetPay
 * repayment authority was cancelled by the customer.
 */
/**
 * Snapshot of arrears charges a lender reverted (e.g. an assessment run by
 * mistake). Appended to `arrearsReversals` so the audit trail on the loan
 * survives the charges being removed.
 */
export interface ArrearsReversal {
  revertedAt: Timestamp;
  revertedBy: string;
  revertedByName?: string;
  reason: string;
  /** Fee assessments removed by this reversal. */
  feeAssessments: FeeAssessment[];
  /** Interest accrual state removed by this reversal, if any. */
  arrears?: ArrearsState;
  /** Late fees + default fee + accrued interest removed (cents). */
  totalCents: number;
}

export type ReminderType =
  | 'upcoming_payment'
  | 'payment_missed'
  | 'late_fee_warning'
  | 'late_fee_charged'
  | 'default_warning'
  | 'consent_revoked';

/** Record of a reminder already sent, used to dedupe the sequence. */
export interface SentReminder {
  /** Dedup key: `<type>:<installmentNumber>` (or `consent_revoked:<mandateId>`). */
  key: string;
  type: ReminderType;
  installmentNumber?: number;
  sentAt: Timestamp;
  channel: 'email';
}

// Legacy statuses retained for backward-compat during migration
export type LegacyApplicationStatus =
  | 'submitted'
  | 'under_review'
  | 'rejected'
  | 'funded'
  | 'completed';

export type AnyApplicationStatus = ApplicationStatus | LegacyApplicationStatus;

export type DocumentType =
  | 'passport'
  | 'drivers_licence'
  | 'visa'
  | 'payslip'
  | 'bank_statement'
  | 'proof_of_address'
  | 'other_income'
  | 'other';

export type DocumentStatus = 'pending' | 'accepted' | 'rejected';

export interface ApplicationDocument {
  documentId: string;
  type: DocumentType;
  fileName: string;
  fileUrl: string;
  fileSize: number;
  uploadedAt: Timestamp;
  uploadedBy: string; // uid
  status: DocumentStatus;
  rejectionReason?: string;
  reviewedAt?: Timestamp;
  reviewedBy?: string; // lender uid
  /** Which item of the lender's document request this upload satisfies (see documentRequest.items). */
  requestKey?: string;
  /** Passport expiry date (YYYY-MM-DD), given by the applicant when uploading a passport. */
  expiryDate?: string;
}

export interface InternalNote {
  noteId: string;
  lenderId: string;
  lenderName: string;
  text: string;
  createdAt: Timestamp;
}

// ---------------------------------------------------------------------------
// Lender communication log (calls / messages / emails with the applicant)
// ---------------------------------------------------------------------------
/** `system` = an automatic in-app notification (status change on the applicant's tracker). */
export type CommunicationChannel = 'call' | 'message' | 'email' | 'system';
export type CommunicationDirection = 'inbound' | 'outbound';
/** `manual` = typed in by a lender; `system` = recorded automatically by a workflow action. */
export type CommunicationSource = 'manual' | 'system';

export interface CommunicationLogEntry {
  entryId: string;
  channel: CommunicationChannel;
  direction: CommunicationDirection;
  source?: CommunicationSource;
  /** Workflow event that produced an automatic entry, e.g. `documents_requested`. */
  event?: string;
  /** Short summary of what was discussed / sent. Never store PII beyond what's needed. */
  summary: string;
  /** Optional outcome / next step (e.g. "Applicant to send payslips by Friday"). */
  outcome?: string;
  /** When the contact actually happened (may differ from when it was logged). */
  occurredAt: Timestamp | string;
  loggedBy: string; // lender uid
  loggedByName: string;
  createdAt: Timestamp | string;
}

export interface LenderDecision {
  decidedBy: string; // lender uid
  decidedAt: Timestamp;
  action: 'approved' | 'declined';
  rationale: string; // mandatory
  declineReasons?: string[];
  approvedAmount?: number;
  disbursementDetails?: {
    amount: number;
    date: string;
    reference: string;
  };
}

export type InstallmentStatus = 'scheduled' | 'paid' | 'overdue' | 'retrying';

export interface RepaymentInstallment {
  installmentNumber: number;
  dueDate: string; // YYYY-MM-DD (NZ calendar date)
  amount: number;
  status: InstallmentStatus;
  /** Qippay payment id (`pmU_...`) returned from `POST /v1/setpay` — used to correlate webhook events. */
  paymentId?: string;
  /** Qippay enduring-payment-instance id (`epU_...`). */
  enduringPaymentId?: string;
  paidAt?: Timestamp;
  failureReason?: string;
}

export interface RepaymentSchedule {
  installments: RepaymentInstallment[];
  totalRepayment: number;
}

// ---------------------------------------------------------------------------
// Loan (lives in the `loans` collection — created at disbursement)
// ---------------------------------------------------------------------------
export type LoanStatus = 'disbursed' | 'active' | 'delinquent' | 'closed_repaid';

/**
 * One line of the borrower-facing cost ledger: what the loan has cost and
 * why. Built by `deriveLoanSummary()` (src/lib/loan/active-loan.ts) from the
 * application document and rendered verbatim by the statement, the closure
 * letter and the borrower/lender screens so every surface tells one story.
 */
export type LoanLedgerLineKind =
  | 'principal'
  | 'scheduled_interest'
  | 'late_fee'
  | 'default_fee'
  | 'overdue_interest'
  | 'interest_rebate'
  | 'early_repayment_fee';

export interface LoanLedgerLine {
  id: string;
  kind: LoanLedgerLineKind;
  label: string;
  /** NZD. Credits to the borrower (the early-settlement interest rebate) are negative. */
  amount: number;
  /** ISO 8601 datetime or YYYY-MM-DD, when known. */
  date?: string;
  note?: string;
}

export interface LoanLedger {
  /** Amount financed (`loanDetails.approvedAmount`), NZD. */
  principal: number;
  /** Interest built into the contractual schedule (totalRepayable − principal). */
  scheduledInterest: number;
  /** Interest not charged because the loan was settled early (≥ 0). */
  interestRebate: number;
  earlyRepaymentFee: number;
  lateFees: number;
  lateFeeCount: number;
  defaultFee: number;
  /** Post-default interest accrued on the overdue balance. */
  overdueInterest: number;
  /** scheduledInterest − interestRebate + overdueInterest. */
  interestCharged: number;
  /** earlyRepaymentFee + lateFees + defaultFee. */
  feesCharged: number;
  /** principal + interestCharged + feesCharged — the full cost of the loan as it stands. */
  totalCost: number;
  /** Cash actually received from the borrower. */
  totalPaid: number;
  /** Still owing including arrears charges (0 once settled). */
  outstanding: number;
  /** Ordered for display: principal, interest, charges, then settlement adjustments. */
  lines: LoanLedgerLine[];
}

export interface Loan {
  loanId: string;
  applicationId: string;
  applicantId: string;
  assignedLenderId?: string;
  status: LoanStatus;

  // Money
  principal: number; // disbursedAmount (cash given to applicant)
  totalRepayable: number; // sum of all instalments (principal + fee + interest)
  /** Cash actually received — an early payoff counts at the amount paid, not instalment face value. */
  totalPaid: number;
  remainingBalance: number;
  fortnightlyPayment: number;
  /** True once the borrower settled the loan early via PayBy. */
  settledEarly?: boolean;
  /** Snapshot of the cost ledger at the last sync (see `LoanLedger`). */
  ledger?: LoanLedger;

  // Schedule (mirrors loanApplications.repaymentSchedule but lives here for fast reads)
  installments: RepaymentInstallment[];

  // Qippay
  mandateId: string; // epcId
  beneficiaryId: string;

  // Dates
  nextPaymentDate?: Timestamp; // next `scheduled` instalment's due date, null when all paid

  timeline: {
    createdAt: Timestamp;
    updatedAt: Timestamp;
    disbursedAt?: Timestamp;
    activatedAt?: Timestamp; // first successful payment
    closedAt?: Timestamp;
  };
}

// ---------------------------------------------------------------------------
// Affordability Assessment (CCCFA-aligned)
// ---------------------------------------------------------------------------
export interface AffordabilityIncomeRow {
  category: string;
  declaredAmount?: number;    // fortnightly figure from the applicant's application (reference)
  centrixAmount: number;      // lender enters from Centrix
  verifiedAmount: number;     // lender enters from payslips
  adjustment: number;         // lender enters
  adjustmentReason?: string;
  finalAmount: number;        // auto: MIN(centrix, verified) + adjustment
}

export interface AffordabilityExpenseRow {
  category: string;
  declaredAmount?: number;    // fortnightly figure from the applicant's application
  centrixAmount: number;      // lender enters from bank analysis
  benchmarkAmount: number;    // auto from catalog × multiplier
  adjustment: number;         // lender enters with reason
  adjustmentReason?: string;
  finalAmount: number;        // auto: MAX(centrix || declared, benchmark) + adjustment
  benchmarkOverrideAcknowledged?: boolean;
}

export interface AffordabilityAssessment {
  assessmentId: string;
  applicationId: string;
  version: number;
  lenderId: string;
  lenderName: string;
  assessedAt: Timestamp;
  status: 'in_progress' | 'complete';
  isSuperseded: boolean;

  // Checklist
  checklist: {
    centrixReportObtained: boolean;
    centrixReportNumber?: string;
    firstTransactionVerified: boolean;
    firstTransactionDate: string;
    daysOfTransactionData: number;       // auto-calculated
    payslipsReceived: boolean;
    creditReportObtained: boolean;
    employmentVerified: boolean;
    employmentVerificationMethod?: string;
    visaConfirmed: boolean;
    visaExpiryDate?: string;
    /** NZ citizens have no visa — the lender confirms the passport instead. */
    passportConfirmed?: boolean;
    passportExpiryDate?: string;
  };

  // Data
  incomeRows: AffordabilityIncomeRow[];
  expenseRows: AffordabilityExpenseRow[];
  householdMultiplier: number;
  catalogVersionId: string;  // snapshot at time of assessment

  // Loan amount under assessment (defaults to requestedAmount if lender didn't override)
  assessedAmount?: number;

  // Calculations (all auto)
  totalVerifiedIncome: number;
  totalExpenses: number;
  netDisposableIncome: number;
  loanFortnightlyPayment: number;
  finalAvailableSurplus: number;

  // Decision logic
  hardDeclineTriggers: string[];    // list any triggered
  redFlagsRaised: string[];
  redFlagsAcknowledged: Record<string, string>; // flag → lender acknowledgement
  surplusRating: 'affordable' | 'marginal' | 'high_risk' | 'not_affordable';
  recommendation: 'proceed' | 'decline';
  /**
   * The assessor's written reasons for the recommendation (why it is
   * affordable / why it is being declined). Required on new assessments;
   * absent on assessments recorded before it was introduced.
   */
  recommendationRationale?: string;

  /** AI credit assessment (`creditAssessments/{id}`) the lender ran on this wizard, if any. Advisory only. */
  creditAssessmentId?: string;
  creditAssessment?: CreditAssessmentSummary;
}

// ---------------------------------------------------------------------------
// Benchmark Catalog
// ---------------------------------------------------------------------------
export interface BenchmarkEntry {
  benchmarkId: string;
  categoryName: string;
  householdType: string;
  fortnightlyAmount: number;
  rangeLow: number;
  rangeHigh: number;
  source: string;
  effectiveFrom: string;
  effectiveTo?: string;
  createdBy: string;
  lastUpdated: Timestamp;
  isActive: boolean;
  previousVersionId?: string;
}

export interface HouseholdMultiplier {
  multiplierId: string;
  householdType: string;
  multiplier: number;
  effectiveFrom: string;
  effectiveTo?: string;
  createdBy: string;
  updatedAt: Timestamp;
}

// ---------------------------------------------------------------------------
// Affordability Assessment Draft (persisted step-by-step)
// ---------------------------------------------------------------------------
export interface AffordabilityDraftData {
  /**
   * Which step order the draft was saved under. Drafts without it (or with an
   * older value) pre-date the current wizard layout and resume from the start.
   */
  layoutVersion?: number;
  currentStep: number;
  checklist: {
    centrixReportObtained: boolean;
    centrixReportNumber: string;
    firstTransactionVerified: boolean;
    firstTransactionDate: string;
    payslipsReceived: boolean;
    creditReportObtained: boolean;
    employmentVerified: boolean;
    employmentVerificationMethod: string;
    visaConfirmed: boolean;
    visaExpiryDate: string;
    passportConfirmed?: boolean;
    passportExpiryDate?: string;
  };
  incomeRows: Array<{
    category: string;
    declaredAmount?: number;
    centrixAmount: number;
    verifiedAmount: number;
    adjustment: number;
    adjustmentReason: string;
    finalAmount: number;
  }>;
  expenseRows: Array<{
    category: string;
    declaredAmount?: number;
    centrixAmount: number;
    benchmarkAmount: number;
    adjustment: number;
    adjustmentReason: string;
    finalAmount: number;
  }>;
  recommendation: 'proceed' | 'decline';
  recommendationRationale?: string;
  assessedAmount?: number;
  savedAt: string;
}

// ---------------------------------------------------------------------------
// Main LoanApplication type
// ---------------------------------------------------------------------------
export interface LoanApplication {
  applicationId: string;
  referenceNumber: string;           // e.g. TPN202600001 (see src/lib/loan/reference.ts; legacy TP-2026-00001)
  applicantId: string;
  assignedLenderId?: string;
  /** Friendly customer ID (e.g. TERE001) when the application was raised for an offline customer. */
  offlineCustomerId?: string;
  status: ApplicationStatus;
  submittedAt?: Timestamp;

  // Loan product details (TerePay fixed-product)
  loanDetails: {
    requestedAmount: number;
    currency: string;
    loanPurpose: LoanPurposeValue | string;
    purposeDescription: string;
    // Lender's working figure during the affordability assessment.
    // Pre-fills the decision form's approvedAmount.
    assessedAmount?: number;
    // Filled on approval
    approvedAmount?: number;
    applicationFee?: number;
    fortnightlyPayment?: number;
    /** Principal + interest. Excludes `applicationFee`, which is deducted at disbursement. */
    totalRepayment?: number;
    /** Total interest over the term (totalRepayment − approvedAmount). */
    totalInterest?: number;
    /** Annual interest rate the loan was priced at, e.g. 0.49. */
    interestRate?: number;
    /**
     * Pricing model stamp. `'amortised_v1'` = reducing-balance annuity.
     * Absent on loans written under the legacy flat 4.7% product, which keep
     * their original figures and settlement basis.
     */
    rateModel?: 'amortised_v1';
    disbursementDate?: string;
    disbursedAmount?: number;
  };

  // Legacy financial summary (computed from 8-section form)
  financialInformation: {
    monthlyIncome: number;
    incomeSource: string;
    employmentType: string;
    monthlyExpenses: number;
    currentDebts: number;
    existingLoans: number;
    debtToIncomeRatio: number;
    savingsBalance: number;
  };

  documents: ApplicationDocument[];
  documentRequest?: {
    requestedAt: Timestamp;
    requestedBy: string;
    /** Human labels — kept for the email and older clients. Derived from `items` when present. */
    requiredDocuments: string[];
    /** Structured items; each knows the DocumentType(s) that satisfy it. Absent on requests made before this existed. */
    items?: DocumentRequestItem[];
    message?: string;
  };

  internalNotes: InternalNote[];
  /** Lender-logged calls / messages / emails with the applicant (most recent last). */
  communicationLog?: CommunicationLogEntry[];
  decision?: LenderDecision;
  applicantRejection?: {
    rejectedAt: Timestamp;
    reason?: string | null;
  };
  repaymentSchedule?: RepaymentSchedule;

  // Affordability assessment IDs (most recent first)
  affordabilityAssessmentIds: string[];
  affordabilityStatus: 'not_started' | 'in_progress' | 'complete';
  /** Persisted step-by-step draft while the lender is filling the assessment */
  affordabilityDraft?: AffordabilityDraftData;
  /** Latest AI credit assessment queued for this application (full record in `creditAssessments`). */
  creditAssessment?: CreditAssessmentSummary;
  /** True when the applicant is flagged as an existing customer ($20 fee vs $50 for new) */
  isExistingCustomer?: boolean;
  creditCheck?: {
    reportNumber: string;
    reportDate: string;
    requestedBy: string;
    requestedAt: Timestamp;
    result: 'pass' | 'fail' | 'pending';
    summary?: string;
  };

  timeline: {
    createdAt: Timestamp;
    updatedAt: Timestamp;
    submittedAt?: Timestamp;
    claimedAt?: Timestamp;
    assessmentStartedAt?: Timestamp;
    approvedAt?: Timestamp;
    acceptedAt?: Timestamp;
    offerDeclinedAt?: Timestamp;
    disbursedAt?: Timestamp;
    closedAt?: Timestamp;
    declinedAt?: Timestamp;
  };

  /** Qippay SetPay mandate gating disbursement. Created post-accept; mandate must be `active` before lender can disburse. */
  paymentConsent?: PaymentConsent;
  /**
   * Mandate ids of SetPay consents this application replaced with a newer one.
   * Queried (array-contains) by the webhook receiver so an event for a
   * replaced consent can be traced back to the loan.
   */
  supersededMandateIds?: string[];

  /**
   * Tracks the status of each fortnightly instalment scheduled via POST /v1/setpay.
   * Initialised from paymentConsent.scheduleSummary.installments when the lender
   * first schedules a payment. Updated by the webhook receiver or the manual poll route.
   */
  scheduledPayments?: ScheduledPayment[];

  /**
   * Voluntary early-repayment payoff via Qippay PayBy (one-off Hosted payment).
   * Present once the borrower starts an advance payoff on a live loan.
   */
  earlyRepayment?: EarlyRepayment;


  /**
   * Fee-policy version stamped at disbursement. Present only on loans disbursed
   * under the arrears-fee policy (future loans); the arrears engine assesses
   * fees + post-default interest only when this is set.
   */
  feePolicyVersion?: string;
  /** Append-only ledger of default fees assessed by the arrears engine. */
  feeAssessments?: FeeAssessment[];
  /** Running post-default interest accrual state, recomputed daily. */
  arrears?: ArrearsState;
  /** Ledger of dunning reminders already sent (used to dedupe the sequence). */
  reminders?: SentReminder[];
  /** Arrears charges a lender reverted, newest last. */
  arrearsReversals?: ArrearsReversal[];

  // TerePay 8-section form data
  personalInfo?: TerePayPersonalInfo;
  employment?: TerePayEmployment;
  livingExpenses?: TerePayLivingExpenses;
  existingDebts?: TerePayExistingDebts;
  loanRequest?: TerePayLoanRequest;
  bankDetails?: TerePayBankDetails;
  references?: TerePayReferences;
  declarations?: TerePayDeclarations;
}

// Legacy type alias for backward compat
export interface LegacyLoanApplication extends Omit<LoanApplication, 'status'> {
  status: AnyApplicationStatus;
}

// ---------------------------------------------------------------------------
// TerePay sub-types (mirrors terepayApplicationSchema)
// ---------------------------------------------------------------------------

export interface TerePayPersonalInfo {
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  email: string;
  phone: string;
  address: string;
  city: string;
  postCode: string;
  timeAtAddress: string;
  housingStatus: 'rent' | 'own' | 'flatmates' | 'other';
  visaStatus: 'work_visa' | 'resident_visa' | 'student_visa' | 'citizen' | 'other';
  visaExpiryDate?: string;
  householdType: 'single' | 'single_children' | 'couple' | 'couple_children';
  numberOfChildren: number;
  numberOfDependents: number;
}

export interface TerePayEmployment {
  employerName: string;
  employerAddress: string;
  occupation: string;
  hoursPerWeek: number;
  employmentStatus: 'permanent' | 'fixed_term' | 'casual' | 'part_time';
  timeAtEmployer: string;
  previousEmployer?: string;
  previousEmployerPeriod?: string;
  /** Repeat borrowers: whether they changed jobs since their last application (false = details carried over). */
  changedSinceLastApplication?: boolean;
  income: {
    salaryBeforeTax: number;
    salaryAfterTax: number;
    winz: number;
    otherIncome: number;
    otherIncomeDescription?: string;
  };
}

export interface TerePayLivingExpenses {
  nonDiscretionary: {
    food: number; utilities: number; personalExpenses: number; transport: number;
    medical: number; childcare: number; accommodation: number; healthInsurance: number;
    carInsurance: number; rates: number; education: number; childSupport: number;
    remittances: number;
  };
  discretionary: {
    restaurants: number; entertainment: number; travel: number; subscriptions: number;
    homeImprovement: number; cashWithdrawals: number; other: number;
  };
  subscriptionDetails: {
    gym: { amount: number; frequency: string };
    netflix: { amount: number; frequency: string };
    spotify: { amount: number; frequency: string };
    sports: { amount: number; frequency: string };
    others: { amount: number; frequency: string };
  };
  bnpl: { afterpay: number; klarna: number; zip: number };
}

export interface TerePayExistingDebts {
  mortgage: { totalOwed: number; fortnightlyPayment: number };
  personalLoans: { totalOwed: number; fortnightlyPayment: number };
  carLoans: { totalOwed: number; fortnightlyPayment: number };
  creditCard: { totalOwed: number; fortnightlyPayment: number };
  bankOverdrafts: { totalOwed: number; fortnightlyPayment: number };
  otherLoans: Array<{ description?: string; totalOwed: number; fortnightlyPayment: number }>;
  debtPurposeDescription?: string;
}

export interface TerePayLoanRequest {
  requestedAmount: number;
  purpose: LoanPurposeValue | string;
  purposeDescription: string;
  primaryIncomeSource: string;
  isPEP: boolean;
  pepDetails?: string;
  remittance: {
    frequency: 'weekly' | 'fortnightly' | 'monthly' | 'occasionally' | 'never';
    averageAmount: number;
    purposes: string[];
  };
}

export interface TerePayBankDetails {
  bankName: string;
  accountHolderName: string;
  accountNumber: string; // store encrypted in production
  paymentMethod?: 'direct_debit' | 'bank_transfer';
  /** Repeat borrowers: whether their bank account changed since their last application (false = carried over). */
  changedSinceLastApplication?: boolean;
}

export interface TerePayReferences {
  reference1?: { name?: string; email?: string; phone?: string };
  reference2?: { name?: string; email?: string; phone?: string };
}

export interface TerePayDeclarations {
  infoAccurate: boolean;
  understandsVerification: boolean;
  authorisesContacts: boolean;
  understandsTerms: boolean;
  canAffordRepayments: boolean;
  receivedDisclosure: boolean;
  understandsConsequences: boolean;
  privacyPolicy: boolean;
  creditReporting: boolean;
  submittedAt: string; // ISO timestamp
}
