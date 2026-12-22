import { afterEach, describe, expect, it, vi } from "vitest";

const TS = 1_791_447_179;
const NAV: Record<string, bigint> = { ZERO: 0n, OK: 10_000_000n };
const FEED: Record<string, bigint> = { ZERO: 10_000_000n, OK: 10_010_000n };

vi.mock("./adapters/registry.js", () => ({
  getIssuerNavAdapter: () => ({ fetchNav: async (code: string) => ({ value: NAV[code], ts: TS }) }),
  getIndependentFeedAdapter: () => ({ fetchPrice: async (code: string) => ({ value: FEED[code], ts: TS }) }),
}));

/** smoke.ts runs at import time, so each run sets argv and loads a fresh copy. */
async function runSmoke(...targets: string[]): Promise<{ lines: string[]; exitCode: number | undefined }> {
  const lines: string[] = [];
  let exitCode: number | undefined;
  vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCode = code;
  }) as typeof process.exit);
  vi.spyOn(process, "argv", "get").mockReturnValue(["node", "smoke.ts", ...targets]);
  vi.resetModules();
  await import("./smoke.js");
  return { lines, exitCode };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("smoke", () => {
  it("flags a zero issuer NAV, keeps going to the next target and exits 1", async () => {
    const { lines, exitCode } = await runSmoke("ZERO:spiko", "OK:spiko");

    expect(lines).toContain("  divergence   n/a (zero NAV)");
    expect(lines).toContain("\nOK (spiko)");
    expect(lines).toContain("  divergence   10 bps");
    expect(exitCode).toBe(1);
  });

  it("prints the divergence and exits 0 when every reading is usable", async () => {
    const { lines, exitCode } = await runSmoke("OK:spiko");

    expect(lines).toContain("  divergence   10 bps");
    expect(exitCode).toBe(0);
  });
});
