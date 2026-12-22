const DEFAULT_READ_CONCURRENCY = 5;

/**
 * `KEEPER_READ_CONCURRENCY`: how many rows' read-only RPC calls a job runs at once (default 5).
 * Throws on anything but a positive integer, so a typo fails loudly instead of running serially.
 */
export function readConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.KEEPER_READ_CONCURRENCY;
  if (raw === undefined || raw === "") return DEFAULT_READ_CONCURRENCY;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`keeper: KEEPER_READ_CONCURRENCY must be a positive integer, got "${raw}"`);
  }
  return value;
}

/**
 * Calls `fn` on every item with at most `limit` calls in flight. Results come back in input order,
 * each settled on its own, so one failing item never stops or hides the others.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await fn(items[index]) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
