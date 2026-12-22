/**
 * Keeps repo trades margined: opens a margin call when a settled trade's collateral no longer
 * covers its exposure, clears it when the price recovers, and closes the trade out when the
 * borrower has not cured it by the end of the cure window.
 *
 * Each run reads every settled trade's margin from the contract (`margin_view`, a free
 * simulation) and only submits a transaction when something has to change:
 *
 *  - in the margin-call band or worse with no call open  -> `call_margin` (starts the cure clock)
 *  - back under the band with a call open                -> `call_margin` (clears it)
 *  - call open, cure window over, still in the band      -> `default_close`
 *
 * `default_close` re-checks the position itself and refuses a cured one, so a price that
 * recovers between this job's read and its transaction cannot cost the borrower their collateral.
 * Every step is safe to repeat. A trade whose guarded price is not usable is left alone: a call
 * is never opened or defaulted on a price the PriceGuard does not stand behind.
 *
 * The reads for all trades run first, up to `KEEPER_READ_CONCURRENCY` at a time; the submissions and
 * DB writes then go one trade at a time. Both contract calls re-check the position on-chain, so a
 * read that is a few seconds old cannot make either one act on a trade that no longer needs it.
 *
 * Counts as: processed = `default_close` after the cure deadline, or `call_margin` opening or
 * clearing a call. skipped = no on-chain id; trade no longer Settled (a Defaulted one is still
 * reconciled into `repo_trade`); price not usable; healthy with no call, or a call still inside its
 * cure window. error = the trade threw.
 */
import { and, eq, isNull } from "drizzle-orm";
import { schema, type Database } from "@ballast/db";
import { scaledToDecimalString } from "@ballast/domain-types";
import type { RepoDvpClient } from "@ballast/contract-clients";
import type { KmsSigner } from "@ballast/operator-signing";
import { signAndSubmit, type NetworkSubmissionConfig } from "./submit.js";
import { mapWithConcurrency, readConcurrency } from "./pool.js";
import { emptyResult, recordRowError, type JobResult } from "./types.js";

const IN_CALL_BAND = new Set(["MarginCall", "Liquidation"]);

export async function runRepoMarginJob(
  db: Database,
  repoDvpClient: RepoDvpClient,
  signer: KmsSigner,
  now: Date = new Date(),
  /** RPC URL and passphrase from the keeper's startup config; omitted, the environment is read. */
  network?: NetworkSubmissionConfig,
): Promise<JobResult> {
  const result = emptyResult();
  const keeper = signer.publicKey();

  const settled = await db.select().from(schema.repoTrade).where(eq(schema.repoTrade.status, "settled"));
  const onChainTrades = settled.filter((trade) => {
    if (trade.contractTradeId) return true;
    result.skipped++;
    return false;
  });

  // Read phase: each trade's `trade` and `margin_view` reads are independent of every other trade's,
  // so up to KEEPER_READ_CONCURRENCY trades are read at once. Everything below stays serial.
  const reads = await mapWithConcurrency(onChainTrades, readConcurrency(), async (trade) => {
    const id = BigInt(trade.contractTradeId!);
    const onChain = await repoDvpClient.trade(id);
    const view = onChain.status === "Settled" ? await repoDvpClient.marginView(id) : null;
    return { onChain, view };
  });

  for (const [i, trade] of onChainTrades.entries()) {
    const read = reads[i];
    if (read.status === "rejected") {
      result.errors.push({ id: trade.id, message: read.reason instanceof Error ? read.reason.message : String(read.reason) });
      continue;
    }

    try {
      const id = BigInt(trade.contractTradeId!);
      const { onChain, view } = read.value;

      // The trade ended on-chain by a route this job did not take (e.g. the unwind job has not
      // caught up yet): nothing to margin. Reconcile a default into the books.
      if (onChain.status !== "Settled") {
        if (onChain.status === "Defaulted") {
          await db.update(schema.repoTrade).set({ status: "defaulted" }).where(eq(schema.repoTrade.id, trade.id));
        }
        result.skipped++;
        continue;
      }

      if (!view?.priceOk) {
        result.skipped++;
        continue;
      }
      const inBand = IN_CALL_BAND.has(view.state);
      const deadline = onChain.cureDeadline != null ? Number(onChain.cureDeadline) : null;

      if (onChain.pendingMarginCall && inBand && deadline !== null && now.getTime() / 1000 >= deadline) {
        await signAndSubmit(signer, await repoDvpClient.defaultClose(keeper, id), network, {
          job: "repo-margin",
          line: trade.id,
          call: "default_close",
        });
        await db.update(schema.repoTrade).set({ status: "defaulted" }).where(eq(schema.repoTrade.id, trade.id));
        result.processed++;
        continue;
      }

      if (inBand !== onChain.pendingMarginCall) {
        // Either a call has to be opened, or the open one has been cured by the price.
        await signAndSubmit(signer, await repoDvpClient.callMargin(keeper, id), network, {
          job: "repo-margin",
          line: trade.id,
          call: "call_margin",
        });
        const after = await repoDvpClient.trade(id);

        if (after.pendingMarginCall && after.cureDeadline != null) {
          // USDC is correct by construction, not a shortcut: RepoDvP holds one cash token per
          // deployment (the instance `usdc` set by `set_usdc`), every cash leg moves that token,
          // and `margin_call_amount` is denominated in it. `repo_trade` therefore has no currency
          // column; if RepoDvP ever supports more than one cash token, store it on the trade
          // and read it here instead.
          await db.insert(schema.repoMarginCall).values({
            tradeId: trade.id,
            amount: scaledToDecimalString(BigInt(after.marginCallAmount)),
            ccy: "USDC",
            dueAt: new Date(Number(after.cureDeadline) * 1000),
          });
        } else {
          await db
            .update(schema.repoMarginCall)
            .set({ curedAt: now })
            .where(and(eq(schema.repoMarginCall.tradeId, trade.id), isNull(schema.repoMarginCall.curedAt)));
        }
        result.processed++;
        continue;
      }

      result.skipped++; // healthy with no call, or a call still inside its cure window
    } catch (err) {
      recordRowError(result, trade.id, err);
    }
  }

  return result;
}
