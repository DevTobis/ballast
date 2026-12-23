/**
 * Internal Fastify server for `services/issuer-gateway` (PRD §6.5). Each endpoint resolves the
 * issuer's `IssuerAdapter` via `getAdapter` and calls the matching method, then writes an
 * `audit_log` row for the call (every issuer interaction is a compliance-relevant event).
 *
 * These are internal-only endpoints, and they ask issuers to place liens and redeem tokens, so
 * every request must carry the shared `x-internal-token` and the server listens on loopback unless
 * told otherwise. Callers (e.g. `services/api`'s pledge/exit/liquidation handlers, or
 * `services/keeper`) reach it over a private network, not the public internet.
 */
import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { createDatabase, schema, type Database } from "@ballast/db";
import { internalBindHost, loadInternalToken, requireInternalToken } from "@ballast/network-config";
import { createLogger } from "@ballast/observability";
import type { IssuerRequestOptions } from "./adapter.js";
import {
  IdempotencyInFlightError,
  IdempotencyKeyReusedError,
  InvalidIdempotencyKeyError,
  readIdempotencyKey,
  runIdempotent,
} from "./idempotency.js";
import { getAdapter } from "./registry.js";

interface AuthorizeBody {
  assetCode: string;
  holderAddress: string;
}

interface Sep8ApproveBody {
  assetCode: string;
  txXdr: string;
}

interface LienFreezeBody {
  assetCode: string;
  holderAddress: string;
  units: string; // bigint over the wire as a decimal string
}

interface LienReleaseBody {
  assetCode: string;
  lienRef: string;
}

interface RedeemBody {
  assetCode: string;
  units: string; // bigint over the wire as a decimal string
  destination: string;
}

export interface IssuerGatewayLogger {
  error(obj: unknown, msg?: string): void;
  info?(obj: unknown, msg?: string): void;
  warn?(obj: unknown, msg?: string): void;
  debug?(obj: unknown, msg?: string): void;
}

const defaultLogger = createLogger("issuer-gateway");

/** What a caller is told when it sends no body, or one that is not a JSON object. */
export const MISSING_BODY_ERROR = "request body must be a JSON object";

/** Who asked, as recorded in every audit row. */
interface CallerIdentity {
  requestId: string;
  caller: string;
}

declare module "fastify" {
  interface FastifyRequest {
    identity: CallerIdentity;
  }
}

/** A header value worth logging: 1-128 printable ASCII characters. Anything else counts as absent. */
function identityHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && /^[\x20-\x7e]{1,128}$/.test(value) ? value : undefined;
}

async function audit(
  db: Database,
  action: string,
  identity: CallerIdentity,
  fields: Record<string, unknown>,
  logger: IssuerGatewayLogger = defaultLogger,
): Promise<void> {
  const payload = { ...fields, ...identity };
  try {
    await db.insert(schema.auditLog).values({
      actor: "issuer-gateway",
      action,
      payload,
    });
  } catch (err) {
    logger.error(
      { err, action, payload },
      `issuer-gateway: audit log insert failed for action ${action}`,
    );
  }
}

