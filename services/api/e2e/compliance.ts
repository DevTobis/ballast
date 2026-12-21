import { eq } from "drizzle-orm";
import { getDb, schema } from "@ballast/db";
import { assert, borrower, call, login, RWA_SAC, step, units } from "./lib.js";

const API_URL = process.env.API_URL ?? "http://localhost:3000";

async function postRaw(path: string, token: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

async function main() {
  step("Logging in as borrower");
  const session = await login(borrower);
  const db = getDb();

  const [party] = await db
    .select()
    .from(schema.party)
    .where(eq(schema.party.id, session.partyId))
    .limit(1);
  assert(party, `party ${session.partyId} not found`);
  const originalKyb = party.kybStatus;

  const positions = await call<{ creditLines: Array<{ id: string; borrowerId: string }> }>(
    "GET",
    `/v1/positions?party=${session.partyId}`,
    session.token,
  );
  const line = positions.creditLines.find((l) => l.borrowerId === session.partyId);
  assert(line, "borrower has no credit line to test compliance gate against");

  const assets = await call<{ assets: Array<{ id: string; contractC: string }> }>(
    "GET",
    "/v1/assets",
    session.token,
  );
  const rwa = assets.assets.find((a) => a.contractC === RWA_SAC) ?? assets.assets[0];
  assert(rwa, "no asset found");

  try {
    step("1. Set borrower KYB to pending");
    await db
      .update(schema.party)
      .set({ kybStatus: "pending" })
      .where(eq(schema.party.id, session.partyId));

    step("2. Assert gated route POST /v1/credit-lines/:id/pledges returns 403");
    const heldRes = await postRaw(`/v1/credit-lines/${line.id}/pledges`, session.token, {
      assetId: rwa.id,
      units: units(1),
      custodyMode: "escrow",
    });
    assert(
      heldRes.status === 403,
      `expected 403 for pending KYB (ensure API runs with COMPLIANCE_ENFORCED=true), got ${heldRes.status}: ${heldRes.text}`,
    );

    step("3. Assert repay route is still allowed for held party");
    const repayRes = await postRaw(`/v1/credit-lines/${line.id}/repay`, session.token, {
      amount: units(1),
    });
    assert(repayRes.status !== 403, `repay must not be blocked by compliance hold (got ${repayRes.status})`);

    step("4. Approve KYB and assert pledge succeeds (201)");
    await db
      .update(schema.party)
      .set({ kybStatus: "approved" })
      .where(eq(schema.party.id, session.partyId));

    const okRes = await postRaw(`/v1/credit-lines/${line.id}/pledges`, session.token, {
      assetId: rwa.id,
      units: units(1),
      custodyMode: "escrow",
    });
    assert(okRes.status === 201, `expected 201 after KYB approval, got ${okRes.status}: ${okRes.text}`);

    step("Compliance gate e2e drill passed");
  } finally {
    await db
      .update(schema.party)
      .set({ kybStatus: originalKyb })
      .where(eq(schema.party.id, session.partyId));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
