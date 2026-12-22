import { describe, expect, it, vi } from "vitest";
import { schema, type Database } from "@ballast/db";
import type { ApiConfig } from "../config.js";
import type { ContractClients } from "../contract-clients.js";
import { SCREENING_TTL_MS } from "../compliance/gate.js";
import type { SanctionsScreener } from "../compliance/screener.js";
import { signRequest } from "../apiKeys.js";
import { buildServer } from "../server.js";
import { signSessionToken } from "../session-token.js";
import { encryptSecret } from "../webhooks/secretBox.js";

const ACCOUNT = "GACCOUNT";
const SECRET_KEY = "ab".repeat(32);
const KEY_ID = "bk_0123456789abcdef0123456789abcdef";
const KEY_SECRET = "c0ffee".repeat(10);
const MATCH = { type: "name", listed: "ACME SANCTIONED HOLDINGS", entNum: "9999" };

/** Serves one party, its account, one API key and the given sanctions checks; records every write. */
function statusDb(party: Record<string, unknown> | null, checks: Array<Record<string, unknown>> = []) {
  const writes: unknown[] = [];
  const chain = (rows: unknown[]) => {
    const p = Promise.resolve(rows) as Promise<unknown[]> & Record<string, unknown>;
    p.where = () => chain(rows);
    p.orderBy = () => chain(rows);
    p.limit = () => chain(rows);
    return p;
  };
  const key = {
    id: "row-1", partyId: "p1", stellarAccount: ACCOUNT, keyId: KEY_ID,
    secretCiphertext: encryptSecret(KEY_SECRET, SECRET_KEY), label: null, status: "active",
    createdAt: new Date(), lastUsedAt: null, revokedAt: null,
  };
  const newest = [...checks].sort((a, b) => (b.checkedAt as Date).getTime() - (a.checkedAt as Date).getTime());
  const db = {
    select: () => ({
      from: (t: unknown) =>
        t === schema.party ? chain(party ? [party] : [])
        : t === schema.partyAccount ? chain([{ partyId: "p1", stellarAccount: ACCOUNT, role: "borrower" }])
        : t === schema.partyApiKey ? chain([key])
        : t === schema.complianceCheck ? chain(newest)
        : chain([]),
    }),
    insert: (t: unknown) => ({
      values: (v: Record<string, unknown>) => {
        if (t !== schema.apiKeyNonce) writes.push({ table: t, values: v });
        return Object.assign(Promise.resolve(), {
          onConflictDoNothing: () => ({ returning: async () => [{ nonce: v.nonce }] }),
        });
      },
    }),
    update: (t: unknown) => ({
      set: (v: unknown) => ({
        where: async () => {
          if (t !== schema.partyApiKey) writes.push({ table: t, set: v });
        },
      }),
    }),
  } as unknown as Database;
  return { db, writes };
}

const config = (complianceEnforced: boolean): ApiConfig => ({
  port: 0, jwtSigningSecret: "test-signing-key",
  sep10ServerSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  sep10HomeDomain: "localhost", sep10WebAuthDomain: "localhost",
  networkPassphrase: "Test SDF Network ; September 2015",
  webhookSecretKey: SECRET_KEY, apiKeySecretKey: SECRET_KEY,
  complianceEnforced, consoleOrigin: "http://localhost:5173",
});

const approved = { id: "p1", legalName: "Ballast Treasury Partners Ltd", kybStatus: "approved" };
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600 * 1000);
const check = (result: string, checkedAt: Date, extra: Record<string, unknown> = {}) => ({
  partyId: "p1", kind: "sanctions", result, checkedAt, matches: [], listSource: "OFAC SDN", ...extra,
});

async function getStatus(
  party: Record<string, unknown> | null,
  checks: Array<Record<string, unknown>> = [],
  enforced = true,
) {
  const screen = vi.fn();
  const { db, writes } = statusDb(party, checks);
  const app = buildServer({ config: config(enforced), db, contracts: {} as ContractClients, screener: { screen } as SanctionsScreener });
  const res = await app.inject({
    method: "GET",
    url: "/v1/compliance/status",
    headers: { authorization: `Bearer ${signSessionToken(ACCOUNT, "test-signing-key")}` },
  });
  return { res, screen, writes };
}

