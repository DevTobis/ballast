import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@ballast/db";
import { verifyWebhook } from "../src/webhooks/signing.js";
import { assert, borrower, call, login, step } from "./lib.js";

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  let respondStatus = 200;
  const received: Array<{ signature: string; body: string }> = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const signature = String(req.headers["x-ballast-signature"] ?? "");
      received.push({ signature, body });
      res.writeHead(respondStatus);
      res.end(respondStatus === 200 ? "ok" : "error");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/hook`;

  let subId: string | undefined;
  try {
    step("Logging in as borrower");
    const session = await login(borrower);

    step(`Subscribing to margin.state_changed at ${url}`);
    const sub = await call<{ id: string; secret: string }>("POST", "/v1/webhooks", session.token, {
      url,
      events: ["margin.state_changed"],
    });
    subId = sub.id;

    const db = getDb();
    const [line] = await db
      .select()
      .from(schema.creditLine)
      .where(eq(schema.creditLine.borrowerId, session.partyId))
      .limit(1);
    assert(line, "borrower has no credit line to emit margin_event for");

    step("1. Trigger margin.state_changed and verify signed delivery");
    await db.insert(schema.marginEvent).values({
      creditLineId: line.id,
      fromState: "Healthy",
      toState: "Warning",
      ltvBps: 7200,
    });

    const deadline = Date.now() + 30_000;
    while (received.length === 0 && Date.now() < deadline) {
      await sleep(500);
    }
    assert(received.length >= 1, "timed out waiting for webhook delivery");
    const first = received[0];
    assert(
      verifyWebhook(sub.secret, first.signature, first.body),
      "x-ballast-signature failed verifyWebhook",
    );

    step("2. Switch receiver to 500 and confirm retry is recorded in deliveries");
    respondStatus = 500;
    await db.insert(schema.marginEvent).values({
      creditLineId: line.id,
      fromState: "Warning",
      toState: "MarginCall",
      ltvBps: 8100,
    });

    const retryDeadline = Date.now() + 30_000;
    let retried = false;
    while (!retried && Date.now() < retryDeadline) {
      const { deliveries } = await call<{ deliveries: Array<{ attempts: number; status: string }> }>(
        "GET",
        `/v1/webhooks/${sub.id}/deliveries`,
        session.token,
      );
      if (deliveries.some((d) => d.attempts >= 1 && d.status !== "delivered")) {
        retried = true;
        break;
      }
      await sleep(500);
    }
    assert(retried, "timed out waiting for failed delivery retry");

    step("Webhooks e2e drill passed");
  } finally {
    if (subId) {
      try {
        const session = await login(borrower);
        await call<unknown>("DELETE", `/v1/webhooks/${subId}`, session.token);
      } catch {
        // best-effort cleanup
      }
    }
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
