/** Absolute disagreement between two readings, in basis points of the first. */
export function divergenceBps(a: bigint, b: bigint): number {
  if (a === 0n) return Number.POSITIVE_INFINITY;
  const diff = a > b ? a - b : b - a;
  return Number((diff * 10_000n) / a);
}
