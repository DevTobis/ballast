/** Shared HTTP helper for the issuer NAV adapters (spikoNavAdapter.ts, etherfuseNavAdapter.ts). */

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_RETRIES = 1;
const MAX_RETRIES = 10;
const RETRY_BASE_DELAY_MS = 250;
const RETRY_JITTER_MS = 500;
const RETRYABLE_STATUSES = new Set([429, 503]);

export interface NavHttpConfig {
  timeoutMs: number;
  retries: number;
}

export interface GetJsonOptions {
  timeoutMs?: number;
  retries?: number;
  env?: NodeJS.ProcessEnv;
  random?: () => number;
}

export function loadNavHttpConfig(env: NodeJS.ProcessEnv = process.env): NavHttpConfig {
  const timeoutRaw = env.PRICE_GUARD_HTTP_TIMEOUT_MS;
  let timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;
  if (timeoutRaw !== undefined) {
    const trimmed = timeoutRaw.trim();
    const parsed = Number(trimmed);
    if (!/^[1-9][0-9]*$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed > MAX_REQUEST_TIMEOUT_MS) {
      throw new Error(
        `price-guard: PRICE_GUARD_HTTP_TIMEOUT_MS must be an integer between 1 and ${MAX_REQUEST_TIMEOUT_MS}, got "${timeoutRaw}"`,
      );
    }
    timeoutMs = parsed;
  }

  const retriesRaw = env.PRICE_GUARD_HTTP_RETRIES;
  let retries = DEFAULT_RETRIES;
  if (retriesRaw !== undefined) {
    const trimmed = retriesRaw.trim();
    const parsed = Number(trimmed);
    if (!/^(?:0|[1-9][0-9]*)$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed > MAX_RETRIES) {
      throw new Error(
        `price-guard: PRICE_GUARD_HTTP_RETRIES must be an integer between 0 and ${MAX_RETRIES}, got "${retriesRaw}"`,
      );
    }
    retries = parsed;
  }

  return { timeoutMs, retries };
}

function retryDelayMs(random: () => number): number {
  const sample = Math.min(1, Math.max(0, random()));
  return RETRY_BASE_DELAY_MS + Math.floor(sample * RETRY_JITTER_MS);
}

/**
 * GET `url` and parse JSON, failing on a non-2xx status or after `timeoutMs`. Timeouts, network
 * errors, and HTTP 429/503 responses are retried up to `retries` times with a jittered 250-750 ms
 * delay; other HTTP error statuses fail immediately.
 */
export async function getJson<T>(
  url: string,
  fetchImpl: typeof fetch = fetch,
  adapterLabel = "issuer",
  options: GetJsonOptions = {},
): Promise<T> {
  const config = loadNavHttpConfig(options.env);
  const timeoutMs = options.timeoutMs ?? config.timeoutMs;
  const maxAttempts = 1 + (options.retries ?? config.retries);
  const random = options.random ?? Math.random;

  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(random)));
      continue;
    }
    if (!res.ok) {
      if (RETRYABLE_STATUSES.has(res.status) && attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs(random)));
        continue;
      }
      const text = await res.text().catch(() => "");
      const singleLine = text.replace(/[\r\n]+/g, " ").trim();
      const truncated = singleLine.length > 200 ? singleLine.slice(0, 200) : singleLine;
      throw new Error(
        `${adapterLabel} NAV request failed: GET ${url} -> ${res.status} ${res.statusText}${truncated ? `: ${truncated}` : ""}`,
      );
    }
    try {
      return (await res.json()) as T;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`${adapterLabel} NAV request failed to parse JSON from GET ${url}: ${message}`);
    }
  }
}

export function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}
