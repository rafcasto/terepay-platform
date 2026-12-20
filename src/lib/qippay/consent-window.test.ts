import { describe, expect, it } from 'vitest';
import { consentWindow, nzMidnightUtc } from './consent-window';

describe('nzMidnightUtc', () => {
  it('uses UTC+13 in daylight time', () => {
    expect(nzMidnightUtc('2026-12-11').toISOString()).toBe('2026-12-10T11:00:00.000Z');
  });

  it('uses UTC+12 in standard time', () => {
    expect(nzMidnightUtc('2026-06-15').toISOString()).toBe('2026-06-14T12:00:00.000Z');
  });
});

describe('consentWindow', () => {
  // The schedule from Qippay's Dec 2026 review: consent created 27 Nov, four
  // fortnightly instalments from 11 Dec.
  const dueDates = ['2026-12-11', '2026-12-25', '2027-01-08', '2027-01-22'];

  it('opens on the first due date so period N holds instalment N', () => {
    const { fromDateTime } = consentWindow(dueDates, 14);
    expect(fromDateTime).toBe('2026-12-10T11:00:00.000Z');
    const from = Date.parse(fromDateTime);
    dueDates.forEach((due, i) => {
      const periodStart = from + i * 14 * 86_400_000;
      expect(nzMidnightUtc(due).getTime()).toBe(periodStart);
    });
  });

  it('closes at the end of the final instalment\'s period', () => {
    expect(consentWindow(dueDates, 14).toDateTime).toBe('2027-02-04T10:59:59.999Z');
  });

  it('keeps whole NZ days across the end of daylight saving', () => {
    const w = consentWindow(['2027-03-26', '2027-04-09'], 14);
    expect(w.fromDateTime).toBe('2027-03-25T11:00:00.000Z');
    expect(w.toDateTime).toBe('2027-04-22T11:59:59.999Z');
  });
});
