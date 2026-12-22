import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { configureAxe } from "vitest-axe";
import { BorrowerView } from "../pages/BorrowerView.tsx";
import { LenderView } from "../pages/LenderView.tsx";
import { RepoView } from "../pages/RepoView.tsx";
import { ExitView } from "../pages/ExitView.tsx";
import {
  api,
  type AssetSummary,
  type CreditLineDetail,
  type CreditLineRow,
  type PositionsResult,
  type RepoTradeRow,
} from "../lib/api.ts";

/**
 * Accessibility of the four position views: every input has a name that is not its placeholder,
 * errors are announced, loading is announced, the selected line says so, and axe finds nothing.
 */

const ME = "party-me";

vi.mock("../lib/auth.tsx", () => ({
  useAuth: () => ({
    session: { token: "test-token", partyId: "party-me", stellarAccount: "GME" },
    loading: false,
    error: null,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// jsdom does no layout or painting, so axe cannot measure colour contrast there, and these are
// views inside a page rather than whole pages, so the landmark rule does not apply to them.
const axe = configureAxe({ rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });

async function violationsIn(container: HTMLElement): Promise<string[]> {
  const results = await axe(container);
  return results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

/** What a screen reader calls a control: its aria-label or its label, never its placeholder. */
function nameOf(el: HTMLElement): string {
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    return labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
  }
  const aria = el.getAttribute("aria-label")?.trim();
  if (aria) return aria;
  const labels = (el as HTMLInputElement).labels;
  return labels ? Array.from(labels).map((l) => l.textContent ?? "").join(" ").trim() : "";
}

function unnamedControls(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>("input, select, textarea"))
    .filter((el) => (el as HTMLInputElement).type !== "hidden" && nameOf(el) === "")
    .map((el) => `<${el.tagName.toLowerCase()} placeholder="${el.getAttribute("placeholder") ?? ""}">`);
}

const asset: AssetSummary = {
  id: "asset-1",
  code: "USTRY",
  contractC: "CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR",
  ccy: "USD",
  standard: "sep41",
  custodyMode: "escrow",
  haircutBps: 1000,
  status: "active",
  price: { value: "1.0", status: "Ok", asOf: "2026-10-01T00:00:00Z" },
};

const row = (id: string, over: Partial<CreditLineRow> = {}): CreditLineRow => ({
  id,
  lenderId: "party-other",
  borrowerId: ME,
  loanCcy: "USDC",
  limitAmount: "100000000000",
  rateBps: 500,
  feeBps: 0,
  cureWindowS: 86400,
  status: "active",
  contractLineId: "1",
  openedAt: "2026-10-01T00:00:00Z",
  closedAt: null,
  ...over,
});

const detail = (id: string, over: Partial<CreditLineDetail> = {}): CreditLineDetail => ({
  id,
  lenderId: "party-other",
  borrowerId: ME,
  loanCcy: "USDC",
  limit: "100000000000",
  drawn: "0",
  rateBps: 500,
  feeBps: 0,
  cureWindowS: 86400,
  status: "active",
  contractLineId: "1",
  ltvBps: 0,
  marginState: "Healthy",
  funded: "100000000000",
  undrawn: "100000000000",
  claimableInterest: "0",
  collateralValue: "200000000000",
  priceStatus: "Ok",
  liquidation: null,
  ...over,
});

const trade: RepoTradeRow = {
  id: "trade-1111111111",
  cashLenderId: "party-other",
  cashBorrowerId: ME,
  assetId: asset.id,
  units: "1000000000",
  cashAmount: "900000000",
  rateBps: 500,
  kind: "term",
  maturityAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  status: "settled",
  contractTradeId: "7",
};

const positions = (over: Partial<PositionsResult> = {}): PositionsResult => ({
  party: ME,
  creditLines: [],
  pledges: [],
  exitQuotes: [],
  repoTrades: [],
  ...over,
});

beforeEach(() => {
  vi.spyOn(api, "assets").mockResolvedValue({ assets: [asset] });
});

describe("BorrowerView", () => {
  const ids = ["line-a-111111", "line-b-222222"];

  beforeEach(() => {
    vi.spyOn(api, "positions").mockResolvedValue(positions({ creditLines: ids.map((id) => row(id)) }));
    vi.spyOn(api, "creditLine").mockImplementation(async (_t, id) => detail(id));
  });

  async function openLine() {
    const view = render(<BorrowerView />);
    const button = await screen.findByRole("button", { name: /line-a/i });
    fireEvent.click(button);
    await screen.findByText("[ Draw ]");
    return view;
  }

  it("gives every input and select a name that is not its placeholder", async () => {
    const { container } = await openLine();
    expect(unnamedControls(container)).toEqual([]);
    for (const name of [
      "Amount to draw",
      "Destination account for the draw",
      "Amount to repay",
      "Collateral asset to pledge",
      "Units of collateral to pledge",
    ]) {
      expect(screen.getByLabelText(name)).toBeTruthy();
    }
  });

  it("names the draw, repay and pledge fields for what they take", async () => {
    await openLine();
    expect((screen.getByLabelText("Amount to draw") as HTMLInputElement).placeholder).toBe("amount (e.g. 500.00)");
    expect(screen.getByLabelText("Collateral asset to pledge").tagName).toBe("SELECT");
    // Typing into the field found by its name reaches the same state the button reads.
    fireEvent.change(screen.getByLabelText("Amount to repay"), { target: { value: "5" } });
    expect((screen.getByRole("button", { name: /build repay tx/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says which line is selected with aria-pressed", async () => {
    render(<BorrowerView />);
    const a = await screen.findByRole("button", { name: /line-a/i });
    const b = screen.getByRole("button", { name: /line-b/i });
    expect(a.getAttribute("aria-pressed")).toBe("false");
    expect(b.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(a);
    expect(a.getAttribute("aria-pressed")).toBe("true");
    expect(b.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(b);
    expect(a.getAttribute("aria-pressed")).toBe("false");
    expect(b.getAttribute("aria-pressed")).toBe("true");
  });

  it("announces loading, and takes the announcement away when it is done", async () => {
    render(<BorrowerView />);
    expect(screen.getByRole("status").textContent).toBe("LOADING...");
    await screen.findByRole("button", { name: /line-a/i });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("announces a failure to load as an alert", async () => {
    vi.spyOn(api, "positions").mockRejectedValue(new Error("positions are down"));
    render(<BorrowerView />);
    expect((await screen.findByRole("alert")).textContent).toBe("positions are down");
  });

  it("announces a failed action as an alert", async () => {
    vi.spyOn(api, "draw").mockRejectedValue(new Error("draw refused"));
    await openLine();
    fireEvent.change(screen.getByLabelText("Amount to draw"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Destination account for the draw"), { target: { value: "GDEST" } });
    fireEvent.click(screen.getByRole("button", { name: /build draw tx/i }));
    expect((await screen.findByRole("alert")).textContent).toBe("ERROR: draw refused");
  });

  it("has no axe violations, loading, empty or with a line open", async () => {
    const { container } = render(<BorrowerView />);
    expect(await violationsIn(container)).toEqual([]);
    fireEvent.click(await screen.findByRole("button", { name: /line-a/i }));
    await screen.findByText("[ Draw ]");
    expect(await violationsIn(container)).toEqual([]);
  });
});

describe("LenderView", () => {
  const ids = ["line-a-111111", "line-b-222222"];

  beforeEach(() => {
    vi.spyOn(api, "positions").mockResolvedValue(
      positions({ creditLines: ids.map((id) => row(id, { lenderId: ME, borrowerId: "party-other" })) }),
    );
    vi.spyOn(api, "creditLine").mockImplementation(async (_t, id) =>
      detail(id, { lenderId: ME, borrowerId: "party-other" }),
    );
  });

  it("gives every input and select a name, the per-line ones naming their line", async () => {
    const { container } = render(<LenderView />);
    await screen.findByText(/LINE \/ line-a-1/);
    expect(unnamedControls(container)).toEqual([]);
    expect(screen.getByLabelText("Amount to fund on line line-a-1")).toBeTruthy();
    expect(screen.getByLabelText("Amount to withdraw from line line-a-1")).toBeTruthy();
    expect(screen.getByLabelText("Amount to fund on line line-b-2")).toBeTruthy();
    expect(screen.getByLabelText("Amount to withdraw from line line-b-2")).toBeTruthy();
    for (const label of ["Borrower account", "Collateral asset", "Loan ccy", "Limit", "APR %", "Cure window h"]) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
  });

  it("types into the field named for its own line", async () => {
    render(<LenderView />);
    await screen.findByText(/LINE \/ line-a-1/);
    fireEvent.change(screen.getByLabelText("Amount to fund on line line-b-2"), { target: { value: "5" } });
    expect((screen.getByLabelText("Amount to fund on line line-a-1") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Amount to fund on line line-b-2") as HTMLInputElement).value).toBe("5");
  });

  it("announces loading, and takes the announcement away when it is done", async () => {
    render(<LenderView />);
    expect(screen.getByRole("status").textContent).toBe("LOADING...");
    await screen.findByText(/LINE \/ line-a-1/);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("announces a failure to load as an alert", async () => {
    vi.spyOn(api, "positions").mockRejectedValue(new Error("positions are down"));
    render(<LenderView />);
    expect((await screen.findByRole("alert")).textContent).toBe("ERROR: positions are down");
  });

  it("announces a failed fund as an alert", async () => {
    vi.spyOn(api, "fund").mockRejectedValue(new Error("fund refused"));
    render(<LenderView />);
    await screen.findByText(/LINE \/ line-a-1/);
    fireEvent.change(screen.getByLabelText("Amount to fund on line line-a-1"), { target: { value: "5" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Fund" })[0]);
    expect((await screen.findByRole("alert")).textContent).toBe("ERROR: fund refused");
  });

  it("announces a failure to build the open transaction as an alert", async () => {
    vi.spyOn(api, "partyByAccount").mockResolvedValue({ partyId: "party-borrower" } as never);
    vi.spyOn(api, "openCreditLine").mockRejectedValue(new Error("open refused"));
    render(<LenderView />);
    await screen.findByText(/LINE \/ line-a-1/);
    fireEvent.change(screen.getByLabelText("Borrower account"), { target: { value: "GBORROWER" } });
    fireEvent.change(screen.getByLabelText("Limit"), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: /build open tx/i }));
    expect((await screen.findByRole("alert")).textContent).toBe("ERROR: open refused");
  });

  it("has no axe violations, loading or with lines", async () => {
    const { container } = render(<LenderView />);
    expect(await violationsIn(container)).toEqual([]);
    await screen.findByText(/LINE \/ line-a-1/);
    expect(await violationsIn(container)).toEqual([]);
  });
});

describe("RepoView", () => {
  beforeEach(() => {
    vi.spyOn(api, "positions").mockResolvedValue(positions({ repoTrades: [trade] }));
  });

  it("gives every input and select a name, including the top-up on a trade", async () => {
    const { container } = render(<RepoView />);
    await screen.findByLabelText("Units of collateral to add");
    expect(unnamedControls(container)).toEqual([]);
    for (const label of [
      "Cash borrower account",
      "Collateral asset",
      "Kind",
      "Collateral units",
      "Cash amount",
      "Rate %",
      "Term h",
    ]) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
  });

  it("announces loading, and takes the announcement away when it is done", async () => {
    render(<RepoView />);
    expect(screen.getByRole("status").textContent).toBe("LOADING...");
    await screen.findByLabelText("Units of collateral to add");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("announces a failure to load as an alert", async () => {
    vi.spyOn(api, "positions").mockRejectedValue(new Error("positions are down"));
    render(<RepoView />);
    expect((await screen.findByRole("alert")).textContent).toBe("ERROR: positions are down");
  });

  it("announces a failed top-up as an alert", async () => {
    vi.spyOn(api, "repoTopUp").mockRejectedValue(new Error("top-up refused"));
    render(<RepoView />);
    fireEvent.change(await screen.findByLabelText("Units of collateral to add"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: /add collateral/i }));
    expect((await screen.findByRole("alert")).textContent).toBe("ERROR: top-up refused");
  });

  it("announces a failure to build the proposal as an alert", async () => {
    vi.spyOn(api, "partyByAccount").mockResolvedValue({ partyId: "party-borrower" } as never);
    vi.spyOn(api, "repoPropose").mockRejectedValue(new Error("proposal refused"));
    render(<RepoView />);
    await screen.findByLabelText("Units of collateral to add");
    fireEvent.change(screen.getByLabelText("Cash borrower account"), { target: { value: "GBORROWER" } });
    fireEvent.change(screen.getByLabelText("Collateral units"), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Cash amount"), { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: /build proposal tx/i }));
    expect((await screen.findByRole("alert")).textContent).toBe("ERROR: proposal refused");
  });

  it("has no axe violations, loading or with a trade", async () => {
    const { container } = render(<RepoView />);
    expect(await violationsIn(container)).toEqual([]);
    await screen.findByLabelText("Units of collateral to add");
    expect(await violationsIn(container)).toEqual([]);
  });
});

describe("ExitView", () => {
  beforeEach(() => {
    vi.spyOn(api, "positions").mockResolvedValue(positions());
  });

  async function quote() {
    vi.spyOn(api, "exitQuote").mockResolvedValue({
      id: "quote-12345678-abcd",
      assetId: asset.id,
      units: "1000000000",
      price: "10000000",
      spreadBps: 20,
      usdcOut: "1000000000",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    fireEvent.change(await screen.findByLabelText("Units"), { target: { value: "100" } });
    await waitFor(() => expect((screen.getByRole("button", { name: /get quote/i }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /get quote/i }));
    return screen.findByLabelText("Pay USDC to");
  }

  it("gives every input and select a name, before and after a quote", async () => {
    const { container } = render(<ExitView />);
    await screen.findByLabelText("Units");
    expect(unnamedControls(container)).toEqual([]);
    expect(screen.getByLabelText("Asset").tagName).toBe("SELECT");
    await quote();
    expect(unnamedControls(container)).toEqual([]);
  });

  it("announces a failed quote as an alert", async () => {
    vi.spyOn(api, "exitQuote").mockRejectedValue(new Error("no desk price"));
    render(<ExitView />);
    fireEvent.change(await screen.findByLabelText("Units"), { target: { value: "100" } });
    await waitFor(() => expect((screen.getByRole("button", { name: /get quote/i }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: /get quote/i }));
    expect((await screen.findByRole("alert")).textContent).toBe("ERROR: no desk price");
  });

  it("has no axe violations, before and after a quote", async () => {
    const { container } = render(<ExitView />);
    await screen.findByLabelText("Units");
    expect(await violationsIn(container)).toEqual([]);
    await quote();
    expect(await violationsIn(container)).toEqual([]);
  });
});
