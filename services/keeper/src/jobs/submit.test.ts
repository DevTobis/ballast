import { afterEach, describe, expect, it, vi } from "vitest";

const { submitMock, loadNetworkConfigMock, logInfoMock } = vi.hoisted(() => ({
  submitMock: vi.fn(),
  logInfoMock: vi.fn(),
  loadNetworkConfigMock: vi.fn().mockReturnValue({
    rpcUrl: "https://default-rpc.example.com",
    networkPassphrase: "Default Passphrase",
  }),
}));

vi.mock("@ballast/operator-signing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ballast/operator-signing")>();
  return { ...actual, submitSignedTx: submitMock };
});

vi.mock("@ballast/network-config", () => ({
  loadNetworkConfig: loadNetworkConfigMock,
}));

vi.mock("@ballast/observability", () => ({
  createLogger: () => ({ info: logInfoMock }),
}));

const { DryRunSkipped, isDryRun, signAndSubmit } = await import("./submit.js");
const { emptyResult, recordRowError } = await import("./types.js");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("signAndSubmit", () => {
  it("signs the unsigned XDR and submits using custom network config if passed", async () => {
    submitMock.mockResolvedValueOnce({ hash: "tx-hash-123" });
    const signer = {
      publicKey: vi.fn().mockReturnValue("GKEEPER"),
      sign: vi.fn().mockResolvedValue("signed-xdr-abc"),
    };
    const network = {
      rpcUrl: "https://rpc.example.com",
      networkPassphrase: "Test Network Passphrase",
    };

    const hash = await signAndSubmit(signer as any, "unsigned-xdr-123", network);

    expect(signer.sign).toHaveBeenCalledWith("unsigned-xdr-123");
    expect(submitMock).toHaveBeenCalledWith(
      "https://rpc.example.com",
      "Test Network Passphrase",
      "signed-xdr-abc",
    );
    expect(hash).toBe("tx-hash-123");
  });

  it("falls back to loaded network config when not supplied", async () => {
    submitMock.mockResolvedValueOnce({ hash: "tx-hash-456" });
    const signer = {
      publicKey: vi.fn().mockReturnValue("GKEEPER"),
      sign: vi.fn().mockResolvedValue("signed-xdr-def"),
    };

    const hash = await signAndSubmit(signer as any, "unsigned-xdr-456");

    expect(loadNetworkConfigMock).toHaveBeenCalled();
    expect(signer.sign).toHaveBeenCalledWith("unsigned-xdr-456");
    expect(submitMock).toHaveBeenCalledWith(
      "https://default-rpc.example.com",
      "Default Passphrase",
      "signed-xdr-def",
    );
    expect(hash).toBe("tx-hash-456");
  });
});

describe("signAndSubmit with KEEPER_DRY_RUN=true", () => {
  it("logs the job, line and call, then throws DryRunSkipped without signing or sending", async () => {
    vi.stubEnv("KEEPER_DRY_RUN", "true");
    submitMock.mockClear();
    loadNetworkConfigMock.mockClear();
    const signer = { publicKey: vi.fn().mockReturnValue("GKEEPER"), sign: vi.fn() };
    const context = { job: "repo-unwind", line: "trade-1", call: "unwind" };

    const submitted = signAndSubmit(signer as any, "unsigned-xdr", undefined, context);

    await expect(submitted).rejects.toBeInstanceOf(DryRunSkipped);
    await expect(submitted).rejects.toMatchObject({ context });
    expect(signer.sign).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(loadNetworkConfigMock).not.toHaveBeenCalled();
    expect(logInfoMock).toHaveBeenCalledWith({ ...context, dryRun: true }, "keeper: dry run, not signing or submitting");
  });

  it("is on only for the exact value true", () => {
    expect(isDryRun({ KEEPER_DRY_RUN: "true" })).toBe(true);
    for (const value of [undefined, "", "false", "1", "TRUE"]) {
      expect(isDryRun({ KEEPER_DRY_RUN: value })).toBe(false);
    }
  });
});

describe("recordRowError", () => {
  it("counts a dry-run stop as skipped and any other failure as an error", () => {
    const result = emptyResult();

    recordRowError(result, "line-1", new DryRunSkipped({ job: "j", line: "line-1", call: "poke" }));
    recordRowError(result, "line-2", new Error("rpc down"));

    expect(result).toEqual({ processed: 0, skipped: 1, errors: [{ id: "line-2", message: "rpc down" }] });
  });
});
