import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../lib/api";

const respond = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

describe("api.submitTx refusals", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the network's result code in the message the user reads", async () => {
    respond(502, { error: "submission failed", reason: "tx_bad_seq" });
    await expect(api.submitTx("token", "AAAA")).rejects.toThrow("submission failed: tx_bad_seq");
  });

  it("shows the plain message when there is no reason", async () => {
    respond(502, { error: "submission failed" });
    const err = await api.submitTx("token", "AAAA").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toBe("submission failed");
    expect((err as ApiError).status).toBe(502);
  });

  it("still returns a failed on-chain result as a result", async () => {
    respond(422, { txHash: "abc", status: "failed" });
    await expect(api.submitTx("token", "AAAA")).resolves.toEqual({ txHash: "abc", status: "failed" });
  });
});
