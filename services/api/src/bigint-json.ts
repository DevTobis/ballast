/**
 * `JSON.stringify` has no native bigint support, and Ballast's on-chain amounts (i128 stroops) are
 * represented as `bigint` in TypeScript to avoid precision loss. Every bigint is written as its
 * decimal string (`10000000n` -> `"10000000"`), which is safe because these values are always whole
 * stroop counts, never floats.
 *
 * `buildServer` uses `serializeReply` for every response, so a route can return a bigint in
 * production and under `app.inject` alike, and nothing else in the process is affected. Code that
 * calls `JSON.stringify` itself on values that may hold a bigint passes `bigintReplacer`.
 */
export function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export function serializeReply(payload: unknown): string {
  return JSON.stringify(payload, bigintReplacer);
}
