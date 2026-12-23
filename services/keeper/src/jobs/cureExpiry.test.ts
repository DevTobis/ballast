import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schema } from "@ballast/db";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

const { submitMock } = vi.hoisted(() => ({ submitMock: vi.fn() }));

vi.mock("@ballast/operator-signing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ballast/operator-signing")>();
  return { ...actual, submitSignedTx: submitMock };
});

const { runCureExpiryJob } = await import("./cureExpiry.js");

/**
 * Selects return the table's fixture rows. With `marginEventsByLine`, a margin event `where`
 * selects rows for the bound credit line ID. `orderBy` and `limit` return the selected rows,
 * and `insert` and `update` calls are recorded.
 */
function makeDb(
  rows: Map<unknown, unknown[]>,
  options?: {
    onWrite?: (action: string, table: unknown) => void;
    throwOnTable?: unknown;
    marginEventsByLine?: Map<string, unknown[]>;
  },
) {
  const inserted: Array<{ table: unknown; values: any }> = [];
  const updated: Array<{ table: unknown; set: any }> = [];
  const dialect = new PgDialect();
  const chain = (table: unknown, data = rows.get(table) ?? []): any => {
    const promise: any = Promise.resolve(data);
    promise.where = (predicate: SQL) => {
      if (table === schema.marginEvent && options?.marginEventsByLine) {
        const [lineId] = dialect.sqlToQuery(predicate).params;
        return chain(table, typeof lineId === "string" ? options.marginEventsByLine.get(lineId) ?? [] : []);
      }
      return promise;
    };
    promise.orderBy = () => promise;
    promise.limit = () => promise;
    return promise;
  };
  const createTx = (txRows: Map<unknown, unknown[]>, txInserted: any[], txUpdated: any[]) => ({
    select: () => ({ from: (table: unknown) => chain(table) }),
    insert: (table: unknown) => ({
      values: async (values: unknown) => {
        if (options?.throwOnTable === table) {
          throw new Error(`simulated failure writing to table`);
        }
        options?.onWrite?.("insert", table);
        txInserted.push({ table, values });
        const list = txRows.get(table) ?? [];
        list.push(values);
        txRows.set(table, list);
      },
    }),
    update: (table: unknown) => ({
      set: (set: unknown) => ({
        where: async () => {
          if (options?.throwOnTable === table) {
            throw new Error(`simulated failure updating table`);
          }
          options?.onWrite?.("update", table);
          txUpdated.push({ table, set });
        },
      }),
    }),
  });

  const db: any = {
    ...createTx(rows, inserted, updated),
    transaction: async (fn: any) => {
      const stageRows = new Map(Array.from(rows.entries()).map(([k, v]) => [k, [...v]]));
      const stageInserted: any[] = [];
      const stageUpdated: any[] = [];
      const tx = createTx(stageRows, stageInserted, stageUpdated);
      const res = await fn(tx);
      for (const [k, v] of stageRows.entries()) {
        rows.set(k, v);
      }
      inserted.push(...stageInserted);
      updated.push(...stageUpdated);
      return res;
    },
  };
  return { db, inserted, updated };
}

const signer = {
  publicKey: vi.fn().mockReturnValue("GKEEPER"),
  sign: vi.fn().mockImplementation(async (xdr: string) => `signed:${xdr}`),
};

const LINE = { id: "line-1", lenderId: "lender-party", cureWindowS: 60, contractLineId: "42", status: "open" };
const longAgo = () => new Date(Date.now() - 3_600_000);

function fixtures(marginEvents: unknown[], line: unknown = LINE) {
  return new Map<unknown, unknown[]>([
    [schema.creditLine, [line]],
    [schema.marginEvent, marginEvents],
    [schema.partyAccount, [{ partyId: "lender-party", stellarAccount: "GLENDER" }]],
    [
      schema.pledge,
      [
        { id: "pledge-1", assetId: "asset-1", units: "100.0000000", status: "active" },
        { id: "pledge-2", assetId: "asset-1", units: "50.0000000", status: "active" },
      ],
    ],
    [schema.asset, [{ id: "asset-1", contractC: "CASSET" }]],
  ]);
}

function clients(view: object, onChain: object, heldUnits: bigint = 1_500_000_000n) {
  return {
    creditLine: {
      ltv: vi.fn().mockResolvedValue(view),
      line: vi.fn().mockResolvedValue(onChain),
      poke: vi.fn().mockResolvedValue("poke-xdr"),
      liquidate: vi.fn().mockResolvedValue("liquidate-xdr"),
    },
    vault: { liquidate: vi.fn().mockResolvedValue("vault-xdr"), positionUnits: vi.fn().mockResolvedValue(heldUnits) },
  };
}

