/**
 * Drill for the KYB compliance gate: a party on hold cannot take on risk, but can always get out.
 *
 *  1. lender opens and funds a line; borrower pledges 60 RWA1 and draws 10 TUSD
 *  2. borrower's KYB is set to pending: a new pledge is refused with 403
 *  3. the held borrower can still repay and release; a held lender can still withdraw
 *  4. KYB is approved again: the pledge goes through
 *
 * Needs `services/api` running with `COMPLIANCE_ENFORCED=true`. Run via `scripts/e2e-compliance.sh`.
 */
import { createDatabase, schema } from "@ballast/db";
import { eq } from "drizzle-orm";
import { act, assert, borrower, call, lender, login, run, seededAsset, step, units, waitFor, type Built } from "./lib.js";

async function main() {
  const lenderSession = await login(lender);
  const borrowerSession = await login(borrower);
  const asset = await waitFor("an Ok price", seededAsset, (a) => a.price?.status === "Ok");
  const db = createDatabase();

  const kybStatus = async (partyId: string) => {
    const [party] = await db.select().from(schema.party).where(eq(schema.party.id, partyId)).limit(1);
    assert(party, `party ${partyId} not found`);
    return party.kybStatus;
  };
  const setKyb = async (partyId: string, status: string) => {
    await db.update(schema.party).set({ kybStatus: status }).where(eq(schema.party.id, partyId));
  };

  step("Setting up: an open, funded line with collateral and some debt");
  const opened = await act<Built & { creditLineId: string }>(lenderSession, lender, "POST", "/v1/credit-lines", {
    lenderId: lenderSession.partyId,
    borrowerId: borrowerSession.partyId,
    loanCcy: "TUSD",
    limit: units(1000),
    rateBps: 700,
    feeBps: 0,
    cureWindowS: 86_400,
    asset: asset.contractC,
    agreementHash: "00".repeat(32),
  });
  const linePath = `/v1/credit-lines/${opened.creditLineId}`;
  await act(lenderSession, lender, "POST", `${linePath}/fund`, { amount: units(100) });
  const pledgeBody = (n: number) => ({ assetId: asset.id, units: units(n), custodyMode: "escrow" });
  const pledged = await act<Built & { pledgeId: string }>(
    borrowerSession,
    borrower,
    "POST",
    `${linePath}/pledges`,
    pledgeBody(20),
  );
  await act(borrowerSession, borrower, "POST", `${linePath}/pledges`, pledgeBody(40));
  await act(borrowerSession, borrower, "POST", `${linePath}/draws`, { amount: units(10), to: borrower.publicKey() });

  const originalBorrower = await kybStatus(borrowerSession.partyId);
  const originalLender = await kybStatus(lenderSession.partyId);
  try {
    step("A pending borrower cannot pledge");
    await setKyb(borrowerSession.partyId, "pending");
    let refusal = "";
    try {
      await call("POST", `${linePath}/pledges`, borrowerSession.token, pledgeBody(1));
    } catch (err) {
      refusal = err instanceof Error ? err.message : String(err);
    }
    assert(
      refusal.includes("-> 403"),
      `expected 403 (is the API running with COMPLIANCE_ENFORCED=true?), got "${refusal || "success"}"`,
    );

    step("The held borrower can still repay and release");
    await act(borrowerSession, borrower, "POST", `${linePath}/repayments`, { amount: units(5) });
    await act(borrowerSession, borrower, "DELETE", `${linePath}/pledges/${pledged.pledgeId}`);

    step("A held lender can still withdraw undrawn funds");
    await setKyb(lenderSession.partyId, "pending");
    await act(lenderSession, lender, "POST", `${linePath}/withdrawals`, { kind: "undrawn", amount: units(10) });
    await setKyb(lenderSession.partyId, originalLender);

    step("Approved again, the pledge goes through");
    await setKyb(borrowerSession.partyId, "approved");
    await act(borrowerSession, borrower, "POST", `${linePath}/pledges`, pledgeBody(1));
  } finally {
    await setKyb(borrowerSession.partyId, originalBorrower);
    await setKyb(lenderSession.partyId, originalLender);
  }

  console.log(">>> Compliance gate E2E passed.");
  process.exit(0);
}

run(main);
