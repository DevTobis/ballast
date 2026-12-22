/**
 * Reconciles each open line's collateral figure on `CreditLine` with what `PledgeVault` actually
 * holds for it.
 *
 * The vault reports every change to a position to the credit line in the same transaction
 * (`CreditLine::sync_from_vault`), so a healthy deployment never needs this job to change anything.
 * It exists to repair drift: a line that predates the vault wiring, a vault reconfigured after
 * positions existed, anything that left the two out of step. The vault's own balance is the source
 * of truth. This job never derives the figure from Postgres: our pledge rows can lag a transaction
 * by a sweep interval, and syncing from them would briefly write back a collateral number that no
 * longer exists, reopening the release-then-draw window the vault reporting closes.
 *
 * A line already in step costs two reads and no transaction, which is what lets this run every
 * minute without paying a fee per line per run. Those reads run up to `KEEPER_READ_CONCURRENCY` lines
 * at a time; the submissions stay serial, and each drifted line is read again just before its own.
 *
 * Counts as: processed = `sync_collateral` submitted with the vault's units. skipped = no on-chain
 * id, or the credit line already matches the vault. error = the line threw.
 */
import { eq } from "drizzle-orm";
import { schema, type Database } from "@ballast/db";
import type { CreditLineClient, PledgeVaultClient } from "@ballast/contract-clients";
import type { KmsSigner } from "@ballast/operator-signing";
import { signAndSubmit, type NetworkSubmissionConfig } from "./submit.js";
import { mapWithConcurrency, readConcurrency } from "./pool.js";
import { emptyResult, recordRowError, type JobResult } from "./types.js";

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function runSyncCollateralJob(
  db: Database,
  creditLineClient: CreditLineClient,
  pledgeVaultClient: PledgeVaultClient,
  signer: KmsSigner,
  /** RPC URL and passphrase from the keeper's startup config; omitted, the environment is read. */
  network?: NetworkSubmissionConfig,
): Promise<JobResult> {
  const result = emptyResult();

  const openLines = await db.select().from(schema.creditLine).where(eq(schema.creditLine.status, "open"));
  const onChainLines = openLines.filter((line) => {
    if (line.contractLineId) return true;
    result.skipped++;
    return false;
  });

  const readUnits = async (contractLine: bigint) => {
    const onChain = await creditLineClient.line(contractLine);
    const held = BigInt(await pledgeVaultClient.positionUnits(contractLine, onChain.asset));
    return { pledged: BigInt(onChain.pledgedUnits), held };
  };

  // Read phase: the per-line reads are independent, so up to KEEPER_READ_CONCURRENCY run at once.
  const reads = await mapWithConcurrency(onChainLines, readConcurrency(), (line) =>
    readUnits(BigInt(line.contractLineId!)),
  );
  const drifted = onChainLines.filter((line, i) => {
    const read = reads[i];
    if (read.status === "rejected") {
      result.errors.push({ id: line.id, message: errorMessage(read.reason) });
      return false;
    }
    if (read.value.pledged === read.value.held) {
      result.skipped++;
      return false;
    }
    return true;
  });

  // Submit phase: strictly one at a time. `sync_collateral` writes the units it is given, and the
  // read phase can take a while, so both figures are read again just before each submission: a
  // pledge or release since then must not be overwritten with the older number.
  for (const line of drifted) {
    try {
      const contractLine = BigInt(line.contractLineId!);
      const { pledged, held } = await readUnits(contractLine);
      if (pledged === held) {
        result.skipped++;
        continue;
      }

      const unsignedXdr = await creditLineClient.syncCollateral(signer.publicKey(), contractLine, held);
      await signAndSubmit(signer, unsignedXdr, network, {
        job: "sync-collateral",
        line: line.id,
        call: "sync_collateral",
      });
      result.processed++;
    } catch (err) {
      recordRowError(result, line.id, err);
    }
  }

  return result;
}