const run = (db: any, c: ReturnType<typeof clients>) =>
  runCureExpiryJob(db, c.creditLine as any, c.vault as any, signer as any);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  submitMock.mockReset();
  let n = 0;
  submitMock.mockImplementation(async () => ({ hash: `hash-${++n}`, status: "SUCCESS" }));
  process.env.STELLAR_RPC_URL = "http://localhost:8000/soroban/rpc";
  process.env.STELLAR_HORIZON_URL = "http://localhost:8000";
  process.env.STELLAR_NETWORK_PASSPHRASE = "Standalone Network ; February 2017";
});

describe("runCureExpiryJob", () => {
  it("leaves a healthy line alone without reading the chain", async () => {
    const { db } = makeDb(fixtures([{ toState: "Healthy", createdAt: longAgo() }]));
    const c = clients({}, {});

    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(c.creditLine.ltv).not.toHaveBeenCalled();
  });

  it("skips a line with no contractLineId without reading the chain", async () => {
    const { db } = makeDb(
      fixtures([{ toState: "Liquidation", createdAt: longAgo() }], { ...LINE, contractLineId: null }),
    );
    const c = clients({}, {});

    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(c.creditLine.ltv).not.toHaveBeenCalled();
    expect(c.creditLine.line).not.toHaveBeenCalled();
  });

  it("skips a line with no margin events without reading the chain", async () => {
    const { db } = makeDb(fixtures([]));
    const c = clients({}, {});

    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(c.creditLine.ltv).not.toHaveBeenCalled();
    expect(c.creditLine.line).not.toHaveBeenCalled();
  });

  it("leaves a line alone when the contract says it has recovered since the recorded event", async () => {
    const { db } = makeDb(fixtures([{ toState: "Liquidation", createdAt: longAgo() }]));
    const c = clients({ state: "Healthy", priceStatus: "Ok" }, { status: "Open", breachLedger: null });

    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("does not liquidate a line that is only at margin-call level, even past its cure window", async () => {
    const { db } = makeDb(fixtures([{ toState: "MarginCall", createdAt: longAgo() }]));
    const c = clients({ state: "MarginCall", priceStatus: "Ok" }, { status: "Open", breachLedger: null });

    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(c.creditLine.liquidate).not.toHaveBeenCalled();
  });

  it.each(["Stale", "Degraded"] as const)(
    "skips a line in Liquidation state when priceStatus is %s without poking or liquidating",
    async (priceStatus) => {
      const { db } = makeDb(fixtures([{ toState: "Liquidation", createdAt: longAgo() }]));
      const c = clients(
        { state: "Liquidation", priceStatus },
        { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" },
      );

      expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
      expect(c.creditLine.poke).not.toHaveBeenCalled();
      expect(c.creditLine.liquidate).not.toHaveBeenCalled();
      expect(submitMock).not.toHaveBeenCalled();
    },
  );

  it("pokes to arm the breach flag first, and liquidates nothing in that run", async () => {
    const { db } = makeDb(fixtures([{ toState: "Liquidation", createdAt: longAgo() }]));
    const c = clients({ state: "Liquidation", priceStatus: "Ok" }, { status: "Open", breachLedger: null });

    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(c.creditLine.poke).toHaveBeenCalledWith(42n, "GKEEPER");
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(c.creditLine.liquidate).not.toHaveBeenCalled();
  });

  it("waits out the cure window, counted from the start of the unhealthy stretch", async () => {
    const { db } = makeDb(
      fixtures([
        { toState: "Liquidation", createdAt: new Date() },
        { toState: "MarginCall", createdAt: new Date(Date.now() - 10_000) }, // 10s into a 60s window
        { toState: "Healthy", createdAt: longAgo() },
      ]),
    );
    const c = clients({ state: "Liquidation", priceStatus: "Ok" }, { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" });

    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("liquidates at exactly breachStart + cureWindowS and skips 1ms earlier", async () => {
    vi.useFakeTimers();
    const breachStart = new Date("2026-01-01T00:00:00.000Z");
    const windowMs = LINE.cureWindowS * 1000;

    // 1ms before expiry -> skipped
    vi.setSystemTime(new Date(breachStart.getTime() + windowMs - 1));
    const before = makeDb(
      fixtures([{ toState: "Liquidation", createdAt: breachStart }]),
    );
    const cBefore = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" },
    );
    expect(await run(before.db, cBefore)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(submitMock).not.toHaveBeenCalled();

    // Exactly at expiry -> liquidated
    vi.setSystemTime(new Date(breachStart.getTime() + windowMs));
    const at = makeDb(
      fixtures([{ toState: "Liquidation", createdAt: breachStart }]),
    );
    const cAt = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" },
    );
    expect(await run(at.db, cAt)).toEqual({ processed: 1, skipped: 0, errors: [] });
    expect(cAt.creditLine.liquidate).toHaveBeenCalledWith("GKEEPER", 42n, "transfer");
  });

  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
  const armed = () =>
    clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" },
    );
  // Newest first. A 1500s window has run out only when counted from the margin call 30 minutes ago.
  const flapping = () => [
    { toState: "Liquidation", createdAt: minutesAgo(0) },
    { toState: "MarginCall", createdAt: minutesAgo(5) },
    { toState: "Liquidation", createdAt: minutesAgo(20) },
    { toState: "MarginCall", createdAt: minutesAgo(30) },
    { toState: "Healthy", createdAt: minutesAgo(120) },
  ];

  it("does not restart the cure clock when a line flips between MarginCall and Liquidation", async () => {
    const { db } = makeDb(fixtures(flapping(), { ...LINE, cureWindowS: 1500 }));
    const c = armed();

    expect(await run(db, c)).toEqual({ processed: 1, skipped: 0, errors: [] });
    expect(c.creditLine.liquidate).toHaveBeenCalledWith("GKEEPER", 42n, "transfer");
  });

  it("restarts the cure clock after a Healthy event in the middle of the history", async () => {
    const events = flapping();
    events.splice(2, 0, { toState: "Healthy", createdAt: minutesAgo(10) });
    const { db } = makeDb(fixtures(events, { ...LINE, cureWindowS: 1500 }));
    const c = armed();

    // The stretch now starts 5 minutes ago, still inside the window.
    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(c.creditLine.liquidate).not.toHaveBeenCalled();
  });

  it("in a dry run, stops a liquidation at its first call and writes nothing", async () => {
    vi.stubEnv("KEEPER_DRY_RUN", "true");
    signer.sign.mockClear();
    const { db, inserted, updated } = makeDb(
      fixtures([
        { toState: "Liquidation", createdAt: new Date() },
        { toState: "MarginCall", createdAt: longAgo() },
      ]),
    );
    const c = clients({ state: "Liquidation", priceStatus: "Ok" }, { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" });

    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });

    expect(c.creditLine.liquidate).toHaveBeenCalledWith("GKEEPER", 42n, "transfer");
    // The vault leg is only valid once the credit line is liquidating, so the run stops before it.
    expect(c.vault.liquidate).not.toHaveBeenCalled();
    expect(signer.sign).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
    expect(updated).toEqual([]);
  });

  it("liquidates an armed, confirmed breach past its cure window and sends the collateral to the lender", async () => {
    const { db, inserted, updated } = makeDb(
      fixtures([
        { toState: "Liquidation", createdAt: new Date() },
        // The stretch began with this margin call an hour ago, so the window is long gone even
        // though the latest event is fresh.
        { toState: "MarginCall", createdAt: longAgo() },
      ]),
    );
    const c = clients({ state: "Liquidation", priceStatus: "Ok" }, { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" });

    expect(await run(db, c)).toEqual({ processed: 1, skipped: 0, errors: [] });

    expect(c.creditLine.liquidate).toHaveBeenCalledWith("GKEEPER", 42n, "transfer");
    // Both pledges are of one asset: one vault call for their 150 units combined.
    expect(c.vault.liquidate).toHaveBeenCalledTimes(1);
    expect(c.vault.liquidate).toHaveBeenCalledWith("GKEEPER", 42n, "CASSET", 1_500_000_000n, "GLENDER");

    expect(updated.filter((u) => u.table === schema.pledge)).toHaveLength(2);
    expect(updated).toContainEqual({ table: schema.creditLine, set: { status: "liquidating" } });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].values).toMatchObject({
      creditLineId: "line-1",
      route: "transfer",
      units: "150.0000000",
      txHashes: ["hash-1", "hash-2"],
    });
  });

  it("liquidates a line with contract ID 0 past its cure window", async () => {
    const { db } = makeDb(
      fixtures([{ toState: "Liquidation", createdAt: longAgo() }], { ...LINE, contractLineId: "0" }),
    );
    const c = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Open", breachLedger: 100, asset: "CASSET", pledgedUnits: 1_500_000_000n },
    );

    expect(await run(db, c)).toEqual({ processed: 1, skipped: 0, errors: [] });
    expect(c.creditLine.ltv).toHaveBeenCalledWith(0n);
    expect(c.creditLine.line).toHaveBeenCalledWith(0n);
    expect(c.creditLine.liquidate).toHaveBeenCalledWith("GKEEPER", 0n, "transfer");
  });

  it("waits for sync-collateral when the credit line's figure differs from what the vault holds", async () => {
    const { db, inserted } = makeDb(fixtures([{ toState: "Liquidation", createdAt: longAgo() }]));
    // The vault holds 150 units but the credit line still counts 100.
    const c = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Open", breachLedger: 100, pledgedUnits: 1_000_000_000n, asset: "CASSET" },
      1_500_000_000n,
    );

    expect(await run(db, c)).toEqual({ processed: 0, skipped: 1, errors: [] });
    expect(c.creditLine.liquidate).not.toHaveBeenCalled();
    expect(c.vault.liquidate).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);
  });

  it("resumes at the vault when the line is already Liquidating on-chain", async () => {
    const { db, updated } = makeDb(fixtures([{ toState: "Liquidation", createdAt: new Date() }]));
    const c = clients({ state: "Liquidation", priceStatus: "Ok" }, { status: "Liquidating", breachLedger: 100, asset: "CASSET" });

    expect(await run(db, c)).toEqual({ processed: 1, skipped: 0, errors: [] });
    expect(c.creditLine.liquidate).not.toHaveBeenCalled();
    expect(c.vault.liquidate).toHaveBeenCalledTimes(1);
    expect(updated).toContainEqual({ table: schema.creditLine, set: { status: "liquidating" } });
  });

  it("books a liquidation whose vault transfer already happened in an earlier, interrupted run", async () => {
    const { db, inserted, updated } = makeDb(fixtures([{ toState: "Liquidation", createdAt: new Date() }]));
    const c = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Liquidating", breachLedger: 100, asset: "CASSET" },
      0n, // nothing left in the vault
    );

    expect(await run(db, c)).toEqual({ processed: 1, skipped: 0, errors: [] });
    expect(c.vault.liquidate).not.toHaveBeenCalled();
    expect(updated).toContainEqual({ table: schema.creditLine, set: { status: "liquidating" } });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].table).toBe(schema.liquidation);
    expect(inserted[0].values.units).toBe("150.0000000");
    expect(inserted[0].values.txHashes).toEqual([]);
  });

  it("does not book a zero-unit liquidation when a resumed run has no active pledges to recover units from", async () => {
    const rows = fixtures([{ toState: "Liquidation", createdAt: new Date() }]);
    rows.set(schema.pledge, []);
    const { db, inserted, updated } = makeDb(rows);
    const c = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Liquidating", breachLedger: 100, asset: "CASSET" },
      0n,
    );

    const result = await run(db, c);

    expect(result.processed).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(inserted).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });

  it("errors without submitting anything when the lender has no stellar account on file", async () => {
    const rows = fixtures([{ toState: "Liquidation", createdAt: longAgo() }]);
    rows.set(schema.partyAccount, []);
    const { db, inserted, updated } = makeDb(rows);
    // Armed, past its cure window and the vault agrees on units: only the missing account stops it.
    const c = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" },
    );

    expect(await run(db, c)).toEqual({
      processed: 0,
      skipped: 0,
      errors: [{ id: "line-1", message: "no stellar account on file for lender lender-party" }],
    });
    expect(c.creditLine.liquidate).not.toHaveBeenCalled();
    expect(c.vault.liquidate).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });

  it("records an error and books nothing when a submission fails", async () => {
    const { db, inserted } = makeDb(fixtures([{ toState: "Liquidation", createdAt: longAgo() }]));
    const c = clients({ state: "Liquidation", priceStatus: "Ok" }, { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" });
    submitMock.mockRejectedValue(new Error("rpc down"));

    const result = await run(db, c);

    expect(result.errors).toEqual([{ id: "line-1", message: "rpc down" }]);
    expect(inserted).toHaveLength(0);
  });

  it("still liquidates the next line when the first submission fails", async () => {
    const secondLine = { ...LINE, id: "line-2", contractLineId: "43" };
    const rows = fixtures([]);
    rows.set(schema.creditLine, [LINE, secondLine]);
    const { db, inserted } = makeDb(rows, {
      marginEventsByLine: new Map([
        [LINE.id, [{ toState: "Liquidation", createdAt: longAgo() }]],
        [secondLine.id, [{ toState: "Liquidation", createdAt: longAgo() }]],
      ]),
    });
    const c = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" },
    );
    submitMock.mockRejectedValueOnce(new Error("rpc down"));

    expect(await run(db, c)).toEqual({
      processed: 1,
      skipped: 0,
      errors: [{ id: "line-1", message: "rpc down" }],
    });
    expect(c.creditLine.liquidate.mock.calls).toEqual([
      ["GKEEPER", 42n, "transfer"],
      ["GKEEPER", 43n, "transfer"],
    ]);
    expect(c.vault.liquidate).toHaveBeenCalledTimes(1);
    expect(c.vault.liquidate).toHaveBeenCalledWith("GKEEPER", 43n, "CASSET", 1_500_000_000n, "GLENDER");
    expect(submitMock).toHaveBeenCalledTimes(3);
    expect(inserted.filter((i) => i.table === schema.liquidation).map((i) => i.values.creditLineId)).toEqual([
      "line-2",
    ]);
  });

  it("commits all three DB writes or none do when transaction fails on the last write", async () => {
    const { db, inserted, updated } = makeDb(
      fixtures([{ toState: "Liquidation", createdAt: longAgo() }]),
      { throwOnTable: schema.creditLine },
    );
    const c = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Open", breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" },
    );

    const result = await run(db, c);

    expect(result.errors).toEqual([
      { id: "line-1", message: "simulated failure updating table" },
    ]);
    expect(inserted).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });

  it("leaves exactly one liquidation row for the line on a second run after a simulated crash", async () => {
    const marginEvents = [{ toState: "Liquidation", createdAt: new Date() }];
    const fixs = fixtures(marginEvents);
    fixs.set(schema.liquidation, [
      {
        id: "liq-1",
        creditLineId: "line-1",
        route: "transfer",
        units: "150.0000000",
        txHashes: ["hash-1"],
        completedAt: new Date(),
      },
    ]);

    const { db, inserted, updated } = makeDb(fixs);
    const c = clients(
      { state: "Liquidation", priceStatus: "Ok" },
      { status: "Liquidating", breachLedger: 100, asset: "CASSET" },
      0n,
    );

    const result = await run(db, c);
    expect(result).toEqual({ processed: 1, skipped: 0, errors: [] });
    expect(inserted.filter((i) => i.table === schema.liquidation)).toHaveLength(0);
    expect(updated).toContainEqual({ table: schema.creditLine, set: { status: "liquidating" } });
    expect(fixs.get(schema.liquidation)).toHaveLength(1);
  });

  it("resumes at the vault on the next run when the vault call failed after CreditLine.liquidate landed", async () => {
    const rows = fixtures([{ toState: "Liquidation", createdAt: longAgo() }]);
    const { db, inserted, updated } = makeDb(rows);
    const view = { state: "Liquidation", priceStatus: "Ok" };
    const onChain = { breachLedger: 100, pledgedUnits: 1_500_000_000n, asset: "CASSET" };

    // Run 1: credit_line.liquidate lands, pledge_vault.liquidate is rejected.
    const first = clients(view, { ...onChain, status: "Open" });
    submitMock.mockReset();
    submitMock
      .mockResolvedValueOnce({ hash: "credit-hash", status: "SUCCESS" })
      .mockRejectedValueOnce(new Error("vault rpc down"));

    expect(await run(db, first)).toEqual({
      processed: 0,
      skipped: 0,
      errors: [{ id: "line-1", message: "vault rpc down" }],
    });
    expect(submitMock).toHaveBeenCalledTimes(2);
    expect(inserted).toEqual([]);
    expect(updated).toEqual([]);

    // Run 2: the chain says Liquidating and the vault still holds the collateral.
    const second = clients(view, { ...onChain, status: "Liquidating" });
    submitMock.mockReset();
    submitMock.mockResolvedValue({ hash: "vault-hash", status: "SUCCESS" });

    expect(await run(db, second)).toEqual({ processed: 1, skipped: 0, errors: [] });
    expect(second.creditLine.liquidate).not.toHaveBeenCalled();
    expect(second.vault.liquidate).toHaveBeenCalledWith("GKEEPER", 42n, "CASSET", 1_500_000_000n, "GLENDER");
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(updated).toContainEqual({ table: schema.creditLine, set: { status: "liquidating" } });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].values).toMatchObject({ units: "150.0000000", txHashes: ["vault-hash"] });
  });
});
