import { describe, expect, it, vi } from "vitest";
import {
  AMOUNT_HINT,
  formatDecimalString,
  formatDuration,
  formatScaledBigintString,
  toScaled,
} from "../format.ts";

describe("toScaled", () => {
  it.each([
    ["100", 1_000_000_000n],
    ["100.25", 1_002_500_000n],
    ["0.0000001", 1n],
    [".5", 5_000_000n],
    ["  7  ", 70_000_000n],
    ["5.", 50_000_000n],
    ["5.25", 52_500_000n],
    ["0.1234567", 1_234_567n],
  ])("accepts %s", (input, expected) => {
    expect(toScaled(input)).toBe(expected);
  });

  it.each(["1.2.3", "", "abc", "-5", "1e3", "0.00000001", "1,5"])("rejects %j with a readable message", (input) => {
    expect(() => toScaled(input)).toThrow(AMOUNT_HINT);
  });

  // The two inputs the bug was reported with: neither may come back as a smaller, different amount.
  it("rejects more than seven fractional digits instead of dropping them", () => {
    expect(() => toScaled("1.12345678")).toThrow(AMOUNT_HINT);
    expect(() => toScaled("0.12345678")).toThrow(AMOUNT_HINT);
  });

  it("rejects a second decimal point wherever it falls, instead of reading the first two parts", () => {
    for (const input of ["1.2.3", "1..2", "1.2.", ".1.2", "1.2.3.4"]) {
      expect(() => toScaled(input), input).toThrow(AMOUNT_HINT);
    }
  });

  it("rejects a bare point, which is no amount", () => {
    expect(() => toScaled(".")).toThrow(AMOUNT_HINT);
  });

  it("says what is allowed, including the seven decimal places", () => {
    expect(AMOUNT_HINT).toMatch(/at most 7 decimal places/);
  });

  it("rejects digits that are not 0 to 9", () => {
    for (const input of ["\u0663", "\uFF15"]) {
      expect(() => toScaled(input), input).toThrow(AMOUNT_HINT);
    }
  });
});

describe("formatScaledBigintString", () => {
  it("formats a scaled integer", () => {
    expect(formatScaledBigintString("12500000", "USDC")).toBe("1.25 USDC");
  });

  it("returns a placeholder instead of throwing for a decimal string", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => formatScaledBigintString("12.5")).not.toThrow();
    expect(formatScaledBigintString("12.5")).toBe("--");
    warn.mockRestore();
  });

  it("returns a placeholder for an empty or missing value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(formatScaledBigintString("")).toBe("--");
    expect(formatScaledBigintString(undefined as unknown as string)).toBe("--");
    warn.mockRestore();
  });
});

describe("formatDecimalString", () => {
  it("keeps fractional token units instead of rounding to two places", () => {
    expect(formatDecimalString("0.0004")).toBe((0.0004).toLocaleString(undefined, { maximumFractionDigits: 7 }));
    expect(formatDecimalString("1.2345678")).not.toBe(formatDecimalString("1.23"));
  });
});

describe("formatDuration", () => {
  it.each([
    [1800, "30 min"],
    [21600, "6 h"],
    [86400, "24 h"],
    [259200, "3 d"],
  ])("%d s -> %s", (seconds, expected) => {
    expect(formatDuration(seconds)).toBe(expected);
  });

  it("is safe for bad input", () => {
    expect(formatDuration(Number.NaN)).toBe("--");
    expect(formatDuration(-1)).toBe("--");
  });
});
