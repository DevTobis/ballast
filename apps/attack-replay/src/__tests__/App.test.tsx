import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { App } from "../App.tsx";
import { record, toNumber, txUrl } from "../record.ts";

const stepIndex = (id: string) => record.steps.findIndex((s) => s.id === id);
const goTo = (id: string) =>
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Step ${stepIndex(id) + 1}:`) }));
const open = () => within(screen.getByRole("region", { name: "Blend pool, one price" }));
const guarded = () => within(screen.getByRole("region", { name: "Blend pool, asking Ballast" }));
const ballast = () => within(screen.getByRole("region", { name: "Ballast" }));

beforeEach(() => {
  // Reduced motion: numbers land at once, so a test reads the final figure.
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the committed record", () => {
  it("shows the outcome the page describes", () => {
    const at = (id: string) => record.steps[stepIndex(id)].after;
    expect(toNumber(at("pump").marketPrice)).toBe(106);
    expect(toNumber(at("open-borrow").openUsdc)).toBe(1);
    expect(at("blend-refuses").guardedUsdc).toBe(at("blend-honest").guardedUsdc);
    expect(at("ballast-refuses").guardStatus).toBe("Degraded");
    expect(at("ballast-refuses-again").guardStatus).toBe("Halted");
    expect(at("reopen").guardStatus).toBe("Ok");
    expect(at("creep").guardStatus).toBe("Ok");
    expect(at("creep-refused").guardStatus).toBe("Halted");
    expect(record.final.attackerDebtToBallast).toBe("0");
    expect(record.final.attackerDebtToGuardedPool).toBe("0");
  });

  it("never let Ballast use a price more than 1% from the honest one", () => {
    const honest = toNumber(record.amounts.honestPrice);
    for (const step of record.steps) {
      expect(Math.abs(toNumber(step.after.guardPrice) / honest - 1)).toBeLessThan(0.01);
    }
  });

  it("has a distinct transaction for every step", () => {
    const hashes = record.steps.map((s) => s.hash);
    expect(new Set(hashes).size).toBe(hashes.length);
    for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the page", () => {
  it("starts before the attack, with every lender full", () => {
    render(<App record={record} />);
    expect(open().getByText("100,001")).toBeTruthy();
    expect(open().getByText("The attacker has not asked yet.")).toBeTruthy();
    expect(guarded().getByText("The attacker has not asked yet.")).toBeTruthy();
    expect(ballast().getByText("The attacker has not asked yet.")).toBeTruthy();
  });

  it("shows one lender emptied and the others refusing", () => {
    render(<App record={record} />);
    goTo("blend-refuses");
    expect(open().getByText("1")).toBeTruthy();
    expect(open().getByText("Paid out")).toBeTruthy();
    expect(guarded().getByText("100,500")).toBeTruthy();
    expect(guarded().getByText("Refused")).toBeTruthy();
    expect(ballast().getByText("100,500")).toBeTruthy();
    expect(ballast().getByText("Refused")).toBeTruthy();
    expect(ballast().getByRole("link").getAttribute("href")).toBe(txUrl(record.steps[stepIndex("ballast-refuses")].hash));
    expect(screen.getByText("Prices disagree. No new loans.")).toBeTruthy();
  });

  it("points at the second refusal once both sources lie", () => {
    render(<App record={record} />);
    goTo("ballast-refuses-again");
    expect(ballast().getByRole("link").getAttribute("href")).toBe(
      txUrl(record.steps[stepIndex("ballast-refuses-again")].hash),
    );
    expect(screen.getByText("Price moved too far. Shut until a person checks.")).toBeTruthy();
  });

  it("plays to the end, stops there, and starts over", () => {
    vi.useFakeTimers();
    render(<App record={record} />);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    for (let i = 0; i < record.steps.length + 1; i++) act(() => void vi.advanceTimersByTime(3200));
    expect(screen.getByText(`Step ${record.steps.length} of ${record.steps.length}`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Replay" }));
    expect(screen.getByText(`Step 1 of ${record.steps.length}`)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("stops playing when somebody picks a step", () => {
    vi.useFakeTimers();
    render(<App record={record} />);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    act(() => void vi.advanceTimersByTime(10_000));
    expect(screen.getByText(`Step 2 of ${record.steps.length}`)).toBeTruthy();
  });

  it("links every step to its transaction", () => {
    render(<App record={record} />);
    const rows = within(screen.getByRole("table")).getAllByRole("link");
    expect(rows.map((a) => a.getAttribute("href"))).toEqual(record.steps.map((s) => txUrl(s.hash)));
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<App record={record} />);
    const results = await axe(container);
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});
