import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../api.ts";
import { setUnauthorizedHandler } from "../unauthorized.ts";

const BASE = "https://api.example.test";

type Reply = { status?: number; body?: unknown; raw?: string };

/** Stubs `fetch` with one reply and returns the spy, so the request that went out can be read. */
function serve({ status = 200, body = {}, raw }: Reply = {}) {
  const spy = vi.fn<typeof fetch>(async () => new Response(raw ?? JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", spy);
  return spy;
}

/** The one request the spy saw: its URL and the init the client built. */
function sent(spy: ReturnType<typeof serve>) {
  expect(spy).toHaveBeenCalledTimes(1);
  const [url, init] = spy.mock.calls[0] ?? [];
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return { url: String(url), method: init?.method, body: init?.body, headers };
}

/** What a call to the API rejected with, so its fields can be read. */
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

describe("api: what goes out", () => {
  it("sends a GET to the configured address with no body and no content-type", async () => {
    const spy = serve({ body: { markets: [] } });
    await api.markets();
    const req = sent(spy);
    expect(req.url).toBe(`${BASE}/v1/public/markets`);
    expect(req.method).toBeUndefined();
    expect(req.body).toBeUndefined();
    expect(Object.keys(req.headers)).toEqual([]);
  });

  it("sends a POST with a body as JSON, with the body exactly as stringified", async () => {
    const spy = serve({ body: { transaction: "XDR" } });
    await api.challenge("GACCOUNT");
    const req = sent(spy);
    expect(req.url).toBe(`${BASE}/v1/auth/challenge`);
    expect(req.method).toBe("POST");
    expect(req.body).toBe(JSON.stringify({ account: "GACCOUNT" }));
    expect(req.headers["content-type"]).toBe("application/json");
  });

  it("sends no content-type on a POST that has no body, since Fastify rejects an empty JSON one", async () => {
    const spy = serve({ body: { status: "settled" } });
    await api.settleTx("tok", "abc123");
    const req = sent(spy);
    expect(req.url).toBe(`${BASE}/v1/tx/abc123/settle`);
    expect(req.method).toBe("POST");
    expect(req.body).toBeUndefined();
    expect(req.headers["content-type"]).toBeUndefined();
  });

  it("sends no content-type on a DELETE (releasePledge)", async () => {
    const spy = serve({ body: { projectedLtvBps: 4000 } });
    await api.releasePledge("tok", "line-1", "pledge-9");
    const req = sent(spy);
    expect(req.url).toBe(`${BASE}/v1/credit-lines/line-1/pledges/pledge-9`);
    expect(req.method).toBe("DELETE");
    expect(req.body).toBeUndefined();
    expect(req.headers["content-type"]).toBeUndefined();
    expect(req.headers.authorization).toBe("Bearer tok");
  });

  it("adds the session token as a bearer authorization header", async () => {
    const spy = serve({ body: { assets: [] } });
    await api.assets("session-token");
    expect(sent(spy).headers).toEqual({ authorization: "Bearer session-token" });
  });

  it("sends both headers on an authorized POST with a body", async () => {
    const spy = serve({ body: { status: "settled" } });
    await api.submitTx("session-token", "SIGNED");
    const req = sent(spy);
    expect(req.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer session-token",
    });
    expect(req.body).toBe(JSON.stringify({ signedXdr: "SIGNED" }));
  });

  it("omits authorization when there is no token", async () => {
    const spy = serve({ body: { transaction: "XDR" } });
    await api.token("SIGNED-CHALLENGE");
    const req = sent(spy);
    expect(req.headers.authorization).toBeUndefined();
    expect(Object.keys(req.headers)).toEqual(["content-type"]);
  });

  it("treats an empty token as no token", async () => {
    // `token ? … : {}`: an empty string is a missing session, not a bearer with nothing after it.
    const spy = serve({ body: { assets: [] } });
    await api.assets("");
    expect(sent(spy).headers.authorization).toBeUndefined();
  });
});

describe("api: what comes back", () => {
  it("returns the parsed body of a 200", async () => {
    serve({ body: { transaction: "XDR" } });
    await expect(api.challenge("G")).resolves.toEqual({ transaction: "XDR" });
  });

  it("treats every 2xx as success, not only 200 (a pending transaction is a 202)", async () => {
    for (const status of [201, 202, 203]) {
      serve({ status, body: { status: "pending", txHash: "abc" } });
      await expect(api.settleTx("tok", "abc"), String(status)).resolves.toEqual({
        status: "pending",
        txHash: "abc",
      });
    }
  });

  it("returns an empty object for a 200 with an empty body", async () => {
    serve({ raw: "" });
    await expect(api.markets()).resolves.toEqual({});
  });

  it("returns an empty object for a 200 whose body is not JSON", async () => {
    serve({ raw: "<html>ok</html>" });
    await expect(api.markets()).resolves.toEqual({});
  });
});

describe("api: errors", () => {
  it("throws ApiError with the body's error text, the status and the whole body", async () => {
    serve({ status: 400, body: { error: "bad account", detail: "x" } });
    const err = await rejection(api.challenge("nope"));
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(400);
    expect(err.message).toBe("bad account");
    expect(err.body).toEqual({ error: "bad account", detail: "x" });
  });

  it("falls back to the body's message when there is no error", async () => {
    serve({ status: 409, body: { message: "already open" } });
    const err = await rejection(api.challenge("G"));
    expect(err.status).toBe(409);
    expect(err.message).toBe("already open");
    expect(err.body).toEqual({ message: "already open" });
  });

  it("prefers error over message when a body has both", async () => {
    serve({ status: 400, body: { error: "the error", message: "the message" } });
    expect((await rejection(api.challenge("G"))).message).toBe("the error");
  });

  it("names the path and status when the body is not JSON", async () => {
    serve({ status: 502, raw: "Bad Gateway" });
    const err = await rejection(api.challenge("G"));
    expect(err.status).toBe(502);
    expect(err.message).toBe("request to /v1/auth/challenge failed with 502");
    expect(err.body).toEqual({});
  });

  it("names the path and status when the JSON has neither error nor message", async () => {
    serve({ status: 500, body: { code: 7 } });
    const err = await rejection(api.partyByAccount("tok", "GABC"));
    expect(err.message).toBe("request to /v1/parties/by-account/GABC failed with 500");
    expect(err.body).toEqual({ code: 7 });
  });

  it("is a real Error, so a caller can show its message", async () => {
    serve({ status: 404, body: { error: "no such line" } });
    const err = await rejection(api.creditLine("tok", "missing"));
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toBe("no such line");
  });

  it("lets a network failure through as it is, not as an ApiError", async () => {
    const boom = new TypeError("Failed to fetch");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(boom)));
    await expect(api.markets()).rejects.toBe(boom);
  });
});

describe("api: an expired session", () => {
  it("answers a 401 with a token by telling the app once, and with its own message", async () => {
    serve({ status: 401, body: { error: "jwt expired" } });
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    const err = await rejection(api.assets("old-token"));
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(err.status).toBe(401);
    expect(err.message).toBe("Your session expired. Log in again.");
    expect(err.body).toEqual({ error: "jwt expired" });
  });

  it("does not take a 401 without a token as an expired session (a failed login is not one)", async () => {
    serve({ status: 401, body: { error: "bad signature" } });
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    const err = await rejection(api.token("SIGNED"));
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(err.status).toBe(401);
    expect(err.message).toBe("bad signature");
  });

  it("does not tell the app about any other status", async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    for (const status of [400, 403, 404, 500]) {
      serve({ status, body: { error: "nope" } });
      await rejection(api.assets("tok"));
    }
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});
