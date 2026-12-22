/**
 * Bridges "the API handed out unsigned XDR" and "the books reflect what happened on-chain" — see
 * the `tx_intent` table's doc comment in `@ballast/db` for why this exists. `recordIntent` runs
 * when a route builds a transaction; `settleIntent` runs once the network has a final status for
 * it and applies that intent's effect to Postgres exactly once.
 */
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { schema, type Database } from "@ballast/db";
import { scaledToDecimalString } from "@ballast/domain-types";
import { UNSIGNED_TX_TIMEOUT_S } from "@ballast/contract-clients";
import type { ChainGateway } from "./chain.js";
import type { ContractClients } from "./contract-clients.js";
import { outstandingDebt } from "./routes/helpers.js";

export type IntentKind =
  | "credit_line.open"
  | "credit_line.fund"
  | "credit_line.withdraw"
  | "credit_line.close_liquidated"
  | "credit_line.draw"
  | "credit_line.repay"
  | "pledge.create"
  | "pledge.release"
  | "exit.execute"
  | "repo.propose"
  | "repo.accept"
  | "repo.unwind"
  | "repo.top_up";

export interface IntentArgs {
  xdr: string;
  kind: IntentKind;
  /** The Postgres row this transaction is about (credit line, pledge, quote or trade id). */
  refId: string;
  partyId: string;
  payload?: Record<string, string>;
}

type IntentRow = typeof schema.txIntent.$inferSelect;

/**
 * Runs `fn` in one database transaction when the handle supports it, so a route that creates or
 * flips a business row and then records its intent either does both or neither. A pending row with
 * no intent behind it is never settled, expired or cleaned up: it stays in `/v1/positions` forever.
 */
export async function withTransaction<T>(db: Database, fn: (trx: Database) => Promise<T>): Promise<T> {
  if (typeof db.transaction === "function") {
    return db.transaction(async (trx) => fn(trx as unknown as Database));
  }
  return fn(db);
}

/** How long past its `maxTime` an unseen envelope is kept, to allow for ledger close and RPC lag. */
export const INTENT_EXPIRY_MARGIN_MS = 60_000;

/** The envelope's `timeBounds.maxTime`, or null when it has none or cannot be read. */
function parseEnvelopeExpiresAt(rawXdr: string): Date | null {
  try {
    // The passphrase only matters for hashing and signing; reading the time bounds needs neither.
    const tx = TransactionBuilder.fromXDR(rawXdr, Networks.TESTNET);
    if (!("timeBounds" in tx)) return null;
    const maxTimeS = Number(tx.timeBounds?.maxTime ?? 0);
    return Number.isFinite(maxTimeS) && maxTimeS > 0 ? new Date(maxTimeS * 1000) : null;
  } catch {
    return null;
  }
}

export async function recordIntent(db: Database, chain: ChainGateway, args: IntentArgs): Promise<string> {
  const txHash = chain.txHash(args.xdr);
  const expiresAt = parseEnvelopeExpiresAt(args.xdr);
  await db.insert(schema.txIntent).values({
    txHash,
    kind: args.kind,
    refId: args.refId,
    partyId: args.partyId,
    payload: args.payload ?? {},
    expiresAt,
  });
  return txHash;
}

export async function findIntent(db: Database, txHash: string): Promise<IntentRow | undefined> {
  const [intent] = await db.select().from(schema.txIntent).where(eq(schema.txIntent.txHash, txHash)).limit(1);
  return intent;
}

export interface SettleResult {
  txHash: string;
  kind: string;
  refId: string | null;
  status: "pending" | "settled" | "failed" | "expired";
  ledger: number | null;
}

function result(intent: IntentRow, status: SettleResult["status"], ledger: number | null): SettleResult {
  return { txHash: intent.txHash, kind: intent.kind, refId: intent.refId, status, ledger };
}

