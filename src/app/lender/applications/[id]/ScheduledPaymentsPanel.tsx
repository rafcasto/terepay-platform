'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import type { ScheduledPayment } from '@/types/application';
import { reportClientError } from '@/lib/errors/report-client-error';
import ConsoleIcon from '@/components/lender/ConsoleIcon';
import ConsolePill, { type PillTone } from '@/components/lender/ConsolePill';
import { fmtDateTime, fmtYmd } from '@/lib/loan/format';

type Props = {
  applicationId: string;
  scheduledPayments: ScheduledPayment[];
  /** Instalments cleared by an early payoff — shown as settled, not collected at face value. */
  settledEarlyInstalments?: number[];
  /** Assigned lender — may record a missed instalment paid outside Qippay. */
  canRecord?: boolean;
  /**
   * Assigned lender on a live loan whose bank authority is active or was
   * cancelled/revoked — may stop Qippay and collect the rest by hand.
   */
  canSwitchToManual?: boolean;
};

type RecordForm = { installmentNumber: number; paidOn: string; reference: string };

/**
 * Qippay did not collect this instalment: past due (NZ date) and still not
 * paid. Mirrors `isMissedQippayInstalment()` on the server.
 */
function isMissed(p: ScheduledPayment, today: string): boolean {
  if (p.status === 'success' || p.status === 'cancelled') return false;
  return p.dueAt ? Date.parse(p.dueAt) < Date.now() : p.dueDate < today;
}

const fmtNzd = (cents: number) =>
  new Intl.NumberFormat('en-NZ', { style: 'currency', currency: 'NZD' }).format(
    cents / 100,
  );

/** Today's NZ calendar date (YYYY-MM-DD) — matches the server scheduling rule. */
function nzToday(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
}

function daysUntil(due: string, today: string): number {
  const a = new Date(`${due}T00:00:00Z`).getTime();
  const b = new Date(`${today}T00:00:00Z`).getTime();
  return Math.round((a - b) / 86_400_000);
}

type RowView = { label: string; tone: PillTone; note?: string; suffix?: string };

/** Test-cadence instalments carry an exact time — show it in NZ local time. */
function fmtDueAt(iso: string): string {
  return fmtDateTime(iso);
}

/** Shown on an instalment lodged at the consent limit with cents waived. */
function writeOffNote(p: ScheduledPayment): string | undefined {
  if (!p.writtenOffCents || p.originalAmountCents === undefined) return undefined;
  return `${fmtNzd(p.writtenOffCents)} rounding waived — schedule said ${fmtNzd(p.originalAmountCents)}, above the bank authority limit`;
}

/** What Qippay last reported for this instalment, in plain words. */
function qippayNote(p: ScheduledPayment): string | undefined {
  const q = p.qippayInstalment;
  if (!q) return undefined;
  const attempts = `${q.attemptCount} ${q.attemptCount === 1 ? 'attempt' : 'attempts'}`;
  const last = q.lastAttemptStatus
    ? ` · last attempt ${q.lastAttemptStatus}${q.lastAttemptAt ? ` ${fmtDateTime(q.lastAttemptAt)}` : ''}`
    : '';
  const base = `Qippay: ${q.status} · ${attempts}${last}.`;
  return q.stalled
    ? `${base} The retry has stalled at Qippay and will not complete on its own — contact Qippay, or stop bank collection below.`
    : base;
}

/**
 * Turn the raw instalment state into something an operator can read at a glance.
 * The key distinction is *why* an instalment has no Qippay ID yet:
 *   - `Awaiting window`  → its SetPay rolling period isn't open yet (expected).
 *   - `Needs attention`  → its window is open but Qippay rejected it (real issue).
 *   - `Missed window`    → its due date passed before it could be lodged.
 */
