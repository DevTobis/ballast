import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schema } from "@ballast/db";

const { submitMock } = vi.hoisted(() => ({ submitMock: vi.fn() }));

vi.mock("@ballast/operator-signing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ballast/operator-signing")>();
  return { ...actual, submitSignedTx: submitMock };
});

const { runSyncCollateralJob } = await import("./syncCollateral.js");

function makeDb(creditLines: unknown[]) {
  return {
    select: () => ({ from: () => ({ where: vi.fn().mockResolvedValue(creditLines) }) }),
  } as any;
}

const signer = {
  publicKey: vi.fn().mockReturnValue("GKEEPER"),
  sign: vi.fn().mockImplementation(async (xdr: string) => `signed:${xdr}`),
};

beforeEach(() => {
  submitMock.mockReset();
  submitMock.mockResolvedValue({ hash: "hash-1", status: "SUCCESS" });
  process.env.STELLAR_RPC_URL = "http://localhost:8000/soroban/rpc";
  process.env.STELLAR_HORIZON_URL = "http://localhost:8000";
  process.env.STELLAR_NETWORK_PASSPHRASE = "Standalone Network ; February 2017";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const ASSET = "CASSET";
const vault = (units: bigint) => ({ positionUnits: vi.fn().mockResolvedValue(units) });
const line = (over: object = {}) => ({ id: "line-1", contractLineId: "1", ...over });

describe("runSyncCollateralJob", () => {
  it("does nothing when there are no open credit lines", async () => {
    const creditLineClient = { syncCollateral: vi.fn() };

    const result = await runSyncCollateralJob(makeDb([]), creditLineClient as any, vault(0n) as any, signer as any);

    expect(creditLineClient.syncCollateral).not.toHaveBeenCalled();
    expect(result).toEqual({ processed: 0, skipped: 0, errors: [] });
  });

  it("repairs drift by pushing the vault's own figure, never one derived from Postgres", async () => {
    const creditLineClient = {
      line: vi.fn().mockResolvedValue({ pledgedUnits: 0n, asset: ASSET }),
      syncCollateral: vi.fn().mockResolvedValue("unsigned-xdr"),
    };
    const v = vault(10_000_000_000n);

    const result = await runSyncCollateralJob(makeDb([line()]), creditLineClient as any, v as any, signer as any);

    expect(v.positionUnits).toHaveBeenCalledWith(1n, ASSET);
    expect(creditLineClient.syncCollateral).toHaveBeenCalledWith("GKEEPER", 1n, 10_000_000_000n);
    expect(result).toEqual({ processed: 1, skipped: 0, errors: [] });
  });

  it("repairs collateral drift for a line with contract ID 0", async () => {
    const creditLineClient = {
      line: vi.fn().mockResolvedValue({ pledgedUnits: 5n, asset: ASSET }),
      syncCollateral: vi.fn().mockResolvedValue("unsigned-xdr"),
    };
    const v = vault(10n);

    const result = await runSyncCollateralJob(
      makeDb([line({ contractLineId: "0" })]), creditLineClient as any, v as any, signer as any,
    );

    expect(creditLineClient.line).toHaveBeenCalledWith(0n);
    expect(v.positionUnits).toHaveBeenCalledWith(0n, ASSET);
    expect(creditLineClient.syncCollateral).toHaveBeenCalledWith("GKEEPER", 0n, 10n);
    expect(result).toEqual({ processed: 1, skipped: 0, errors: [] });
  });

  it("also corrects the other way, when the credit line counts more than the vault holds", async () => {
    const creditLineClient = {
      line: vi.fn().mockResolvedValue({ pledgedUnits: 10_000_000_000n, asset: ASSET }),
      syncCollateral: vi.fn().mockResolvedValue("unsigned-xdr"),
    };

    await runSyncCollateralJob(makeDb([line()]), creditLineClient as any, vault(4_000_000_000n) as any, signer as any);

    expect(creditLineClient.syncCollateral).toHaveBeenCalledWith("GKEEPER", 1n, 4_000_000_000n);
  });

  it("submits nothing when the two already agree", async () => {
    const creditLineClient = {
      line: vi.fn().mockResolvedValue({ pledgedUnits: 10_000_000_000n, asset: ASSET }),
      syncCollateral: vi.fn(),
    };

    const result = await runSyncCollateralJob(makeDb([line()]), creditLineClient as any, vault(10_000_000_000n) as any, signer as any);

    expect(creditLineClient.syncCollateral).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(result).toEqual({ processed: 0, skipped: 1, errors: [] });
  });

  it("skips lines with no on-chain contract_line_id yet", async () => {
    const creditLineClient = { syncCollateral: vi.fn() };

    const result = await runSyncCollateralJob(
      makeDb([line({ contractLineId: null })]), creditLineClient as any, vault(0n) as any, signer as any,
    );

    expect(creditLineClient.syncCollateral).not.toHaveBeenCalled();
    expect(result).toEqual({ processed: 0, skipped: 1, errors: [] });
  });

  it("records an error and keeps going when a call fails", async () => {
    const creditLineClient = {
      line: vi.fn().mockResolvedValue({ pledgedUnits: 5n, asset: ASSET }),
      syncCollateral: vi.fn().mockRejectedValue(new Error("simulation failed")),
    };

    const result = await runSyncCollateralJob(makeDb([line()]), creditLineClient as any, vault(0n) as any, signer as any);

    expect(result.processed).toBe(0);
    expect(result.errors).toEqual([{ id: "line-1", message: "simulation failed" }]);
  });

  it("reads at most KEEPER_READ_CONCURRENCY lines at once and submits strictly one at a time", async () => {
    vi.stubEnv("KEEPER_READ_CONCURRENCY", "3");
    let reading = 0;
    let maxReading = 0;
    let submitting = 0;
    let maxSubmitting = 0;
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const creditLineClient = {
      line: vi.fn(async () => {
        reading++;
        maxReading = Math.max(maxReading, reading);
        await tick();
        reading--;
        return { pledgedUnits: 0n, asset: ASSET };
      }),
      syncCollateral: vi.fn(async (_source: string, id: bigint) => `xdr-${id}`),
    };
    submitMock.mockImplementation(async () => {
      submitting++;
      maxSubmitting = Math.max(maxSubmitting, submitting);
      await tick();
      submitting--;
      return { hash: "h", status: "SUCCESS" };
    });
    const lines = Array.from({ length: 10 }, (_, i) => line({ id: `line-${i}`, contractLineId: String(i + 1) }));

    const result = await runSyncCollateralJob(makeDb(lines), creditLineClient as any, vault(5n) as any, signer as any);

    expect(result).toEqual({ processed: 10, skipped: 0, errors: [] });
    expect(maxReading).toBe(3);
    expect(maxSubmitting).toBe(1);
    expect(signer.sign.mock.calls.slice(-10).map(([xdr]) => xdr)).toEqual(lines.map((_, i) => `xdr-${i + 1}`));
  });

  it("keeps going when one line's read fails", async () => {
    const creditLineClient = {
      line: vi.fn(async (id: bigint) => {
        if (id === 2n) throw new Error("rpc timeout");
        return { pledgedUnits: 0n, asset: ASSET };
      }),
      syncCollateral: vi.fn().mockResolvedValue("unsigned-xdr"),
    };
    const lines = [1, 2, 3].map((n) => line({ id: `line-${n}`, contractLineId: String(n) }));

    const result = await runSyncCollateralJob(makeDb(lines), creditLineClient as any, vault(5n) as any, signer as any);

    expect(result).toEqual({ processed: 2, skipped: 0, errors: [{ id: "line-2", message: "rpc timeout" }] });
  });

  it("reads the vault again just before submitting and syncs that figure, not the read-phase one", async () => {
    const creditLineClient = {
      line: vi.fn().mockResolvedValue({ pledgedUnits: 0n, asset: ASSET }),
      syncCollateral: vi.fn().mockResolvedValue("unsigned-xdr"),
    };
    // A pledge lands between the read phase and the submission.
    const v = { positionUnits: vi.fn().mockResolvedValueOnce(5n).mockResolvedValueOnce(8n) };

    const result = await runSyncCollateralJob(makeDb([line()]), creditLineClient as any, v as any, signer as any);

    expect(creditLineClient.syncCollateral).toHaveBeenCalledWith("GKEEPER", 1n, 8n);
    expect(result).toEqual({ processed: 1, skipped: 0, errors: [] });
  });

  it("submits nothing when the line came back into step before its turn", async () => {
    const creditLineClient = {
      line: vi.fn()
        .mockResolvedValueOnce({ pledgedUnits: 0n, asset: ASSET })
        .mockResolvedValueOnce({ pledgedUnits: 5n, asset: ASSET }),
      syncCollateral: vi.fn(),
    };

    const result = await runSyncCollateralJob(makeDb([line()]), creditLineClient as any, vault(5n) as any, signer as any);

    expect(creditLineClient.syncCollateral).not.toHaveBeenCalled();
    expect(result).toEqual({ processed: 0, skipped: 1, errors: [] });
  });
});
