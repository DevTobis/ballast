import { describe, expect, it } from "vitest";
import { divergenceBps } from "./divergence.js";

describe("divergenceBps", () => {
  it("returns Infinity for a zero first reading instead of dividing by zero", () => {
    expect(divergenceBps(0n, 10_000_000n)).toBe(Number.POSITIVE_INFINITY);
    expect(divergenceBps(0n, 0n)).toBe(Number.POSITIVE_INFINITY);
  });

  it("measures the absolute difference in bps of the first reading, in either direction", () => {
    expect(divergenceBps(10_000_000n, 10_010_000n)).toBe(10);
    expect(divergenceBps(10_000_000n, 9_990_000n)).toBe(10);
    expect(divergenceBps(10_000_000n, 10_000_000n)).toBe(0);
  });

  it("truncates a fractional bps toward zero, as the inline copies did", () => {
    expect(divergenceBps(657_660n, 657_500n)).toBe(2);
  });
});
