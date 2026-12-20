import type { ScheduledPayment } from '@/types/application';
import type { SetPayConsentOverallStatus, SetPayDetailedStatus } from './setpay-client';

/**
 * Work out which instalments Qippay has collected from its consent status.
 *
 * Qippay reports collections as counts (`count_complete`), per rolling period
 * in `period_status` and overall in `consent_overall_status` — never as
 * "instalment N was paid". The old rule ("instalments 1..count_complete are
 * paid") breaks as soon as one instalment is missed: if #1 is never collected
 * and #2 is, the count is 1 and #1 would be marked paid instead of #2. It also
 * breaks when the lender records a missed instalment paid by bank transfer.
 *
 * So:
 *   1. Only instalments Qippay can actually be holding take part — lodged
 *      (`scheduled` / `retrying` / `failed`, or `success` that Qippay
 *      collected), never one settled outside Qippay (`manualRecord`),
 *      cancelled or never lodged.
 *   2. When every period carries its bounds, each instalment is placed in the
 *      period its `scheduled_for` falls in and that period's `count_complete`
 *      is applied to it alone — a miss in one fortnight can't shift the next.
 *   3. Otherwise fall back to an in-order mapping over the total, skipping
 *      missed or failed instalments whose retry window has closed.
 *
 * Returns the instalment numbers to promote to `success` (never demotes).
 */

/** Days Qippay may keep retrying a failed instalment (max_retry we send). */
const RETRY_WINDOW_DAYS = 5;

type Mappable = Pick<
  ScheduledPayment,
  'installmentNumber' | 'dueDate' | 'dueAt' | 'status' | 'manualRecord' | 'collectionMissedOn'
>;

function scheduledFor(p: Pick<ScheduledPayment, 'dueDate' | 'dueAt'>): number {
  return Date.parse(p.dueAt ?? `${p.dueDate}T00:00:00.000Z`);
}

function inPeriod(p: Mappable, period: SetPayConsentOverallStatus): boolean {
  const t = scheduledFor(p);
  return t >= Date.parse(period.periodStart!) && t <= Date.parse(period.periodEnd!);
}

/** True when Qippay may hold (or have collected) this instalment. */
function isQippayHeld(p: Mappable): boolean {
  if (p.manualRecord) return false;
  // `failed` stays in: a failure notice may precede a successful retry, and a
  // count that includes it must land on it rather than on the next instalment.
  return (
    p.status === 'scheduled' ||
    p.status === 'retrying' ||
    p.status === 'failed' ||
    p.status === 'success'
  );
}

const isPromotable = (p: Mappable) =>
  p.status === 'scheduled' || p.status === 'retrying' || p.status === 'failed';

/** Fill `count` collected slots over `members`, already-paid ones first. */
function fill(members: Mappable[], count: number, out: Set<number>): void {
  const paid = members.filter((p) => p.status === 'success').length;
  let remaining = count - paid;
  for (const p of [...members].sort((a, b) => a.installmentNumber - b.installmentNumber)) {
    if (remaining <= 0) break;
    if (!isPromotable(p)) continue;
    out.add(p.installmentNumber);
    remaining--;
  }
}

function shiftYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function collectedInstalments(
  payments: Mappable[],
  detailed: Pick<SetPayDetailedStatus, 'consentOverallStatus' | 'periodStatus'>,
  today: string,
): Set<number> {
  const out = new Set<number>();
  const held = payments.filter(isQippayHeld);
  if (held.length === 0) return out;

  const periods = detailed.periodStatus;
  const bounded =
    periods.length > 0 && periods.every((per) => Boolean(per.periodStart && per.periodEnd));

  if (bounded && held.every((p) => periods.some((per) => inPeriod(p, per)))) {
    for (const per of periods) {
      const members = held.filter((p) => inPeriod(p, per));
      fill(members, per.countComplete, out);
    }
    return out;
  }

  // Fallback: in order over the whole consent. A missed instalment whose
  // retry window has closed can no longer be collected, so it must not soak
  // up a later collection.
  const total = Math.max(
    detailed.consentOverallStatus?.countComplete ?? 0,
    periods.reduce((acc, per) => acc + (Number.isFinite(per.countComplete) ? per.countComplete : 0), 0),
  );
  const retryClosedBefore = shiftYmd(today, -RETRY_WINDOW_DAYS);
  const eligible = held.filter(
    (p) =>
      !(
        p.status !== 'success' &&
        (p.collectionMissedOn || p.status === 'failed') &&
        p.dueDate < retryClosedBefore
      ),
  );
  fill(eligible, total, out);
  return out;
}
