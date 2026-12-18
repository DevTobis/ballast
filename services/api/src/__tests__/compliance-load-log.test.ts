/**
 * The server's own screener (no `screener` option) has to write its load report somewhere that is
 * actually read (#870). Fastify's logger is off in `buildServer`, so this goes through the real
 * wiring: a gated request, the default screener, a stubbed download.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("@ballast/observability", async (original) => ({
  ...(await original<typeof import("@ballast/observability")>()),
  createLogger: () => logger,
}));

import { schema } from "@ballast/db";
import type { ApiConfig } from "../config.js";
import type { ContractClients } from "../contract-clients.js";
import { buildServer } from "../server.js";
import { signSessionToken } from "../session-token.js";
import { createFakeDb } from "./fake-db.js";

const config: ApiConfig = {
  port: 0,
  jwtSigningSecret: "test-signing-key",
  sep10ServerSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  sep10HomeDomain: "localhost",
  sep10WebAuthDomain: "localhost",
  networkPassphrase: "Test SDF Network ; September 2015",
  webhookSecretKey: "00".repeat(32),
  apiKeySecretKey: "00".repeat(32),
  complianceEnforced: true,
  consoleOrigin: "http://localhost:5173",
};

// Synthetic rows: enough of them to pass the truncation check, and one name that cannot be screened.
const sdn = [
  ...Array.from({ length: 1200 }, (_, i) => `${100000 + i},"FILLER ENTITY ${i}",-0- ,"TEST",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- `),
  '900001,"BANK",-0- ,"TEST",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
].join("\n");

describe("the default screener's load report", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is written by the server's logger when the list loads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => new Response(String(url).includes("ALT") ? "" : sdn, { status: 200 })),
    );
    const db = createFakeDb(
      new Map<unknown, unknown[]>([
        [schema.partyAccount, [{ partyId: "p1", stellarAccount: "GACCOUNT", role: "borrower" }]],
        [schema.party, [{ id: "p1", legalName: "Harmless Treasury Ltd", kybStatus: "approved" }]],
      ]),
    );
    const app = buildServer({ config, db, contracts: {} as ContractClients });

    await app.inject({
      method: "POST",
      url: "/v1/credit-lines/abc/fund",
      headers: { authorization: `Bearer ${signSessionToken("GACCOUNT", config.jwtSigningSecret)}` },
      payload: { amount: "1" },
    });

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ entries: 1201, skippedNames: 1, entriesWithoutScreenedName: 1 }),
      "sanctions list loaded",
    );
  });
});
