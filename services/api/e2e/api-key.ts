import { randomBytes } from "node:crypto";
import { assert, borrower, call, callSigned, login, step } from "./lib.js";

async function main() {
  step("Logging in as borrower");
  const session = await login(borrower);

  step("Creating institution API key");
  const created = await call<{ keyId: string; secret: string }>(
    "POST",
    "/v1/api-keys",
    session.token,
    { label: "e2e-drill" },
  );
  const creds = { keyId: created.keyId, secret: created.secret };
  const path = `/v1/positions?party=${session.partyId}`;

  step("1. Valid signed request -> 200");
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const okRes = await callSigned("GET", path, creds, { timestamp: ts, nonce });
  assert(okRes.status === 200, `expected 200 for valid signed request, got ${okRes.status}: ${okRes.text}`);

  step("2. Replayed nonce -> 401");
  const replayRes = await callSigned("GET", path, creds, { timestamp: ts, nonce });
  assert(replayRes.status === 401, `expected 401 for replayed nonce, got ${replayRes.status}: ${replayRes.text}`);

  step("3. Stale timestamp -> 401");
  const staleTs = String(Math.floor(Date.now() / 1000) - 600);
  const staleRes = await callSigned("GET", path, creds, { timestamp: staleTs });
  assert(staleRes.status === 401, `expected 401 for stale timestamp, got ${staleRes.status}: ${staleRes.text}`);

  step("4. Revoke key and confirm -> 401");
  await call<unknown>("DELETE", `/v1/api-keys/${creds.keyId}`, session.token);
  const revokedRes = await callSigned("GET", path, creds);
  assert(revokedRes.status === 401, `expected 401 for revoked key, got ${revokedRes.status}: ${revokedRes.text}`);

  step("API-key e2e drill passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
