import { describe, expect, it, vi } from "vitest";
import { nativeToScVal } from "@stellar/stellar-sdk";
import { schema } from "@ballast/db";
import { pollOnce, computeRpcLag, runIndexerCycle, type IndexerState } from "./poller.js";
import { withRetry, type RpcClient } from "./rpc.js";

/** Minimal fake of the slice of `Database` (drizzle) that `pollOnce` touches. */
function fakeDb(opts: {
  lastLedger?: number | null;
  cursorLedger?: number | null;
  inserted?: unknown[];
  cursors?: Array<{ id: string; lastLedger: number }>;
}) {
  const inserted = opts.inserted ?? [];
  const cursors =
    opts.cursors ??
    (opts.cursorLedger !== undefined && opts.cursorLedger !== null
      ? [{ id: "default", lastLedger: opts.cursorLedger }]
      : []);

  return {
    select: () => ({
      from: (table: any) => {
        if (table === schema.indexerCursor) {
          return {
            where: () => ({
              limit: () => Promise.resolve(cursors),
            }),
            limit: () => Promise.resolve(cursors),
          };
        }
        return Promise.resolve([{ maxLedger: opts.lastLedger ?? null }]);
      },
    }),
    insert: (table: any) => ({
      values: (val: any) => {
        if (table === schema.indexerCursor) {
          const row = Array.isArray(val) ? val[0] : val;
          const existing = cursors.find((c) => c.id === row.id);
          if (existing) {
            existing.lastLedger = row.lastLedger;
          } else {
            cursors.push({ id: row.id, lastLedger: row.lastLedger });
          }
          return {
            onConflictDoUpdate: () => Promise.resolve(),
          };
        }
        const rows = Array.isArray(val) ? val : [val];
        inserted.push(...rows);
        return Object.assign(Promise.resolve(), { onConflictDoNothing: () => Promise.resolve() });
      },
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

function fakeRpc(overrides: Partial<RpcClient> = {}): RpcClient {
  return {
    getLatestLedger: vi.fn().mockResolvedValue({ sequence: 5000 }),
    getHealth: vi
      .fn()
      .mockResolvedValue({ latestLedger: 5000, oldestLedger: 1, ledgerRetentionWindow: 120960 }),
    getEvents: vi.fn().mockResolvedValue({ latestLedger: 5000, events: [] }),
    ...overrides,
  };
}

describe("pollOnce", () => {
  it("cold-starts from latestLedger - 1000 when chain_event is empty", async () => {
    const inserted: unknown[] = [];
    const db = fakeDb({ lastLedger: null, inserted });
    const getEvents = vi.fn().mockResolvedValue({ latestLedger: 5000, events: [] });
    const rpc = fakeRpc({ getEvents });

    const result = await pollOnce(db, rpc, ["CCONTRACT1"]);

    expect(getEvents).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 4000, filters: [{ contractIds: ["CCONTRACT1"] }] }),
    );
    expect(result.fromLedger).toBe(4000);
    expect(result.latestLedger).toBe(5000);
    expect(inserted).toHaveLength(0);
  });

  it("splits more than 5 contracts across filters (the RPC rejects a larger filter)", async () => {
    const db = fakeDb({ lastLedger: 10, inserted: [] });
    const getEvents = vi.fn().mockResolvedValue({ latestLedger: 20, events: [] });
    const ids = ["C1", "C2", "C3", "C4", "C5", "C6", "C7"];

    await pollOnce(db, fakeRpc({ getEvents }), ids);

    expect(getEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [{ contractIds: ["C1", "C2", "C3", "C4", "C5"] }, { contractIds: ["C6", "C7"] }],
      }),
    );
  });

  it("resumes from max(ledger) + 1 on a warm start and inserts one row per event", async () => {
    const inserted: Array<{ ledger: number; txHash: string; contract: string; topic: string; data: unknown }> = [];
    const db = fakeDb({ lastLedger: 4200, inserted });

    const topic = [nativeToScVal("pledge", { type: "symbol" }), nativeToScVal(42, { type: "u32" })];
    const value = nativeToScVal(1_000_000n, { type: "i128" });

    const getEvents = vi.fn().mockResolvedValue({
      latestLedger: 4300,
      events: [
        {
          id: "0000004201-0000000001",
          ledger: 4201,
          txHash: "deadbeef",
          contractId: "CCONTRACT1",
          topic,
          value,
        },
      ],
    });
    const rpc = fakeRpc({ getEvents });

    const result = await pollOnce(db, rpc, ["CCONTRACT1"]);

    expect(getEvents).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 4201 }),
    );
    expect(result.insertedCount).toBe(1);
    expect(inserted).toHaveLength(1);

    const row = inserted[0] as (typeof inserted)[number] & { eventId: string };
    // The RPC's event id is what makes re-ingesting the same range a no-op.
    expect(row.eventId).toBe("0000004201-0000000001");
    expect(row.ledger).toBe(4201);
    expect(row.txHash).toBe("deadbeef");
    expect(row.contract).toBe("CCONTRACT1");
    expect(row.topic).toBe("pledge");
    // bigint values must be stringified before hitting the jsonb column — this would throw if not
    JSON.stringify(row.data);
    expect((row.data as { value: string }).value).toBe("1000000");
    expect((row.data as { topics: number[] }).topics).toEqual([42]);
  });

  it("stores an undecodable event with raw XDR, logs a warning with event id and ledger, and does not block later events", async () => {
    const inserted: Array<{ eventId: string; ledger: number; txHash: string; contract: string; topic: string; data: any }> = [];
    const db = fakeDb({ lastLedger: 5000, inserted });

    const goodTopic = [nativeToScVal("draw", { type: "symbol" })];
    const goodValue = nativeToScVal(500_000n, { type: "i128" });

    // Poison event with value that makes scValToNative throw
    const badValue = {
      toXDR: () => "cG9pc29uLXhkcg==",
      get type(): never {
        throw new Error("unsupported ScVal type");
      },
    } as any;

    const warnSpy = vi.fn();
    const mockLogger = {
      warn: warnSpy,
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    const getEvents = vi.fn().mockResolvedValue({
      latestLedger: 5010,
      events: [
        {
          id: "0000005001-0000000001",
          ledger: 5001,
          txHash: "hash-bad",
          contractId: "CCONTRACT1",
          topic: [nativeToScVal("unknown_type", { type: "symbol" })],
          value: badValue,
        },
        {
          id: "0000005001-0000000002",
          ledger: 5001,
          txHash: "hash-good",
          contractId: "CCONTRACT1",
          topic: goodTopic,
          value: goodValue,
        },
      ],
    });
    const rpc = fakeRpc({ getEvents });

    const result = await pollOnce(db, rpc, ["CCONTRACT1"], undefined, mockLogger);

    expect(result.insertedCount).toBe(2);
    expect(inserted).toHaveLength(2);

    // First event is stored as undecodable
    const badRow = inserted[0];
    expect(badRow.eventId).toBe("0000005001-0000000001");
    expect(badRow.ledger).toBe(5001);
    expect(badRow.topic).toBe("undecodable");
    expect(badRow.data).toMatchObject({
      raw: "cG9pc29uLXhkcg==",
    });
    expect(badRow.data.error).toBeDefined();

    // Logger warned with eventId and ledger
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "0000005001-0000000001",
        ledger: 5001,
      }),
      expect.stringContaining("undecodable event"),
    );

    // Second event was NOT blocked and decoded properly
    const goodRow = inserted[1];
    expect(goodRow.eventId).toBe("0000005001-0000000002");
    expect(goodRow.ledger).toBe(5001);
    expect(goodRow.topic).toBe("draw");
    expect(goodRow.data).toMatchObject({
      value: "500000",
    });
  });

  it("stores topic 'unknown' when topics are empty or the first topic fails to decode", async () => {
    const inserted: Array<{
      eventId: string;
      ledger: number;
      txHash: string;
      contract: string;
      topic: string;
      data: any;
    }> = [];
    const db = fakeDb({ lastLedger: 5000, inserted });
    const value = nativeToScVal(123n, { type: "i128" });
    const badTopic = {
      toXDR: () => "YmFkLXRvcGlj",
      get type(): never {
        throw new Error("bad topic ScVal");
      },
    } as any;

    const getEvents = vi.fn().mockResolvedValue({
      latestLedger: 5002,
      events: [
        {
          id: "0000005001-0000000010",
          ledger: 5001,
          txHash: "hash-empty-topic",
          contractId: "CCONTRACT1",
          topic: [],
          value,
        },
        {
          id: "0000005001-0000000011",
          ledger: 5001,
          txHash: "hash-bad-topic",
          contractId: "CCONTRACT1",
          topic: [badTopic, nativeToScVal(77, { type: "u32" })],
          value,
        },
      ],
    });
    const rpc = fakeRpc({ getEvents });

    const result = await pollOnce(db, rpc, ["CCONTRACT1"]);

    expect(result.insertedCount).toBe(2);
    expect(inserted).toHaveLength(2);
    expect(inserted[0]).toMatchObject({
      eventId: "0000005001-0000000010",
      ledger: 5001,
      txHash: "hash-empty-topic",
      contract: "CCONTRACT1",
      topic: "unknown",
    });
    expect(inserted[0].data).toMatchObject({ value: "123", topics: [] });
    expect(inserted[1]).toMatchObject({
      eventId: "0000005001-0000000011",
      ledger: 5001,
      txHash: "hash-bad-topic",
      contract: "CCONTRACT1",
      topic: "unknown",
    });
    expect(inserted[1].data).toMatchObject({ value: "123", topics: [77] });
  });

  it("first run: cold starts and records indexer_cursor at latestLedger", async () => {
    const cursors: Array<{ id: string; lastLedger: number }> = [];
    const db = fakeDb({ lastLedger: null, cursors });
    const rpc = fakeRpc({
      getLatestLedger: vi.fn().mockResolvedValue({ sequence: 8000 }),
      getEvents: vi.fn().mockResolvedValue({ latestLedger: 8000, events: [] }),
    });

    const result = await pollOnce(db, rpc, ["C1"]);
    expect(result.fromLedger).toBe(7000);
    expect(cursors).toEqual([{ id: "default", lastLedger: 8000 }]);
  });

  it("warm start without a cursor row: falls back to chain_event max ledger and writes cursor", async () => {
    const cursors: Array<{ id: string; lastLedger: number }> = [];
    const db = fakeDb({ lastLedger: 6500, cursors });
    const getEvents = vi.fn().mockResolvedValue({ latestLedger: 6520, events: [] });
    const rpc = fakeRpc({ getEvents });

    const result = await pollOnce(db, rpc, ["C1"]);
    expect(getEvents).toHaveBeenCalledWith(expect.objectContaining({ startLedger: 6501 }));
    expect(result.fromLedger).toBe(6501);
    expect(cursors).toEqual([{ id: "default", lastLedger: 6520 }]);
  });

  it("warm start with a cursor row: resumes from cursor.lastLedger + 1", async () => {
    const cursors = [{ id: "default", lastLedger: 9100 }];
    const db = fakeDb({ lastLedger: 4000, cursors }); // chain_event is older than cursor
    const getEvents = vi.fn().mockResolvedValue({ latestLedger: 9110, events: [] });
    const rpc = fakeRpc({ getEvents });

    const result = await pollOnce(db, rpc, ["C1"]);
    expect(getEvents).toHaveBeenCalledWith(expect.objectContaining({ startLedger: 9101 }));
    expect(result.fromLedger).toBe(9101);
    expect(cursors[0].lastLedger).toBe(9110);
  });

  it("advances cursor during quiet periods with 0 events returned", async () => {
    const cursors = [{ id: "default", lastLedger: 10000 }];
    const db = fakeDb({ lastLedger: null, cursors });
    const getEvents = vi.fn().mockResolvedValue({ latestLedger: 10025, events: [] });
    const rpc = fakeRpc({ getEvents });

    const result = await pollOnce(db, rpc, ["C1"]);
    expect(result.insertedCount).toBe(0);
    expect(cursors[0].lastLedger).toBe(10025);

    // Next poll resumes from the updated cursor
    const nextGetEvents = vi.fn().mockResolvedValue({ latestLedger: 10030, events: [] });
    await pollOnce(db, fakeRpc({ getEvents: nextGetEvents }), ["C1"]);
    expect(nextGetEvents).toHaveBeenCalledWith(expect.objectContaining({ startLedger: 10026 }));
    expect(cursors[0].lastLedger).toBe(10030);
  });

  it("resumes from cursorLedger + 1 without querying database max(ledger) when cursorLedger is provided", async () => {
    const selectSpy = vi.fn(() => ({
      from: () => Promise.resolve([{ maxLedger: 100 }]),
    }));
    const db = {
      select: selectSpy,
      insert: () => ({
        values: () => Object.assign(Promise.resolve(), { onConflictDoNothing: () => Promise.resolve() }),
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;

    const getEvents = vi.fn().mockResolvedValue({ latestLedger: 550, events: [] });
    const rpc = fakeRpc({ getEvents });

    const result = await pollOnce(db, rpc, ["CCONTRACT1"], 500);

    // select was not called because cursorLedger was provided directly
    expect(selectSpy).not.toHaveBeenCalled();
    expect(getEvents).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 501 }),
    );
    expect(result.fromLedger).toBe(501);
    expect(result.latestLedger).toBe(550);
    expect(result.scannedUpTo).toBe(550);
  });

  it("clamps a resume cursor older than the RPC retention window instead of retrying forever", async () => {
    const db = fakeDb({ lastLedger: 1000, inserted: [] });
    const oldestLedger = 1200;

    // Mirrors Stellar RPC: a startLedger below the retained range is rejected outright.
    const getEvents = vi.fn(async (args: { startLedger: number }) => {
      if (args.startLedger < oldestLedger) {
        throw new Error(`startLedger must be within the ledger range: ${oldestLedger} - 5000`);
      }
      return { latestLedger: 5000, events: [] };
    });
    const rpc = fakeRpc({
      getEvents,
      getHealth: vi
        .fn()
        .mockResolvedValue({ latestLedger: 5000, oldestLedger, ledgerRetentionWindow: 120960 }),
    });

    const result = await pollOnce(db, rpc, ["CCONTRACT1"]);

    expect(getEvents).toHaveBeenCalledWith(expect.objectContaining({ startLedger: oldestLedger }));
    expect(result.fromLedger).toBe(oldestLedger);
    expect(result.skippedFrom).toBe(1001);
    expect(result.skippedTo).toBe(1199);
    expect(result.scannedUpTo).toBe(5000);
  });

  it("records the lost ledger range in chain_event_gap", async () => {
    const inserted: unknown[] = [];
    const db = fakeDb({ lastLedger: 1000, inserted });
    const rpc = fakeRpc({
      getHealth: vi
        .fn()
        .mockResolvedValue({ latestLedger: 5000, oldestLedger: 1200, ledgerRetentionWindow: 120960 }),
    });

    await pollOnce(db, rpc, ["CCONTRACT1"]);

    expect(inserted).toEqual([{ fromLedger: 1001, toLedger: 1199 }]);
  });

  it("records no gap when the resume cursor is still within RPC retention", async () => {
    const inserted: unknown[] = [];
    const db = fakeDb({ lastLedger: 1000, inserted });

    await pollOnce(db, fakeRpc(), ["CCONTRACT1"]);

    expect(inserted).toEqual([]);
  });
});

