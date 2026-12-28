/**
 * The operator G-account hop (PRD §5 Phase 2: "Contract accounts cannot pay anchors or exchanges
 * that need a memo from a G-address ... Payouts to anchors go through an operator G-account hop
 * with the memo"). The exit desk / credit-line draw already moved USDC from the Ballast contract
 * to the operator's classic account in a prior, separate transaction (`fromContractPayoutTxHash`
 * records that leg); this module does the *second* leg — operator G-account -> anchor G-account,
 * carrying whatever memo the anchor needs to route the deposit to the right customer.
 */
import { Asset, Memo, Operation, TransactionBuilder, BASE_FEE, xdr, type Transaction } from "@stellar/stellar-sdk";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { StrKey } from "@stellar/stellar-sdk";
import { schema, recordJournalEntry, type Database, type DbOrTx } from "@ballast/db";
import { scaledToDecimalString } from "@ballast/domain-types";
import { createAlerter, type Alerter } from "@ballast/observability";
import type { PayoutSigner } from "./signer.js";
import type { FirstLegVerifier } from "./firstLeg.js";


/**
 * What the hop is allowed to do, fixed by the operator's configuration rather than by the caller.
 * The endpoint moves the operator's own USDC, so a request alone never decides where money goes or
 * how much: it must name a pre-approved destination, the configured USDC issuer, and an amount
 * under the cap.
 */
export interface PayoutPolicy {
  /** Anchor accounts the hop may pay. Empty means it refuses every payout. */
  allowedDestinations: ReadonlySet<string>;
  usdcIssuer: string;
  /** Asset code for the payout payment operation and journal currency (default `"USDC"`). */
  assetCode?: string;
  /** Largest single payout, in the 7-decimal fixed point used throughout. */
  maxAmount: bigint;
}

export class PayoutRefusedError extends Error {}
export class DuplicatePayoutError extends Error {}

const UNIT = 10_000_000n;
const DEFAULT_MAX_WHOLE_USDC = 5_000n;
const DEFAULT_ASSET_CODE = "USDC";

export function loadPayoutPolicy(env: NodeJS.ProcessEnv = process.env): PayoutPolicy {
  const issuer = env.PAYOUT_HOP_USDC_ISSUER;
  if (!issuer || !StrKey.isValidEd25519PublicKey(issuer)) {
    throw new Error("payout-hop: PAYOUT_HOP_USDC_ISSUER must be the USDC issuer's G-address");
  }
  const destinations = (env.PAYOUT_HOP_ALLOWED_DESTINATIONS ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  if (destinations.length === 0) {
    throw new Error("payout-hop: PAYOUT_HOP_ALLOWED_DESTINATIONS must list the anchor accounts it may pay");
  }
  const bad = destinations.find((a) => !StrKey.isValidEd25519PublicKey(a));
  if (bad) throw new Error(`payout-hop: "${bad}" in PAYOUT_HOP_ALLOWED_DESTINATIONS is not a G-address`);
  return {
    allowedDestinations: new Set(destinations),
    usdcIssuer: issuer,
    assetCode: loadAssetCode(env),
    maxAmount: loadMaxWhole(env) * UNIT,
  };
}

/** The payout asset code (1-12 alphanumerics). Unset keeps `"USDC"`. */
function loadAssetCode(env: NodeJS.ProcessEnv): string {
  const raw = env.PAYOUT_HOP_ASSET_CODE;
  if (raw === undefined) return DEFAULT_ASSET_CODE;
  const value = raw.trim();
  if (!/^[A-Za-z0-9]{1,12}$/.test(value)) {
    throw new Error(`payout-hop: PAYOUT_HOP_ASSET_CODE must be 1-12 alphanumeric characters, got "${raw}"`);
  }
  return value;
}

/** The per-payout cap in whole USDC. Unset keeps the default. */
function loadMaxWhole(env: NodeJS.ProcessEnv): bigint {
  const raw = env.PAYOUT_HOP_MAX_AMOUNT;
  if (raw === undefined) return DEFAULT_MAX_WHOLE_USDC;
  const value = raw.trim();
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new Error(`payout-hop: PAYOUT_HOP_MAX_AMOUNT must be a positive whole number of USDC, got "${raw}"`);
  }
  return BigInt(value);
}