describe("GET /v1/compliance/status", () => {
  it("reports a KYB hold, with no screening on record", async () => {
    const { res } = await getStatus({ ...approved, kybStatus: "pending" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      kybStatus: "pending",
      sanctions: { result: "none", checkedAt: null },
      enforced: true,
      allowed: false,
      screeningDue: false,
    });
  });

  it("reports a sanctions hold without leaking the match, the entity or the list", async () => {
    const checkedAt = hoursAgo(1);
    const { res } = await getStatus(approved, [check("match", checkedAt, { matches: [MATCH] })]);
    expect(res.json()).toEqual({
      kybStatus: "approved",
      sanctions: { result: "match", checkedAt: checkedAt.toISOString() },
      enforced: true,
      allowed: false,
      screeningDue: false,
    });
    for (const leaked of ["ACME", "9999", "entNum", "matches", "OFAC", "listSource"]) {
      expect(res.body).not.toContain(leaked);
    }
  });

  it("keeps reporting a match as a hold however old it is, as the gate does", async () => {
    const { res } = await getStatus(approved, [check("match", hoursAgo(72), { matches: [MATCH] })]);
    expect(res.json()).toMatchObject({ allowed: false, screeningDue: false });
  });

  it("reports a clear party inside the screening TTL as allowed", async () => {
    const checkedAt = hoursAgo(1);
    const { res } = await getStatus(approved, [check("clear", checkedAt), check("match", hoursAgo(5), { matches: [MATCH] })]);
    expect(res.json()).toEqual({
      kybStatus: "approved",
      sanctions: { result: "clear", checkedAt: checkedAt.toISOString() },
      enforced: true,
      allowed: true,
      screeningDue: false,
    });
  });

  it("flags a clear older than the TTL, or no screening yet, as due for screening on the next gated call", async () => {
    const stale = new Date(Date.now() - SCREENING_TTL_MS - 6 * 3600 * 1000);
    const old = await getStatus(approved, [check("clear", stale)]);
    expect(old.res.json()).toMatchObject({ sanctions: { result: "clear" }, allowed: true, screeningDue: true });

    const never = await getStatus(approved);
    expect(never.res.json()).toMatchObject({ sanctions: { result: "none", checkedAt: null }, allowed: true, screeningDue: true });
  });

  it("says the gate is off and allows a held party when COMPLIANCE_ENFORCED=false", async () => {
    const { res } = await getStatus({ ...approved, kybStatus: "pending" }, [], false);
    expect(res.json()).toEqual({
      kybStatus: "pending",
      sanctions: { result: "none", checkedAt: null },
      enforced: false,
      allowed: true,
      screeningDue: false,
    });
  });

  it("never screens and never writes, even when a screening is due", async () => {
    const { res, screen, writes } = await getStatus(approved, [check("clear", hoursAgo(48))]);
    expect(res.json().screeningDue).toBe(true);
    expect(screen).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("answers 404 for a caller whose party row is gone", async () => {
    const { res } = await getStatus(null);
    expect(res.statusCode).toBe(404);
  });

  it("requires authentication", async () => {
    const { db } = statusDb(approved);
    const app = buildServer({ config: config(true), db, contracts: {} as ContractClients });
    const res = await app.inject({ method: "GET", url: "/v1/compliance/status" });
    expect(res.statusCode).toBe(401);
  });

  it("works with API-key auth", async () => {
    const { db } = statusDb({ ...approved, kybStatus: "pending" });
    const app = buildServer({ config: config(true), db, contracts: {} as ContractClients });
    const url = "/v1/compliance/status";
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = "nonce-aaaaaaaaaaaaaaaa";
    const res = await app.inject({
      method: "GET",
      url,
      headers: {
        "x-api-key": KEY_ID, "x-timestamp": timestamp, "x-nonce": nonce,
        "x-signature": signRequest(KEY_SECRET, { timestamp, nonce, method: "GET", url, rawBody: "" }),
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ kybStatus: "pending", allowed: false });
  });
});
