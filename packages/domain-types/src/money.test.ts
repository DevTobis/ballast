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

describe("decimalStringToScaled", () => {
  it.each([
    ["0.065766", 657_660n],
    ["1", 10_000_000n],
    ["-0.5", -5_000_000n],
    ["0.0000000", 0n],
    ["123.4567890", 1_234_567_890n],
  ])("parses %j", (input, expected) => {
    expect(decimalStringToScaled(input)).toBe(expected);
  });

  it("drops digits past the seventh, toward zero", () => {
    expect(decimalStringToScaled("12.12345678")).toBe(121_234_567n);
    expect(decimalStringToScaled("-12.12345678")).toBe(-121_234_567n);
  });

  it.each(["", ".", "-", "1.", ".5", "1.2.3", "1e5", " 1", "1\n", "+1", "--1", "1,000", "0x10", "abc"])(
    "refuses %j",
    (input) => {
      expect(() => decimalStringToScaled(input)).toThrow(`money: not a decimal string: ${JSON.stringify(input)}`);
    },
  );

  it.each([undefined, null, 1.06, {}])("refuses a non-string (%j)", (input) => {
    expect(() => decimalStringToScaled(input as unknown as string)).toThrow("money: not a decimal string");
  });
});
