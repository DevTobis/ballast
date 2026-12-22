import { desc, eq } from "drizzle-orm";
import { schema, type Database } from "@ballast/db";
import type { MarginState } from "@ballast/domain-types";

const DEFAULT_SAMPLE_BPS = 100;
const DEFAULT_SAMPLE_MINUTES = 60;

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Writes a `margin_sample` row if LTV moved enough, or the last one is old enough. */
export async function sampleLine(
  db: Database,
  creditLineId: string,
  reading: { ltvBps: number; state: MarginState },
  now: Date = new Date(),
): Promise<boolean> {
  const minBps = positiveInt(process.env.MARGIN_SAMPLE_BPS, DEFAULT_SAMPLE_BPS);
  const maxAgeMs = positiveInt(process.env.MARGIN_SAMPLE_MINUTES, DEFAULT_SAMPLE_MINUTES) * 60_000;

  const [last] = await db
    .select()
    .from(schema.marginSample)
    .where(eq(schema.marginSample.creditLineId, creditLineId))
    .orderBy(desc(schema.marginSample.sampledAt))
    .limit(1);

  if (last && Math.abs(reading.ltvBps - last.ltvBps) < minBps && now.getTime() - last.sampledAt.getTime() < maxAgeMs) {
    return false;
  }

  await db
    .insert(schema.marginSample)
    .values({ creditLineId, ltvBps: reading.ltvBps, state: reading.state, sampledAt: now });
  return true;
}