function describe(p: ScheduledPayment, today: string, settledEarly: boolean): RowView {
  switch (p.status) {
    case 'success': {
      if (settledEarly) {
        return { label: 'Settled early', tone: 'success', note: 'Replaced by the early payoff — not collected at face value' };
      }
      const rec = p.manualRecord;
      if (rec?.outsideQippay) {
        const who = rec.recordedByName ? ` by ${rec.recordedByName}` : '';
        return {
          label: 'Paid',
          tone: 'success',
          note: `Paid outside Qippay · received ${fmtYmd(rec.paidOn)}${who}${rec.reference ? ` · Ref ${rec.reference}` : ''}`,
        };
      }
      return { label: 'Paid', tone: 'success', note: writeOffNote(p) };
    }
    case 'scheduled':
      if (isMissed(p, today)) {
        return {
          label: 'Not collected',
          tone: 'danger',
          note:
            qippayNote(p) ??
            'Due date passed and Qippay has not confirmed a collection. Check with Qippay, or record the payment if the borrower paid TerePay directly.',
        };
      }
      return { label: 'Scheduled', tone: 'info', note: writeOffNote(p) ?? 'Lodged with bank' };
    case 'retrying':
      return {
        label: 'Retrying',
        tone: 'warning',
        suffix: p.retryCount > 0 ? `×${p.retryCount}` : undefined,
        note: qippayNote(p) ?? p.failureReason,
      };
    case 'failed':
      return { label: 'Failed', tone: 'danger', note: qippayNote(p) ?? p.failureReason };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'neutral' };
    case 'pending':
    default: {
      const missed = p.dueAt ? Date.parse(p.dueAt) < Date.now() : p.dueDate < today;
      if (missed) {
        return {
          label: 'Missed window',
          tone: 'danger',
          note: p.failureReason ?? 'Due date passed before it could be scheduled',
        };
      }
      // A test-cadence instalment's window is always open (Daily consent).
      const soon = p.dueAt ? true : daysUntil(p.dueDate, today) <= 16;
      if (p.failureReason && soon) {
        return { label: 'Needs attention', tone: 'danger', note: p.failureReason };
      }
      return {
        label: 'Awaiting window',
        tone: 'neutral',
        note: 'Will be lodged automatically closer to the due date',
      };
    }
  }
}

