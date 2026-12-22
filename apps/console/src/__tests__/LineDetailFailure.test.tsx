import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BorrowerView } from "../pages/BorrowerView.tsx";
import { LenderView } from "../pages/LenderView.tsx";
import { api, type CreditLineDetail, type CreditLineRow, type PositionsResult } from "../lib/api.ts";

/**
 * One credit line whose detail request fails must not hide the others: in the borrower's and the
 * lender's views the other lines keep their limit, drawn amount and margin badge, the broken line
 * says so on its own row with a Retry, and nothing else on the page is blamed.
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

type Role = "borrower" | "lender";

// Three lines with figures that differ, so a row showing another row's numbers would be seen.
const LINES = [
  { id: "line-1-aaaaaa", limit: "1000000000", drawn: "250000000", ltvBps: 2500, marginState: "Healthy" },
  { id: "line-2-bbbbbb", limit: "2000000000", drawn: "500000000", ltvBps: 2500, marginState: "Healthy" },
  { id: "line-3-cccccc", limit: "3000000000", drawn: "1500000000", ltvBps: 5000, marginState: "MarginCall" },
] as const;

const parties = (role: Role) =>
  role === "borrower" ? { lenderId: "party-other", borrowerId: ME } : { lenderId: ME, borrowerId: "party-other" };

const row = (id: string, role: Role): CreditLineRow => ({
  id,
  ...parties(role),
  loanCcy: "USDC",
  limitAmount: "1000000000",
  rateBps: 500,
  feeBps: 0,
  cureWindowS: 86400,
  status: "active",
  contractLineId: "1",
  openedAt: "2026-10-01T00:00:00Z",
  closedAt: null,
});

const detail = (id: string, role: Role): CreditLineDetail => {
  const line = LINES.find((l) => l.id === id)!;
  return {
    id,
    ...parties(role),
    loanCcy: "USDC",
    limit: line.limit,
    drawn: line.drawn,
    rateBps: 500,
    feeBps: 0,
    cureWindowS: 86400,
    status: "active",
    contractLineId: "1",
    ltvBps: line.ltvBps,
    marginState: line.marginState,
    funded: line.limit,
    undrawn: "0",
    claimableInterest: "0",
    collateralValue: "9000000000",
    priceStatus: "Ok",
    liquidation: null,
  };
};

const positions = (role: Role): PositionsResult => ({
  party: ME,
  creditLines: LINES.map((l) => row(l.id, role)),
  pledges: [],
  exitQuotes: [],
  repoTrades: [],
});

/** The row of a line: the borrower's is the div around its button, the lender's the grid row around its label. */
function rowOf(role: Role, id: string): HTMLElement {
  const short = id.slice(0, 8);
  if (role === "borrower") return screen.getByRole("button", { name: new RegExp(`LINE / ${short}`) }).closest("div")!;
  return screen.getByText(new RegExp(`LINE / ${short}`)).closest("div")!;
}

const text = (el: HTMLElement) => (el.textContent ?? "").replace(/\s+/g, " ");

describe.each<{ role: Role; view: () => React.JSX.Element; marker: RegExp }>([
  { role: "borrower", view: () => <BorrowerView />, marker: /could not load/ },
  { role: "lender", view: () => <LenderView />, marker: /could not load details/ },
])("$role view, when one line's detail request fails", ({ role, view, marker }) => {
  let failing: Set<string>;
  let requested: () => string[];

  beforeEach(() => {
    failing = new Set([LINES[1].id]);
    vi.spyOn(api, "positions").mockResolvedValue(positions(role));
    vi.spyOn(api, "assets").mockResolvedValue({ assets: [] });
    const spy = vi.spyOn(api, "creditLine").mockImplementation(async (_token, id) => {
      if (failing.has(id)) throw new Error("request failed: 500");
      return detail(id, role);
    });
    requested = () => spy.mock.calls.map((c) => c[1]);
  });

  async function loaded() {
    render(view());
    await waitFor(() => expect(text(rowOf(role, LINES[0].id))).toContain("100"));
  }

  it("shows the other lines in full and marks only the broken one", async () => {
    await loaded();

    const first = text(rowOf(role, LINES[0].id));
    const third = text(rowOf(role, LINES[2].id));
    const second = text(rowOf(role, LINES[1].id));

    // Line 1: limit 100, drawn 25, LTV 25%, healthy. Line 3: limit 300, drawn 150, LTV 50%, margin call.
    expect(first).toContain("100");
    expect(first).toContain("25");
    expect(first).toContain("25.00%");
    expect(first).toMatch(/healthy/i);
    expect(first).not.toMatch(marker);
    expect(third).toContain("300");
    expect(third).toContain("150");
    expect(third).toContain("50.00%");
    expect(third).toMatch(/margincall/i);
    expect(third).not.toMatch(marker);

    // Line 2: its own marker and a Retry, and no figures borrowed from the others.
    expect(second).toMatch(marker);
    expect(within(rowOf(role, LINES[1].id)).getByRole("button", { name: /retry/i })).toBeTruthy();
    expect(second).not.toMatch(/healthy|margincall/i);
    expect(second).not.toContain("200");
    expect(screen.getAllByRole("button", { name: /retry/i })).toHaveLength(1);
  });

  it("does not blame the whole page for one line", async () => {
    await loaded();
    expect(screen.queryByText(/failed to load/i)).toBeNull();
    expect(screen.queryByText(/ERROR/)).toBeNull();
    expect(screen.queryByText(/request failed: 500/)).toBeNull();
    expect(screen.queryByText(/LOADING/)).toBeNull();
  });

  it("asks for every line's detail, not just up to the first failure", async () => {
    await loaded();
    expect(requested().sort()).toEqual(LINES.map((l) => l.id).sort());
  });

  it("Retry fetches again, and the line shows its figures once the request works", async () => {
    await loaded();
    failing.clear();

    fireEvent.click(within(rowOf(role, LINES[1].id)).getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(text(rowOf(role, LINES[1].id))).toContain("200"));
    const second = text(rowOf(role, LINES[1].id));
    expect(second).toContain("50");
    expect(second).toMatch(/healthy/i);
    expect(second).not.toMatch(marker);
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });

  it("keeps a line's last good figures when a later request for it fails", async () => {
    await loaded();
    // The next fetch: line 2 works, line 1 now fails.
    failing = new Set([LINES[0].id]);

    fireEvent.click(within(rowOf(role, LINES[1].id)).getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(text(rowOf(role, LINES[1].id))).toContain("200"));
    const first = text(rowOf(role, LINES[0].id));
    expect(first).toMatch(marker);
    expect(first).toContain("100");
    expect(first).toMatch(/healthy/i);
    expect(within(rowOf(role, LINES[0].id)).getByRole("button", { name: /retry/i })).toBeTruthy();
    expect(text(rowOf(role, LINES[1].id))).not.toMatch(marker);
  });

  it("marks every line, and still lists them, when all the requests fail", async () => {
    failing = new Set(LINES.map((l) => l.id));
    render(view());
    await waitFor(() => expect(screen.getAllByRole("button", { name: /retry/i })).toHaveLength(3));
    for (const l of LINES) expect(text(rowOf(role, l.id))).toMatch(marker);
    expect(screen.queryByText(/failed to load/i)).toBeNull();
  });
});