/** What a transaction that closed successfully means for the books. */
async function applySuccess(
  db: Database,
  contracts: ContractClients,
  intent: IntentRow,
  ledger: number,
  returnValue: unknown,
  contractState?: Record<string, unknown>,
): Promise<void> {
  const refId = intent.refId!;
  const payload = (intent.payload ?? {}) as Record<string, string>;

  switch (intent.kind as IntentKind) {
    case "credit_line.open":
      // `CreditLine::open` returns the new line's on-chain id.
      await db
        .update(schema.creditLine)
        .set({ contractLineId: String(returnValue), status: "open" })
        .where(eq(schema.creditLine.id, refId));
      return;

    case "credit_line.fund":
      return; // moves the lender's USDC into the contract; nothing in `credit_line` tracks it

    case "credit_line.withdraw":
      return; // moves USDC from the contract back to the lender; nothing in `credit_line` tracks it

    case "credit_line.close_liquidated": {
      // The contract values the collateral at the price frozen when the liquidation was confirmed;
      // the books take its recorded outcome rather than recomputing it.
      const [line] = await db.select().from(schema.creditLine).where(eq(schema.creditLine.id, refId)).limit(1);
      const record =
        (contractState?.liquidationRecord as any) ??
        (await contracts.creditLine.liquidationRecord(BigInt(line.contractLineId!)));
      const [liquidation] = await db
        .select()
        .from(schema.liquidation)
        .where(eq(schema.liquidation.creditLineId, refId))
        .orderBy(desc(schema.liquidation.startedAt))
        .limit(1);
      if (liquidation) {
        await db
          .update(schema.liquidation)
          .set({
            proceeds: scaledToDecimalString(BigInt(record.recovered)),
            shortfall: scaledToDecimalString(BigInt(record.shortfall)),
            // Idempotent: a retried settlement must not list the same hash twice.
            txHashes: (liquidation.txHashes ?? []).includes(intent.txHash)
              ? (liquidation.txHashes ?? [])
              : [...(liquidation.txHashes ?? []), intent.txHash],
            completedAt: new Date(),
          })
          .where(eq(schema.liquidation.id, liquidation.id));
      }
      await db
        .update(schema.creditLine)
        .set({ status: "closed", closedAt: new Date() })
        .where(eq(schema.creditLine.id, refId));
      return;
    }

    case "credit_line.draw":
      await db
        .insert(schema.draw)
        .values({ creditLineId: refId, amount: scaledToDecimalString(BigInt(payload.amount)), txHash: intent.txHash, ledger });
      return;

    case "credit_line.repay": {
      // `repay` pays accrued interest first, then principal, and returns nothing — so the split
      // is read back from the contract: whatever principal the line no longer owes is what this
      // repayment retired, and the rest of the amount was interest.
      const amount = BigInt(payload.amount);
      const [line] = await db.select().from(schema.creditLine).where(eq(schema.creditLine.id, refId)).limit(1);
      const before = await outstandingDebt(db, refId);
      const onChain =
        (contractState?.line as any) ??
        (await contracts.creditLine.line(BigInt(line.contractLineId!)));
      let principal = before - BigInt(onChain.drawn);
      if (principal < 0n) principal = 0n;
      if (principal > amount) principal = amount;
      await db.insert(schema.repayment).values({
        creditLineId: refId,
        principal: scaledToDecimalString(principal),
        interest: scaledToDecimalString(amount - principal),
        txHash: intent.txHash,
        ledger,
      });
      return;
    }

    case "pledge.create":
      await db.update(schema.pledge).set({ status: "active" }).where(eq(schema.pledge.id, refId));
      return;

    case "pledge.release":
      await db.update(schema.pledge).set({ status: "released" }).where(eq(schema.pledge.id, refId));
      return;

    case "exit.execute":
      await db.update(schema.exitQuote).set({ status: "filled" }).where(eq(schema.exitQuote.id, refId));
      await db.insert(schema.exitFill).values({ quoteId: refId, txHash: intent.txHash, payoutRoute: "direct" });
      return;

    case "repo.propose":
      await db
        .update(schema.repoTrade)
        .set({ contractTradeId: String(returnValue) })
        .where(eq(schema.repoTrade.id, refId));
      return;

    case "repo.accept":
      await db
        .update(schema.repoTrade)
        .set({ status: "settled", leg1Tx: intent.txHash, startLedger: ledger })
        .where(eq(schema.repoTrade.id, refId));
      return;

    case "repo.unwind":
      await db
        .update(schema.repoTrade)
        .set({ status: "unwound", leg2Tx: intent.txHash })
        .where(eq(schema.repoTrade.id, refId));
      return;

    case "repo.top_up": {
      // The contract decides whether the top-up was enough to cure; the books follow it.
      const [trade] = await db.select().from(schema.repoTrade).where(eq(schema.repoTrade.id, refId)).limit(1);
      const onChain =
        (contractState?.trade as any) ??
        (await contracts.repoDvp.trade(BigInt(trade.contractTradeId!)));
      await db
        .update(schema.repoTrade)
        .set({ units: scaledToDecimalString(BigInt(onChain.units)) })
        .where(eq(schema.repoTrade.id, refId));
      if (!onChain.pendingMarginCall) {
        await db
          .update(schema.repoMarginCall)
          .set({ curedAt: new Date() })
          .where(and(eq(schema.repoMarginCall.tradeId, refId), isNull(schema.repoMarginCall.curedAt)));
      }
      return;
    }
  }
}

