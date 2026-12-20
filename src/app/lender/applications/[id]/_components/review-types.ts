import type {
  CommunicationChannel,
  CommunicationDirection,
  CommunicationSource,
  DocumentStatus,
  ScheduledPayment,
} from '@/types/application';
import type { PillTone } from '@/components/lender/ConsolePill';
import type { ArrearsChargesSummary } from '@/lib/loan/arrears-charges';
import type { EarlySettlement } from '@/lib/loan/active-loan';
import type { LoanLedger } from '@/types/application';

export type ReportItem = { id: string; fileName: string; uploadedAt: string; uploadedBy: string };

/** Client-safe view of the lender-entered Centrix credit summary. */
export type CreditSummaryView = {
  /** YYYY-MM-DD, for pre-filling the edit form. */
  reportDate: string;
  reportDateLabel: string;
  score: number;
  defaults: number;
  enquiries: number;
  utilisation?: number;
  updatedBy: string;
  updatedAt: string;
};

/** A document the lender can accept / reject. Used for both application uploads and onboarding KYC evidence. */
export type ReviewableDocument = {
  id: string;
  title: string;
  subtitle: string;
  uploadedAt: string;
  status: DocumentStatus;
  viewUrl: string;
  /** PATCH endpoint that accepts `{ action: 'accept' | 'reject', rejectionReason? }`. */
  reviewUrl: string;
  rejectionReason?: string;
  reviewedAt?: string;
  kind: 'identity' | 'income' | 'other';
  /** Label of the request item this upload was made against, if any. */
  requestedAs?: string;
};

/** A piece of evidence from a previous application / the customer profile that may not need re-collecting. */
export type ReuseItem = {
  key: string;
  label: string;
  fileName: string;
  fromLabel: string;
  date: string;
  ageLabel: string;
  /** null = no expiry policy (e.g. identity verification); true/false = inside / outside the reuse window. */
  reusable: boolean | null;
  windowMonths?: number;
  expiresLabel?: string;
  viewUrl: string;
};

export type PreviousApplication = {
  id: string;
  reference: string;
  statusLabel: string;
  statusTone: PillTone;
  amount: string;
  date: string;
  href: string;
};

/** Client-safe view of `evaluateEvidenceGate()`. */
export type EvidenceGateView = {
  ok: boolean;
  pendingCount: number;
  reasons: string[];
  /** Previous-loan evidence that satisfies this application (returning customer inside the 6-month window). */
  reused: { label: string; fileName: string; fromReference: string; loanDate: string; viewUrl: string }[];
  previousLoanLabel?: string;
  repeatWithinWindow: boolean;
};

export type ApplicantHistory = {
  previousCount: number;
  previous: PreviousApplication[];
  lastLoanLabel?: string;
  reuse: ReuseItem[];
};

/** A personal reference supplied by the applicant (step 7 of the apply flow). */
export type ReferenceContact = {
  /** "Reference 1" / "Reference 2". */
  label: string;
  name: string;
  email?: string;
  phone?: string;
};

export type CommunicationItem = {
  id: string;
  channel: CommunicationChannel;
  direction: CommunicationDirection;
  source: CommunicationSource;
  summary: string;
  outcome?: string;
  occurredAt: string;
  loggedBy: string;
};

