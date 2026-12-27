import { setTimeout as sleep } from "node:timers/promises";
import { createDatabase } from "@ballast/db";
import { loadNetworkConfig, requireContractId } from "@ballast/network-config";
import { createLogger } from "@ballast/observability";
import { CreditLineClient } from "@ballast/contract-clients";
import { pollOnce } from "./poll.js";

const logger = createLogger("margin-monitor");
const db = createDatabase();
const network = loadNetworkConfig();

const creditLineClient = new CreditLineClient({
  network,
  contractId: requireContractId(network, "creditLine"),
});

// PRD §6.5: recomputes on every price update and position event; this polling loop is a "short
// interval" stand-in for that until the indexer's chain_event stream drives it directly.
const POLL_INTERVAL_MS = Number(process.env.MARGIN_MONITOR_POLL_MS ?? 15_000);

// Aborting also ends the pause between polls, so a stop does not wait out POLL_INTERVAL_MS. A pass
// that is already running finishes first.
const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
process.once("SIGINT", () => stop.abort());

async function loop(): Promise<void> {
  while (!stop.signal.aborted) {
    try {
      const summary = await pollOnce(db, creditLineClient, logger);
      logger.info(summary, "margin-monitor: poll pass complete");
    } catch (err) {
      logger.error({ err }, "margin-monitor: poll pass failed");
    }
    if (!stop.signal.aborted) {
      await sleep(POLL_INTERVAL_MS, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  }
  await db.$client.end();
  logger.info("margin-monitor service stopped");
}

loop().catch((err) => {
  logger.error({ err }, "margin-monitor: fatal error");
  process.exit(1);
});
logger.info({ pollIntervalMs: POLL_INTERVAL_MS }, "margin-monitor service started");
