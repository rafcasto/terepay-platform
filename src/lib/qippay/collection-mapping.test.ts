import { describe, expect, it } from 'vitest';
import { collectedInstalments } from './collection-mapping';
import { roundingWriteOff } from './schedule-installments';
import { isMissedQippayInstalment } from '@/lib/loan/manual-payments';
import { AppError } from '@/lib/utils/api-error';
import type { ScheduledPayment } from '@/types/application';
import type { SetPayConsentOverallStatus } from './setpay-client';

function inst(
  n: number,
  dueDate: string,
  status: ScheduledPayment['status'],
  extra: Partial<ScheduledPayment> = {},
): ScheduledPayment {
  return { installmentNumber: n, dueDate, amountCents: 15711, status, retryCount: 0, ...extra };
}

function period(
  idx: number,
  countComplete: number,
  start: string | null = null,
  end: string | null = null,
): SetPayConsentOverallStatus {
  return {
    periodIndex: idx,
    periodStart: start,
    periodEnd: end,
    amountComplete: 0,
    amountScheduled: 0,
    amountAvailable: null,
    countComplete,
    countScheduled: 0,
    countAvailable: null,
  };
}

// Fortnights anchored at consent creation (27 Nov 02:02Z), like production.
const P = [
  period(0, 0, '2026-11-27T02:02:00Z', '2026-12-11T02:02:00Z'),
  period(1, 0, '2026-12-11T02:02:00Z', '2026-12-25T02:02:00Z'),
  period(2, 0, '2026-12-25T02:02:00Z', '2027-01-08T02:02:00Z'),
  period(3, 0, '2027-01-08T02:02:00Z', '2027-01-22T02:02:00Z'),
];
const SCHEDULE = [
  inst(1, '2026-12-11', 'scheduled'),
  inst(2, '2026-12-25', 'scheduled'),
  inst(3, '2027-01-08', 'scheduled'),
  inst(4, '2027-01-22', 'scheduled'),
];

describe('collectedInstalments', () => {
  it('maps a collection to the instalment in its own period when #1 was missed', () => {
    const periods = P.map((p) => ({ ...p, countComplete: p.periodIndex === 1 ? 1 : 0 }));
    const got = collectedInstalments(SCHEDULE, { consentOverallStatus: null, periodStatus: periods }, '2026-12-26');
    expect([...got]).toEqual([2]);
  });

  it('marks nothing when nothing has been collected', () => {
    const got = collectedInstalments(SCHEDULE, { consentOverallStatus: null, periodStatus: P }, '2026-12-20');
    expect(got.size).toBe(0);
  });

  it('skips an instalment recorded as paid outside Qippay (no periods)', () => {
    const payments = [
      inst(1, '2026-12-11', 'success', {
        manualRecord: { outsideQippay: true, paidOn: '2026-12-21', recordedBy: 'u' },
      }),
      ...SCHEDULE.slice(1),
    ];
    const got = collectedInstalments(
      payments,
      { consentOverallStatus: period(0, 1), periodStatus: [] },
      '2026-12-26',
    );
    expect([...got]).toEqual([2]);
  });

  it('fallback skips a missed instalment whose retry window has closed', () => {
    const payments = [inst(1, '2026-12-11', 'scheduled', { collectionMissedOn: '2026-12-12' }), ...SCHEDULE.slice(1)];
    const got = collectedInstalments(
      payments,
      { consentOverallStatus: period(0, 1), periodStatus: [] },
      '2026-12-26',
    );
    expect([...got]).toEqual([2]);
  });

  it('fallback keeps the old in-order rule when nothing was missed', () => {
    const got = collectedInstalments(
      SCHEDULE,
      { consentOverallStatus: period(0, 2), periodStatus: [] },
      '2026-12-26',
    );
    expect([...got].sort()).toEqual([1, 2]);
  });

  it('never re-counts instalments already paid', () => {
    const payments = [inst(1, '2026-12-11', 'success'), ...SCHEDULE.slice(1)];
    const got = collectedInstalments(
      payments,
      { consentOverallStatus: period(0, 1), periodStatus: [] },
      '2026-12-20',
    );
    expect(got.size).toBe(0);
  });
});

describe('roundingWriteOff', () => {
  const all = [
    { installmentNumber: 1, amountCents: 15711 },
    { installmentNumber: 2, amountCents: 15711 },
    { installmentNumber: 3, amountCents: 15711 },
    { installmentNumber: 4, amountCents: 15713 },
  ];
  const limitErr = new AppError('QIPPAY_BAD_REQUEST', 400, 'Consent max_amount value exceeded by requested payment');

  it('lodges the final instalment at the regular amount and waives the cents', () => {
    expect(roundingWriteOff(all[3], all, limitErr)).toEqual({ limitCents: 15711, writtenOffCents: 2 });
  });

  it('ignores other errors', () => {
    expect(roundingWriteOff(all[3], all, new AppError('QIPPAY_BAD_REQUEST', 400, 'Invalid date'))).toBeNull();
    expect(roundingWriteOff(all[3], all, new AppError('QIPPAY_UPSTREAM', 502, 'max_amount'))).toBeNull();
  });

  it('only applies to the final instalment and to rounding-sized gaps', () => {
    expect(roundingWriteOff(all[1], all, limitErr)).toBeNull();
    const big = [...all.slice(0, 3), { installmentNumber: 4, amountCents: 16000 }];
    expect(roundingWriteOff(big[3], big, limitErr)).toBeNull();
  });
});

describe('isMissedQippayInstalment', () => {
  it('is true only once the due date has passed without a collection', () => {
    expect(isMissedQippayInstalment(inst(1, '2026-12-11', 'scheduled'), '2026-12-12')).toBe(true);
    expect(isMissedQippayInstalment(inst(1, '2026-12-11', 'failed'), '2026-12-12')).toBe(true);
    expect(isMissedQippayInstalment(inst(1, '2026-12-11', 'scheduled'), '2026-12-11')).toBe(false);
    expect(isMissedQippayInstalment(inst(1, '2026-12-11', 'success'), '2026-12-20')).toBe(false);
    expect(isMissedQippayInstalment(inst(1, '2026-12-11', 'cancelled'), '2026-12-20')).toBe(false);
  });
});

describe('deriveLoanSummary with a rounding write-off', () => {
  it('treats waived cents as settled so the loan can close', async () => {
    const { deriveLoanSummary } = await import('@/lib/loan/active-loan');
    const paid = (n: number, amountCents: number, extra: Partial<ScheduledPayment> = {}) =>
      inst(n, `2027-01-0${n}`, 'success', { amountCents, ...extra });
    const summary = deriveLoanSummary({
      loanDetails: { totalRepayment: 628.46 } as never,
      scheduledPayments: [
        paid(1, 15711),
        paid(2, 15711),
        paid(3, 15711),
        paid(4, 15711, { originalAmountCents: 15713, writtenOffCents: 2 }),
      ],
    } as never);
    expect(summary.remainingBalance).toBe(0);
    expect(summary.isFullyPaid).toBe(true);
  });
});