function checkPolicy(args: ForwardPayoutArgs, policy: PayoutPolicy): void {
  if (!policy.allowedDestinations.has(args.toAnchorAccount)) {
    throw new PayoutRefusedError("destination is not an approved anchor account");
  }
  if (args.usdcAssetAddress !== policy.usdcIssuer) {
    throw new PayoutRefusedError("asset is not the configured USDC");
  }
  if (args.amount <= 0n) throw new PayoutRefusedError("amount must be positive");
  if (args.amount > policy.maxAmount) {
    throw new PayoutRefusedError(`amount exceeds the per-payout cap of ${scaledToDecimalString(policy.maxAmount)} USDC`);
  }
  if (/^[0-9]+$/.test(args.memo)) {
    if (BigInt(args.memo) > 18_446_744_073_709_551_615n) throw new PayoutRefusedError("numeric memo does not fit a MEMO_ID");
  } else if (Buffer.byteLength(args.memo) > 28) {
    throw new PayoutRefusedError("text memo is longer than 28 bytes");
  }
}

/** SEP conventions: anchors ask for either a text memo or a numeric (MEMO_ID) memo — support both. */
function buildMemo(memo: string): Memo {
  if (/^[0-9]+$/.test(memo)) {
    return Memo.id(memo);
  }
  return Memo.text(memo);
}

export interface ForwardPayoutArgs {
  /**
   * The tx hash of the prior leg: Ballast contract -> operator G-account. Checked on-chain before
   * anything is paid (see `firstLeg.ts`), then recorded as the idempotency key.
   */
  fromContractPayoutTxHash: string;
  toAnchorAccount: string;
  /** Fixed-point USDC amount, `PRICE_SCALE` (7 decimals) convention. */
  amount: bigint;
  memo: string;
  /**
   * The USDC issuer's G-address, not the SAC C-address. Must equal `PAYOUT_HOP_USDC_ISSUER`
   * (`policy.usdcIssuer`); otherwise the payout is refused with 403.
   */
  usdcAssetAddress: string;
  /**
   * The `exit_quote` this payout fulfils, when the caller is the exit-execute flow. Optional
   * because `payout-hop` also serves credit-line-draw payouts, which have no exit_quote — see
   * the `exit_fill` comment in `bookPayout` for why this is a documented schema gap, not an
   * oversight.
   */
  quoteId?: string;
}

export interface ForwardPayoutResult {
  hash: string;
  status: string;
  /**
   * False when the payment was accepted but recording it failed: the row is left
   * `bookkeeping_pending` for `bookPendingPayouts` and `payout_unbooked` is alerted. The payout
   * itself happened either way, so the caller must not treat `false` as a failure.
   */
  booked: boolean;
}

/** What a sent payout is booked from: everything is on the `payout_forward` row, so a repair can redo it. */
export interface PayoutBooking {
  fromTxHash: string;
  txHash: string;
  refId: string;
  quoteId: string | null;
  amount: bigint;
  memo: string;
  assetCode?: string;
}

/** `txBadSeq` -> `tx_bad_seq`, the spelling Horizon and the Stellar docs use for result codes. */
function snakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/**
 * Decodes the RPC's `errorResult` to its result code, e.g. `tx_bad_seq`, or `tx_failed (op_no_trust)`
 * when an operation failed. An XDR that does not parse is returned as is, so the cause is never lost.
 */
