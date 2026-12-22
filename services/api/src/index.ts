import "./bigint-json.js";
import { createLogger } from "@ballast/observability";
import { loadApiConfig } from "./config.js";
import { buildServer } from "./server.js";
import { getChainGateway } from "./chain.js";
import { getContractClients } from "./contract-clients.js";
import { getDb } from "./db.js";
import { sweepPendingIntents } from "./intents.js";
import { deliverDue, fanOutRecentEvents } from "./webhooks/outbox.js";
import { isValidSecretKey } from "./webhooks/secretBox.js";
import { webhookAllowedPorts } from "./webhooks/ssrf.js";
import { purgeExpiredNonces } from "./apiKeys.js";

const logger = createLogger("api");
const config = loadApiConfig();
const db = getDb();
const contracts = getContractClients();
const chain = getChainGateway();
const app = buildServer({ config, db, contracts, chain });

const SWEEP_INTERVAL_MS = Number(process.env.API_INTENT_SWEEP_MS ?? 15_000);
let sweeping = false;
setInterval(async () => {
  if (sweeping) return; // a slow RPC shouldn't stack sweeps on top of each other
  sweeping = true;
  try {
    const tally = await sweepPendingIntents(db, chain, contracts);
    if (tally.settled + tally.failed + tally.expired + tally.errors > 0) {
      logger.info(tally, "intent sweep changed pending transactions");
    }
  } catch (err) {
    logger.error({ err }, "intent sweep failed");
  } finally {
    sweeping = false;
  }
}, SWEEP_INTERVAL_MS).unref();

setInterval(() => {
  purgeExpiredNonces(db).catch((err) => logger.error({ err }, "api key nonce purge failed"));
}, 60_000).unref();

const WEBHOOK_INTERVAL_MS = Number(process.env.API_WEBHOOK_INTERVAL_MS ?? 10_000);
if (isValidSecretKey(config.webhookSecretKey)) {
  // Read once, so a bad WEBHOOK_ALLOWED_PORTS stops the API at start instead of failing every pass.
  const webhookPorts = webhookAllowedPorts();
  let delivering = false;
  setInterval(async () => {
    if (delivering) return;
    delivering = true;
    try {
      const enqueued = await fanOutRecentEvents(db);
      const tally = await deliverDue(db, {
        secretKey: config.webhookSecretKey,
        allowHttp: process.env.NODE_ENV !== "production",
        allowedPorts: webhookPorts,
        log: (message, fields) => logger.warn(fields, message),
      });
      if (enqueued + tally.delivered + tally.retried + tally.dead > 0) {
        logger.info({ enqueued, ...tally }, "webhook outbox pass");
      }
    } catch (err) {
      logger.error({ err }, "webhook outbox pass failed");
    } finally {
      delivering = false;
    }
  }, WEBHOOK_INTERVAL_MS).unref();
} else {
  logger.warn("WEBHOOK_SECRET_KEY is not set: webhook subscriptions and delivery are disabled");
}
if (!isValidSecretKey(config.apiKeySecretKey)) {
  logger.warn("API_KEY_SECRET_KEY is not set: institution API keys cannot be created or used");
}

app.addHook("onResponse", async (request, reply) => {
  logger.info(
    { method: request.method, url: request.url, statusCode: reply.statusCode },
    "request completed",
  );
});

app
  .listen({ port: config.port, host: "0.0.0.0" })
  .then((address) => logger.info({ address }, "services/api listening"))
  .catch((err) => {
    logger.error({ err }, "services/api failed to start");
    process.exit(1);
  });
