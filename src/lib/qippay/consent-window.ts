/**
 * The `from_date_time` / `to_date_time` window of a SetPay consent.
 *
 * Qippay cuts a consent into rolling periods that start at `from_date_time`,
 * and an instalment's automatic retries are confined to the period it falls
 * in. We used to start the window when the consent was created, which left
 * period 1 empty, put instalment N in period N+1 and let the final period run
 * past `to_date_time`. Anchoring the window on the first instalment's due date
 * (Qippay's recommendation, Dec 2026) makes period N hold instalment N, at the
 * very start of it, so every instalment gets the whole period to retry in.
 */

const HOUR_MS = 60 * 60 * 1000;

function nzParts(d: Date): { ymd: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Pacific/Auckland',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { ymd: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

/** The instant an NZ calendar date (YYYY-MM-DD) begins, daylight saving included. */
export function nzMidnightUtc(ymd: string): Date {
  const base = Date.parse(`${ymd}T00:00:00.000Z`);
  if (!Number.isFinite(base)) throw new Error(`Invalid date: ${ymd}`);
  // NZ is UTC+13 in daylight time and UTC+12 in standard time.
  for (const offset of [13, 12]) {
    const candidate = new Date(base - offset * HOUR_MS);
    const nz = nzParts(candidate);
    if (nz.ymd === ymd && nz.hour === 0) return candidate;
  }
  return new Date(base - 12 * HOUR_MS);
}

function shiftYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Consent window for a schedule of instalments `intervalDays` apart: opens at
 * NZ midnight on the first due date and closes at the last millisecond of the
 * final instalment's period.
 */
export function consentWindow(
  dueDates: string[],
  intervalDays: number,
): { fromDateTime: string; toDateTime: string } {
  if (dueDates.length === 0) throw new Error('A consent needs at least one instalment');
  const sorted = [...dueDates].sort();
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const from = nzMidnightUtc(first);
  const to = new Date(nzMidnightUtc(shiftYmd(last, intervalDays)).getTime() - 1);
  return { fromDateTime: from.toISOString(), toDateTime: to.toISOString() };
}
