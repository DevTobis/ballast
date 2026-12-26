/**
 * Delivery signatures. The header is `t=<unix seconds>,v1=<hex hmac-sha256 of "<t>.<body>">`.
 * Signing the timestamp together with the body lets a subscriber reject a captured request that is
 * replayed later: verify the HMAC, then check `t` is within a few minutes of now.
 *
 * While a signing secret is being rotated the header carries one `v1` per secret, newest first
 * (`t=...,v1=<new>,v1=<old>`), so a subscriber holding either secret can verify it.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_TOLERANCE_S = 300;

function hmac(secret: string, timestampS: number, body: string): Buffer {
  return createHmac("sha256", secret).update(`${timestampS}.${body}`).digest();
}

/** Signs with one secret, or with each of several (newest first) during a rotation. */
export function signWebhook(secrets: string | readonly string[], timestampS: number, body: string): string {
  const all = typeof secrets === "string" ? [secrets] : secrets;
  if (all.length === 0) throw new Error("signWebhook needs at least one secret");
  return [`t=${timestampS}`, ...all.map((secret) => `v1=${hmac(secret, timestampS, body).toString("hex")}`)].join(",");
}

/**
 * What a subscriber runs on receipt. Exported here so the docs and tests share one definition.
 * Passes if any `v1` was made with `secret`; every one is compared, each in constant time.
 */
export function verifyWebhook(secret: string, header: string, body: string, nowS: number): boolean {
  const valuesOf = (key: string) =>
    header.split(",").filter((part) => part.startsWith(`${key}=`)).map((part) => part.slice(key.length + 1));

  const timestamps = valuesOf("t");
  // Two timestamps are ambiguous: the one checked for age might not be the one that was signed.
  if (timestamps.length !== 1) return false;
  const t = Number(timestamps[0]);
  if (!Number.isInteger(t) || Math.abs(nowS - t) > SIGNATURE_TOLERANCE_S) return false;

  const expected = hmac(secret, t, body);
  return valuesOf("v1")
    .map((value) => Buffer.from(value, "hex"))
    .map((given) => given.length === expected.length && timingSafeEqual(expected, given))
    .includes(true);
}
