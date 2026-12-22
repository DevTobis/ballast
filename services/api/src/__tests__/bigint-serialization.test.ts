/**
 * On-chain amounts are bigints and go out as decimal strings. `buildServer` does that with a reply
 * serializer, so it works under `app.inject` with no extra import and without patching
 * `BigInt.prototype` for the rest of the process (#877). Nothing here imports `bigint-json` before
 * the server does.
 */
import { describe, expect, it } from "vitest";
import type { ApiConfig } from "../config.js";
import type { ChainGateway } from "../chain.js";
import type { ContractClients } from "../contract-clients.js";
import { toCsv } from "../routes/reports.js";
import { buildServer } from "../server.js";
import { createFakeDb } from "./fake-db.js";

const config: ApiConfig = {
  port: 0,
  jwtSigningSecret: "test-signing-key",
  sep10ServerSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  sep10HomeDomain: "localhost",
  sep10WebAuthDomain: "localhost",
  networkPassphrase: "Public Global Stellar Network ; September 2015",
  webhookSecretKey: "00".repeat(32),
  apiKeySecretKey: "00".repeat(32),
  complianceEnforced: false,
  consoleOrigin: "http://localhost:5173",
};

/** The largest i128, which a JSON number would silently round. */
const I128_MAX = 170141183460469231731687303715884105727n;

function server() {
  const app = buildServer({ config, db: createFakeDb(new Map()), contracts: {} as ContractClients, chain: {} as ChainGateway });
  app.get("/test/amount", { config: { public: true } }, async () => 10000000n);
  app.get("/test/amounts", { config: { public: true } }, async () => ({
    amount: 10000000n,
    nested: { list: [1n, -5n, 0n], largest: I128_MAX },
    at: new Date("2026-10-09T12:00:00.000Z"),
    count: 2,
    label: "10000000",
    missing: null,
  }));
  app.get("/test/refused", { config: { public: true } }, async (_request, reply) => reply.code(400).send({ limit: 5n }));
  return app;
}

describe("bigint replies", () => {
  it("sends a bare bigint as its decimal string", async () => {
    const res = await server().inject({ method: "GET", url: "/test/amount" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('"10000000"');
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
  });

  it("sends bigints at any depth as strings, and everything else as before", async () => {
    const res = await server().inject({ method: "GET", url: "/test/amounts" });
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    // The exact text, so the output format cannot drift.
    expect(res.body).toBe(
      '{"amount":"10000000","nested":{"list":["1","-5","0"],"largest":"170141183460469231731687303715884105727"},' +
        '"at":"2026-10-09T12:00:00.000Z","count":2,"label":"10000000","missing":null}',
    );
  });

  it("serializes a bigint in an error reply too", async () => {
    const res = await server().inject({ method: "GET", url: "/test/refused" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toBe('{"limit":"5"}');
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
  });

  it("does not patch BigInt.prototype", () => {
    server();
    expect("toJSON" in BigInt.prototype).toBe(false);
    expect(() => JSON.stringify({ amount: 1n })).toThrow(TypeError);
  });

  it("writes a bigint cell in a CSV report as the same quoted string", () => {
    expect(toCsv([{ kind: "draw", amount: 10000000n, ledger: 5 }])).toBe('kind,amount,ledger\n"draw","10000000",5');
  });
});
