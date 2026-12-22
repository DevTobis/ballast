import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { RepoView } from "../RepoView.tsx";
import { api, type AssetSummary, type BuiltTx, type RepoTradeRow } from "../../lib/api.ts";

/**
 * Which actions a repo trade offers, by role, status and maturity. Each case asserts the full set of
 * controls in the trade's row, so an action that should not be there fails the test too.
 */

const ME = "party-me";
const OTHER = "party-other";
const testSession = { token: "test-auth-token", partyId: ME, stellarAccount: "GME" };

vi.mock("../../lib/auth.tsx", () => ({
  useAuth: () => ({ session: testSession, loading: false, error: null, login: vi.fn(), logout: vi.fn() }),
}));
vi.mock("@stellar/freighter-api", () => ({ signTransaction: vi.fn(), requestAccess: vi.fn() }));

const MATURITY = "2026-10-18T12:00:00.000Z";
const BEFORE = new Date(Date.parse(MATURITY) - 1);
const AT = new Date(MATURITY);

const BORROWER = { cashBorrowerId: ME, cashLenderId: OTHER };
const LENDER = { cashBorrowerId: OTHER, cashLenderId: ME };

const asset = { id: "asset-1", code: "RWA1" } as AssetSummary;
const builtTx: BuiltTx = { xdr: "AAAA", txHash: "a".repeat(64) };

const trade = (over: Partial<RepoTradeRow>): RepoTradeRow => ({
  id: "trade-1",
  ...BORROWER,
  assetId: asset.id,
  units: "1000.0000000",
  cashAmount: "900.0000000",
  rateBps: 500,
  kind: "term",
  maturityAt: MATURITY,
  status: "proposed",
  contractTradeId: "7",
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(api, "assets").mockResolvedValue({ assets: [asset] });
  vi.spyOn(api, "repoAccept").mockResolvedValue(builtTx);
  vi.spyOn(api, "repoTopUp").mockResolvedValue(builtTx);
  vi.spyOn(api, "repoUnwind").mockResolvedValue(builtTx);
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Renders one trade at the given time and returns queries scoped to its row (not the propose form). */
async function renderTrade(now: Date, over: Partial<RepoTradeRow>) {
  vi.setSystemTime(now);
  vi.spyOn(api, "positions").mockResolvedValue({
    party: ME,
    creditLines: [],
    pledges: [],
    exitQuotes: [],
    repoTrades: [trade(over)],
  });
  render(<RepoView />);
  await act(async () => {});
  return within(screen.getByText(/^TRADE \//).parentElement!);
}

type Row = Awaited<ReturnType<typeof renderTrade>>;

const buttons = (row: Row) => row.queryAllByRole("button").map((b) => b.textContent);
const inputs = (row: Row) => row.queryAllByRole("textbox");
const button = (row: Row, name: string) => row.getByRole<HTMLButtonElement>("button", { name });

async function click(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el);
  });
}

function expectNoActions(row: Row) {
  expect(buttons(row)).toEqual([]);
  expect(inputs(row)).toEqual([]);
}

describe("RepoView action matrix", () => {
  describe("proposed", () => {
    it("offers the borrower Accept before maturity", async () => {
      const row = await renderTrade(BEFORE, { status: "proposed" });

      expect(row.getByText("proposed")).toBeTruthy();
      expect(buttons(row)).toEqual(["Accept"]);
      expect(inputs(row)).toEqual([]);

      await click(button(row, "Accept"));
      expect(api.repoAccept).toHaveBeenCalledTimes(1);
      expect(api.repoAccept).toHaveBeenCalledWith(testSession.token, "trade-1");
    });

    it("offers the borrower nothing once matured", async () => {
      expectNoActions(await renderTrade(AT, { status: "proposed" }));
    });

    it("shows 'unsigned' and no Accept while there is no contract trade id", async () => {
      const row = await renderTrade(BEFORE, { status: "proposed", contractTradeId: null });

      expect(row.getByText("unsigned")).toBeTruthy();
      expect(row.queryByText("proposed")).toBeNull();
      expectNoActions(row);
    });

    it("offers the lender no Accept", async () => {
      const row = await renderTrade(BEFORE, { ...LENDER, status: "proposed" });

      expect(row.getByText("proposed")).toBeTruthy();
      expectNoActions(row);
    });
  });

  describe("settled", () => {
    it("offers the borrower a top-up before maturity, disabled until units are entered", async () => {
      const row = await renderTrade(BEFORE, { status: "settled" });

      expect(row.getByText("settled")).toBeTruthy();
      expect(buttons(row)).toEqual(["Add collateral"]);
      expect(inputs(row)).toHaveLength(1);
      expect(button(row, "Add collateral").disabled).toBe(true);

      fireEvent.change(inputs(row)[0]!, { target: { value: "12.5" } });
      expect(button(row, "Add collateral").disabled).toBe(false);

      await click(button(row, "Add collateral"));
      expect(api.repoTopUp).toHaveBeenCalledTimes(1);
      expect(api.repoTopUp).toHaveBeenCalledWith(testSession.token, "trade-1", 125_000_000n);
    });

    it("offers the lender nothing before maturity", async () => {
      expectNoActions(await renderTrade(BEFORE, { ...LENDER, status: "settled" }));
    });

    it.each([
      ["borrower", BORROWER],
      ["lender", LENDER],
    ])("offers the %s only Unwind from the moment of maturity", async (_role, parties) => {
      const row = await renderTrade(AT, { ...parties, status: "settled" });

      expect(buttons(row)).toEqual(["Unwind"]);
      expect(inputs(row)).toEqual([]);

      await click(button(row, "Unwind"));
      expect(api.repoUnwind).toHaveBeenCalledTimes(1);
      expect(api.repoUnwind).toHaveBeenCalledWith(testSession.token, "trade-1");
    });
  });

  describe.each(["unwound", "failed"])("%s", (status) => {
    it.each([
      ["borrower", "before", BORROWER, BEFORE],
      ["borrower", "after", BORROWER, AT],
      ["lender", "before", LENDER, BEFORE],
      ["lender", "after", LENDER, AT],
    ])("offers the %s nothing %s maturity", async (_role, _when, parties, now) => {
      const row = await renderTrade(now, { ...parties, status });

      expect(row.getByText(status)).toBeTruthy();
      expectNoActions(row);
    });
  });

  it.each([
    ["YOU BORROW CASH", "YOU LEND CASH", BORROWER],
    ["YOU LEND CASH", "YOU BORROW CASH", LENDER],
  ])("labels the trade %s, not %s", async (label, otherLabel, parties) => {
    const row = await renderTrade(BEFORE, parties);

    expect(row.getByText(label)).toBeTruthy();
    expect(row.queryByText(otherLabel)).toBeNull();
  });
});
