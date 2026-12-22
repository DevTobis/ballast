import { describe, expect, it } from "vitest";
import { CONTINUOUS_MAX_GAP_S, assessNavAge, expectedNextUpdate } from "./navSchedule.js";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const FRIDAY_NAV = at("2026-10-09T15:00:00Z");
const TUESDAY_NAV = at("2026-10-13T15:00:00Z");

describe("expectedNextUpdate", () => {
  it("daily: due by the end of the day after the NAV's own", () => {
    expect(expectedNextUpdate("daily", TUESDAY_NAV)).toBe(at("2026-10-15T00:00:00Z"));
    expect(expectedNextUpdate("daily", FRIDAY_NAV)).toBe(at("2026-10-11T00:00:00Z"));
  });

  it("weekday: skips Saturday and Sunday, so Friday's NAV is due by the end of Monday", () => {
    expect(expectedNextUpdate("weekday", FRIDAY_NAV)).toBe(at("2026-10-13T00:00:00Z"));
    expect(expectedNextUpdate("weekday", TUESDAY_NAV)).toBe(at("2026-10-15T00:00:00Z"));
    // A NAV stamped on a Saturday is also due by the end of Monday.
    expect(expectedNextUpdate("weekday", at("2026-10-10T09:00:00Z"))).toBe(at("2026-10-13T00:00:00Z"));
  });

  it("continuous: due after a short gap", () => {
    expect(expectedNextUpdate("continuous", TUESDAY_NAV)).toBe(TUESDAY_NAV + CONTINUOUS_MAX_GAP_S);
  });
});

describe("assessNavAge with fixed clocks", () => {
  it("does not alert on a Friday NAV observed on Sunday for a weekday schedule, and says why", () => {
    expect(assessNavAge("weekday", FRIDAY_NAV, at("2026-10-11T12:00:00Z"))).toEqual({
      stale: false,
      expected: "expected stale (weekend)",
    });
    expect(assessNavAge("weekday", FRIDAY_NAV, at("2026-10-12T23:59:59Z")).stale).toBe(false);
  });

  it("alerts on a Friday NAV still current on Tuesday for a weekday schedule", () => {
    expect(assessNavAge("weekday", FRIDAY_NAV, at("2026-10-13T00:00:00Z")).stale).toBe(true);
  });

  it("alerts on a Tuesday NAV observed on Thursday", () => {
    expect(assessNavAge("weekday", TUESDAY_NAV, at("2026-10-15T09:00:00Z"))).toEqual({
      stale: true,
      reason: "issuer NAV from 2026-10-13T15:00:00.000Z was due an update by 2026-10-15T00:00:00.000Z (navSchedule weekday)",
    });
  });

  it("treats a fresh NAV as fresh, with nothing to log", () => {
    expect(assessNavAge("weekday", TUESDAY_NAV, at("2026-10-14T09:00:00Z"))).toEqual({ stale: false });
    expect(assessNavAge("daily", TUESDAY_NAV, at("2026-10-14T23:00:00Z"))).toEqual({ stale: false });
  });

  it("gives a daily fund no weekend allowance", () => {
    expect(assessNavAge("daily", FRIDAY_NAV, at("2026-10-11T12:00:00Z")).stale).toBe(true);
  });

  it("continuous: fine inside the gap, stale after it", () => {
    expect(assessNavAge("continuous", TUESDAY_NAV, TUESDAY_NAV + CONTINUOUS_MAX_GAP_S - 1).stale).toBe(false);
    expect(assessNavAge("continuous", TUESDAY_NAV, TUESDAY_NAV + CONTINUOUS_MAX_GAP_S).stale).toBe(true);
  });

  it.each(["Weekday", "weekdays", "weekly", ""])("applies the strict daily rule to an unknown schedule %j", (schedule) => {
    const age = assessNavAge(schedule, FRIDAY_NAV, at("2026-10-11T12:00:00Z"));
    expect(age.stale).toBe(true);
    expect(age.reason).toContain(`unknown navSchedule "${schedule}", daily rule applied`);
  });
});
