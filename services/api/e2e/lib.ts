/**
 * Shared plumbing for the end-to-end scripts in this directory. Each script plays the customers
 * against the running stack: real SEP-10 login, unsigned XDR from `services/api`, signed here
 * with the customer's own key (the API never sees a secret), handed back to `POST /v1/tx/submit`.
 * Run them through `scripts/e2e-services.sh` / `scripts/e2e-liquidation.sh`, which supply the env.
 */
import { randomBytes } from "node:crypto";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { signRequest } from "../src/apiKeys.js";

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`e2e: ${name} is not set (run via the scripts/e2e-*.sh wrappers)`);
  return value;
}

const API_URL = process.env.API_URL ?? "http://localhost:3000";
const PASSPHRASE = required("STELLAR_NETWORK_PASSPHRASE");

export const RWA_SAC = required("RWA_SAC");
export const lender = Keypair.fromSecret(required("LENDER_SECRET"));
export const borrower = Keypair.fromSecret(required("BORROWER_SECRET"));

/** One whole unit of a 7-decimal on-chain amount. */
export const UNIT = 10_000_000n;
export const units = (whole: number | bigint) => (BigInt(whole) * UNIT).toString();

export function step(message: string): void {
  console.log(`>>> ${message}`);
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`e2e assertion failed: ${message}`);
}

export const REQUEST_TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS ?? 30_000);
export const MAX_GET_RETRIES = 3;
export const RETRY_BACKOFF_MS = 500;

export async function call<T>(
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
  opts: { timeoutMs?: number; retries?: number; backoffMs?: number } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const isIdempotent = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";
  const maxRetries = isIdempotent ? (opts.retries ?? MAX_GET_RETRIES) : 0;
  const backoffMs = opts.backoffMs ?? RETRY_BACKOFF_MS;

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${API_URL}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, backoffMs * 2 ** attempt));
        continue;
      }
      throw err;
    }
    if (res.status >= 500 && attempt < maxRetries) {
      await new Promise((resolve) => setTimeout(resolve, backoffMs * 2 ** attempt));
      continue;
    }
    if (!res.ok) {
      const err = new Error(`${method} ${path} -> ${res.status}: ${text}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return JSON.parse(text) as T;
  }
}

export async function callSigned(
  method: string,
  path: string,
  creds: { keyId: string; secret: string },
  opts: { body?: unknown; timestamp?: string; nonce?: string } = {},
): Promise<{ status: number; text: string }> {
  const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : "";
  const timestamp = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = opts.nonce ?? randomBytes(16).toString("hex");
  const signature = signRequest(creds.secret, {
    timestamp,
    nonce,
    method,
    url: path,
    rawBody,
  });
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      "x-api-key": creds.keyId,
      "x-timestamp": timestamp,
      "x-nonce": nonce,
      "x-signature": signature,
    },
    body: opts.body !== undefined ? rawBody : undefined,
  });
  return { status: res.status, text: await res.text() };
}

function sign(xdr: string, keypair: Keypair): string {
  const tx = TransactionBuilder.fromXDR(xdr, PASSPHRASE);
  tx.sign(keypair);
  return tx.toXDR();
}

export interface Session {
  token: string;
  partyId: string;
}

export async function login(keypair: Keypair): Promise<Session> {
  const { transaction } = await call<{ transaction: string }>("POST", "/v1/auth/challenge", null, {
    account: keypair.publicKey(),
  });
  return call("POST", "/v1/auth/token", null, { transaction: sign(transaction, keypair) });
}

export interface Built {
  xdr: string;
  txHash: string;
}

/** Build -> sign locally -> submit through the API, and insist it settled. */
export async function act<T extends Built>(
  session: Session,
  keypair: Keypair,
  method: string,
  path: string,
  body?: unknown,
  opts: { pollIntervalMs?: number; pollTimeoutMs?: number } = {},
): Promise<T> {
  const built = await call<T>(method, path, session.token, body);
  let settled: { status: string; txHash: string };
  try {
    settled = await call<{ status: string; txHash: string }>("POST", "/v1/tx/submit", session.token, {
      signedXdr: sign(built.xdr, keypair),
    });
  } catch (err) {
    // Never retry POST /v1/tx/submit blindly after a timeout or 5xx: poll settle for the same hash.
    const status = (err as { status?: number } | null)?.status;
    if (status !== undefined && status < 500) {
      throw err;
    }
    settled = await waitFor(
      `tx ${built.txHash} settlement`,
      () => call<{ status: string; txHash: string }>("POST", `/v1/tx/${built.txHash}/settle`, session.token),
      (v) => v.status !== "pending",
      opts.pollTimeoutMs ?? 5 * 60_000,
      opts.pollIntervalMs ?? 5000,
    );
  }
  assert(settled.status === "settled", `${method} ${path} tx ${settled.txHash} is ${settled.status}`);
  assert(settled.txHash === built.txHash, "submitted hash matches the hash the API recorded");
  return built;
}

export async function waitFor<T>(
  what: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 5 * 60_000,
  intervalMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastSeen: unknown = undefined;
  let lastErr: unknown = undefined;
  for (;;) {
    try {
      const value = await read();
      lastSeen = value;
      lastErr = undefined;
      if (done(value)) return value;
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status !== undefined && status < 500) throw err;
      lastErr = err;
    }
    if (Date.now() > deadline) {
      const detail =
        lastErr !== undefined
          ? `last error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
          : `last saw ${JSON.stringify(lastSeen)}`;
      throw new Error(`e2e: timed out waiting for ${what}; ${detail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export interface AssetRow {
  id: string;
  code: string;
  contractC: string;
  price: { value: string; status: string } | null;
}

export async function seededAsset(): Promise<AssetRow> {
  const { assets } = await call<{ assets: AssetRow[] }>("GET", "/v1/assets", null);
  const asset = assets.find((a) => a.contractC === RWA_SAC);
  assert(asset, `asset ${RWA_SAC} is seeded`);
  return asset;
}

export interface LineDetail {
  contractLineId: string | null;
  status: string;
  drawn: string;
  funded: string | null;
  collateralValue: string | null;
  priceStatus: string | null;
  ltvBps: number;
  marginState: string;
  undrawn: string | null;
  claimableInterest: string | null;
  liquidation: { closed: boolean; debt: string; recovered: string; surplus: string; shortfall: string } | null;
}

export function run(main: () => Promise<void>): void {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
