import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { schema, type Database } from "@ballast/db";
import type { ApiConfig } from "../config.js";
import type { ContractClients } from "../contract-clients.js";
import { SECRET_ROTATION_GRACE_S } from "../routes/webhooks.js";
import { buildServer } from "../server.js";
import { signSessionToken } from "../session-token.js";
import { decryptSecret, encryptSecret } from "../webhooks/secretBox.js";

const KEY = "ab".repeat(32);

describe("POST /v1/webhooks/subscriptions/:id/rotate-secret", () => {
  const config: ApiConfig = {
    port: 0,
    jwtSigningSecret: "test-signing-key",
    sep10ServerSecret: Keypair.random().secret(),
    sep10HomeDomain: "localhost",
    sep10WebAuthDomain: "localhost",
    networkPassphrase: "Test SDF Network ; September 2015",
    webhookSecretKey: KEY,
    apiKeySecretKey: "00".repeat(32),
    complianceEnforced: false,
    consoleOrigin: "http://localhost:5173",
  };
  const ACCOUNT = "GABCDEFTESTACCOUNT";
  const PARTY = "33333333-3333-3333-3333-333333333333";
  const authed = { authorization: `Bearer ${signSessionToken(ACCOUNT, config.jwtSigningSecret)}` };
  const OLD = encryptSecret("old-secret", KEY);

  /** Records updates and inserts; WHERE is ignored, so only the route's own checks scope rows. */
  function harness(subs: Record<string, unknown>[], cfg = config) {
    const updates: Array<{ table: unknown; set: Record<string, unknown> }> = [];
    const inserts: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const chain = (rows: unknown[]) => {
      const p = Promise.resolve(rows) as Promise<unknown[]> & Record<string, unknown>;
      p.where = () => chain(rows);
      p.orderBy = () => chain(rows);
      p.limit = () => chain(rows);
      return p;
    };
    const db: Record<string, unknown> = {
      select: () => ({
        from: (t: unknown) =>
          chain(t === schema.partyAccount ? [{ partyId: PARTY, stellarAccount: ACCOUNT, role: "borrower" }] : t === schema.webhookSubscription ? subs : []),
      }),
      update: (table: unknown) => ({
        set: (set: Record<string, unknown>) => {
          updates.push({ table, set });
          return { where: async () => undefined };
        },
      }),
      insert: (table: unknown) => ({
        values: async (values: Record<string, unknown>) => {
          inserts.push({ table, values });
        },
      }),
      execute: async () => [{ "?column?": 1 }],
    };
    db.transaction = async (fn: (tx: unknown) => unknown) => fn(db);
    const app = buildServer({ config: cfg, contracts: {} as ContractClients, db: db as unknown as Database });
    const rotate = (id = "sub-1", headers: Record<string, string> = authed) =>
      app.inject({ method: "POST", url: `/v1/webhooks/subscriptions/${id}/rotate-secret`, headers });
    return { rotate, updates, inserts };
  }

  const mine = { id: "sub-1", partyId: PARTY, url: "https://93.184.216.34/h", events: [], secretCiphertext: OLD, active: true, createdAt: new Date() };

  it("returns a new secret once, keeps the old one for the grace period, and audits it", async () => {
    const before = Date.now();
    const h = harness([mine]);
    const res = await h.rotate();
    expect(res.statusCode).toBe(200);
    const body = res.json() as { id: string; secret: string; previousSecretExpiresAt: string };
    expect(body.id).toBe("sub-1");
    expect(body.secret).toMatch(/^[0-9a-f]{64}$/);

    const update = h.updates.find((u) => u.table === schema.webhookSubscription)!;
    expect(decryptSecret(update.set.secretCiphertext as string, KEY)).toBe(body.secret);
    expect(update.set.previousSecretCiphertext).toBe(OLD);
    const expires = (update.set.previousSecretExpiresAt as Date).getTime();
    expect(expires).toBeGreaterThanOrEqual(before + SECRET_ROTATION_GRACE_S * 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + SECRET_ROTATION_GRACE_S * 1000);
    expect(new Date(body.previousSecretExpiresAt).getTime()).toBe(expires);

    const audit = h.inserts.find((i) => i.table === schema.auditLog)!;
    expect(audit.values).toMatchObject({ actor: ACCOUNT, action: "webhook.rotate_secret", payload: { subscriptionId: "sub-1", partyId: PARTY } });
    // The audit row never carries a secret.
    const logged = JSON.stringify(audit.values);
    expect(logged).not.toContain(body.secret);
    expect(logged).not.toContain("old-secret");
    expect(logged).not.toContain(OLD);
  });

  it("answers 404 for another party's or an inactive subscription, and changes nothing", async () => {
    for (const sub of [{ ...mine, partyId: "someone-else" }, { ...mine, active: false }, null]) {
      const h = harness(sub ? [sub] : []);
      const res = await h.rotate();
      expect(res.statusCode).toBe(404);
      expect(h.updates).toHaveLength(0);
      expect(h.inserts).toHaveLength(0);
    }
  });

  it("needs authentication and a configured secret key", async () => {
    expect((await harness([mine]).rotate("sub-1", {})).statusCode).toBe(401);
    const off = harness([mine], { ...config, webhookSecretKey: "" });
    expect((await off.rotate()).statusCode).toBe(503);
    expect(off.updates).toHaveLength(0);
  });
});
