'use client';

import { useState } from 'react';
import { fmt } from '../types';
import type { CreditAssessmentRecommendation } from '@/types/credit-assessment';

type Decision = 'proceed' | 'decline';

interface Props {
  requestedAmount: number;
  assessedAmount: number;
  onAssessedAmountChange: (n: number) => void;
  totalIncome: number;
  totalExpenses: number;
  netDisposable: number;
  loanPayment: number;
  /** Annual interest rate the payment is priced at, e.g. 0.49. */
  annualRate: number;
  instalments: number;
  totalRepayable: number;
  surplus: number;
  hardDeclines: string[];
  recommendation: Decision;
  onRecommendationChange: (r: Decision) => void;
  /** The assessor's written reasons for the recommendation — recorded with the assessment. */
  rationale: string;
  onRationaleChange: (v: string) => void;
  validationErrors?: string[];
  /** Approve path — advances to Compliance & Documents. */
  onNext: () => void;
  onBack: () => void;
  /** Decline path — records the assessment as declined and leaves the wizard. */
  onRecordDecline: () => Promise<void>;
  submitting: boolean;
  submitError: string | null;
  /** Latest completed AI assessment, if any (advisory). */
  aiRecommendation?: CreditAssessmentRecommendation | null;
  aiConfidence?: number | null;
  /** AI credit assessment panel (rendered between the calculation and the decision). */
  aiPanel?: React.ReactNode;
}

/**
 * Affordability result + the lender's decision gate. Approving continues to
 * Compliance & Documents, where the evidence is confirmed and the assessment
 * submitted. Declining records the assessment right here — the checklist is
 * not required for a decline.
 */
