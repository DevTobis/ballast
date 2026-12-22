import type { FastifyInstance } from "fastify";
import type { Database } from "@ballast/db";
import type { ApiConfig } from "../config.js";
import { readComplianceStatus } from "../compliance/gate.js";

/**
 * `GET /v1/compliance/status`: the caller's own compliance standing, so the console can show why a
 * party is held and support does not have to query the database. Works with a session or an API key.
 * It reads only: it never screens, and it returns no match details, `entNum`s or list names.
 */
export function registerComplianceRoutes(app: FastifyInstance, db: Database, config: ApiConfig): void {
  app.get("/v1/compliance/status", async (request, reply) => {
    const status = await readComplianceStatus(db, request.partyId, config.complianceEnforced);
    if (!status) return reply.code(404).send({ error: "party not found" });
    return status;
  });
}