describe("computeRpcLag", () => {
  it("reports zero lag and not lagging when lastScannedLedger is undefined", () => {
    const result = computeRpcLag(5000, undefined, 12);
    expect(result).toEqual({ lagLedgers: 0, isLagging: false });
  });

  it("reports not lagging when difference is at or below threshold", () => {
    expect(computeRpcLag(5012, 5000, 12)).toEqual({ lagLedgers: 12, isLagging: false });
    expect(computeRpcLag(5001, 5000, 12)).toEqual({ lagLedgers: 1, isLagging: false });
    expect(computeRpcLag(5000, 5000, 12)).toEqual({ lagLedgers: 0, isLagging: false });
  });

  it("reports lagging when difference exceeds threshold", () => {
    expect(computeRpcLag(5013, 5000, 12)).toEqual({ lagLedgers: 13, isLagging: true });
    expect(computeRpcLag(5120, 5000, 12)).toEqual({ lagLedgers: 120, isLagging: true });
  });
});

describe("runIndexerCycle", () => {
  it("does not fire rpc_lag_high during a long quiet period when indexer is caught up", async () => {
    const db = fakeDb({ lastLedger: 4000, inserted: [] });
    const alerter = { fire: vi.fn() };
    const getEvents = vi.fn().mockResolvedValue({ latestLedger: 5000, events: [] });
    const rpc = fakeRpc({
      getEvents,
      getLatestLedger: vi.fn().mockResolvedValue({ sequence: 5000 }),
    });
    const state: IndexerState = {};

    // Cycle 1: initial run catches up to tip 5000 (chain quiet, no events)
    await runIndexerCycle(db, rpc, ["CCONTRACT1"], state, alerter, 12);
    expect(state.lastScannedLedger).toBe(5000);
    expect(alerter.fire).not.toHaveBeenCalled();

    // Cycle 2: 1 ledger later on quiet chain
    rpc.getLatestLedger = vi.fn().mockResolvedValue({ sequence: 5001 });
    getEvents.mockResolvedValue({ latestLedger: 5001, events: [] });
    await runIndexerCycle(db, rpc, ["CCONTRACT1"], state, alerter, 12);
    expect(state.lastScannedLedger).toBe(5001);
    expect(alerter.fire).not.toHaveBeenCalled();
    // Verify it asked for 5001, not DB's 4001
    expect(getEvents).toHaveBeenLastCalledWith(expect.objectContaining({ startLedger: 5001 }));

    // Cycle 3: simulate 120 ledgers of quiet chain (10 minutes) where poller kept up to ledger 5119
    state.lastScannedLedger = 5119;
    rpc.getLatestLedger = vi.fn().mockResolvedValue({ sequence: 5120 });
    getEvents.mockResolvedValue({ latestLedger: 5120, events: [] });
    await runIndexerCycle(db, rpc, ["CCONTRACT1"], state, alerter, 12);
    expect(state.lastScannedLedger).toBe(5120);
    expect(alerter.fire).not.toHaveBeenCalled();
    expect(getEvents).toHaveBeenLastCalledWith(expect.objectContaining({ startLedger: 5120 }));
  });

  it("fires rpc_lag_high when RPC tip is far ahead of what has been scanned", async () => {
    const db = fakeDb({ lastLedger: 5000, inserted: [] });
    const alerter = { fire: vi.fn() };
    const getEvents = vi.fn().mockResolvedValue({ latestLedger: 5025, events: [] });
    const rpc = fakeRpc({
      getEvents,
      getLatestLedger: vi.fn().mockResolvedValue({ sequence: 5025 }), // 25 ledgers ahead of 5000
    });
    const state: IndexerState = { lastScannedLedger: 5000 };

    await runIndexerCycle(db, rpc, ["CCONTRACT1"], state, alerter, 12);

    expect(alerter.fire).toHaveBeenCalledTimes(1);
    expect(alerter.fire).toHaveBeenCalledWith("rpc_lag_high", {
      lagLedgers: 25,
      latestLedger: 5025,
      lastScannedLedger: 5000,
      lastIngestedFrom: 5000,
    });
    expect(state.lastScannedLedger).toBe(5025);
  });

  it("fires event_gap_skipped when the resume cursor is older than the RPC retention window", async () => {
    const db = fakeDb({ lastLedger: 5000, inserted: [] });
    const alerter = { fire: vi.fn() };
    const rpc = fakeRpc({
      getHealth: vi
        .fn()
        .mockResolvedValue({ latestLedger: 5000, oldestLedger: 4800, ledgerRetentionWindow: 120960 }),
    });
    const state: IndexerState = { lastScannedLedger: 4700 };

    await runIndexerCycle(db, rpc, ["CCONTRACT1"], state, alerter, 10000);

    expect(alerter.fire).toHaveBeenCalledWith("event_gap_skipped", {
      fromLedger: 4701,
      toLedger: 4799,
    });
    expect(state.lastScannedLedger).toBe(5000);
  });
});

