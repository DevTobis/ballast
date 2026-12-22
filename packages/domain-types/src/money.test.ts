import { describe, expect, it } from "vitest";
import { decimalStringToScaled, scaledToDecimalString } from "./money.js";

describe("negative values", () => {
  it("are rejected when written as a decimal string", () => {
    expect(() => scaledToDecimalString(-1n)).toThrow("money: amount must not be negative");
    expect(scaledToDecimalString(0n)).toBe("0.0000000");
  });

  it("keep their sign when parsed from a decimal string", () => {
    expect(decimalStringToScaled("-1.5")).toBe(-15_000_000n);
  });
});
