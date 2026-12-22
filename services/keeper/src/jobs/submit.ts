import { loadNetworkConfig, type NetworkConfig } from "@ballast/network-config";
import { createLogger } from "@ballast/observability";
import { submitSignedTx, type KmsSigner } from "@ballast/operator-signing";

export type NetworkSubmissionConfig = Pick<NetworkConfig, "rpcUrl" | "networkPassphrase">;

/** What a submission is for: the job, the row it acts on (credit line or repo trade) and the contract call. */
export interface SubmitContext {
  job: string;
  line: string;
  call: string;
}

/** True when `KEEPER_DRY_RUN=true`: jobs log what they would submit and sign or send nothing. */
export function isDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.KEEPER_DRY_RUN === "true";
}

/**
 * Thrown by `signAndSubmit` in a dry run, before anything is signed. Jobs book state only after a
 * submission returns, so throwing (rather than returning a made-up hash) means no row is ever
 * booked for a transaction that was never sent. `recordRowError` counts it as skipped.
 */
export class DryRunSkipped extends Error {
  constructor(readonly context: SubmitContext | undefined) {
    super(`dry run: would submit ${context?.call ?? "a transaction"}${context ? ` for ${context.line}` : ""}`);
    this.name = "DryRunSkipped";
  }
}

const logger = createLogger("keeper");

/**
 * Signs an unsigned Soroban transaction envelope with the keeper's KMS/operator signer
 * and submits it to the Stellar RPC network. Returns the resulting transaction hash.
 *
 * With `KEEPER_DRY_RUN=true` it logs `context` and throws `DryRunSkipped` instead, so nothing is
 * signed or sent. The envelope has already been built and simulated by the caller.
 */
export async function signAndSubmit(
  signer: KmsSigner,
  unsignedXdr: string,
  network?: NetworkSubmissionConfig,
  context?: SubmitContext,
): Promise<string> {
  if (isDryRun()) {
    logger.info({ ...context, dryRun: true }, "keeper: dry run, not signing or submitting");
    throw new DryRunSkipped(context);
  }
  const net = network ?? loadNetworkConfig();
  const signedXdr = await signer.sign(unsignedXdr);
  const submitted = await submitSignedTx(net.rpcUrl, net.networkPassphrase, signedXdr);
  return submitted.hash;
}
