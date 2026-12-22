import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, type TxResult } from "../api.ts";
import { setUnauthorizedHandler } from "../unauthorized.ts";

/**
 * `api.submitTx` hands a wallet-signed envelope back and resolves with the network's verdict.
 * The API answers 200 (settled) or 422 (closed and failed) with a `TxResult` body, 202 while it is
 * still pending, 502 when the send itself failed, and 404 for a transaction it did not build.
 * A 422 is a result, not a transport error, so it resolves; everything else that is not 2xx throws.
 */

const BASE = "https://api.example.test";

const result = (over: Partial<TxResult> = {}): TxResult => ({
  txHash: "a1b2c3",
  kind: "draw",
  refId: "line-1",
  status: "settled",
  ledger: 4242,
  ...over,
});

type Reply = { status?: number; body?: unknown; raw?: string };

function serve({ status = 200, body = {}, raw }: Reply = {}) {
  const spy = vi.fn<typeof fetch>(async () => new Response(raw ?? JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", spy);
  return spy;
}

async function rejection(p: Promise<unknown>): Promise<ApiError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof ApiError)) throw new Error(`expected an ApiError, got ${String(err)}`);
  return err;
}

beforeEach(() => {
  vi.stubEnv("VITE_API_URL", BASE);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setUnauthorizedHandler(null);
});

describe("api.submitTx: the request", () => {
  it("posts the signed envelope to /v1/tx/submit as JSON, with the session token", async () => {
    const spy = serve({ body: result() });
    await api.submitTx("session-token", "SIGNED-XDR");
    expect(spy).toHaveBeenCalledTimes(1);
    const [url, init] = spy.mock.calls[0] ?? [];
    expect(String(url)).toBe(`${BASE}/v1/tx/submit`);
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ signedXdr: "SIGNED-XDR" }));
    expect(init?.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer session-token",
    });
  });
});

describe("api.submitTx: the network has a verdict", () => {
  it("resolves a 200 with the settled result", async () => {
    const settled = result({ status: "settled", ledger: 4242 });
    serve({ status: 200, body: settled });
    const out: TxResult = await api.submitTx("tok", "XDR");
    expect(out).toEqual(settled);
    expect(out.status).toBe("settled");
  });

  it("resolves a 422 with the failed result instead of throwing it", async () => {
    const failed = result({ status: "failed", ledger: 4243 });
    serve({ status: 422, body: failed });
    const out: TxResult = await api.submitTx("tok", "XDR");
    expect(out).toEqual(failed);
    expect(out.status).toBe("failed");
  });

  it("resolves a 422 for an expired transaction the same way", async () => {
    const expired = result({ status: "expired", ledger: null });
    serve({ status: 422, body: expired });
    const out: TxResult = await api.submitTx("tok", "XDR");
    expect(out).toEqual(expired);
    expect(out.status).toBe("expired");
  });

  it("resolves a 202 with the pending result, no ledger yet", async () => {
    const pending = result({ status: "pending", ledger: null });
    serve({ status: 202, body: pending });
    const out: TxResult = await api.submitTx("tok", "XDR");
    expect(out).toEqual(pending);
    expect(out.status).toBe("pending");
    expect(out.ledger).toBeNull();
  });
});

describe("api.submitTx: a 422 that is not a verdict (characterised, not endorsed)", () => {
  // Any 422 with a body resolves, whatever is in it. A 422 that carries only `{ error }`, such as a
  // proxy or a future validation refusal, comes back as an object with no `status`, typed as a
  // TxResult. XdrOutput would then apply an undefined status. These pin today's behaviour, so a
  // change to it is a deliberate one.
  it("resolves a 422 that carries only an error, as an object with no status", async () => {
    serve({ status: 422, body: { error: "unprocessable" } });
    const out = await api.submitTx("tok", "XDR");
    expect(out).toEqual({ error: "unprocessable" });
    expect(out.status).toBeUndefined();
  });

  it("resolves a 422 whose body is not JSON as an empty object", async () => {
    serve({ status: 422, raw: "<html>Unprocessable</html>" });
    const out = await api.submitTx("tok", "XDR");
    expect(out).toEqual({});
    expect(out.status).toBeUndefined();
  });
});

describe("api.submitTx: everything else that fails throws", () => {
  it("rethrows a 502 (the send failed) as an ApiError with the server's reason", async () => {
    serve({ status: 502, body: { error: "horizon timeout" } });
    const err = await rejection(api.submitTx("tok", "XDR"));
    expect(err.status).toBe(502);
    expect(err.message).toBe("horizon timeout");
    expect(err.body).toEqual({ error: "horizon timeout" });
  });

  it("rethrows a 404 (not a transaction this API built for you)", async () => {
    serve({ status: 404, body: { error: "not a transaction this API built for you" } });
    const err = await rejection(api.submitTx("tok", "XDR"));
    expect(err.status).toBe(404);
    expect(err.message).toBe("not a transaction this API built for you");
  });

  it("rethrows a 400 (an envelope the API could not read)", async () => {
    serve({ status: 400, body: { error: "signedXdr is not a valid transaction envelope" } });
    const err = await rejection(api.submitTx("tok", "XDR"));
    expect(err.status).toBe(400);
    expect(err.message).toBe("signedXdr is not a valid transaction envelope");
  });

  it("rethrows a 500, naming the path when the body says nothing", async () => {
    serve({ status: 500, raw: "boom" });
    const err = await rejection(api.submitTx("tok", "XDR"));
    expect(err.status).toBe(500);
    expect(err.message).toBe("request to /v1/tx/submit failed with 500");
  });

  it("rethrows a 401 as the expired-session error, and tells the app, not as a result", async () => {
    serve({ status: 401, body: { error: "jwt expired" } });
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    const err = await rejection(api.submitTx("old-token", "XDR"));
    expect(err.status).toBe(401);
    expect(err.message).toBe("Your session expired. Log in again.");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("lets a network failure through as it is", async () => {
    const boom = new TypeError("Failed to fetch");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(boom)));
    await expect(api.submitTx("tok", "XDR")).rejects.toBe(boom);
  });
});
