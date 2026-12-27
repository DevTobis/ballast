import { beforeEach, describe, expect, it, vi } from "vitest";

const { ctorSpy, getEventsSpy, getLatestLedgerSpy, getHealthSpy } = vi.hoisted(() => ({
  ctorSpy: vi.fn(),
  getEventsSpy: vi.fn(),
  getLatestLedgerSpy: vi.fn(),
  getHealthSpy: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", () => ({
  rpc: {
    Server: class MockServer {
      constructor(url: string, opts: { allowHttp: boolean }) {
        ctorSpy(url, opts);
      }
      getEvents = getEventsSpy;
      getLatestLedger = getLatestLedgerSpy;
      getHealth = getHealthSpy;
    },
  },
  xdr: {},
}));

import { createRpcClient } from "./rpc.js";

describe("createRpcClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sets allowHttp true only for http:// URLs", () => {
    createRpcClient("http://localhost:8000/soroban/rpc");
    expect(ctorSpy).toHaveBeenNthCalledWith(1, "http://localhost:8000/soroban/rpc", { allowHttp: true });

    createRpcClient("https://soroban-rpc.example.com");
    expect(ctorSpy).toHaveBeenNthCalledWith(2, "https://soroban-rpc.example.com", { allowHttp: false });
  });

  it("sends cursor without startLedger when cursor is provided", async () => {
    getEventsSpy.mockResolvedValueOnce({
      latestLedger: 200,
      events: [
        {
          id: "0001-0",
          ledger: 199,
          txHash: "abc123",
          contractId: { toString: () => "CABC" },
          topic: ["t1"],
          value: "v1",
        },
      ],
    });

    const client = createRpcClient("https://rpc.example.com");
    const result = await client.getEvents({
      startLedger: 100,
      cursor: "0000-9",
      limit: 50,
      filters: [{ contractIds: ["CABC"], topics: [["*"]] }],
    });

    expect(getEventsSpy).toHaveBeenCalledTimes(1);
    const args = getEventsSpy.mock.calls[0][0];
    expect(args).toEqual({
      cursor: "0000-9",
      limit: 50,
      filters: [{ type: "contract", contractIds: ["CABC"], topics: [["*"]] }],
    });
    expect("startLedger" in args).toBe(false);

    expect(result).toEqual({
      latestLedger: 200,
      events: [
        {
          id: "0001-0",
          ledger: 199,
          txHash: "abc123",
          contractId: "CABC",
          topic: ["t1"],
          value: "v1",
        },
      ],
    });
  });

  it("sends startLedger without cursor when cursor is omitted and handles missing contractId", async () => {
    getEventsSpy.mockResolvedValueOnce({
      latestLedger: 105,
      events: [
        {
          id: "0002-0",
          ledger: 101,
          txHash: "def456",
          contractId: undefined,
          topic: [],
          value: "v2",
        },
      ],
    });

    const client = createRpcClient("https://rpc.example.com");
    const result = await client.getEvents({
      startLedger: 100,
      limit: 25,
      filters: [{ contractIds: ["CXYZ"] }],
    });

    expect(getEventsSpy).toHaveBeenCalledTimes(1);
    const args = getEventsSpy.mock.calls[0][0];
    expect(args).toEqual({
      startLedger: 100,
      limit: 25,
      filters: [{ type: "contract", contractIds: ["CXYZ"], topics: undefined }],
    });
    expect("cursor" in args).toBe(false);

    expect(result.events[0].contractId).toBe("");
    expect(result.latestLedger).toBe(105);
  });

  it("maps getLatestLedger and getHealth responses", async () => {
    getLatestLedgerSpy.mockResolvedValueOnce({ sequence: 4242, extra: "ignored" });
    getHealthSpy.mockResolvedValueOnce({
      status: "healthy",
      latestLedger: 4242,
      oldestLedger: 1000,
      ledgerRetentionWindow: 3242,
    });

    const client = createRpcClient("https://rpc.example.com");
    await expect(client.getLatestLedger()).resolves.toEqual({ sequence: 4242 });
    await expect(client.getHealth()).resolves.toEqual({
      latestLedger: 4242,
      oldestLedger: 1000,
      ledgerRetentionWindow: 3242,
    });
  });
});