export default function ScheduledPaymentsPanel({
  applicationId,
  scheduledPayments: initial,
  settledEarlyInstalments = [],
  canRecord = false,
  canSwitchToManual = false,
}: Props) {
  const router = useRouter();
  const [payments, setPayments] = useState<ScheduledPayment[]>(initial);
  const [form, setForm] = useState<RecordForm | null>(null);
  const [isSaving, startSaving] = useTransition();
  const [isChecking, startChecking] = useTransition();
  const [isSwitching, startSwitching] = useTransition();
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switchReason, setSwitchReason] = useState('');
  const [isScheduling, startScheduling] = useTransition();
  const [lastChecked, setLastChecked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const today = nzToday();
  const settledEarly = new Set(settledEarlyInstalments);
  const rows = payments.map((p) => ({
    p,
    view: describe(p, today, settledEarly.has(p.installmentNumber)),
  }));

  const paidCount = payments.filter((p) => p.status === 'success').length;
  const lodgedCount = payments.filter(
    (p) => p.status === 'scheduled' || p.status === 'success' || p.status === 'retrying',
  ).length;
  const awaitingCount = rows.filter((r) => r.view.label === 'Awaiting window').length;
  const attentionCount = rows.filter(
    (r) =>
      r.view.label === 'Needs attention' ||
      r.view.label === 'Missed window' ||
      r.view.label === 'Not collected',
  ).length;
  const showActions = canRecord && payments.some((p) => isMissed(p, today) || p.manualRecord?.outsideQippay);

  const submitRecord = (body: Record<string, unknown>, successMessage: string) => {
    setError(null);
    setNotice(null);
    startSaving(async () => {
      const route = `/api/applications/${applicationId}/payments/record`;
      try {
        const res = await fetch(route, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => null);
        if (data === null) {
          reportClientError({
            area: 'qippay_collection',
            message: 'Non-JSON response recording a missed instalment',
            httpStatus: res.status,
            applicationId,
            route,
          });
          setError('Could not record the payment — please try again');
          return;
        }
        if (!res.ok) {
          setError(data.error?.message ?? 'Could not record the payment');
          return;
        }
        if (data.data?.scheduledPayments) setPayments(data.data.scheduledPayments);
        setForm(null);
        setNotice(
          data.data?.status === 'closed_repaid'
            ? `${successMessage} All instalments received — loan closed as repaid.`
            : successMessage,
        );
        router.refresh();
      } catch {
        reportClientError({
          area: 'qippay_collection',
          message: 'Network error recording a missed instalment',
          applicationId,
          route,
        });
        setError('Network error — could not record the payment');
      }
    });
  };

  const markPaid = () => {
    if (!form) return;
    if (!form.paidOn) {
      setError('Enter the date the payment was received');
      return;
    }
    if (form.paidOn > today) {
      setError('Payment date cannot be in the future');
      return;
    }
    submitRecord(
      {
        installmentNumber: form.installmentNumber,
        action: 'mark_paid',
        paidOn: form.paidOn,
        ...(form.reference.trim() ? { reference: form.reference.trim() } : {}),
      },
      `Instalment ${form.installmentNumber} recorded as paid outside Qippay.`,
    );
  };

  const markUnpaid = (p: ScheduledPayment) => {
    submitRecord(
      { installmentNumber: p.installmentNumber, action: 'mark_unpaid' },
      `Instalment ${p.installmentNumber} recorded payment removed.`,
    );
  };
  const unpaidCount = payments.filter((p) => p.status !== 'success').length;

  const switchToManual = () => {
    const reason = switchReason.trim();
    if (reason.length < 10) {
      setError('Give a reason of at least 10 characters');
      return;
    }
    setError(null);
    setNotice(null);
    startSwitching(async () => {
      const route = `/api/applications/${applicationId}/consent/cancel`;
      try {
        const res = await fetch(route, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason }),
        });
        const data = await res.json().catch(() => null);
        if (data === null) {
          reportClientError({
            area: 'qippay_collection',
            message: 'Non-JSON response cancelling the SetPay authority',
            httpStatus: res.status,
            applicationId,
            route,
          });
          setError(
            'Could not confirm the cancellation. Reload the page to see whether bank collection was stopped before recording any payment.',
          );
          return;
        }
        if (!res.ok) {
          setError(data.error?.message ?? 'Could not stop bank collection');
          return;
        }
        // The page now renders the manual repayments panel for this loan.
        router.refresh();
      } catch {
        reportClientError({
          area: 'qippay_collection',
          message: 'Network error cancelling the SetPay authority',
          applicationId,
          route,
        });
        setError(
          'Network error. Reload the page to see whether bank collection was stopped before recording any payment.',
        );
      }
    });
  };

  const failedCount = payments.filter((p) => p.status === 'failed').length;
  const pendingCount = payments.filter((p) => p.status === 'pending').length;

  const handleCheckStatus = () => {
    setError(null);
    setNotice(null);
    startChecking(async () => {
      try {
        const res = await fetch(`/api/applications/${applicationId}/payment-status`);
        const body = await res.json();
        if (!res.ok) {
          setError(body.error?.message ?? 'Failed to check payment status');
          return;
        }
        if (body.data?.scheduledPayments) setPayments(body.data.scheduledPayments);
        setLastChecked(new Date().toLocaleTimeString('en-NZ'));
      } catch {
        setError('Network error — could not check payment status');
      }
    });
  };

  const handleSchedulePending = () => {
    setError(null);
    setNotice(null);
    startScheduling(async () => {
      try {
        const res = await fetch(`/api/applications/${applicationId}/schedule-payments`, {
          method: 'POST',
        });
        const body = await res.json();
        if (!res.ok) {
          setError(body.error?.message ?? 'Failed to schedule payments');
          return;
        }
        if (body.data?.scheduledPayments) setPayments(body.data.scheduledPayments);
        const lodged = body.data?.scheduledCount ?? 0;
        const stillPending = body.data?.pendingCount ?? 0;
        setNotice(
          `${lodged} lodged with the bank · ${stillPending} still awaiting their window.`,
        );
        setLastChecked(new Date().toLocaleTimeString('en-NZ'));
      } catch {
        setError('Network error — could not schedule payments');
      }
    });
  };

  return (
    <section className="rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-white p-5 shadow-[var(--shadow-xs)]">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 font-display text-[15px] font-bold text-[var(--text-strong)]">
            <span className="flex h-7 w-7 items-center justify-center rounded-[8px] bg-[var(--orange-50)] text-[var(--orange-700)]">
              <ConsoleIcon name="wallet" size={16} />
            </span>
            Scheduled Repayments
          </h2>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {paidCount} of {payments.length} paid · {lodgedCount} lodged with bank
            {awaitingCount > 0 && (
              <span className="ml-2 text-[var(--text-muted)]">· {awaitingCount} awaiting window</span>
            )}
            {attentionCount > 0 && (
              <span className="ml-2 font-semibold text-[var(--danger-700)]">· {attentionCount} need attention</span>
            )}
            {failedCount > 0 && (
              <span className="ml-2 font-semibold text-[var(--danger-700)]">· {failedCount} failed</span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {lastChecked && (
            <span className="text-xs text-[var(--text-muted)]">Checked {lastChecked}</span>
          )}
          {pendingCount > 0 && (
            <button
              onClick={handleSchedulePending}
              disabled={isScheduling}
              className="rounded-[10px] bg-[var(--orange-600)] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[var(--orange-700)] disabled:opacity-50"
            >
              {isScheduling ? (
                <span className="flex items-center gap-1.5">
                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/60 border-t-transparent" />
                  Scheduling…
                </span>
              ) : (
                'Schedule pending'
              )}
            </button>
          )}
          <button
            onClick={handleCheckStatus}
            disabled={isChecking}
            className="rounded-[10px] border border-[var(--border-default)] bg-white px-3 py-1.5 text-xs font-semibold text-[var(--text-body)] transition-colors hover:bg-[var(--surface-sunken)] disabled:opacity-50"
          >
            {isChecking ? (
              <span className="flex items-center gap-1.5">
                <span className="h-3 w-3 animate-spin rounded-full border-2 border-[var(--slate-400)] border-t-transparent" />
                Checking…
              </span>
            ) : (
              'Check Status'
            )}
          </button>
        </div>
      </div>

      {error && <p className="mb-3 text-xs text-[var(--danger-700)]">{error}</p>}
      {notice && <p className="mb-3 text-xs text-[var(--text-muted)]">{notice}</p>}

      {payments.length === 0 ? (
        <p className="text-sm text-[var(--text-muted)]">No payments scheduled yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)]">
                <th className="py-2 text-left text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)]">#</th>
                <th className="py-2 text-left text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)]">Due Date</th>
                <th className="py-2 text-right text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)]">Amount</th>
                <th className="py-2 text-left text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)]">Status</th>
                <th className="hidden py-2 text-right text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)] sm:table-cell">
                  Qippay ID
                </th>
                {showActions && (
                  <th className="py-2 text-right text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)]">
                    Action
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ p, view }) => (
                <tr
                  key={p.installmentNumber}
                  className="border-b border-[var(--border-subtle)] align-top last:border-b-0"
                >
                  <td className="py-2.5 text-[var(--text-muted)]">{p.installmentNumber}</td>
                  <td className="py-2.5 text-[var(--text-body)]">
                    {p.dueAt ? (
                      <>
                        {fmtDueAt(p.dueAt)}
                        <span className="block text-[11px] text-[var(--text-muted)]">Test cadence</span>
                      </>
                    ) : (
                      fmtYmd(p.dueDate)
                    )}
                  </td>
                  <td className="py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--text-strong)]">
                    {fmtNzd(p.amountCents)}
                  </td>
                  <td className="py-2.5">
                    <ConsolePill tone={view.tone}>
                      {view.label}
                      {view.suffix && <span className="ml-1 opacity-70">{view.suffix}</span>}
                    </ConsolePill>
                    {view.note && (
                      <p
                        className={`mt-1 max-w-[34ch] text-[11px] leading-snug ${
                          view.tone === 'danger'
                            ? 'text-[var(--danger-700)]'
                            : 'text-[var(--text-muted)]'
                        }`}
                      >
                        {view.note}
                      </p>
                    )}
                  </td>
                  <td className="hidden py-2.5 text-right font-mono text-[var(--text-muted)] sm:table-cell">
                    {p.qippayPaymentId ? (
                      <span title={p.qippayPaymentId}>{p.qippayPaymentId.slice(0, 14)}…</span>
                    ) : (
                      <span className="text-[var(--slate-400)]">—</span>
                    )}
                  </td>
                  {showActions && (
                    <td className="py-2.5 text-right">
                      {p.status === 'success' ? (
                        p.manualRecord?.outsideQippay && (
                          <button
                            type="button"
                            onClick={() => markUnpaid(p)}
                            disabled={isSaving}
                            className="text-[11px] font-semibold text-[var(--text-muted)] underline-offset-2 hover:underline disabled:opacity-50"
                          >
                            Undo
                          </button>
                        )
                      ) : !isMissed(p, today) ? null : form?.installmentNumber === p.installmentNumber ? (
                        <div className="ml-auto flex w-full max-w-[260px] flex-col items-stretch gap-2 text-left">
                          <p className="text-[11px] leading-snug text-[var(--warning-700)]">
                            Only record this once the money is in the TerePay account and Qippay has
                            confirmed it will not collect this instalment — otherwise the borrower
                            could be charged twice.
                          </p>
                          <label className="text-[11px] font-semibold text-[var(--text-muted)]">
                            Received on
                            <input
                              type="date"
                              max={today}
                              value={form.paidOn}
                              onChange={(e) => setForm({ ...form, paidOn: e.target.value })}
                              className="mt-1 w-full rounded-[var(--radius-md)] border border-[var(--border-default)] bg-white px-2 py-1.5 text-xs text-[var(--text-body)] focus:border-[var(--orange-400)] focus:outline-none focus:ring-2 focus:ring-[var(--orange-400)]"
                            />
                          </label>
                          <label className="text-[11px] font-semibold text-[var(--text-muted)]">
                            Reference (optional)
                            <input
                              type="text"
                              maxLength={120}
                              placeholder="Bank reference or receipt no."
                              value={form.reference}
                              onChange={(e) => setForm({ ...form, reference: e.target.value })}
                              className="mt-1 w-full rounded-[var(--radius-md)] border border-[var(--border-default)] bg-white px-2 py-1.5 text-xs text-[var(--text-body)] focus:border-[var(--orange-400)] focus:outline-none focus:ring-2 focus:ring-[var(--orange-400)]"
                            />
                          </label>
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setForm(null)}
                              disabled={isSaving}
                              className="px-2 py-1 text-[11px] text-[var(--text-muted)] hover:underline disabled:opacity-50"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={markPaid}
                              disabled={isSaving}
                              className="rounded-[8px] bg-[var(--success-700)] px-3 py-1.5 text-[11px] font-semibold text-white transition-[filter] hover:brightness-110 disabled:opacity-50"
                            >
                              {isSaving ? 'Saving…' : `Confirm ${fmtNzd(p.amountCents)}`}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setError(null);
                            setNotice(null);
                            setForm({ installmentNumber: p.installmentNumber, paidOn: today, reference: '' });
                          }}
                          disabled={isSaving || form !== null}
                          className="rounded-[8px] border border-[var(--border-default)] bg-white px-3 py-1.5 text-[11px] font-semibold text-[var(--text-body)] transition-colors hover:bg-[var(--surface-sunken)] disabled:opacity-50"
                        >
                          Record payment
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canSwitchToManual && unpaidCount > 0 && (
        <div className="mt-4 border-t border-[var(--border-subtle)] pt-4">
          {!switchOpen ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="max-w-[60ch] text-xs text-[var(--text-muted)]">
                If the bank authority can no longer be relied on, you can cancel it at Qippay and
                record the remaining repayments by hand.
              </p>
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setSwitchOpen(true);
                }}
                disabled={isSaving || form !== null}
                className="rounded-[10px] border border-[var(--danger-700)]/40 bg-white px-3 py-1.5 text-xs font-semibold text-[var(--danger-700)] transition-colors hover:bg-[var(--danger-50)] disabled:opacity-50"
              >
                Cancel SetPay and collect manually
              </button>
            </div>
          ) : (
            <div className="rounded-[var(--radius-md)] border border-[var(--danger-700)]/30 bg-[var(--danger-50)] p-4">
              <h3 className="text-sm font-semibold text-[var(--text-strong)]">
                Cancel SetPay and collect manually
              </h3>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-snug text-[var(--text-body)]">
                <li>
                  The bank authority is cancelled at Qippay, along with every instalment lodged
                  against it. This cannot be undone — collecting by bank again needs a new
                  authority from the borrower.
                </li>
                <li>
                  Instalments Qippay has already collected stay paid. The other {unpaidCount}{' '}
                  {unpaidCount === 1 ? 'instalment becomes' : 'instalments become'} yours to
                  record as the borrower pays TerePay directly.
                </li>
                <li>
                  Nothing changes unless Qippay confirms the cancellation. The loan, its due
                  dates, interest and fees are unchanged — tell the borrower how to pay.
                </li>
              </ul>
              <label className="mt-3 block text-[11px] font-semibold text-[var(--text-muted)]">
                Reason (kept on the audit trail)
                <textarea
                  rows={3}
                  maxLength={500}
                  value={switchReason}
                  onChange={(e) => setSwitchReason(e.target.value)}
                  placeholder="For example: Qippay's retry stalled on instalment 1 and the borrower will pay by bank transfer"
                  className="mt-1 w-full rounded-[var(--radius-md)] border border-[var(--border-default)] bg-white px-2 py-1.5 text-xs text-[var(--text-body)] focus:border-[var(--orange-400)] focus:outline-none focus:ring-2 focus:ring-[var(--orange-400)]"
                />
              </label>
              <div className="mt-3 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setSwitchOpen(false)}
                  disabled={isSwitching}
                  className="px-2 py-1 text-xs text-[var(--text-muted)] hover:underline disabled:opacity-50"
                >
                  Keep bank collection
                </button>
                <button
                  type="button"
                  onClick={switchToManual}
                  disabled={isSwitching || switchReason.trim().length < 10}
                  className="rounded-[10px] bg-[var(--danger-700)] px-3 py-1.5 text-xs font-semibold text-white transition-[filter] hover:brightness-110 disabled:opacity-50"
                >
                  {isSwitching ? 'Cancelling at Qippay…' : 'Cancel authority and switch'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
