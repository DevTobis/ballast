import { afterEach, describe, expect, it, vi } from "vitest";
import { sampleLine } from "./sample.js";

const NOW = new Date("2026-01-01T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

function makeDb(last?: { ltvBps: number; sampledAt: Date }) {
  const limit = vi.fn().mockResolvedValue(last ? [last] : []);
  const select = () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }) });
  const values = vi.fn().mockResolvedValue(undefined);
  return { db: { select, insert: () => ({ values }) } as any, values };
}

const reading = { ltvBps: 7500, state: "Warning" as const };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("sampleLine", () => {
  it("writes the first sample for a line", async () => {
    const { db, values } = makeDb();
    expect(await sampleLine(db, "line-1", reading, NOW)).toBe(true);
    expect(values).toHaveBeenCalledWith({ creditLineId: "line-1", ltvBps: 7500, state: "Warning", sampledAt: NOW });
  });

  it("skips a small move on a recent sample", async () => {
    const { db, values } = makeDb({ ltvBps: 7401, sampledAt: minutesAgo(5) });
    expect(await sampleLine(db, "line-1", reading, NOW)).toBe(false);
    expect(values).not.toHaveBeenCalled();
  });

  it.each([7400, 7600])("writes on a move of 100 bps in either direction (from %i)", async (ltvBps) => {
    const { db } = makeDb({ ltvBps, sampledAt: minutesAgo(5) });
    expect(await sampleLine(db, "line-1", reading, NOW)).toBe(true);
  });

  it("writes once the last sample is an hour old", async () => {
    const { db } = makeDb({ ltvBps: 7500, sampledAt: minutesAgo(60) });
    expect(await sampleLine(db, "line-1", reading, NOW)).toBe(true);
  });

  it("honours MARGIN_SAMPLE_BPS and ignores an invalid value", async () => {
    const last = { ltvBps: 7450, sampledAt: minutesAgo(5) };
    vi.stubEnv("MARGIN_SAMPLE_BPS", "50");
    expect(await sampleLine(makeDb(last).db, "line-1", reading, NOW)).toBe(true);
    vi.stubEnv("MARGIN_SAMPLE_BPS", "-1");
    expect(await sampleLine(makeDb(last).db, "line-1", reading, NOW)).toBe(false);
  });
});
