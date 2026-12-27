import { schema, type Database } from "@ballast/db";
import { eq } from "drizzle-orm";
import type { CreditLineClient } from "@ballast/contract-clients";
import type { Logger } from "@ballast/observability";
import { recomputeLine } from "./monitor.js";
import { sampleLine } from "./sample.js";

export const DEFAULT_MARGIN_MONITOR_CONCURRENCY = 10;

export function parseConcurrency(raw = process.env.MARGIN_MONITOR_CONCURRENCY): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MARGIN_MONITOR_CONCURRENCY;
}

export interface PollPassSummary {
  checked: number;
  durationMs: number;
}

export async function pollOnce(
  db: Database,
  creditLineClient: CreditLineClient,
  logger: Pick<Logger, "info" | "error">,
  recomputeFn = recomputeLine,
  sampleFn = sampleLine,
  concurrency = parseConcurrency(),
): Promise<PollPassSummary> {
  const startedAt = Date.now();
  const openLines = await db.select().from(schema.creditLine).where(eq(schema.creditLine.status, "open"));
  const lines = openLines.filter((line): line is typeof line & { contractLineId: string } => Boolean(line.contractLineId));
  const batchSize = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : DEFAULT_MARGIN_MONITOR_CONCURRENCY;

  for (let i = 0; i < lines.length; i += batchSize) {
    const batch = lines.slice(i, i + batchSize);
    await Promise.allSettled(
      batch.map(async (line) => {
        try {
          const result = await recomputeFn(db, creditLineClient, {
            id: line.id,
            contractLineId: line.contractLineId,
          });
          if (result.changed) {
            logger.info(
              { lineId: line.id, from: result.fromState, to: result.toState, ltvBps: result.ltvBps },
              "margin-monitor: margin state changed",
            );
          }
          await sampleFn(db, line.id, { ltvBps: result.ltvBps, state: result.toState });
        } catch (err) {
          logger.error({ err, lineId: line.id }, "margin-monitor: recompute failed for line");
        }
      }),
    );
  }

  return { checked: lines.length, durationMs: Date.now() - startedAt };
}