export default function StepResultsDecision({
  requestedAmount,
  assessedAmount,
  onAssessedAmountChange,
  totalIncome,
  totalExpenses,
  netDisposable,
  loanPayment,
  annualRate,
  instalments,
  totalRepayable,
  surplus,
  hardDeclines,
  recommendation,
  onRecommendationChange,
  rationale,
  onRationaleChange,
  validationErrors,
  onNext,
  onBack,
  onRecordDecline,
  submitting,
  submitError,
  aiRecommendation,
  aiConfidence,
  aiPanel,
}: Props) {
  const [confirmingDecline, setConfirmingDecline] = useState(false);

  const forced = hardDeclines.length > 0;
  const effective: Decision = forced ? 'decline' : recommendation;
  const isDecline = effective === 'decline';
  const rationalePrompt = isDecline
    ? 'Why is this application being declined? Reference the figures above (surplus, income verification, hard-decline triggers, credit history).'
    : 'Why is this loan affordable for the applicant? Reference the figures above (verified income, expenses, surplus) and anything you weighed up.';
  const isAdjusted = assessedAmount !== requestedAmount;
  const outOfRange = assessedAmount < 200 || assessedAmount > 2000;

  // Advisory only: the AI's Approve/Deny mapped onto the lender's choice.
  const aiLeans: Decision | null =
    aiRecommendation === 'Approve' ? 'proceed' : aiRecommendation === 'Deny' ? 'decline' : null;
  const differsFromAi = aiLeans !== null && aiLeans !== effective;

  const surplusRating =
    surplus > 100
      ? 'LIKELY AFFORDABLE'
      : surplus >= 50
        ? 'MARGINAL'
        : surplus > 0
          ? 'HIGH RISK'
          : 'NOT AFFORDABLE';

  const surplusStyle =
    surplus > 100
      ? { pill: 'bg-[var(--success-50)] text-[var(--success-700)] border-[var(--success-700)]/20', dot: 'bg-[var(--success-500)]' }
      : surplus >= 50
        ? { pill: 'bg-[var(--warning-50)] text-[var(--warning-700)] border-[var(--warning-700)]/20', dot: 'bg-[var(--warning-500)]' }
        : { pill: 'bg-[var(--danger-50)] text-[var(--danger-700)] border-[var(--danger-700)]/20', dot: 'bg-[var(--danger-500)]' };

  const choose = (d: Decision) => {
    setConfirmingDecline(false);
    onRecommendationChange(d);
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-xl font-bold text-[var(--text-strong)]">Results &amp; Decision</h2>
        <p className="mt-1 text-sm text-[var(--text-muted)]">
          Affordability calculation summary based on verified income and expenses. Approving continues to
          Compliance &amp; Documents; declining records the assessment now.
        </p>
      </div>

      {/* Hard decline banner */}
      {forced && (
        <div className="rounded-[var(--radius-lg)] border-2 border-[var(--danger-700)]/40 bg-[var(--danger-50)] p-4">
          <p className="mb-2 font-semibold text-[var(--danger-700)]">Hard Decline Triggered</p>
          <ul className="list-inside list-disc space-y-1 text-sm text-[var(--danger-700)]">
            {hardDeclines.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-[var(--danger-700)]">
            These conditions cannot be overridden. The assessment will be recorded as declined.
          </p>
        </div>
      )}

      {/* Loan amount under assessment */}
      <div className="rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-white p-6 shadow-[var(--shadow-xs)]">
        <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-[var(--text-muted)]">
          Loan Amount Under Assessment
        </h3>
        <p className="mb-3 text-xs text-[var(--text-muted)]">
          Adjust the loan amount used in the affordability calculation. The applicant requested{' '}
          <span className="font-semibold text-[var(--text-body)]">{fmt(requestedAmount)}</span>.
        </p>
        <div className="flex items-center gap-3">
          <span className="text-sm text-[var(--text-muted)]">$</span>
          <input
            type="number"
            min={200}
            max={2000}
            step={1}
            value={Number.isFinite(assessedAmount) ? assessedAmount : ''}
            onChange={(e) => onAssessedAmountChange(Number(e.target.value))}
            className="w-40 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-white px-3 py-2 text-sm text-[var(--text-body)] focus:border-[var(--orange-400)] focus:outline-none focus:ring-2 focus:ring-[var(--orange-400)]"
          />
          {isAdjusted && !outOfRange && (
            <span className="rounded-full border border-[var(--warning-700)]/20 bg-[var(--warning-50)] px-2.5 py-1 text-xs font-medium text-[var(--warning-700)]">
              Adjusted from requested amount
            </span>
          )}
        </div>
        {outOfRange && (
          <p className="mt-2 text-xs text-[var(--danger-700)]">Amount must be between $200 and $2,000.</p>
        )}
      </div>

      {/* Affordability summary */}
      <div className="rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-white p-6 shadow-[var(--shadow-xs)]">
        <h3 className="mb-4 text-sm font-semibold uppercase tracking-wide text-[var(--text-muted)]">
          Affordability Calculation
        </h3>

        <div className="space-y-2.5">
          <SummaryRow label="Total Verified Income" value={fmt(totalIncome)} color="text-[var(--success-700)]" />
          <SummaryRow label="Total Verified Expenses" value={fmt(totalExpenses)} color="text-[var(--danger-700)]" />
          <div className="border-t border-[var(--border-subtle)] pt-2.5">
            <SummaryRow
              label="Net Disposable Income"
              value={fmt(netDisposable)}
              color={netDisposable >= 0 ? 'text-[var(--text-strong)]' : 'text-[var(--danger-700)]'}
              bold
            />
          </div>
          <SummaryRow
            label={`Loan Fortnightly Payment (${fmt(assessedAmount)} at ${(annualRate * 100).toFixed(0)}% p.a. over ${instalments} fortnightly instalments)`}
            value={fmt(loanPayment)}
            color="text-[var(--text-muted)]"
          />
          <p className="pl-1 text-xs text-[var(--text-muted)]">
            Same reducing-balance pricing shown to the applicant. Total repayable {fmt(totalRepayable)} (excludes establishment fee).
          </p>
          <div className="border-t border-[var(--border-default)] pt-3">
            <div className={['flex items-center justify-between rounded-[var(--radius-lg)] border px-4 py-3.5', surplusStyle.pill].join(' ')}>
              <div className="flex items-center gap-2.5">
                <span className={['h-2.5 w-2.5 shrink-0 rounded-full', surplusStyle.dot].join(' ')} />
                <span className="text-sm font-bold">Final Available Surplus</span>
              </div>
              <div className="text-right">
                <div className="font-mono text-lg font-bold tabular-nums">{fmt(surplus)}</div>
                <div className="mt-0.5 text-xs font-semibold">{surplusRating}</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* AI credit assessment (advisory) */}
      {aiPanel}

      {/* Decision */}
      <div className="rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-white p-6 shadow-[var(--shadow-xs)]">
        <h3 className="mb-1 text-sm font-semibold uppercase tracking-wide text-[var(--text-muted)]">Your Decision</h3>
        <p className="mb-4 text-xs text-[var(--text-muted)]">
          This is the affordability recommendation. The final approve or decline is made on the application page
          once the assessment is recorded.
        </p>

        {forced ? (
          <div className="flex items-center gap-2 rounded-[var(--radius-md)] border border-[var(--danger-700)]/25 bg-[var(--danger-50)] px-4 py-3 text-sm font-medium text-[var(--danger-700)]">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--danger-500)]" />
            Hard decline conditions are met — the decision is <span className="font-bold">Decline</span>.
          </div>
        ) : (
          <div role="radiogroup" aria-label="Decision" className="grid gap-3 sm:grid-cols-2">
            <DecisionOption
              title="Approve"
              description="Continue to Compliance & Documents to confirm the evidence and sign off. The loan is not approved until the final decision."
              selected={effective === 'proceed'}
              onSelect={() => choose('proceed')}
              disabled={submitting}
            />
            <DecisionOption
              title="Decline"
              description="Record the decline now and return to the application. The compliance checklist is not required."
              selected={effective === 'decline'}
              onSelect={() => choose('decline')}
              disabled={submitting}
            />
          </div>
        )}

        {aiRecommendation && (
          <p className="mt-3 text-xs text-[var(--text-muted)]">
            AI recommendation: <span className="font-semibold text-[var(--text-body)]">{aiRecommendation}</span>
            {typeof aiConfidence === 'number' ? ` · ${aiConfidence}% confidence` : ''}
            {' · advisory only'}
          </p>
        )}

        {/* Rationale — why approve / why decline */}
        <div className="mt-5">
          <label htmlFor="recommendation-rationale" className="mb-1.5 block text-sm font-semibold text-[var(--text-strong)]">
            Rationale for this decision <span className="text-[var(--danger-700)]">*</span>
          </label>
          <p className="mb-2 text-xs text-[var(--text-muted)]">{rationalePrompt}</p>
          <textarea
            id="recommendation-rationale"
            rows={5}
            value={rationale}
            onChange={(e) => onRationaleChange(e.target.value)}
            maxLength={2000}
            disabled={submitting}
            placeholder={
              isDecline
                ? 'e.g. Verified income is $1,480/fn against $1,520/fn of expenses; surplus is negative after the TerePay instalment and the Centrix report shows two recent defaults.'
                : 'e.g. Verified salary of $2,100/fn confirmed against payslips and Centrix; expenses sit at benchmark; $320/fn surplus after the TerePay instalment comfortably covers the loan.'
            }
            className="w-full resize-y rounded-[var(--radius-md)] border border-[var(--border-default)] bg-white px-3 py-2 text-sm text-[var(--text-body)] placeholder:text-[var(--text-muted)]/60 focus:border-[var(--orange-400)] focus:outline-none focus:ring-2 focus:ring-[var(--orange-400)] disabled:opacity-60"
          />
          <div className="mt-1 flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Recorded with the assessment and printed on the affordability report.</span>
            <span className="tabular-nums">{rationale.trim().length}/2000</span>
          </div>
          {differsFromAi && !forced && (
            <p className="mt-2 rounded-[var(--radius-md)] bg-[var(--surface-sunken)] px-3 py-2 text-xs text-[var(--text-body)]">
              Differs from the AI recommendation ({aiRecommendation}). Say why in your rationale.
            </p>
          )}
        </div>
      </div>

      {validationErrors && validationErrors.length > 0 && (
        <div className="rounded-[var(--radius-lg)] border-2 border-[var(--danger-700)]/30 bg-[var(--danger-50)] p-4">
          <p className="mb-1 font-semibold text-[var(--danger-700)]">Before you continue</p>
          <ul className="list-inside list-disc space-y-1 text-sm text-[var(--danger-700)]">
            {validationErrors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}

      {submitError && (
        <div className="rounded-[var(--radius-lg)] border-2 border-[var(--danger-700)]/30 bg-[var(--danger-50)] p-4">
          <p className="mb-1 font-semibold text-[var(--danger-700)]">Could not record the decline</p>
          <p className="text-sm text-[var(--danger-700)]">{submitError}</p>
        </div>
      )}

      {/* Decline confirmation — inline, no modal */}
      {isDecline && confirmingDecline && (
        <div className="rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-white p-4 shadow-[var(--shadow-xs)]">
          <p className="text-sm font-semibold text-[var(--text-strong)]">Record this assessment as declined?</p>
          <p className="mt-1 text-sm text-[var(--text-muted)]">
            You will return to the application, where the final decision is made and the applicant is notified.
            Your rationale is saved with the assessment.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => void onRecordDecline()}
              disabled={submitting}
              className="rounded-[10px] bg-[var(--danger-700)] px-5 py-2.5 text-sm font-semibold text-white transition-[filter] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? 'Recording…' : 'Confirm decline'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmingDecline(false)}
              disabled={submitting}
              className={backBtnCls}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Navigation */}
      <div className="flex items-center justify-between pt-2">
        <button type="button" onClick={onBack} className={backBtnCls} disabled={submitting}>
          ← Back
        </button>
        {isDecline ? (
          !confirmingDecline && (
            <button
              type="button"
              onClick={() => setConfirmingDecline(true)}
              disabled={outOfRange || submitting}
              className="rounded-[10px] bg-[var(--danger-700)] px-6 py-2.5 text-sm font-semibold text-white transition-[filter] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Record decline and exit
            </button>
          )
        ) : (
          <button
            type="button"
            onClick={onNext}
            disabled={outOfRange || submitting}
            title={outOfRange ? 'Amount must be between $200 and $2,000' : undefined}
            className={nextBtnCls}
          >
            Continue to Compliance &amp; Documents →
          </button>
        )}
      </div>
    </div>
  );
}

