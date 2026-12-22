import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { XdrOutput } from "../XdrOutput.tsx";
import { AuthProvider } from "../../lib/auth.tsx";
import { signTransaction } from "@stellar/freighter-api";
import { api } from "../../lib/api.ts";

vi.mock("@stellar/freighter-api", () => ({
  signTransaction: vi.fn(),
  requestAccess: vi.fn(),
}));

vi.mock("../../lib/api.ts", () => ({
  api: {
    submitTx: vi.fn(),
    settleTx: vi.fn(),
    challenge: vi.fn(),
  },
}));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockTx = {
  xdr: "AAAA_TEST_XDR_UNSIGNED",
  txHash: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
};

const mockSession = {
  token: "test-jwt-token",
  partyId: "test-party-id",
  stellarAccount: "GBZXN7PIRZGNMHGA728R46OP7J3DTLGS245QSEIN6KZ2M",
};

describe("XdrOutput component", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("ballast.console.session", JSON.stringify(mockSession));
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("completes happy path: sign -> submit -> settled -> dismiss and asserts phase labels in order", async () => {
    const onDismiss = vi.fn();

    const signDeferred = deferred<{ signedTxXdr: string; error?: { message?: string } }>();
    const submitDeferred = deferred<{ status: "settled"; ledger: number; txHash: string }>();

    vi.mocked(signTransaction).mockImplementation(() => signDeferred.promise as any);
    vi.mocked(api.submitTx).mockImplementation(() => submitDeferred.promise as any);

    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={onDismiss} />
      </AuthProvider>,
    );

    // Initial state: UNSIGNED TRANSACTION READY
    expect(screen.getByText(">>> UNSIGNED TRANSACTION READY")).toBeTruthy();
    expect(screen.getByRole("button", { name: "SIGN + SUBMIT" })).toBeTruthy();

    // Click SIGN + SUBMIT
    fireEvent.click(screen.getByRole("button", { name: "SIGN + SUBMIT" }));

    // Phase 1: AWAITING WALLET SIGNATURE
    await waitFor(() => {
      expect(screen.getByText(">>> AWAITING WALLET SIGNATURE")).toBeTruthy();
    });
    expect(signTransaction).toHaveBeenCalledWith(mockTx.xdr, {
      address: mockSession.stellarAccount,
      networkPassphrase: import.meta.env.VITE_STELLAR_NETWORK_PASSPHRASE,
    });

    // Resolve wallet signing
    const signedXdr = "AAAA_TEST_XDR_SIGNED";
    signDeferred.resolve({ signedTxXdr: signedXdr });

    // Phase 2: SUBMITTED / AWAITING LEDGER CLOSE
    await waitFor(() => {
      expect(screen.getByText(">>> SUBMITTED / AWAITING LEDGER CLOSE")).toBeTruthy();
    });
    expect(api.submitTx).toHaveBeenCalledWith(mockSession.token, signedXdr);

    // Resolve submission with settled state and ledger number
    submitDeferred.resolve({
      status: "settled",
      ledger: 1234567,
      txHash: mockTx.txHash,
    });

    // Phase 3: SETTLED ON-CHAIN
    await waitFor(() => {
      expect(screen.getByText(">>> SETTLED ON-CHAIN")).toBeTruthy();
    });

    // Ledger number is rendered
    expect(screen.getByText("1234567")).toBeTruthy();

    // Clicking DONE calls onDismiss
    const doneButton = screen.getByRole("button", { name: "DONE" });
    expect(doneButton).toBeTruthy();
    fireEvent.click(doneButton);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("shows an expired result instead of a blank status", async () => {
    vi.mocked(signTransaction).mockResolvedValue({ signedTxXdr: "SIGNED" } as any);
    vi.mocked(api.submitTx).mockResolvedValue({ status: "expired", ledger: null, txHash: mockTx.txHash } as any);

    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={vi.fn()} />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "SIGN + SUBMIT" }));

    await waitFor(() => expect(screen.getByText(">>> EXPIRED / NEVER SIGNED")).toBeTruthy());
    expect(screen.getByRole("button", { name: "DONE" })).toBeTruthy();
  });

  it("renders expired label, message, and DONE button when CHECK STATUS (settleTx) returns expired", async () => {
    vi.mocked(signTransaction).mockResolvedValue({ signedTxXdr: "SIGNED" } as any);
    vi.mocked(api.submitTx).mockResolvedValue({ status: "pending", ledger: null, txHash: mockTx.txHash } as any);
    vi.mocked(api.settleTx).mockResolvedValue({ status: "expired", ledger: null, txHash: mockTx.txHash } as any);

    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={vi.fn()} />
      </AuthProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "SIGN + SUBMIT" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "CHECK STATUS" })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "CHECK STATUS" }));
    expect(api.settleTx).toHaveBeenCalledWith(mockSession.token, mockTx.txHash);

    await waitFor(() => expect(screen.getByText(">>> EXPIRED / NEVER SIGNED")).toBeTruthy());
    expect(screen.getByText(/never signed in time/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "DONE" })).toBeTruthy();
  });

  it("renders a generic fallback label and DONE button for unknown future statuses", async () => {
    vi.mocked(signTransaction).mockResolvedValue({ signedTxXdr: "SIGNED" } as any);
    vi.mocked(api.submitTx).mockResolvedValue({ status: "superseded", ledger: null, txHash: mockTx.txHash } as any);

    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={vi.fn()} />
      </AuthProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "SIGN + SUBMIT" }));

    await waitFor(() => expect(screen.getByText(">>> STATUS: SUPERSEDED")).toBeTruthy());
    expect(screen.getByText(/unexpected transaction status/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "DONE" })).toBeTruthy();
  });

  it("announces a declined signature as an alert", async () => {
    vi.mocked(signTransaction).mockResolvedValue({ signedTxXdr: "", error: { message: "user declined" } } as any);

    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={vi.fn()} />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "SIGN + SUBMIT" }));

    expect((await screen.findByRole("alert")).textContent).toBe("ERROR: user declined");
  });

  it("shows the full transaction hash", () => {
    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={vi.fn()} />
      </AuthProvider>,
    );
    expect(screen.getByText(mockTx.txHash)).toBeTruthy();
  });

  it("calls onDismiss when [ X ] is clicked", () => {
    const onDismiss = vi.fn();

    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={onDismiss} />
      </AuthProvider>,
    );

    const closeButton = screen.getByRole("button", { name: "Dismiss" });
    expect(closeButton).toBeTruthy();
    fireEvent.click(closeButton);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("pending flow: shows CHECK STATUS, calls settleTx(token, txHash), and flips to settled", async () => {
    vi.mocked(signTransaction).mockResolvedValue({ signedTxXdr: "SIGNED_XDR" } as any);
    vi.mocked(api.submitTx).mockResolvedValue({
      status: "pending",
      ledger: null,
      txHash: mockTx.txHash,
    } as any);
    vi.mocked(api.settleTx).mockResolvedValue({
      status: "settled",
      ledger: 987654,
      txHash: mockTx.txHash,
    } as any);

    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={vi.fn()} />
      </AuthProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "SIGN + SUBMIT" }));

    await waitFor(() => {
      expect(screen.getByText(">>> SUBMITTED / NOT CLOSED YET")).toBeTruthy();
    });
    const checkBtn = screen.getByRole("button", { name: "CHECK STATUS" });
    expect(checkBtn).toBeTruthy();

    fireEvent.click(checkBtn);
    expect(api.settleTx).toHaveBeenCalledWith(mockSession.token, mockTx.txHash);

    await waitFor(() => {
      expect(screen.getByText(">>> SETTLED ON-CHAIN")).toBeTruthy();
    });
    expect(screen.getByText("987654")).toBeTruthy();
  });

  it("settleTx rejection shows error message and remains in pending state", async () => {
    vi.mocked(signTransaction).mockResolvedValue({ signedTxXdr: "SIGNED_XDR" } as any);
    vi.mocked(api.submitTx).mockResolvedValue({
      status: "pending",
      ledger: null,
      txHash: mockTx.txHash,
    } as any);
    vi.mocked(api.settleTx).mockRejectedValueOnce("non-error rejection");

    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={vi.fn()} />
      </AuthProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "SIGN + SUBMIT" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "CHECK STATUS" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "CHECK STATUS" }));

    await waitFor(() => {
      expect(screen.getByText("ERROR: status check failed")).toBeTruthy();
    });
    expect(screen.getByText(">>> SUBMITTED / NOT CLOSED YET")).toBeTruthy();
    expect(screen.getByRole("button", { name: "CHECK STATUS" })).toBeTruthy();
  });

  it("COPY XDR writes tx.xdr to clipboard and shows COPIED for 1.5s", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
      render(
        <AuthProvider>
          <XdrOutput tx={mockTx} onDismiss={vi.fn()} />
        </AuthProvider>,
      );

      const copyBtn = screen.getByRole("button", { name: "COPY XDR" });
      await act(async () => {
        fireEvent.click(copyBtn);
        await Promise.resolve();
      });

      expect(writeText).toHaveBeenCalledWith(mockTx.xdr);
      expect(screen.getByRole("button", { name: "COPIED" })).toBeTruthy();

      act(() => {
        vi.advanceTimersByTime(1500);
      });

      expect(screen.getByRole("button", { name: "COPY XDR" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders XDR textarea as read-only only in ready phase", async () => {
    vi.mocked(signTransaction).mockResolvedValue({ signedTxXdr: "SIGNED_XDR" } as any);
    vi.mocked(api.submitTx).mockResolvedValue({
      status: "pending",
      ledger: null,
      txHash: mockTx.txHash,
    } as any);

    render(
      <AuthProvider>
        <XdrOutput tx={mockTx} onDismiss={vi.fn()} />
      </AuthProvider>,
    );

    const textarea = screen.getByLabelText("Unsigned transaction XDR") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(textarea.readOnly).toBe(true);
    expect(textarea.value).toBe(mockTx.xdr);

    fireEvent.click(screen.getByRole("button", { name: "SIGN + SUBMIT" }));

    await waitFor(() => {
      expect(screen.queryByLabelText("Unsigned transaction XDR")).toBeNull();
    });
  });
});