export type ReviewData = {
  applicationId: string;
  status: string;
  statusLabel: string;
  statusTone: PillTone;
  isAssigned: boolean;
  isExistingCustomer: boolean;
  /** Lender may accept / reject documents (assigned, no final decision yet). */
  canReviewDocs: boolean;
  /** Lender may send a "request more documents" ask (assigned + status allows). */
  canRequestDocs: boolean;
  header: {
    reference: string;
    name: string;
    initials: string;
    email: string;
    phone: string;
    requested: string;
    purpose: string;
    submittedLabel: string;
  };
  snapshot: {
    /** Friendly TerePay customer ID (`TERE001`), or a "not yet assigned" label. */
    customerId: string;
    name: string;
    email: string;
    phone: string;
    dob: string;
    address: string;
    visa: string;
    employer: string;
    monthlyIncome: string;
    monthlyExpenses: string;
    monthlySurplus: string;
    surplusTone: 'pos' | 'neg' | 'none';
  };
  documents: ReviewableDocument[];
  docsVerified: number;
  docsPending: number;
  docsTotal: number;
  documentRequest?: {
    requestedAt: string;
    requiredDocuments: string[];
    /** Per-item fulfilment (empty for requests made before structured items existed). */
    items: {
      key: string;
      label: string;
      fulfilled: boolean;
      needsReupload: boolean;
      files: { id: string; fileName: string; status: DocumentStatus }[];
    }[];
    /** Catalogue keys still unfulfilled — used to pre-tick a re-request. */
    missingKeys: string[];
    message?: string;
    outstanding: boolean;
  };
  affordability: {
    statusLabel: string;
    complete: boolean;
    assessmentCount: number;
    /** Assigned lender, assessable status AND the evidence gate is open. */
    canAssess: boolean;
    pdfUrl: string;
    assessUrl: string;
    /** Evidence gate — documents must be reviewed before the credit assessment can start. */
    gate: EvidenceGateView;
    /** Most recent recorded assessment (all figures pre-formatted); undefined until one is submitted. */
    latest?: {
      version: number;
      recommendation: 'proceed' | 'decline';
      recommendationLabel: string;
      /** Written reasons for the recommendation; null on assessments recorded before the field existed. */
      rationale: string | null;
      surplus: string;
      surplusRatingLabel: string;
      hardDeclineTriggers: string[];
      assessedBy: string;
      assessedAt: string;
    };
  };
  estimatedFee: string;
  feeIsEstimated: boolean;
  employment: { label: string; value: string }[];
  expenses: { label: string; value: string }[];
  debts: { label: string; owed: string; fortnightly: string }[];
  notes: { id: string; author: string; date: string; text: string }[];
  timeline: { label: string; date: string }[];
  decision?: {
    approved: boolean;
    approvedAmount?: string;
    decidedAt: string;
    rationale: string;
    declineReasons?: string[];
  };
  applicantRejection?: { rejectedAt: string; reason: string };
  /**
   * Indicative fortnightly repayment breakdown, shown after approval and
   * before disbursement. Present only in manual repayment mode (Qippay flag
   * off) — with Qippay on the SetPay mandate fixes the schedule at
   * disbursement, so there is nothing for the lender to preview here.
   */
  repaymentPlan?: RepaymentPlanView;
  payments: {
    show: boolean;
    /**
     * `qippay` — instalments are lodged/collected by Qippay (SetPay panel).
     * `manual` — Qippay is not collecting this loan (flag off, or the loan was
     * written without a SetPay mandate); the lender records repayments by hand.
     */
    mode: 'qippay' | 'manual';
    /** Assigned lender may cancel the SetPay authority and collect by hand. */
    canSwitchToManual: boolean;
    /** Present when the lender cancelled the SetPay authority on this loan. */
    manualSwitch: { on: string; byName?: string; reason: string } | null;
    /** Whether the sweep assesses arrears on its own; off → lender runs it by hand. */
    arrearsAutoEnabled: boolean;
    /** Assigned lender on a live (disbursed/active) loan may run the arrears engine. */
    canAssessArrears: boolean;
    scheduled: ScheduledPayment[];
    /** Late fees, default fee and accrued interest charged by the arrears engine. */
    charges: ArrearsChargesSummary;
    /** Outstanding loan balance before arrears charges (NZD). */
    remainingBalance: number;
    /** Cash actually received — an early payoff counts at the amount paid. */
    totalPaid: number;
    /** Present once the borrower settled the loan early via PayBy. */
    settlement: EarlySettlement | null;
    /** Itemised cost of the loan (principal, interest, fees, credits). */
    ledger: LoanLedger;
  };
  disburse?: {
    approvedAmount: number;
    applicationFee: number;
    bankDetails?: {
      bankName: string;
      accountHolderName: string;
      accountNumber: string;
      paymentMethod?: 'direct_debit' | 'bank_transfer';
    };
    consentStatus?: string;
    consentActivatedAt?: string;
    /** Raw status string last returned by Qippay for the mandate. */
    consentProviderStatus?: string;
    consentLastCheckedAt?: string;
    /** Set when the render-time check against Qippay failed. */
    consentReconcileError?: string;
  };
  decisionInput: { requestedAmount: number; assessedAmount?: number };
  kyc: {
    borrowerStatusLabel: string;
    borrowerStatusTone: PillTone;
    borrowerDocuments: ReviewableDocument[];
    reports: ReportItem[];
  };
  credit: {
    reports: ReportItem[];
    affordabilityReports: ReportItem[];
    /** Lender-entered figures from the Centrix report; undefined until entered. */
    summary?: CreditSummaryView;
    /** Debt-to-income from the application's own figures, when available. */
    dti?: string;
  };
  history: ApplicantHistory;
  communications: CommunicationItem[];
  /**
   * Applicant-supplied references. `waived` is true when the section was not
   * collected because the applicant is a repeat customer.
   */
  references: { contacts: ReferenceContact[]; waived: boolean };
};

export type TabKey = 'overview' | 'documents' | 'affordability' | 'kyc' | 'credit' | 'communication';

/** One instalment of the pre-disbursement repayment breakdown (all figures pre-formatted). */
export type RepaymentPlanRow = {
  installmentNumber: number;
  dueDate: string;
  amount: string;
  interest: string;
  principal: string;
  closingBalance: string;
};

export type RepaymentPlanView = {
  rows: RepaymentPlanRow[];
  principal: string;
  fortnightlyPayment: string;
  totalInterest: string;
  totalRepayable: string;
  /** e.g. "49.00%" */
  annualRate: string;
  /** Date the indicative dates are anchored on (dd/mm/yyyy). */
  anchoredOn: string;
  instalments: number;
};
