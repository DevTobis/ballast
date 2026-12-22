import { describe, expect, it } from "vitest";
import { mapWithConcurrency, readConcurrency } from "./pool.js";

/** A counting fake: records the most calls ever in flight at once. */
function counter() {
  let inFlight = 0;
  const state = { max: 0 };
  const call = async <T>(value: T, fail = false): Promise<T> => {
    inFlight++;
    state.max = Math.max(state.max, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    if (fail) throw new Error(`read ${String(value)} failed`);
    return value;
  };
  return { state, call };
}

describe("mapWithConcurrency", () => {
  it("never has more than the limit in flight, and uses all of it", async () => {
    const { state, call } = counter();
    await mapWithConcurrency(Array.from({ length: 12 }, (_, i) => i), 3, (i) => call(i));
    expect(state.max).toBe(3);
  });

  it("returns results in input order, with one failure isolated from the rest", async () => {
    const { call } = counter();
    const results = await mapWithConcurrency([1, 2, 3, 4], 2, (i) => call(i * 10, i === 2));
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
    expect(results[0]).toEqual({ status: "fulfilled", value: 10 });
    expect(results[1]).toMatchObject({ reason: new Error("read 20 failed") });
    expect(results[3]).toEqual({ status: "fulfilled", value: 40 });
  });

  it("handles no items", async () => {
    expect(await mapWithConcurrency([], 5, async () => 1)).toEqual([]);
  });
});

describe("readConcurrency", () => {
  it("defaults to 5 and reads a positive integer", () => {
    expect(readConcurrency({})).toBe(5);
    expect(readConcurrency({ KEEPER_READ_CONCURRENCY: "" })).toBe(5);
    expect(readConcurrency({ KEEPER_READ_CONCURRENCY: "12" })).toBe(12);
  });

  it.each(["0", "-1", "2.5", "five"])("refuses %s", (value) => {
    expect(() => readConcurrency({ KEEPER_READ_CONCURRENCY: value })).toThrow(
      `keeper: KEEPER_READ_CONCURRENCY must be a positive integer, got "${value}"`,
    );
  });
});
