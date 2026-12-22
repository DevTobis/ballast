/**
 * Thin wrapper around `@stellar/stellar-sdk`'s Soroban RPC client (PRD §6.5: "CAP-67 events and
 * contract events over Stellar RPC"). Keeping this as a seam (rather than calling
 * `rpc.Server` directly from `poller.ts`) makes `pollOnce` easy to unit test with a mock.
 */
import { rpc, xdr } from "@stellar/stellar-sdk";

export interface EventFilter {
  /** Contract addresses (C...) to filter events for. */
  contractIds: string[];
  /** Optional topic filters — each entry is an OR'd list of base64 XDR `ScVal`s, `"*"` wildcard allowed. */
  topics?: string[][];
}

export interface RawChainEvent {
  /** The RPC's paging token for this event; pass the last one back as `cursor` for the next page. */
  id?: string;
  ledger: number;
  txHash: string;
  contractId: string;
  /** Topics, still `ScVal`-typed as returned by the RPC client (decoded by the caller via `scValToNative`). */
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}

export interface GetEventsResult {
  events: RawChainEvent[];
  latestLedger: number;
}

export interface GetHealthResult {
  latestLedger: number;
  /** Oldest ledger this RPC still retains events for; `getEvents` rejects a smaller `startLedger`. */
  oldestLedger: number;
  /** How many ledgers of history the RPC keeps, so callers can reason about the next clamp. */
  ledgerRetentionWindow: number;
}

export interface RpcClient {
  getEvents(args: {
    startLedger: number;
    filters: EventFilter[];
    limit?: number;
    /** Resume after this event id instead of from `startLedger` (the RPC accepts one or the other). */
    cursor?: string;
  }): Promise<GetEventsResult>;
  getLatestLedger(): Promise<{ sequence: number }>;
  getHealth(): Promise<GetHealthResult>;
}

export interface WithRetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  /** Decide whether an error is worth retrying. Defaults to {@link isTransientRpcError}. */
  isRetryable?: (err: unknown) => boolean;
  /** Random source in [0, 1) for jitter; injectable so tests are deterministic. */
  random?: () => number;
}

/** Node/undici error codes for connection-level failures that may succeed on a later attempt. */
const TRANSIENT_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ERR_NETWORK",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** JSON-RPC error codes for requests that will fail identically on every attempt. */
const PERMANENT_JSON_RPC_CODES = new Set([-32700, -32600, -32601, -32602]);

function errorField(err: unknown, field: string): unknown {
  return typeof err === "object" && err !== null ? (err as Record<string, unknown>)[field] : undefined;
}

function httpStatus(err: unknown): number | undefined {
  const status =
    errorField(err, "status") ??
    errorField(err, "statusCode") ??
    errorField(errorField(err, "response"), "status");
  return typeof status === "number" ? status : undefined;
}

/**
 * Default retry predicate: only transient failures are worth another attempt — network errors,
 * timeouts, HTTP 429 and 5xx. Permanent errors (other 4xx, invalid params, out-of-range ledger)
 * fail fast instead of burning the full backoff on every call. Unrecognized errors are not
 * retried; the next poll cycle is the safety net for those.
 */
export function isTransientRpcError(err: unknown): boolean {
  const status = httpStatus(err);
  if (status !== undefined) return status === 429 || status >= 500;

  const code = errorField(err, "code");
  // -32603 is the JSON-RPC internal error, which may clear; the permanent codes above never do.
  if (typeof code === "number") return code === -32603 && !PERMANENT_JSON_RPC_CODES.has(code);
  if (typeof code === "string" && TRANSIENT_ERROR_CODES.has(code)) return true;

  const cause = errorField(err, "cause");
  if (cause !== undefined && cause !== err && isTransientRpcError(cause)) return true;

  const name = errorField(err, "name");
  if (name === "TimeoutError") return true;

  const rawMessage = errorField(err, "message");
  const message = err instanceof Error ? err.message : typeof rawMessage === "string" ? rawMessage : "";
  return /\b429\b|\b5\d\d\b|too many requests|rate.?limit|timed? ?out|socket hang up|network|fetch failed|service unavailable|bad gateway|gateway timeout/i.test(
    message,
  );
}

/**
 * Retries a flaky RPC call with exponential backoff and full jitter. Public RPC endpoints drop
 * connections and rate-limit; one failed call should not abandon a whole poll when the next
 * attempt would work. Permanent errors are thrown after a single attempt, and jitter keeps
 * instances from retrying in lockstep after an outage.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  {
    attempts = 4,
    baseDelayMs = 500,
    isRetryable = isTransientRpcError,
    random = Math.random,
  }: WithRetryOptions = {},
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt >= attempts - 1 || !isRetryable(err)) throw err;
      const capMs = baseDelayMs * 2 ** attempt;
      const delayMs = Math.min(1, Math.max(0, random())) * capMs;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

/**
 * Wraps `rpc.Server` (the SDK's Soroban RPC client, exposing the JSON-RPC `getEvents`,
 * `getLatestLedger` and `getHealth` methods per https://developers.stellar.org/docs/data/rpc).
 * Only the subset this service needs is surfaced through `RpcClient`.
 */
export function createRpcClient(rpcUrl: string): RpcClient {
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });

  return {
    async getEvents({ startLedger, filters, limit, cursor }) {
      const rpcFilters = filters.map((f) => ({
        type: "contract" as const,
        contractIds: f.contractIds,
        topics: f.topics,
      }));
      const response = await withRetry(() =>
        server.getEvents(
          cursor ? { cursor, filters: rpcFilters, limit } : { startLedger, filters: rpcFilters, limit },
        ),
      );

      return {
        latestLedger: response.latestLedger,
        events: response.events.map((e) => ({
          id: e.id,
          ledger: e.ledger,
          txHash: e.txHash,
          contractId: e.contractId ? e.contractId.toString() : "",
          topic: e.topic,
          value: e.value,
        })),
      };
    },

    async getLatestLedger() {
      const result = await withRetry(() => server.getLatestLedger());
      return { sequence: result.sequence };
    },

    async getHealth() {
      const result = await withRetry(() => server.getHealth());
      return {
        latestLedger: result.latestLedger,
        oldestLedger: result.oldestLedger,
        ledgerRetentionWindow: result.ledgerRetentionWindow,
      };
    },
  };
}