/** Undoes the optimistic row a route wrote when it built a transaction that then failed. */
async function applyFailure(db: Database, intent: IntentRow): Promise<void> {
  const refId = intent.refId!;
  switch (intent.kind as IntentKind) {
    case "credit_line.open":
      await db.update(schema.creditLine).set({ status: "failed" }).where(eq(schema.creditLine.id, refId));
      return;
    case "pledge.create":
      await db.update(schema.pledge).set({ status: "failed" }).where(eq(schema.pledge.id, refId));
      return;
    case "pledge.release":
      await db.update(schema.pledge).set({ status: "active" }).where(eq(schema.pledge.id, refId));
      return;
    case "repo.propose":
      await db.update(schema.repoTrade).set({ status: "failed" }).where(eq(schema.repoTrade.id, refId));
      return;
    default:
      return;
  }
}

/** Hands the intent back as pending with the failure recorded, so the next sweep retries it. */
async function recordSettleError(db: Database, intent: IntentRow, err: unknown): Promise<void> {
  try {
    await db
      .update(schema.txIntent)
      .set({ status: "pending", error: err instanceof Error ? err.message : String(err) })
      .where(eq(schema.txIntent.txHash, intent.txHash));
  } catch {
    // ignore secondary error if db update fails
  }
}

/**
 * Asks the network how `intent`'s transaction ended and, the first time it has a final answer,
 * applies it. Safe to call repeatedly and concurrently: the `pending -> settled|failed` flip is
 * a conditional update inside a transaction alongside book changes, and only the caller that wins
 * it applies the effect.
 *
 * All external RPC and contract reads are performed before opening the database transaction so
 * the transaction is not held open across network calls.
 */
export async function settleIntent(
  db: Database,
  chain: ChainGateway,
  contracts: ContractClients,
  intent: IntentRow,
): Promise<SettleResult> {
  return (await settle(db, chain, contracts, intent)).result;
}

/**
 * `settleIntent`, also saying whether the network answered NOT_FOUND for the transaction. A
 * `pending` result alone doesn't say that: a lost claim race re-reads the row, which can still be
 * pending if the winner's book update failed.
 */
async function settle(
  db: Database,
  chain: ChainGateway,
  contracts: ContractClients,
  intent: IntentRow,
): Promise<{ result: SettleResult; notFound: boolean }> {
  if (intent.status !== "pending") {
    return { result: result(intent, intent.status as SettleResult["status"], intent.ledger), notFound: false };
  }

  const outcome = await chain.outcome(intent.txHash);
  if (outcome.status === "NOT_FOUND") {
    return { result: result(intent, "pending", null), notFound: true };
  }

  const next = outcome.status === "SUCCESS" ? "settled" : "failed";

  // Pre-read any on-chain contract data before starting the database transaction so we don't
  // keep a database transaction open during external network RPC calls.
  let contractState: Record<string, unknown> | undefined;
  try {
    if (outcome.status === "SUCCESS") {
      const refId = intent.refId!;
      switch (intent.kind as IntentKind) {
        case "credit_line.close_liquidated": {
          const [line] = await db.select().from(schema.creditLine).where(eq(schema.creditLine.id, refId)).limit(1);
          if (line?.contractLineId) {
            const record = await contracts.creditLine.liquidationRecord(BigInt(line.contractLineId));
            contractState = { liquidationRecord: record };
          }
          break;
        }
        case "credit_line.repay": {
          const [line] = await db.select().from(schema.creditLine).where(eq(schema.creditLine.id, refId)).limit(1);
          if (line?.contractLineId) {
            const onChain = await contracts.creditLine.line(BigInt(line.contractLineId));
            contractState = { line: onChain };
          }
          break;
        }
        case "repo.top_up": {
          const [trade] = await db.select().from(schema.repoTrade).where(eq(schema.repoTrade.id, refId)).limit(1);
          if (trade?.contractTradeId) {
            const onChain = await contracts.repoDvp.trade(BigInt(trade.contractTradeId));
            contractState = { trade: onChain };
          }
          break;
        }
      }
    }
  } catch (err) {
    await recordSettleError(db, intent, err);
    throw err;
  }

  const runWithDb = async (txDb: Database): Promise<SettleResult | null> => {
    const claimed = await txDb
      .update(schema.txIntent)
      .set({ status: next, ledger: outcome.ledger, settledAt: new Date() })
      .where(and(eq(schema.txIntent.txHash, intent.txHash), eq(schema.txIntent.status, "pending")))
      .returning();

    if (claimed.length === 0) {
      return null;
    }

    if (outcome.status === "SUCCESS") {
      await applySuccess(txDb, contracts, intent, outcome.ledger, outcome.returnValue, contractState);
    } else {
      await applyFailure(txDb, intent);
    }

    return result(intent, next, outcome.ledger);
  };

  try {
    let settleRes: SettleResult | null;
    if (typeof db.transaction === "function") {
      settleRes = await db.transaction(async (trx) => runWithDb(trx as unknown as Database));
    } else {
      settleRes = await runWithDb(db);
    }

    if (!settleRes) {
      const current = (await findIntent(db, intent.txHash)) ?? intent;
      return { result: result(current, current.status as SettleResult["status"], current.ledger), notFound: false };
    }

    return { result: settleRes, notFound: false };
  } catch (err) {
    await recordSettleError(db, intent, err);
    throw err;
  }
}

