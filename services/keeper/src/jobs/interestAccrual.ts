/**
 * PRD §6.5: "Submits scheduled transactions: ... interest accrual checkpoints."
 *
 * `CreditLine.poke` is permissionless on-chain (no role check — "anyone" per PRD §8), but the
 * resulting transaction still needs *a* signer to submit; this job uses the keeper operator key
 * for convenience, as the task brief calls for, even though the call itself isn't role-gated.
 *
 * Counts as: processed = `poke` submitted for the line. skipped = no on-chain id. error = the
 * submission threw.
 */
import { eq } from "drizzle-orm";
import { schema, type Database } from "@ballast/db";
import type { CreditLineClient } from "@ballast/contract-clients";
import type { KmsSigner } from "@ballast/operator-signing";
import { signAndSubmit, type NetworkSubmissionConfig } from "./submit.js";
import { emptyResult, recordRowError, type JobResult } from "./types.js";

export async function runInterestAccrualJob(
  db: Database,
  creditLineClient: CreditLineClient,
  signer: KmsSigner,
  /** RPC URL and passphrase from the keeper's startup config; omitted, the environment is read. */
  network?: NetworkSubmissionConfig,
): Promise<JobResult> {
  const result = emptyResult();

  const openLines = await db.select().from(schema.creditLine).where(eq(schema.creditLine.status, "open"));

  for (const line of openLines) {
    if (!line.contractLineId) {
      result.skipped++;
      continue;
    }

    try {
      // `poke` is permissionless on-chain, but the envelope's source account has to be the
      // account that signs it — the keeper operator key here.
      const unsignedXdr = await creditLineClient.poke(BigInt(line.contractLineId), signer.publicKey());
      await signAndSubmit(signer, unsignedXdr, network, { job: "interest-accrual", line: line.id, call: "poke" });
      result.processed++;
    } catch (err) {
      recordRowError(result, line.id, err);
    }
  }

  return result;
}