export function buildServer(
  db: Database,
  internalToken: string,
  logger: IssuerGatewayLogger = defaultLogger,
): FastifyInstance {
  const app = Fastify({ logger: false });
  requireInternalToken(app, internalToken);

  // Registered after the token check, so only an authenticated request gets an identity. Both
  // headers are self-reported: they say who a trusted caller claims to be, not who it proved to be.
  app.addHook("onRequest", async (req, reply) => {
    req.identity = {
      requestId: identityHeader(req.headers["x-request-id"]) ?? randomUUID(),
      caller: identityHeader(req.headers["x-caller"]) ?? "unknown",
    };
    reply.header("x-request-id", req.identity.requestId);
  });

  // Every route here reads fields off a JSON object. A request with no body, or with a body
  // that is `null`, an array or a bare string or number, is the caller's mistake: answer 400
  // before a handler destructures it and turns it into a 500 that looks like our fault. This
  // runs after the token check (an `onRequest` hook), so a caller without the token still gets
  // 401 and learns nothing about what a route expects. It does not check the fields themselves.
  app.addHook("preHandler", async (req, reply) => {
    if (req.method !== "POST") return;
    const body: unknown = req.body;
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return reply.status(400).send({ error: MISSING_BODY_ERROR });
    }
  });

  /**
   * Runs a call that creates a lasting obligation at the issuer (lien-freeze, redeem). Without an
   * `Idempotency-Key` header it runs exactly as before. With one, the first request's result is
   * stored and returned to every later request with the same key and parameters, without calling
   * the issuer again (`Idempotent-Replayed: true`); other parameters under the same key are 422,
   * and a key whose first request is still running is 409.
   */
  async function obligation<T>(
    req: FastifyRequest<{ Params: { code: string } }>,
    reply: FastifyReply,
    route: string,
    params: Record<string, string>,
    call: (options: IssuerRequestOptions) => Promise<T>,
    recordAudit: (result: T, idempotencyKey?: string) => Promise<void>,
  ) {
    let key: string | undefined;
    try {
      key = readIdempotencyKey(req.headers["idempotency-key"]);
    } catch (err) {
      if (err instanceof InvalidIdempotencyKeyError) return reply.status(400).send({ error: err.message });
      throw err;
    }

    if (key === undefined) {
      const result = await call({});
      await recordAudit(result);
      return reply.send(result);
    }

    const issuerCode = req.params.code.toLowerCase();
    try {
      const { result, replayed } = await runIdempotent(
        db,
        { issuerCode, route, key, params },
        () => call({ idempotencyKey: key }),
        (err, stage) =>
          logger.error(
            { err, stage, issuerCode, route, idempotencyKey: key },
            `issuer-gateway: could not ${stage === "store" ? "store the result for" : "release"} idempotency key`,
          ),
      );
      if (replayed) return reply.header("Idempotent-Replayed", "true").send(result);
      await recordAudit(result, key);
      return reply.send(result);
    } catch (err) {
      if (err instanceof IdempotencyKeyReusedError) return reply.status(422).send({ error: err.message });
      if (err instanceof IdempotencyInFlightError) return reply.status(409).send({ error: err.message });
      throw err;
    }
  }

  app.post<{ Params: { code: string }; Body: AuthorizeBody }>(
    "/internal/issuers/:code/authorize",
    async (req, reply) => {
      const { code } = req.params;
      const { assetCode, holderAddress } = req.body;
      const adapter = getAdapter(code);
      const result = await adapter.requestAuthorization(assetCode, holderAddress);
      await audit(db, "issuer.authorize", req.identity, { issuerCode: code, assetCode, holderAddress, result }, logger);
      return reply.send(result);
    },
  );

  app.post<{ Params: { code: string }; Body: Sep8ApproveBody }>(
    "/internal/issuers/:code/sep8-approve",
    async (req, reply) => {
      const { code } = req.params;
      const { assetCode, txXdr } = req.body;
      const adapter = getAdapter(code);
      const result = await adapter.requestSep8Approval(assetCode, txXdr);
      await audit(db, "issuer.sep8_approve", req.identity, { issuerCode: code, assetCode, result }, logger);
      return reply.send(result);
    },
  );

  app.post<{ Params: { code: string }; Body: LienFreezeBody }>(
    "/internal/issuers/:code/lien-freeze",
    async (req, reply) => {
      const { code } = req.params;
      const { assetCode, holderAddress, units } = req.body;
      const adapter = getAdapter(code);
      const amount = BigInt(units);
      return obligation(
        req,
        reply,
        "lien-freeze",
        { assetCode, holderAddress, units: amount.toString() },
        (options) => adapter.requestLienFreeze(assetCode, holderAddress, amount, options),
        (result, idempotencyKey) =>
          audit(db, "issuer.lien_freeze", req.identity, { issuerCode: code, assetCode, holderAddress, units, idempotencyKey, result }, logger),
      );
    },
  );

  app.post<{ Params: { code: string }; Body: LienReleaseBody }>(
    "/internal/issuers/:code/lien-release",
    async (req, reply) => {
      const { code } = req.params;
      const { assetCode, lienRef } = req.body;
      const adapter = getAdapter(code);
      await adapter.requestLienRelease(assetCode, lienRef);
      await audit(db, "issuer.lien_release", req.identity, { issuerCode: code, assetCode, lienRef }, logger);
      return reply.send({ ok: true });
    },
  );

  app.post<{ Params: { code: string }; Body: RedeemBody }>(
    "/internal/issuers/:code/redeem",
    async (req, reply) => {
      const { code } = req.params;
      const { assetCode, units, destination } = req.body;
      const adapter = getAdapter(code);
      const amount = BigInt(units);
      return obligation(
        req,
        reply,
        "redeem",
        { assetCode, units: amount.toString(), destination },
        (options) => adapter.requestRedemption(assetCode, amount, destination, options),
        (result, idempotencyKey) =>
          audit(db, "issuer.redeem", req.identity, { issuerCode: code, assetCode, units, destination, idempotencyKey, result }, logger),
      );
    },
  );

  return app;
}

async function main() {
  const logger = createLogger("issuer-gateway");
  const internalToken = loadInternalToken();
  const db = createDatabase();
  const app = buildServer(db, internalToken);
  const port = Number(process.env.ISSUER_GATEWAY_PORT ?? 3001);
  const host = internalBindHost("issuer-gateway");

  await app.listen({ port, host });
  logger.info({ port, host }, "issuer-gateway: listening");
}

if (process.env.VITEST !== "true") {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