export function describeTransactionResult(errorResultXdr: string): string {
  let result: xdr.TransactionResultResult;
  try {
    result = xdr.TransactionResult.fromXdr(errorResultXdr, "base64").result;
  } catch {
    return `undecodable ${errorResultXdr}`;
  }
  if (result.type !== "txFailed") return snakeCase(result.type);
  const opCodes = result.results.map((op) => {
    if (op.type !== "opInner") return snakeCase(op.type);
    // `paymentNoTrust` under operation type `payment` -> `op_no_trust`.
    return `op${snakeCase(op.tr.value.type.slice(op.tr.type.length))}`;
  });
  return `${snakeCase(result.type)} (${opCodes.join(", ")})`;
}

/**
 * Checks that the first leg landed and paid the operator at least `amount` USDC, then builds a
 * classic (non-Soroban) payment operation from the operator G-account to `toAnchorAccount`,
 * attaching the memo the anchor needs, signs and submits it, and records the transfer in Postgres.
 */
export async function forwardPayout(
  db: Database,
  signer: PayoutSigner,
  verifier: FirstLegVerifier,
  args: ForwardPayoutArgs,
  policy: PayoutPolicy,
  alerter: Alerter = createAlerter("payout-hop"),
): Promise<ForwardPayoutResult> {
  checkPolicy(args, policy);

  // Before the claim, so a hash that does not back this payout (or a verifier outage) leaves no row.
  await verifier.verify({
    txHash: args.fromContractPayoutTxHash,
    operator: signer.publicKey(),
    usdcIssuer: policy.usdcIssuer,
    minAmount: args.amount,
  });

  // Fixed before any money moves and stored on the claim, so the journal pair is booked under the
  // same id whether it is written right after sending or later by `bookPendingPayouts`.
  const refId = args.quoteId ?? randomUUID();
  const quoteId = args.quoteId ?? null;

  // Claim the first-leg transaction before any money moves. The primary key means the same payout
  // can be requested any number of times (a retry, a replay, a duplicate caller) and be paid once;
  // a payout that failed is the one case that may be claimed again.
  const claimed = await db
    .insert(schema.payoutForward)
    .values({
      fromTxHash: args.fromContractPayoutTxHash,
      toAccount: args.toAnchorAccount,
      amount: scaledToDecimalString(args.amount),
      memo: args.memo,
      refId,
      quoteId,
    })
    .onConflictDoNothing()
    .returning({ fromTxHash: schema.payoutForward.fromTxHash });
  if (claimed.length === 0) {
    const reclaimed = await db
      .update(schema.payoutForward)
      .set({ status: "claimed", toAccount: args.toAnchorAccount, amount: scaledToDecimalString(args.amount), memo: args.memo, refId, quoteId })
      .where(
        and(
          eq(schema.payoutForward.fromTxHash, args.fromContractPayoutTxHash),
          eq(schema.payoutForward.status, "failed"),
        ),
      )
      .returning({ fromTxHash: schema.payoutForward.fromTxHash });
    if (reclaimed.length === 0) {
      throw new DuplicatePayoutError(`payout for ${args.fromContractPayoutTxHash} was already requested`);
    }
  }

  const assetCode = policy.assetCode ?? DEFAULT_ASSET_CODE;
  let hash: string;
  let status: string;
  try {
    const account = await signer.loadSequenceAccount();
    const payoutAsset = new Asset(assetCode, policy.usdcIssuer);
    const tx: Transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: signer.networkPassphrase(),
      memo: buildMemo(args.memo),
    })
      .addOperation(
        Operation.payment({
          destination: args.toAnchorAccount,
          asset: payoutAsset,
          amount: scaledToDecimalString(args.amount),
        }),
      )
      .setTimeout(30)
      .build();
    let errorResultXdr: string | undefined;
    ({ hash, status, errorResultXdr } = await signer.signAndSubmit(tx));
    if (status === "ERROR") {
      const result = errorResultXdr === undefined ? "" : `, result=${describeTransactionResult(errorResultXdr)}`;
      throw new Error(`payout-hop: anchor hop transaction submission failed (hash=${hash}, status=${status}${result})`);
    }
  } catch (err) {
    await db
      .update(schema.payoutForward)
      .set({ status: "failed" })
      .where(eq(schema.payoutForward.fromTxHash, args.fromContractPayoutTxHash));
    throw err;
  }

  // The anchor has been paid from here on, so nothing below may turn this into an error: a caller
  // that saw one would retry, get 409, and the payout would be paid but never booked. Marking the
  // row `sent` and booking it share one transaction, so `sent` always means booked.
  const booking: PayoutBooking = {
    fromTxHash: args.fromContractPayoutTxHash,
    txHash: hash,
    refId,
    quoteId,
    amount: args.amount,
    memo: args.memo,
    assetCode,
  };
  try {
    await db.transaction(async (trx) => {
      await trx
        .update(schema.payoutForward)
        .set({ status: "sent", txHash: hash })
        .where(eq(schema.payoutForward.fromTxHash, args.fromContractPayoutTxHash));
      await bookPayout(trx, booking);
    });
    return { hash, status, booked: true };
  } catch (err) {
    await markUnbooked(db, alerter, booking, err);
    return { hash, status, booked: false };
  }
}

