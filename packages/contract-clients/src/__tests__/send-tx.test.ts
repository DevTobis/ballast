import { Account, BASE_FEE, Keypair, Operation, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TransactionRejectedError, sendSignedTx } from "../tx.js";
import { testNetwork } from "./support.js";

function signedEnvelope(): string {
  const signer = Keypair.random();
  const tx = new TransactionBuilder(new Account(signer.publicKey(), "1"), {
    fee: BASE_FEE,
    networkPassphrase: testNetwork.networkPassphrase,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .setTimeout(0)
    .build();
  tx.sign(signer);
  return tx.toXDR();
}

const result = (code: xdr.TransactionResultResult) =>
  new xdr.TransactionResult({ feeCharged: 100n, result: code, ext: xdr.TransactionResultExt.v0() });

function answer(response: Record<string, unknown>) {
  return vi.spyOn(rpc.Server.prototype, "sendTransaction").mockResolvedValue(response as never);
}

async function rejection(): Promise<unknown> {
  return sendSignedTx(testNetwork, signedEnvelope()).then(
    () => {
      throw new Error("the send should have failed");
    },
    (err: unknown) => err,
  );
}

describe("sendSignedTx refusals", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [xdr.TransactionResultResult.txBadSeq(), "tx_bad_seq"],
    [xdr.TransactionResultResult.txBadAuth(), "tx_bad_auth"],
    [xdr.TransactionResultResult.txInsufficientFee(), "tx_insufficient_fee"],
    [xdr.TransactionResultResult.txInsufficientBalance(), "tx_insufficient_balance"],
    [xdr.TransactionResultResult.txSorobanInvalid(), "tx_soroban_invalid"],
    [xdr.TransactionResultResult.txFailed([]), "tx_failed"],
  ])("carries the network's result code (%#: %s)", async (code, expected) => {
    answer({ status: "ERROR", errorResult: result(code), hash: "abc" });
    const err = await rejection();
    expect(err).toBeInstanceOf(TransactionRejectedError);
    expect((err as TransactionRejectedError).resultCode).toBe(expected);
    // The message keeps the decoded result for the server log.
    expect((err as Error).message).toContain("network rejected the transaction");
    expect((err as Error).message).toContain(expected);
  });

  it("has no result code when the network gives no result", async () => {
    answer({ status: "ERROR", hash: "abc" });
    const err = await rejection();
    expect(err).toBeInstanceOf(TransactionRejectedError);
    expect((err as TransactionRejectedError).resultCode).toBeUndefined();
  });

  it("says try_again_later when the network stays too busy, after retrying", async () => {
    const send = answer({ status: "TRY_AGAIN_LATER", hash: "abc" });
    const err = await rejection();
    expect((err as TransactionRejectedError).resultCode).toBe("try_again_later");
    expect(send.mock.calls.length).toBeGreaterThan(1);
  }, 15_000);

  it("leaves a transport failure as it was thrown", async () => {
    const failure = new Error("getaddrinfo ENOTFOUND rpc.internal.example");
    vi.spyOn(rpc.Server.prototype, "sendTransaction").mockRejectedValue(failure);
    const err = await rejection();
    expect(err).toBe(failure);
    expect(err).not.toBeInstanceOf(TransactionRejectedError);
  }, 15_000);

  it("returns the hash of an accepted transaction", async () => {
    answer({ status: "PENDING", hash: "abc123" });
    await expect(sendSignedTx(testNetwork, signedEnvelope())).resolves.toBe("abc123");
  });
});
