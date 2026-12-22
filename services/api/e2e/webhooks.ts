/**
 * Drill for webhook delivery: a signed POST arrives, and a failing receiver gets a retry.
 *
 * The API refuses to deliver to loopback and private addresses, so the local receiver started here
 * has to be reached through a public tunnel: point one at `WEBHOOK_RECEIVER_PORT` (default 4599)
 * and set `WEBHOOK_RECEIVER_URL` to its public URL. The margin event is written straight to the
 * `margin_event` table, the same row the services write and the API fans out from.
 *
 * Run via `scripts/e2e-webhooks.sh`.
 */
import { createServer } from "node:http";
import { createDatabase, schema } from "@ballast/db";
import { eq } from "drizzle-orm";
import { verifyWebhook } from "../src/webhooks/signing.js";
import { assert, borrower, call, login, required, run, step, waitFor } from "./lib.js";

async function main() {
  const url = required("WEBHOOK_RECEIVER_URL");
  const port = Number(process.env.WEBHOOK_RECEIVER_PORT ?? 4599);
  let respondStatus = 200;
  const received: Array<{ signature: string; body: string }> = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        signature: String(req.headers["x-ballast-signature"] ?? ""),
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(respondStatus);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

  const session = await login(borrower);
  const db = createDatabase();
  const [line] = await db
    .select()
    .from(schema.creditLine)
    .where(eq(schema.creditLine.borrowerId, session.partyId))
    .limit(1);
  assert(line, "the borrower has a credit line (run scripts/e2e-services.sh first)");

  step(`Subscribing ${url} to margin.state_changed`);
  const sub = await call<{ id: string; secret: string }>("POST", "/v1/webhooks/subscriptions", session.token, {
    url,
    events: ["margin.state_changed"],
  });

  const emit = (fromState: string, toState: string, ltvBps: number) =>
    db.insert(schema.marginEvent).values({ creditLineId: line.id, fromState, toState, ltvBps });

  try {
    step("A signed delivery arrives");
    await emit("Healthy", "Warning", 7200);
    const first = await waitFor("a delivery", async () => received[0], (d) => d !== undefined);
    assert(
      verifyWebhook(sub.secret, first.signature, first.body, Math.floor(Date.now() / 1000)),
      "x-ballast-signature does not verify",
    );

    step("A receiver answering 500 gets a retry, visible in the delivery list");
    respondStatus = 500;
    await emit("Warning", "MarginCall", 8100);
    await waitFor(
      "a failed attempt",
      () =>
        call<{ deliveries: Array<{ attempts: number; status: string }> }>(
          "GET",
          `/v1/webhooks/subscriptions/${sub.id}/deliveries`,
          session.token,
        ),
      ({ deliveries }) => deliveries.some((d) => d.attempts >= 1 && d.status !== "delivered"),
    );
  } finally {
    await fetch(`${process.env.API_URL ?? "http://localhost:3000"}/v1/webhooks/subscriptions/${sub.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${session.token}` },
    });
    server.close();
  }

  console.log(">>> Webhook delivery E2E passed.");
  process.exit(0);
}

run(main);