describe("withRetry", () => {
  it("returns the first successful result after transient failures", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockRejectedValueOnce(new Error("429"))
      .mockResolvedValue("ok");

    await expect(withRetry(fn, { baseDelayMs: 1 })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("gives up after the configured attempts and rethrows the last error", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("503 rpc down"));

    await expect(withRetry(fn, { attempts: 3, baseDelayMs: 1 })).rejects.toThrow("503 rpc down");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("throws a non-retryable error after exactly one attempt", async () => {
    const permanent = Object.assign(new Error("invalid params: startLedger out of range"), {
      status: 400,
    });
    const fn = vi.fn().mockRejectedValue(permanent);

    await expect(withRetry(fn, { attempts: 4, baseDelayMs: 1 })).rejects.toBe(permanent);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not retry a JSON-RPC invalid-params error", async () => {
    const fn = vi.fn().mockRejectedValue({ code: -32602, message: "invalid params" });

    await expect(withRetry(fn, { attempts: 4, baseDelayMs: 1 })).rejects.toEqual({
      code: -32602,
      message: "invalid params",
    });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["HTTP 429", Object.assign(new Error("too many requests"), { status: 429 })],
    ["HTTP 503", Object.assign(new Error("service unavailable"), { response: { status: 503 } })],
    ["network error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    ["timeout", Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" })],
  ])("retries a transient %s", async (_label, err) => {
    const fn = vi.fn().mockRejectedValueOnce(err).mockResolvedValue("ok");

    await expect(withRetry(fn, { attempts: 2, baseDelayMs: 1 })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("honors a custom isRetryable predicate over the default", async () => {
    const fn = vi.fn().mockRejectedValue(Object.assign(new Error("unavailable"), { status: 503 }));

    await expect(
      withRetry(fn, { attempts: 4, baseDelayMs: 1, isRetryable: () => false }),
    ).rejects.toThrow("unavailable");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("keeps jittered delays within the backoff cap", async () => {
    vi.useFakeTimers();
    try {
      const fn = vi
        .fn()
        .mockRejectedValueOnce(new Error("503"))
        .mockRejectedValueOnce(new Error("503"))
        .mockResolvedValue("ok");
      // random() = 0.5 => delays of 50ms (cap 100) then 100ms (cap 200).
      const promise = withRetry(fn, { attempts: 3, baseDelayMs: 100, random: () => 0.5 });

      await vi.advanceTimersByTimeAsync(49);
      expect(fn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fn).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(99);
      expect(fn).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toBe("ok");
      expect(fn).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never delays past the cap even when random returns its maximum", async () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn().mockRejectedValueOnce(new Error("503")).mockResolvedValue("ok");
      const promise = withRetry(fn, { attempts: 2, baseDelayMs: 100, random: () => 1 });

      await vi.advanceTimersByTimeAsync(100);
      await expect(promise).resolves.toBe("ok");
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("indexer metrics", () => {
  it("emits lag, events_per_poll, and poll_duration_ms via the provided MetricsSink", async () => {
    const db = fakeDb({ lastLedger: 100 });
    const rpc = fakeRpc({
      getLatestLedger: vi.fn().mockResolvedValue({ sequence: 107 }),
      getEvents: vi.fn().mockResolvedValue({ latestLedger: 107, events: [] }),
    });
    const alerter = { fire: vi.fn() };
    const sink = { increment: vi.fn(), gauge: vi.fn(), timing: vi.fn() };
    const state = { lastScannedLedger: 100 };

    await runIndexerCycle(db, rpc, ["C1"], state, alerter, 12, sink);

    expect(sink.gauge).toHaveBeenCalledWith("indexer.lag_ledgers", 7);
    expect(sink.gauge).toHaveBeenCalledWith("indexer.events_per_poll", 0);
    expect(sink.gauge).toHaveBeenCalledWith("indexer.latest_ledger", 107);
    expect(sink.timing).toHaveBeenCalledWith("indexer.poll_duration_ms", expect.any(Number));
    expect(sink.increment).not.toHaveBeenCalledWith("indexer.rpc_errors");
  });

  it("increments indexer.rpc_errors when a cycle fails", async () => {
    const db = fakeDb({ lastLedger: 100 });
    const rpc = fakeRpc({
      getLatestLedger: vi.fn().mockRejectedValue(new Error("RPC down")),
    });
    const alerter = { fire: vi.fn() };
    const sink = { increment: vi.fn(), gauge: vi.fn(), timing: vi.fn() };
    const state = { lastScannedLedger: 100 };

    await expect(runIndexerCycle(db, rpc, ["C1"], state, alerter, 12, sink)).rejects.toThrow("RPC down");
    expect(sink.increment).toHaveBeenCalledWith("indexer.rpc_errors");
  });
});
