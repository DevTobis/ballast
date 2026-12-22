/**
 * When an issuer is expected to publish its next NAV, from the asset's `navSchedule`, so a NAV that
 * is old because of the schedule (a weekend, for a weekday fund) is told apart from an outage.
 *
 * Days are UTC. Holidays are not modelled: a weekday fund that skips a bank holiday alerts.
 *
 *  - `daily`: a new NAV every calendar day. A NAV is fine until the end of the day after its own.
 *  - `weekday`: a new NAV every Monday to Friday. A NAV is fine until the end of the next weekday
 *    after its own day, so Friday's NAV is fine until the end of Monday.
 *  - `continuous`: a feed that updates all the time. A NAV is fine for `CONTINUOUS_MAX_GAP_S`.
 *
 * Any other value, including a misspelling, gets the `daily` rule and the reason says so: an unknown
 * schedule must never quietly widen what counts as expected.
 */

export const NAV_SCHEDULES = ["daily", "weekday", "continuous"] as const;
export type NavSchedule = (typeof NAV_SCHEDULES)[number];

const DAY_S = 86_400;
export const CONTINUOUS_MAX_GAP_S = 3_600;

function isNavSchedule(value: string): value is NavSchedule {
  return (NAV_SCHEDULES as readonly string[]).includes(value);
}

function isWeekend(dayStartS: number): boolean {
  const day = new Date(dayStartS * 1000).getUTCDay();
  return day === 0 || day === 6;
}

/** Unix seconds from which a NAV published at `navTs` counts as overdue under `schedule`. */
export function expectedNextUpdate(schedule: NavSchedule, navTs: number): number {
  if (schedule === "continuous") return navTs + CONTINUOUS_MAX_GAP_S;
  let nextDay = Math.floor(navTs / DAY_S) * DAY_S + DAY_S;
  if (schedule === "weekday") {
    while (isWeekend(nextDay)) nextDay += DAY_S;
  }
  return nextDay + DAY_S;
}

export interface NavAge {
  /** Past its expected next update: treat as an outage. */
  stale: boolean;
  /** Why it is stale, for the alert. */
  reason?: string;
  /** Set when the NAV is more than a day old but the schedule explains it. */
  expected?: "expected stale (weekend)";
}

const iso = (s: number) => new Date(s * 1000).toISOString();

export function assessNavAge(navSchedule: string, navTs: number, nowS: number): NavAge {
  const known = isNavSchedule(navSchedule);
  const due = expectedNextUpdate(known ? navSchedule : "daily", navTs);
  if (nowS >= due) {
    const rule = known ? `navSchedule ${navSchedule}` : `unknown navSchedule "${navSchedule}", daily rule applied`;
    return { stale: true, reason: `issuer NAV from ${iso(navTs)} was due an update by ${iso(due)} (${rule})` };
  }
  if (navSchedule === "weekday" && nowS >= expectedNextUpdate("daily", navTs)) {
    return { stale: false, expected: "expected stale (weekend)" };
  }
  return { stale: false };
}