/**
 * Writes the bookkeeping for a sent payout: the `exit_fill` row when there is a quote, and the
 * balanced journal pair under `refId`. Call inside a transaction.
 */
export async function bookPayout(trx: DbOrTx, booking: PayoutBooking): Promise<void> {
  // `exit_fill.quote_id` is NOT NULL in the current schema and there's no generic "payout" table
  // for non-exit flows (a credit-line draw routed to an anchor). When there's a real exit_quote
  // to point at, record the exit_fill row; otherwise rely on the journal_entry rows below plus
  // `payout_forward` for traceability.
  if (booking.quoteId) {
    await trx.insert(schema.exitFill).values({
      quoteId: booking.quoteId,
      txHash: booking.txHash,
      payoutRoute: "anchor_hop",
      payoutMemo: booking.memo,
    });
  }

  // A balanced pair, not a lone credit row: cash leaving Ballast's operator account (debit)
  // funds the payout booked against the payout-hop account (credit). Both legs go through
  // `recordJournalEntry` directly (not `recordDoubleEntry`, which opens its own transaction)
  // since this is already inside one.
  const ccy = booking.assetCode ?? DEFAULT_ASSET_CODE;
  await recordJournalEntry(trx, {
    refType: "payout_hop",
    refId: booking.refId,
    account: "usdc_cash",
    debit: booking.amount,
    credit: 0n,
    ccy,
  });
  await recordJournalEntry(trx, {
    refType: "payout_hop",
    refId: booking.refId,
    account: "operator:payout_hop",
    debit: 0n,
    credit: booking.amount,
    ccy,
  });
}

/**
 * Flags a sent-but-unbooked payout for `bookPendingPayouts` and alerts. If even the flag cannot be
 * written (the database is down), the row stays `claimed` with no tx hash; the alert carries the
 * hash so someone can finish it by hand.
 */
async function markUnbooked(db: Database, alerter: Alerter, booking: PayoutBooking, cause: unknown): Promise<void> {
  const reason = cause instanceof Error ? cause.message : String(cause);
  let flagged = true;
  try {
    await db
      .update(schema.payoutForward)
      .set({ status: "bookkeeping_pending", txHash: booking.txHash })
      .where(eq(schema.payoutForward.fromTxHash, booking.fromTxHash));
  } catch {
    flagged = false;
  }
  alerter.fire("payout_unbooked", {
    subject: booking.fromTxHash,
    txHash: booking.txHash,
    refId: booking.refId,
    flagged,
    reason: flagged
      ? `anchor paid (tx ${booking.txHash}) but booking failed: ${reason}; left bookkeeping_pending for repair`
      : `anchor paid (tx ${booking.txHash}) but booking failed: ${reason}; could not flag the row either, it is still claimed`,
  });
}