function SummaryRow({
  label,
  value,
  color,
  bold = false,
}: {
  label: string;
  value: string;
  color: string;
  bold?: boolean;
}) {
  return (
    <div className="flex items-center justify-between py-1">
      <span className={['text-sm text-[var(--text-muted)]', bold ? 'font-semibold' : ''].join(' ')}>{label}</span>
      <span className={['font-mono text-sm tabular-nums', color, bold ? 'font-bold' : 'font-semibold'].join(' ')}>
        {value}
      </span>
    </div>
  );
}

/**
 * One selectable decision. Hierarchy comes from the ink border and the radio
 * dot, not from colour — red is kept for the hard-decline banner and the
 * final destructive button.
 */
function DecisionOption({
  title,
  description,
  selected,
  onSelect,
  disabled,
}: {
  title: string;
  description: string;
  selected: boolean;
  onSelect: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      disabled={disabled}
      className={[
        'flex items-start gap-3 rounded-[var(--radius-lg)] border bg-white p-4 text-left transition-colors disabled:opacity-60',
        selected
          ? 'border-2 border-[var(--ink-800)]'
          : 'border-[var(--border-default)] hover:border-[var(--slate-400)] hover:bg-[var(--surface-sunken)]',
      ].join(' ')}
    >
      <span
        aria-hidden="true"
        className={[
          'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2',
          selected ? 'border-[var(--ink-800)]' : 'border-[var(--slate-400)]',
        ].join(' ')}
      >
        {selected && <span className="h-2 w-2 rounded-full bg-[var(--ink-800)]" />}
      </span>
      <span>
        <span className={['block text-sm font-semibold', selected ? 'text-[var(--text-strong)]' : 'text-[var(--text-body)]'].join(' ')}>
          {title}
        </span>
        <span className="mt-0.5 block text-xs leading-relaxed text-[var(--text-muted)]">{description}</span>
      </span>
    </button>
  );
}

const nextBtnCls =
  'rounded-[10px] bg-[var(--ink-800)] px-6 py-2.5 text-sm font-semibold text-white transition-[filter] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50';
const backBtnCls =
  'rounded-[10px] border border-[var(--border-default)] px-6 py-2.5 text-sm font-semibold text-[var(--text-body)] transition-colors hover:bg-[var(--surface-sunken)] disabled:opacity-50';
