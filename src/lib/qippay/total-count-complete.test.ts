import { describe, expect, it } from 'vitest';
import { totalCountComplete, type SetPayConsentOverallStatus } from './setpay-client';

function period(periodIndex: number, countComplete: number): SetPayConsentOverallStatus {
  return {
    periodIndex,
    periodStart: null,
    periodEnd: null,
    amountComplete: 0,
    amountScheduled: 0,
    amountAvailable: null,
    countComplete,
    countScheduled: 0,
    countAvailable: null,
  };
}

describe('totalCountComplete', () => {
  it('is 0 with nothing reported', () => {
    expect(totalCountComplete({ consentOverallStatus: null, periodStatus: [] })).toBe(0);
  });

  it('uses the overall figure when no periods are reported', () => {
    expect(totalCountComplete({ consentOverallStatus: period(0, 2), periodStatus: [] })).toBe(2);
  });

  it('sums every period when the overall block only covers the current one', () => {
    // Instalment #1 collected in period 0; period 1 has just opened.
    expect(
      totalCountComplete({
        consentOverallStatus: period(1, 0),
        periodStatus: [period(0, 1), period(1, 0)],
      }),
    ).toBe(1);
  });

  it('does not double-count when the overall block is already cumulative', () => {
    expect(
      totalCountComplete({
        consentOverallStatus: period(2, 3),
        periodStatus: [period(0, 1), period(1, 1), period(2, 1)],
      }),
    ).toBe(3);
  });
});
