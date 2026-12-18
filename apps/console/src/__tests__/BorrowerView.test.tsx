import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BorrowerView } from "../pages/BorrowerView.tsx";
import { api, type AssetSummary, type CreditLineDetail, type PositionsResult } from "../lib/api.ts";

vi.mock("../lib/auth.tsx", () => ({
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const lineA: CreditLineDetail = {
  id: "line-a-111111",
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

const lineB: CreditLineDetail = {
  id: "line-b-222222",
  lenderId: "party-lender",
  borrowerId: "party-borrower",
  loanCcy: "USDC",
  limit: "100000000000",
  drawn: "0",
  rateBps: 500,
  feeBps: 0,
  cureWindowS: 86400,
  status: "active",
  contractLineId: "2",
  ltvBps: 0,
  marginState: "Healthy",
  funded: "100000000000",
  undrawn: "100000000000",
  claimableInterest: "0",
  collateralValue: "200000000000",
  priceStatus: "Ok",
  liquidation: null,
};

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

const positionsData: PositionsResult = {
  party: "party-borrower",
  creditLines: [
    {
      id: "line-a-111111",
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
    },
    {
      id: "line-b-222222",
      lenderId: "party-lender",
      borrowerId: "party-borrower",
      loanCcy: "USDC",
      limitAmount: "100000000000",
      rateBps: 500,
      feeBps: 0,
      cureWindowS: 86400,
      status: "active",
      contractLineId: "2",
      openedAt: "2026-10-01T00:00:00Z",
      closedAt: null,
    },
  ],
  pledges: [],
  exitQuotes: [],
  repoTrades: [],
};

describe("BorrowerView page", () => {
  beforeEach(() => {
    vi.spyOn(api, "positions").mockResolvedValue(positionsData);
    vi.spyOn(api, "creditLine").mockImplementation(async (_token, id) => {
      if (id === lineA.id) return lineA;
      if (id === lineB.id) return lineB;
      throw new Error(`not found: ${id}`);
    });
    vi.spyOn(api, "assets").mockResolvedValue({ assets: [asset] });
  });

  it("still shows the other lines when one line's detail fails to load", async () => {
    vi.spyOn(api, "creditLine").mockImplementation(async (_token, id) => {
      if (id === lineA.id) return lineA;
      throw new Error("boom");
    });

    render(<BorrowerView />);

    expect(await screen.findByRole("button", { name: /line-a/i })).toBeTruthy();
    await waitFor(() => expect(screen.getByText("could not load")).toBeTruthy());
    expect(screen.getByRole("button", { name: /retry/i })).toBeTruthy();
    // The healthy line kept its margin badge.
    expect(screen.getAllByText(/healthy/i).length).toBeGreaterThan(0);
  });

  it("enables the pledge button when assets arrive after the detail opened", async () => {
    let release!: (value: { assets: AssetSummary[] }) => void;
    vi.spyOn(api, "assets").mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    // Details are available immediately, only the asset list is late.
    render(<BorrowerView />);
    const buttonA = await screen.findByRole("button", { name: /line-a/i });
    fireEvent.click(buttonA);

    const pledgeSection = (await screen.findByText("[ Pledge collateral ]")).closest("section")!;
    fireEvent.change(within(pledgeSection).getByPlaceholderText("units"), { target: { value: "10" } });
    expect((within(pledgeSection).getByRole("button", { name: /build pledge tx/i }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    release({ assets: [asset] });

    await waitFor(() =>
      expect(
        (within(pledgeSection).getByRole("button", { name: /build pledge tx/i }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  it("resets form state when switching between credit lines (Draw amount regression test)", async () => {
    render(<BorrowerView />);

    // Wait for credit lines to load
    const buttonA = await screen.findByRole("button", { name: /line-a/i });
    const buttonB = screen.getByRole("button", { name: /line-b/i });

    // Select line A
    fireEvent.click(buttonA);

    // Find the Draw input
    const drawSectionA = (await screen.findByText("[ Draw ]")).closest("section");
    expect(drawSectionA).toBeTruthy();
    const drawInputA = within(drawSectionA!).getByPlaceholderText("amount (e.g. 500.00)") as HTMLInputElement;

    // Type 5 into Draw amount for line A
    fireEvent.change(drawInputA, { target: { value: "5" } });
    expect(drawInputA.value).toBe("5");

    // Select line B
    fireEvent.click(buttonB);

    // Assert that the Draw amount field is empty on line B
    const drawSectionB = (await screen.findByText("[ Draw ]")).closest("section");
    expect(drawSectionB).toBeTruthy();
    const drawInputB = within(drawSectionB!).getByPlaceholderText("amount (e.g. 500.00)") as HTMLInputElement;
    expect(drawInputB.value).toBe("");
  });

  it("dismisses an active tx panel and resets form fields when selecting another line", async () => {
    vi.spyOn(api, "draw").mockResolvedValue({
      txHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      xdr: "AAAAAG...",
    });

    render(<BorrowerView />);

    const buttonA = await screen.findByRole("button", { name: /line-a/i });
    const buttonB = screen.getByRole("button", { name: /line-b/i });

    // Select line A
    fireEvent.click(buttonA);

    const drawSectionA = (await screen.findByText("[ Draw ]")).closest("section");
    const drawInputA = within(drawSectionA!).getByPlaceholderText("amount (e.g. 500.00)");
    const buildDrawBtn = within(drawSectionA!).getByRole("button", { name: /build draw tx/i });

    // Fill amount and click Build draw tx
    fireEvent.change(drawInputA, { target: { value: "500" } });
    fireEvent.click(buildDrawBtn);

    // Assert tx panel is displayed
    expect(await screen.findByLabelText("Unsigned transaction XDR")).toBeTruthy();
    expect(screen.getByText(/UNSIGNED TRANSACTION READY/i)).toBeTruthy();

    // Fill repay amount and pledge units on line A as well
    const repaySectionA = screen.getByText("[ Repay ]").closest("section");
    const repayInputA = within(repaySectionA!).getByPlaceholderText("amount (e.g. 500.00)");
    fireEvent.change(repayInputA, { target: { value: "250" } });

    const pledgeSectionA = screen.getByText("[ Pledge collateral ]").closest("section");
    const pledgeInputA = within(pledgeSectionA!).getByPlaceholderText("units");
    fireEvent.change(pledgeInputA, { target: { value: "10" } });

    // Select line B
    fireEvent.click(buttonB);

    // Assert tx panel is dismissed
    await waitFor(() => {
      expect(screen.queryByLabelText("Unsigned transaction XDR")).toBeNull();
      expect(screen.queryByText(/UNSIGNED TRANSACTION READY/i)).toBeNull();
    });

    // Assert all form fields are reset on line B
    const repaySectionB = screen.getByText("[ Repay ]").closest("section");
    const repayInputB = within(repaySectionB!).getByPlaceholderText("amount (e.g. 500.00)") as HTMLInputElement;
    expect(repayInputB.value).toBe("");

    const pledgeSectionB = screen.getByText("[ Pledge collateral ]").closest("section");
    const pledgeInputB = within(pledgeSectionB!).getByPlaceholderText("units") as HTMLInputElement;
    expect(pledgeInputB.value).toBe("");
  });

  it("draw sends scaled amount and destination, disables when empty, shows XdrOutput, and reloads on dismiss", async () => {
    const drawSpy = vi.spyOn(api, "draw").mockResolvedValue({
      txHash: "aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff6666aaaa1111bbbb2222",
      xdr: "AAAA_DRAW_XDR",
    });

    render(<BorrowerView />);
    fireEvent.click(await screen.findByRole("button", { name: /line-a/i }));

    const drawSection = (await screen.findByText("[ Draw ]")).closest("section")!;
    const amountInput = within(drawSection).getByPlaceholderText("amount (e.g. 500.00)");
    const destInput = within(drawSection).getByPlaceholderText("destination G...");
    const drawBtn = within(drawSection).getByRole("button", { name: /build draw tx/i }) as HTMLButtonElement;

    // Disabled when amount is empty
    expect(drawBtn.disabled).toBe(true);

    // Disabled when destination is empty
    fireEvent.change(amountInput, { target: { value: "500.00" } });
    fireEvent.change(destInput, { target: { value: "" } });
    expect(drawBtn.disabled).toBe(true);

    // Enabled when both are set
    const dest = "GDESTINATION111111111111111111111111111111111111111111111111";
    fireEvent.change(destInput, { target: { value: dest } });
    expect(drawBtn.disabled).toBe(false);

    fireEvent.click(drawBtn);

    await waitFor(() => {
      expect(drawSpy).toHaveBeenCalledWith("test-token", lineA.id, 5000000000n, dest);
    });

    // Unsigned XDR appears in XdrOutput
    const xdrArea = (await screen.findByLabelText("Unsigned transaction XDR")) as HTMLTextAreaElement;
    expect(xdrArea.value).toBe("AAAA_DRAW_XDR");

    // Dismissing the tx triggers a reload
    const positionsCallsBefore = vi.mocked(api.positions).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(vi.mocked(api.positions).mock.calls.length).toBeGreaterThan(positionsCallsBefore);
    });
  });

  it("repay sends scaled amount 12.5 -> 125000000 and shows XdrOutput", async () => {
    const repaySpy = vi.spyOn(api, "repay").mockResolvedValue({
      txHash: "bbbb1111bbbb2222cccc3333dddd4444eeee5555ffff6666aaaa1111bbbb2222",
      xdr: "AAAA_REPAY_XDR",
    });

    render(<BorrowerView />);
    fireEvent.click(await screen.findByRole("button", { name: /line-a/i }));

    const repaySection = (await screen.findByText("[ Repay ]")).closest("section")!;
    const repayInput = within(repaySection).getByPlaceholderText("amount (e.g. 500.00)");
    const repayBtn = within(repaySection).getByRole("button", { name: /build repay tx/i });

    fireEvent.change(repayInput, { target: { value: "12.5" } });
    fireEvent.click(repayBtn);

    await waitFor(() => {
      expect(repaySpy).toHaveBeenCalledWith("test-token", lineA.id, 125000000n);
    });

    const xdrArea = (await screen.findByLabelText("Unsigned transaction XDR")) as HTMLTextAreaElement;
    expect(xdrArea.value).toBe("AAAA_REPAY_XDR");
  });

  it("pledge uses chosen asset custodyMode and falls back to escrow when unknown", async () => {
    const lienAsset: AssetSummary = { ...asset, id: "asset-lien", code: "LIEN1", custodyMode: "lien" };
    const unknownCustodyAsset: AssetSummary = {
      ...asset,
      id: "asset-unknown",
      code: "UNK1",
      custodyMode: undefined as unknown as string,
    };
    vi.spyOn(api, "assets").mockResolvedValue({ assets: [lienAsset, unknownCustodyAsset] });
    const pledgeSpy = vi.spyOn(api, "pledge").mockResolvedValue({
      txHash: "cccc1111bbbb2222cccc3333dddd4444eeee5555ffff6666aaaa1111bbbb2222",
      xdr: "AAAA_PLEDGE_XDR",
    });

    render(<BorrowerView />);
    fireEvent.click(await screen.findByRole("button", { name: /line-a/i }));

    const pledgeSection = (await screen.findByText("[ Pledge collateral ]")).closest("section")!;
    const assetSelect = within(pledgeSection).getByRole("combobox");
    const unitsInput = within(pledgeSection).getByPlaceholderText("units");
    const pledgeBtn = within(pledgeSection).getByRole("button", { name: /build pledge tx/i });

    // Chosen asset with custodyMode "lien"
    fireEvent.change(unitsInput, { target: { value: "10" } });
    fireEvent.click(pledgeBtn);

    await waitFor(() => {
      expect(pledgeSpy).toHaveBeenCalledWith("test-token", lineA.id, "asset-lien", 100000000n, "lien");
    });

    // Dismiss tx, switch to asset with undefined custodyMode -> falls back to "escrow"
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    fireEvent.change(assetSelect, { target: { value: "asset-unknown" } });
    fireEvent.click(pledgeBtn);

    await waitFor(() => {
      expect(pledgeSpy).toHaveBeenCalledWith("test-token", lineA.id, "asset-unknown", 100000000n, "escrow");
    });
  });

  it("Release is only enabled for active pledges and calls api.releasePledge", async () => {
    vi.spyOn(api, "positions").mockResolvedValue({
      ...positionsData,
      pledges: [
        {
          id: "pledge-active-1",
          creditLineId: lineA.id,
          assetId: asset.id,
          units: "250000000",
          custodyMode: "escrow",
          status: "active",
          pledgedAt: "2026-10-01T00:00:00Z",
          releasedAt: null,
        },
        {
          id: "pledge-released-2",
          creditLineId: lineA.id,
          assetId: asset.id,
          units: "100000000",
          custodyMode: "escrow",
          status: "released",
          pledgedAt: "2026-10-01T00:00:00Z",
          releasedAt: "2026-10-02T00:00:00Z",
        },
      ],
    });
    const releaseSpy = vi.spyOn(api, "releasePledge").mockResolvedValue({
      txHash: "dddd1111bbbb2222cccc3333dddd4444eeee5555ffff6666aaaa1111bbbb2222",
      xdr: "AAAA_RELEASE_XDR",
      projectedLtvBps: 4500,
    });

    render(<BorrowerView />);
    fireEvent.click(await screen.findByRole("button", { name: /line-a/i }));

    const pledgeSection = (await screen.findByText("[ Pledge collateral ]")).closest("section")!;
    const releaseBtns = within(pledgeSection).getAllByRole("button", { name: "Release" }) as HTMLButtonElement[];
    expect(releaseBtns).toHaveLength(2);
    expect(releaseBtns[0].disabled).toBe(false);
    expect(releaseBtns[1].disabled).toBe(true);

    fireEvent.click(releaseBtns[0]);

    await waitFor(() => {
      expect(releaseSpy).toHaveBeenCalledWith("test-token", lineA.id, "pledge-active-1");
    });
    expect(await screen.findByLabelText("Unsigned transaction XDR")).toBeTruthy();
  });

  it("displays actionError when an API action fails", async () => {
    vi.spyOn(api, "repay").mockRejectedValue(new Error("insufficient balance"));

    render(<BorrowerView />);
    fireEvent.click(await screen.findByRole("button", { name: /line-a/i }));

    const repaySection = (await screen.findByText("[ Repay ]")).closest("section")!;
    fireEvent.change(within(repaySection).getByPlaceholderText("amount (e.g. 500.00)"), {
      target: { value: "10" },
    });
    fireEvent.click(within(repaySection).getByRole("button", { name: /build repay tx/i }));

    expect(await screen.findByText("ERROR: insufficient balance")).toBeTruthy();
  });
});
