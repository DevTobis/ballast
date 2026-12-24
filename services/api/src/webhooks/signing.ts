/**
 * Delivery signatures. The header is `t=<unix seconds>,v1=<hex hmac-sha256 of "<t>.<body>">`.
 * Signing the timestamp together with the body lets a subscriber reject a captured request that is
 * replayed later: verify the HMAC, then check `t` is within a few minutes of now.
 *
 * While a rotated secret is in its grace period (#904) the header carries one `v1` per secret,
 * newest first: `t=<unix>,v1=<new>,v1=<old>`. A subscriber holding either secret verifies.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_TOLERANCE_S = 300;

function mac(secret: string, timestampS: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestampS}.${body}`).digest("hex");
}

/** One secret, or several during a rotation (newest first): one `v1` each. */
export function signWebhook(secrets: string | readonly string[], timestampS: number, body: string): string {
  const list = typeof secrets === "string" ? [secrets] : secrets;
  if (list.length === 0) throw new Error("signWebhook needs at least one secret");
  return [`t=${timestampS}`, ...list.map((s) => `v1=${mac(s, timestampS, body)}`)].join(",");
}

/** What a subscriber runs on receipt. Exported here so the docs and tests share one definition. */
export function verifyWebhook(secret: string, header: string, body: string, nowS: number): boolean {
  const parts = header.split(",").map((p) => {
    const i = p.indexOf("=");
    return i < 0 ? ["", ""] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
  });
  const timestamps = parts.filter(([k]) => k === "t");
  if (timestamps.length !== 1) return false;
  const t = Number(timestamps[0][1]);
  if (!Number.isInteger(t) || Math.abs(nowS - t) > SIGNATURE_TOLERANCE_S) return false;
  const expected = Buffer.from(mac(secret, t, body), "hex");
  // Every v1 is compared, so the time taken does not say which one matched.
  let ok = false;
  for (const [k, v] of parts) {
    if (k !== "v1") continue;
    const given = Buffer.from(v, "hex");
    if (given.length === expected.length && timingSafeEqual(expected, given)) ok = true;
  }
  return ok;
}
