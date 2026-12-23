import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

const testKeypair = Keypair.random();
let lib: typeof import("./lib.js");

beforeAll(async () => {
  process.env.STELLAR_NETWORK_PASSPHRASE = Networks.TESTNET;
  process.env.RWA_SAC = "CTESTSAC000000000000000000000000000000000000000000000000";
  process.env.LENDER_SECRET = testKeypair.secret();
  process.env.BORROWER_SECRET = testKeypair.secret();
  lib = await import("./lib.js");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function buildTestXdr(): string {
  const acct = {
    accountId: () => testKeypair.publicKey(),
    sequenceNumber: () => "1",
    incrementSequenceNumber: () => {},
  };
  return new TransactionBuilder(acct, { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .setTimeout(30)
    .build()
    .toXDR();
}

describe("e2e/lib retries and timeouts", () => {
  it("retries GET on 5xx and network errors up to the limit", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await lib.call<{ ok: boolean }>("GET", "/v1/assets", null, undefined, { backoffMs: 1 });
    expect(res).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops retrying GET after the retry limit is exhausted", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      lib.call("GET", "/v1/assets", null, undefined, { retries: 2, backoffMs: 1 }),
    ).rejects.toThrow(/503/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("falls back to polling /v1/tx/:hash/settle when POST /v1/tx/submit times out", async () => {
    const xdr = buildTestXdr();
    const txHash = "abc123";
    const fetchMock = vi
      .fn()
      // 1. build route returns unsigned xdr
      .mockResolvedValueOnce(new Response(JSON.stringify({ xdr, txHash }), { status: 201 }))
      // 2. submit times out
      .mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"))
      // 3. settle poll returns pending
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "pending", txHash }), { status: 200 }))
      // 4. settle poll returns settled
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "settled", txHash }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const built = await lib.act(
      { token: "tok", partyId: "p1" },
      testKeypair,
      "POST",
      "/v1/credit-lines",
      {},
      { pollIntervalMs: 1, pollTimeoutMs: 1000 },
    );
    expect(built.txHash).toBe(txHash);

    const calledUrls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.filter((u) => u.endsWith("/v1/tx/submit"))).toHaveLength(1);
    expect(calledUrls.filter((u) => u.endsWith(`/v1/tx/${txHash}/settle`))).toHaveLength(2);
  });

  it("retries a GET whose connection drops while the body is read", async () => {
    const dropped = new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(dropped)
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(lib.call("GET", "/v1/assets", null, undefined, { backoffMs: 1 })).resolves.toEqual({ ok: true });
  });

  it("waitFor gives up at once on a client error", async () => {
    const read = vi.fn().mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));

    await expect(lib.waitFor("test", read, () => true, 1000, 1)).rejects.toThrow("not found");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("waitFor tolerates transient read errors", async () => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient 502"))
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce("settled");

    const result = await lib.waitFor("test", read, (v) => v === "settled", 1000, 1);
    expect(result).toBe("settled");
    expect(read).toHaveBeenCalledTimes(3);
  });
});
