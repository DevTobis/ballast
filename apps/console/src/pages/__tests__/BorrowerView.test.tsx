import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BorrowerView } from "../BorrowerView.tsx";

vi.mock("../../lib/auth.tsx", () => ({
  useAuth: () => ({
    session: {
      token: "test-token",
      partyId: "party-borrower",
      stellarAccount: "GBORROWER11111111111111111111111111111111111111111111111111",
    },
    loading: false,
    error: null,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

const borrowerLine = {
  id: "line-borrower-11",
  lenderId: "party-lender",
  borrowerId: "party-borrower",
  loanCcy: "USDC",
  limitAmount: "100000000000",
  rateBps: 500,
  feeBps: 0,
  cureWindowS: 86400,
  status: "active",
  contractLineId: "1",
  openedAt: "2026-10-01T00:00:00Z",
  closedAt: null,
};

const lenderLine = {
  id: "line-lender-22",
  lenderId: "party-borrower",
  borrowerId: "party-other",
  loanCcy: "USDC",
  limitAmount: "100000000000",
  rateBps: 500,
  feeBps: 0,
  cureWindowS: 86400,
  status: "active",
  contractLineId: "2",
  openedAt: "2026-10-01T00:00:00Z",
  closedAt: null,
};

const borrowerDetail = {
  id: borrowerLine.id,
  lenderId: "party-lender",
  borrowerId: "party-borrower",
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
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("BorrowerView list states", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows LOADING... while positions are pending", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<BorrowerView />);
    expect(screen.getByText("LOADING...")).toBeTruthy();
  });

  it("filters out lines where the party is lender and renders MarginBadge for borrower line", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/positions")) {
          return jsonResponse({
            party: "party-borrower",
            creditLines: [borrowerLine, lenderLine],
            pledges: [],
            exitQuotes: [],
            repoTrades: [],
          });
        }
        if (url.includes(`/v1/credit-lines/${borrowerLine.id}`)) {
          return jsonResponse(borrowerDetail);
        }
        if (url.includes("/v1/assets")) {
          return jsonResponse({ assets: [] });
        }
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    render(<BorrowerView />);

    expect(await screen.findByRole("button", { name: /line-bor/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /line-len/i })).toBeNull();
    expect(screen.getByText("Healthy")).toBeTruthy();
  });

  it("shows empty message when no borrower credit lines exist", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/positions")) {
          return jsonResponse({
            party: "party-borrower",
            creditLines: [],
            pledges: [],
            exitQuotes: [],
            repoTrades: [],
          });
        }
        if (url.includes("/v1/assets")) {
          return jsonResponse({ assets: [] });
        }
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    render(<BorrowerView />);

    expect(await screen.findByText("No credit lines found for this account.")).toBeTruthy();
  });

  it("shows error text when /v1/positions returns 500", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/positions")) {
          return jsonResponse({ error: "internal server error" }, 500);
        }
        return jsonResponse({ assets: [] });
      }),
    );

    render(<BorrowerView />);

    await waitFor(() => {
      expect(screen.getByText("internal server error")).toBeTruthy();
    });
  });

  it("opens Headroom / <id8> panel when clicking a credit line row", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/positions")) {
          return jsonResponse({
            party: "party-borrower",
            creditLines: [borrowerLine],
            pledges: [],
            exitQuotes: [],
            repoTrades: [],
          });
        }
        if (url.includes(`/v1/credit-lines/${borrowerLine.id}`)) {
          return jsonResponse(borrowerDetail);
        }
        if (url.includes("/v1/assets")) {
          return jsonResponse({ assets: [] });
        }
        return jsonResponse({ error: "unexpected" }, 404);
      }),
    );

    render(<BorrowerView />);

    const rowBtn = await screen.findByRole("button", { name: /line-bor/i });
    fireEvent.click(rowBtn);

    expect(await screen.findByText(`[ Headroom / ${borrowerLine.id.slice(0, 8)} ]`)).toBeTruthy();
  });
});
