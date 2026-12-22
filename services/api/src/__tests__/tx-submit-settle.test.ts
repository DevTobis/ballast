import { afterEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("@ballast/observability", async (original) => ({
  ...(await original<typeof import("@ballast/observability")>()),
  createLogger: () => logger,
}));
import { TransactionRejectedError } from "@ballast/contract-clients";
import { schema, type Database } from "@ballast/db";
import type { ApiConfig } from "../config.js";
import type { ChainGateway } from "../chain.js";
import type { ContractClients } from "../contract-clients.js";
import { buildServer } from "../server.js";
import { signSessionToken } from "../session-token.js";

/**
 * `POST /v1/tx/submit` once the envelope is on the network: a settle attempt
 * that throws (an RPC blip in `chain.outcome`, bookkeeping that fails) must
 * never surface as a 5xx — the wallet user would retry, sign again, and
 * because the first envelope was real, possibly double-act. The intent is
 * back to `pending` and the sweeper will settle it, so the honest answers
 * are 200 once a later poll succeeds, else 202 "accepted, still pending".
 */

const config: ApiConfig = {
  port: 0, jwtSigningSecret: "test-signing-key",
  sep10ServerSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  sep10HomeDomain: "localhost", sep10WebAuthDomain: "localhost",
  networkPassphrase: "Test SDF Network ; September 2015",
  webhookSecretKey: "00".repeat(32), apiKeySecretKey: "00".repeat(32),
  complianceEnforced: false, consoleOrigin: "http://localhost:5173",
};

const PARTY = { partyId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", account: "GCALLER" };
const TX_HASH = "feedface";
const bearer = (account: string) => ({ authorization: `Bearer ${signSessionToken(account, config.jwtSigningSecret)}` });

/** The intents.test.ts fake, plus select fixtures: settleIntent needs
 * `update(...).set(...).where(...).returning()` for the pending -> final flip. */
function makeDb(rows: Map<unknown, unknown[]>, claimRows: unknown[] = [{}]) {
  const updated: Array<{ table: unknown; set: Record<string, unknown> }> = [];
  const chainRows = (data: unknown[]): any => {
    const promise: any = Promise.resolve(data);
    promise.where = () => chainRows(data);
    promise.orderBy = () => chainRows(data);
    promise.limit = () => chainRows(data);
    return promise;
  };
  const db = {
    select: () => ({ from: (table: unknown) => chainRows(rows.get(table) ?? []) }),
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        const done: any = Promise.resolve();
        done.returning = async () => [{ id: "fixture-id", ...values }];
        return done;
      },
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: () => {
          updated.push({ table, set });
          const done: any = Promise.resolve([]);
          done.returning = async () => claimRows;
          return done;
        },
      }),
    }),
  } as unknown as Database;
  return { db, updated };
}

function intentRow(overrides: Record<string, unknown> = {}) {
  return {
    txHash: TX_HASH,
    kind: "credit_line.open",
    refId: "line-uuid",
    partyId: PARTY.partyId,
    payload: {},
    status: "pending",
    ledger: null,
    error: null,
    createdAt: new Date(),
    settledAt: null,
    ...overrides,
  };
}

function server(outcome: ReturnType<typeof vi.fn>) {
  const { db, updated } = makeDb(
    new Map<unknown, unknown[]>([
      [schema.partyAccount, [{ partyId: PARTY.partyId, stellarAccount: PARTY.account, role: "borrower" }]],
      [schema.txIntent, [intentRow()]],
    ]),
  );
  const send = vi.fn().mockResolvedValue(undefined);
  const chain = { txHash: () => TX_HASH, send, outcome } as unknown as ChainGateway;
  const app = buildServer({ config, db, contracts: {} as ContractClients, chain });
  return { app, send, updated };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("POST /v1/tx/submit when settling throws after the send", () => {
  it("still answers 200 settled when outcome throws once and succeeds on the next poll", async () => {
    vi.useFakeTimers();
    const outcome = vi
      .fn()
      .mockRejectedValueOnce(new Error("rpc hiccup (simulated)"))
      .mockResolvedValue({ status: "SUCCESS", ledger: 777, returnValue: 4n });
    const { app, send } = server(outcome);

    const pending = app.inject({
      method: "POST", url: "/v1/tx/submit",
      headers: bearer(PARTY.account), payload: { signedXdr: "AAAA-signed" },
    });
    await vi.runAllTimersAsync();
    const res = await pending;

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ txHash: TX_HASH, status: "settled", ledger: 777 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(outcome).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ txHash: TX_HASH }),
      "settle attempt failed; intent is still pending",
    );
  });

  it("answers 202 pending, not 500, when every settle attempt throws", async () => {
    vi.useFakeTimers();
    const outcome = vi.fn().mockRejectedValue(new Error("rpc still down (simulated)"));
    const { app } = server(outcome);

    const pending = app.inject({
      method: "POST", url: "/v1/tx/submit",
      headers: bearer(PARTY.account), payload: { signedXdr: "AAAA-signed" },
    });
    await vi.runAllTimersAsync();
    const res = await pending;

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ txHash: TX_HASH, kind: "credit_line.open", status: "pending", ledger: null });
  });

  it("still reports a failed send as 502 — that step is the caller's to retry", async () => {
    const outcome = vi.fn();
    const { app, send } = server(outcome);
    send.mockRejectedValue(new Error("the network rejected the envelope"));

    const res = await app.inject({
      method: "POST", url: "/v1/tx/submit",
      headers: bearer(PARTY.account), payload: { signedXdr: "AAAA-signed" },
    });

    expect(res.statusCode).toBe(502);
    expect(outcome).not.toHaveBeenCalled();
  });
});

describe("POST /v1/tx/submit when the send fails", () => {
  const submit = async (failure: unknown) => {
    const { app, send } = server(vi.fn());
    send.mockRejectedValue(failure);
    return app.inject({
      method: "POST", url: "/v1/tx/submit",
      headers: bearer(PARTY.account), payload: { signedXdr: "AAAA-signed" },
    });
  };
  afterEach(() => logger.error.mockClear());

  it.each([
    "request to https://rpc.internal.example/v1/SECRET-KEY failed, reason: socket hang up",
    "getaddrinfo ENOTFOUND rpc.internal.example",
    "connect ECONNREFUSED 10.0.3.7:8000",
  ])("tells the caller nothing about the infrastructure: %s", async (message) => {
    const failure = new Error(message);
    const res = await submit(failure);

    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "submission failed" });
    expect(res.body).not.toMatch(/internal|example|SECRET|10\.0\.3\.7/);
    // The whole error is in the server log.
    expect(logger.error).toHaveBeenCalledWith({ err: failure, txHash: TX_HASH }, "transaction submission failed");
  });

  it("gives the network's result code for a rejection, and nothing else from the message", async () => {
    const res = await submit(
      new TransactionRejectedError('network rejected the transaction ({"fee_charged":"100","result":"tx_bad_seq"})', "tx_bad_seq"),
    );
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "submission failed", reason: "tx_bad_seq" });
  });

  it("gives no reason for a rejection that carried no code", async () => {
    const res = await submit(new TransactionRejectedError("network rejected the transaction (no detail)", undefined));
    expect(res.json()).toEqual({ error: "submission failed" });
  });

  it("does not take a code from an error that only looks like a rejection", async () => {
    const res = await submit(Object.assign(new Error("boom"), { resultCode: "https://rpc.internal.example" }));
    expect(res.json()).toEqual({ error: "submission failed" });
  });
});