/** How long after it was built an unsubmitted transaction is written off (its envelope is only
 * valid for `UNSIGNED_TX_TIMEOUT_S`; the margin covers clock skew and a slow ledger close). */
export const INTENT_EXPIRY_MS = (UNSIGNED_TX_TIMEOUT_S + 120) * 1000;

/**
 * Settles every pending intent the network now has an answer for, and writes off the ones that
 * can no longer land. `POST /v1/tx/submit` settles the common case inline; this catches the rest
 * — a transaction signed and sent outside the API, a submit call that timed out before the
 * ledger closed, a transaction the customer built and never signed. Without it those would leave
 * a `pending` line or pledge on the books forever.
 */
export const SWEEP_BATCH_LIMIT = 200;
export const SWEEP_CONCURRENCY = 5;

export async function sweepPendingIntents(
  db: Database,
  chain: ChainGateway,
  contracts: ContractClients,
  now: number = Date.now(),
  options: { batchSize?: number; concurrency?: number } = {},
): Promise<{ settled: number; failed: number; expired: number; errors: number; remaining: number }> {
  const batchSize = options.batchSize ?? SWEEP_BATCH_LIMIT;
  const concurrency = Math.max(1, options.concurrency ?? SWEEP_CONCURRENCY);
  const tally = { settled: 0, failed: 0, expired: 0, errors: 0, remaining: 0 };

  const rows = await db
    .select()
    .from(schema.txIntent)
    .where(eq(schema.txIntent.status, "pending"))
    .orderBy(asc(schema.txIntent.createdAt))
    .limit(batchSize);

  const batch = rows.slice(0, batchSize);
  if (rows.length > batchSize) {
    tally.remaining = rows.length - batch.length;
  } else if (batch.length === batchSize) {
    const [countRow] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(schema.txIntent)
      .where(eq(schema.txIntent.status, "pending"));
    const total = (countRow as { total?: unknown } | undefined)?.total;
    if (typeof total === "number") {
      tally.remaining = Math.max(0, total - batch.length);
    }
  }

  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < batch.length) {
      const intent = batch[nextIdx++];
      // One intent the RPC chokes on, or whose book update fails, must not stop the sweep reaching
      // the others. It stays pending and is retried next sweep: a throw says nothing about whether
      // the transaction landed, so only a NOT_FOUND answer on this pass can write it off. NOT_FOUND
      // also covers a transaction older than the RPC's retention window, so a success that went
      // unswept for that long is still expired here.
      let status: SettleResult["status"] = "pending";
      let notFound = false;
      try {
        ({ result: { status }, notFound } = await settle(db, chain, contracts, intent));
      } catch {
        tally.errors++;
      }

      if (status === "settled") tally.settled++;
      else if (status === "failed") tally.failed++;
      else if (
        notFound &&
        (intent.expiresAt
          ? now > intent.expiresAt.getTime() + INTENT_EXPIRY_MARGIN_MS
          : now - intent.createdAt.getTime() > INTENT_EXPIRY_MS)
      ) {
        // The claim and the book update share a transaction, as in `settle`: a crash between them
        // would otherwise leave the intent `expired` with its line or pledge still `pending`, and
        // no later sweep would revisit it.
        const expire = async (txDb: Database): Promise<boolean> => {
          const claimed = await txDb
            .update(schema.txIntent)
            .set({ status: "expired", settledAt: new Date(now) })
            .where(and(eq(schema.txIntent.txHash, intent.txHash), eq(schema.txIntent.status, "pending")))
            .returning();
          if (claimed.length === 0) return false;
          await applyFailure(txDb, intent);
          return true;
        };
        try {
          const wroteOff =
            typeof db.transaction === "function"
              ? await db.transaction(async (trx) => expire(trx as unknown as Database))
              : await expire(db);
          if (wroteOff) tally.expired++;
        } catch {
          // Rolled back: the intent is still pending and the next sweep tries again.
          tally.errors++;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, () => worker()));
  return tally;
}
