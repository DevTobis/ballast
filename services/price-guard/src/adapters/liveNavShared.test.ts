import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RETRIES,
  getJson,
  loadNavHttpConfig,
} from "./liveNavShared.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("loadNavHttpConfig", () => {
  it("uses defaults when env vars are unset", () => {
    expect(loadNavHttpConfig({})).toEqual({
      timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      retries: DEFAULT_RETRIES,
    });
  });

  it("reads valid overrides", () => {
    expect(
      loadNavHttpConfig({
        PRICE_GUARD_HTTP_TIMEOUT_MS: "2500",
        PRICE_GUARD_HTTP_RETRIES: "3",
      }),
    ).toEqual({ timeoutMs: 2500, retries: 3 });
  });

  it("rejects invalid timeout or retry values", () => {
    for (const bad of ["0", "-10", "1.5", "", "abc"]) {
      expect(() => loadNavHttpConfig({ PRICE_GUARD_HTTP_TIMEOUT_MS: bad })).toThrow(
        /PRICE_GUARD_HTTP_TIMEOUT_MS/,
      );
    }
    for (const bad of ["-1", "11", "1.5", "", "abc"]) {
      expect(() => loadNavHttpConfig({ PRICE_GUARD_HTTP_RETRIES: bad })).toThrow(
        /PRICE_GUARD_HTTP_RETRIES/,
      );
    }
  });
});

describe("getJson retries and delay", () => {
  it("waits a jittered delay between network-error retries", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const promise = getJson<{ ok: boolean }>("https://nav.example/data", fetchMock, "test", {
      retries: 1,
      random: () => 0.5, // 250 + 250 = 500ms
    });

    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([429, 503])("retries HTTP %i responses", async (status) => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("busy", { status, statusText: "Busy" }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ nav: 1.01 }), { status: 200 }));

    const promise = getJson<{ nav: number }>("https://nav.example/data", fetchMock, "test", {
      retries: 1,
      random: () => 0,
    });

    await vi.advanceTimersByTimeAsync(250);
    await expect(promise).resolves.toEqual({ nav: 1.01 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry HTTP 404 responses", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("missing", { status: 404, statusText: "Not Found" }));

    await expect(
      getJson("https://nav.example/data", fetchMock, "test", { retries: 2, random: () => 0 }),
    ).rejects.toThrow(/404/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
