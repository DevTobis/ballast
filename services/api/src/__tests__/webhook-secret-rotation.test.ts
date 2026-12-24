import { describe, expect, it, vi } from "vitest";
import { schema, type Database } from "@ballast/db";
import type { ApiConfig } from "../config.js";
import type { ContractClients } from "../contract-clients.js";
import { SECRET_ROTATION_GRACE_S } from "../routes/webhooks.js";
import { buildServer } from "../server.js";
import { signSessionToken } from "../session-token.js";
import { deliverDue, signingSecrets } from "../webhooks/outbox.js";
import { decryptSecret, encryptSecret } from "../webhooks/secretBox.js";
import { signWebhook, verifyWebhook } from "../webhooks/signing.js";

const KEY = "ab".repeat(32);
const T = 1_800_000_000;
const BODY = '{"event":"margin.call_issued"}';

describe("signing with several secrets (#904)", () => {
  it("emits one v1 per secret, newest first, and a single secret is unchanged", () => {
    const one = signWebhook("new", T, BODY);
    expect(one).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
    expect(signWebhook(["new"], T, BODY)).toBe(one);
    const two = signWebhook(["new", "old"], T, BODY);
    expect(two.startsWith(`${one},v1=`)).toBe(true);
    expect(two.split(",")).toHaveLength(3);
    expect(() => signWebhook([], T, BODY)).toThrow();
  });

  it("verifies with either secret and rejects any other", () => {
    const header = signWebhook(["new", "old"], T, BODY);
    expect(verifyWebhook("new", header, BODY, T)).toBe(true);
    expect(verifyWebhook("old", header, BODY, T)).toBe(true);
    expect(verifyWebhook("other", header, BODY, T)).toBe(false);
    expect(verifyWebhook("old", header, `${BODY} `, T)).toBe(false);
    // Order does not matter, and the old single-v1 header still verifies.
    const [t, v1, v2] = header.split(",");
    expect(verifyWebhook("old", [t, v2, v1].join(","), BODY, T)).toBe(true);
    expect(verifyWebhook("new", signWebhook("new", T, BODY), BODY, T)).toBe(true);
  });

  it("still refuses a stale timestamp, a second t, and a header with no v1", () => {
    const header = signWebhook(["new", "old"], T, BODY);
    expect(verifyWebhook("old", header, BODY, T + 301)).toBe(false);
    expect(verifyWebhook("new", `t=${T + 999},${header}`, BODY, T)).toBe(false);
    expect(verifyWebhook("new", `${header},t=${T + 999}`, BODY, T)).toBe(false);
    expect(verifyWebhook("new", `t=${T}`, BODY, T)).toBe(false);
  });
});

describe("signingSecrets", () => {
  const now = new Date("2026-12-23T12:00:00Z");
  const sub = (over: Record<string, unknown> = {}) => ({
    secretCiphertext: encryptSecret("new", KEY),
    previousSecretCiphertext: encryptSecret("old", KEY),
    previousSecretExpiresAt: new Date(now.getTime() + 1000),
    ...over,
  });

  it("adds the previous secret only until its grace period ends", () => {
    expect(signingSecrets(sub(), KEY, now)).toEqual(["new", "old"]);
    expect(signingSecrets(sub({ previousSecretExpiresAt: now }), KEY, now)).toEqual(["new"]);
    expect(signingSecrets(sub({ previousSecretExpiresAt: null }), KEY, now)).toEqual(["new"]);
    expect(signingSecrets(sub({ previousSecretCiphertext: null }), KEY, now)).toEqual(["new"]);
  });

  it("is what the outbox signs a delivery with", async () => {
    const tables = new Map<unknown, unknown[]>([
      [
        schema.webhookDelivery,
        [{ id: "d-1", subscriptionId: "sub-1", eventKey: "k", event: "margin.call_issued", payload: { a: 1 }, status: "pending", attempts: 0, nextAttemptAt: now }],
      ],
      [schema.webhookSubscription, [{ id: "sub-1", partyId: "p", url: "https://hooks.example.com/x", events: [], active: true, createdAt: now, ...sub() }]],
    ]);
    const chain = (rows: unknown[]) => {
      const p = Promise.resolve(rows) as Promise<unknown[]> & Record<string, unknown>;
      p.where = () => chain(rows);
      p.limit = () => chain(rows);
      return p;
    };
    const db = {
      select: () => ({ from: (t: unknown) => chain(tables.get(t) ?? []) }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    } as unknown as Database;
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch;

    await deliverDue(db, { now, secretKey: KEY, fetchImpl, resolve: async () => ["93.184.216.34"] });

    const init = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as RequestInit;
    const header = (init.headers as Record<string, string>)["x-ballast-signature"];
    const nowS = Math.floor(now.getTime() / 1000);
    expect(header.match(/v1=/g)).toHaveLength(2);
    expect(verifyWebhook("new", header, init.body as string, nowS)).toBe(true);
    expect(verifyWebhook("old", header, init.body as string, nowS)).toBe(true);
  });
});

describe("POST /v1/webhooks/subscriptions/:id/rotate-secret", () => {
  const config: ApiConfig = {
    port: 0,
    jwtSigningSecret: "test-signing-key",
    sep10ServerSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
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
