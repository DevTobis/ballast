import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { schema, type Database } from "@ballast/db";
import type { ApiConfig } from "../config.js";
import type { ContractClients } from "../contract-clients.js";
import { SCREENING_TTL_MS, checkParty } from "../compliance/gate.js";
import { OfacScreener, ScreeningUnavailableError, type SanctionsScreener } from "../compliance/screener.js";
import { SanctionsList, nameKey, parseCsv, skipReason } from "../compliance/sanctionsList.js";
import { buildServer } from "../server.js";
import { signSessionToken } from "../session-token.js";
import { createFakeDb } from "./fake-db.js";

// Six real rows from OFAC's SDN.CSV (a Cuban bank with an a.k.a., the Lazarus Group with its
// published ETH addresses, an individual, the Basque group ETA, a North Korean company known as
// KOTI CORP, a fishing vessel called ZEUS) and two from ALT.CSV, copied verbatim.
const fixture = (name: string) => readFileSync(new URL(`../compliance/__fixtures__/${name}`, import.meta.url), "utf8");
const SDN = fixture("sdn-sample.csv");
const ALT = fixture("alt-sample.csv");
const LAZARUS_ETH = "0x098B716B8Aaf21512996dC57EB0615e2383E2f96";

describe("parseCsv", () => {
  it("handles quotes, doubled quotes, embedded commas and CRLF", () => {
    expect(parseCsv('a,"b,c",""\nx,"y ""q"" z",\r\n,,\n')).toEqual([
      ["a", "b,c", ""],
      ["x", 'y "q" z', ""],
      ["", "", ""],
    ]);
  });

  it("returns [] for an empty string", () => {
    expect(parseCsv("")).toEqual([]);
  });

  it("parses a single row without a trailing newline", () => {
    expect(parseCsv('123,"ACME CORP",-0-')).toEqual([["123", "ACME CORP", "-0-"]]);
  });

  it("handles lone CR (\\r) line terminators", () => {
    expect(parseCsv("1,alpha\r2,beta\r")).toEqual([
      ["1", "alpha"],
      ["2", "beta"],
    ]);
  });

  it("keeps a quoted field containing a newline as one field", () => {
    expect(parseCsv('1,"line one\nline two",end\n2,ok,done')).toEqual([
      ["1", "line one\nline two", "end"],
      ["2", "ok", "done"],
    ]);
  });

  it("tolerates a leading UTF-8 BOM in the first cell's id", () => {
    const rows = parseCsv('\uFEFF306,"BANCO NACIONAL DE CUBA",-0-');
    expect(rows).toEqual([["\uFEFF306", "BANCO NACIONAL DE CUBA", "-0-"]]);
    expect(rows[0][0].replace(/^\uFEFF/, "")).toBe("306");
  });

  it("drops trailing blank lines", () => {
    expect(parseCsv("a,b\nc,d\n\n\r\n")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("preserves -0- fields in parseCsv", () => {
    expect(parseCsv("42,-0-,-0-")).toEqual([["42", "-0-", "-0-"]]);
  });

  it("parses 50k rows in under 1 second", () => {
    const row = '100001,"EXAMPLE ENTITY NAME",-0-,"Individual",-0-,-0-,-0-,-0-,-0-,-0-,-0-,-0-\n';
    const big = row.repeat(50_000);
    const start = performance.now();
    const parsed = parseCsv(big);
    const elapsedMs = performance.now() - start;
    expect(parsed).toHaveLength(50_000);
    expect(elapsedMs).toBeLessThan(1000);
  });
});

describe("nameKey", () => {
  it("ignores case, punctuation, word order and legal-form suffixes", () => {
    expect(nameKey("MESRI, Behzad")).toBe(nameKey("behzad mesri"));
    expect(nameKey("Acme Capital Ltd.")).toBe(nameKey("ACME CAPITAL LIMITED"));
  });

  it("does not make different names equal", () => {
    expect(nameKey("Acme Capital")).not.toBe(nameKey("Acme Holdings"));
  });
});

describe("SanctionsList on real OFAC rows", () => {
  const list = new SanctionsList(SDN, ALT);

  it("matches a listed name, an a.k.a. in the remarks and an ALT.CSV alias", () => {
    expect(list.screen({ legalName: "Banco Nacional de Cuba" })).toEqual([
      { type: "name", listed: "BANCO NACIONAL DE CUBA", entNum: "306" },
    ]);
    expect(list.screen({ legalName: "NATIONAL BANK OF CUBA" }).map((m) => m.entNum)).toEqual(["306"]);
    expect(list.screen({ legalName: "Abu Abbas" }).map((m) => m.entNum)).toEqual(["2674"]);
  });

  it("matches a published digital-currency address, whatever its case", () => {
    expect(list.screen({ stellarAccounts: [LAZARUS_ETH.toLowerCase()] })).toEqual([
      { type: "address", listed: `ETH ${LAZARUS_ETH}`, entNum: "27307" },
    ]);
  });

  it("returns nothing for an unlisted party", () => {
    expect(list.screen({ legalName: "Ballast Treasury Partners Ltd", stellarAccounts: ["GABCDEFTESTACCOUNT"] })).toEqual([]);
  });
});

describe("skipReason", () => {
  it.each([
    ["ETA", undefined],
    ["BNC", undefined],
    ["IRGC", undefined],
    ["ZTE", undefined],
    ["M23", undefined],
    ["3MG", undefined],
    ["KOTI", undefined],
    ["NATIONAL BANK", undefined], // a phrase of generic words is still a name
    ["BANK TRADING", undefined],
    ["AB CD", undefined], // the shortest phrase that is screened is five characters
    ["AB C", "too-short"],
    ["", "no-name"],
    ["O", "too-short"],
    ["AL", "too-short"],
    ["IG", "too-short"],
    ["27", "too-short"],
    ["11420", "too-short"],
    ["EL M", "too-short"],
    ["1 P", "too-short"],
    ["AQ S", "too-short"],
    ["ABU", "generic"],
    ["BEN", "generic"],
    ["BANK", "generic"],
    ["TRADING", "generic"],
    ["TRUST", "generic"],
    ["TECHNOLOGY", "generic"],
  ])("%j is %s", (key, reason) => expect(skipReason(key)).toBe(reason));
});

describe("short and generic listed names", () => {
  const list = new SanctionsList(SDN, ALT);

  it("screens the short aliases and short names the old five-character floor dropped", () => {
    // 'BNC' is an a.k.a. in the remarks of a row that was already in the fixture.
    expect(list.screen({ legalName: "BNC" })).toEqual([{ type: "name", listed: "BNC", entNum: "306" }]);
    // 'ETA' is an a.k.a. of EUZKADI TA ASKATASUNA.
    expect(list.screen({ legalName: "ETA" })).toEqual([{ type: "name", listed: "ETA", entNum: "4693" }]);
    expect(list.screen({ legalName: "Euzkadi ta Askatasuna" }).map((m) => m.entNum)).toEqual(["4693"]);
    // KOTI CORP's only name is four letters once the legal form is set aside.
    expect(list.screen({ legalName: "Koti Corp" })).toEqual([{ type: "name", listed: "KOTI CORP", entNum: "23785" }]);
    expect(list.screen({ legalName: "KOTI Ltd" }).map((m) => m.entNum)).toEqual(["23785"]);
    // A vessel's name is its listing.
    expect(list.screen({ legalName: "Zeus" })).toEqual([{ type: "name", listed: "ZEUS", entNum: "23428" }]);
  });

  it("still needs the whole name: a short key does not match a longer name that contains it", () => {
    expect(list.screen({ legalName: "ETA Holdings" })).toEqual([]);
    expect(list.screen({ legalName: "Zeus Marine Services Group" })).toEqual([]);
    expect(list.screen({ legalName: "Bnc Capital" })).toEqual([]);
  });

  it("leaves nothing out of the real sample rows", () => {
    expect(list.skipped).toEqual([]);
    expect(list.entriesWithoutScreenedName).toEqual([]);
  });

  // Synthetic rows (the ids are not OFAC's): what a list with unusable names looks like.
  const row = (entNum: string, name: string, remarks = "-0- ") =>
    `${entNum},"${name}",-0- ,"TEST",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,${remarks.startsWith('"') || remarks === "-0- " ? remarks : `"${remarks}"`}`;
  const synthetic = new SanctionsList(
    [
      row("900001", "BANK"),
      row("900002", "TRADING CO"),
      row("900003", "REAL NAME LTD", "a.k.a. 'AL'; a.k.a. 'ABU'; a.k.a. '27'; a.k.a. 'NATIONAL BANK'; a.k.a. 'EL M'"),
      row("900004", "OK"),
      row("900005", "---"),
    ].join("\n"),
    "900001,1,\"aka\",\"TRUST\",-0- \n900002,2,\"aka\",\"ZTE Corp\",-0- ",
  );

  it("lists every name it leaves out, with the listing it belongs to and why", () => {
    expect(synthetic.skipped).toEqual([
      { name: "BANK", key: "BANK", entNum: "900001", reason: "generic" },
      { name: "TRADING CO", key: "TRADING", entNum: "900002", reason: "generic" },
      { name: "AL", key: "AL", entNum: "900003", reason: "too-short" },
      { name: "ABU", key: "ABU", entNum: "900003", reason: "generic" },
      { name: "27", key: "27", entNum: "900003", reason: "too-short" },
      { name: "EL M", key: "EL M", entNum: "900003", reason: "too-short" },
      { name: "OK", key: "OK", entNum: "900004", reason: "too-short" },
      { name: "---", key: "", entNum: "900005", reason: "no-name" },
      { name: "TRUST", key: "TRUST", entNum: "900001", reason: "generic" },
    ]);
  });

  it("does not let a generic one-word name match every party that shares the word", () => {
    for (const legalName of ["Bank", "Bank Ltd", "Trading", "Trading Co", "Trust", "Al", "Abu", "27", "OK"]) {
      expect(synthetic.screen({ legalName }), legalName).toEqual([]);
    }
  });

  it("still screens a phrase of generic words and a short alias that is not generic", () => {
    expect(synthetic.screen({ legalName: "National Bank" }).map((m) => m.entNum)).toEqual(["900003"]);
    expect(synthetic.screen({ legalName: "ZTE Corp" }).map((m) => m.entNum)).toEqual(["900002"]);
    expect(synthetic.screen({ legalName: "ZTE" }).map((m) => m.entNum)).toEqual(["900002"]);
  });

  it("names the listings that have no name it can screen for", () => {
    // 900001 and 900004, 900005 have nothing usable; 900002 has ZTE Corp, 900003 has two usable names.
    expect(synthetic.entriesWithoutScreenedName.sort()).toEqual(["900001", "900004", "900005"]);
    expect(synthetic.screenedKeys).toBe(3);
  });
});

describe("OfacScreener", () => {
  const filler = Array.from({ length: 1200 }, (_, i) => `${100000 + i},"FILLER ENTITY ${i}",-0- ,"TEST",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- `).join("\n");
  const bigSdn = `${filler}\n${SDN}`;
  const respond = (body: string, status = 200) => new Response(body, { status });

  it("downloads once, screens, and refreshes only after the refresh interval", async () => {
    let now = 0;
    const fetchImpl = vi.fn(async (url: string) => respond(url.includes("ALT") ? ALT : bigSdn)) as unknown as typeof fetch;
    const screener = new OfacScreener({ fetchImpl, now: () => now, refreshMs: 1000, sdnUrl: "https://x/SDN.CSV", altUrl: "https://x/ALT.CSV" });

    const first = await screener.screen({ legalName: "Banco Nacional de Cuba" });
    expect(first.matches).toHaveLength(1);
    expect(first.listSource).toBe("OFAC SDN");
    await screener.screen({ legalName: "x" });
    expect(fetchImpl).toHaveBeenCalledTimes(2); // SDN + ALT, once

    now = 1500;
    await screener.screen({ legalName: "x" });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("keeps screening against the last good copy when a refresh fails, until it is too old", async () => {
    let now = 0;
    let fail = false;
    const fetchImpl = (async (url: string) => (fail ? respond("down", 503) : respond(url.includes("ALT") ? ALT : bigSdn))) as unknown as typeof fetch;
    const screener = new OfacScreener({ fetchImpl, now: () => now, refreshMs: 1000, maxAgeMs: 10_000, sdnUrl: "https://x/SDN.CSV", altUrl: "https://x/ALT.CSV" });
    await screener.screen({ legalName: "x" });

    fail = true;
    now = 5000;
    await expect(screener.screen({ legalName: "Banco Nacional de Cuba" })).resolves.toMatchObject({ matches: [expect.anything()] });
    now = 11_000;
    await expect(screener.screen({ legalName: "x" })).rejects.toBeInstanceOf(ScreeningUnavailableError);
  });

  it("reports at every load how many listed names were left out of the screen", async () => {
    let now = 0;
    const odd = '900001,"BANK",-0- ,"TEST",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"a.k.a. \'AL\'"\n900002,"IG",-0- ,"TEST",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ';
    const fetchImpl = (async (url: string) => respond(url.includes("ALT") ? ALT : `${bigSdn}\n${odd}`)) as unknown as typeof fetch;
    const log = vi.fn();
    const screener = new OfacScreener({ fetchImpl, now: () => now, refreshMs: 1000, log, sdnUrl: "https://x/SDN.CSV", altUrl: "https://x/ALT.CSV" });

    await screener.screen({ legalName: "x" });
    await screener.screen({ legalName: "x" });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("sanctions list loaded", {
      entries: 1200 + 6 + 2,
      screenedKeys: expect.any(Number),
      skippedNames: 3,
      skippedByReason: { "no-name": 0, "too-short": 2, generic: 1 },
      entriesWithoutScreenedName: 2,
    });

    now = 1500;
    await screener.screen({ legalName: "x" });
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the list has never loaded, and rejects a truncated download", async () => {
    const down = new OfacScreener({ fetchImpl: (async () => respond("nope", 500)) as unknown as typeof fetch });
    await expect(down.screen({ legalName: "x" })).rejects.toBeInstanceOf(ScreeningUnavailableError);

    const truncated = new OfacScreener({ fetchImpl: (async () => respond(SDN)) as unknown as typeof fetch });
    await expect(truncated.screen({ legalName: "x" })).rejects.toThrow(/truncated/);
  });
});

/** Stateful fake for the tables the gate touches. */
function gateDb(party: Record<string, unknown> | null, existingChecks: Array<Record<string, unknown>> = []) {
  const checks = [...existingChecks];
  const audits: Array<Record<string, unknown>> = [];
  const chain = (rows: unknown[]) => {
    const p = Promise.resolve(rows) as Promise<unknown[]> & Record<string, unknown>;
    p.where = () => chain(rows);
    p.orderBy = () => chain(rows);
    p.limit = () => chain(rows);
    return p;
  };
  const db = {
    select: () => ({
      from: (t: unknown) =>
        t === schema.party ? chain(party ? [party] : [])
        : t === schema.partyAccount ? chain([{ partyId: "p1", stellarAccount: "GACCOUNT" }])
        : t === schema.complianceCheck ? chain([...checks].sort((a, b) => (b.checkedAt as Date).getTime() - (a.checkedAt as Date).getTime()))
        : chain([]),
    }),
    insert: (t: unknown) => ({
      values: async (v: Record<string, unknown>) => {
        if (t === schema.complianceCheck) checks.unshift(v);
        if (t === schema.auditLog) audits.push(v);
      },
    }),
  } as unknown as Database;
  return { db, checks, audits };
}

const clean: SanctionsScreener = { screen: async () => ({ matches: [], listSource: "OFAC SDN", listLoadedAt: new Date() }) };
const approved = { id: "p1", legalName: "Ballast Treasury Partners Ltd", kybStatus: "approved" };

describe("checkParty", () => {
  it("passes an approved, clear party and records the screening", async () => {
    const { db, checks } = gateDb(approved);
    expect(await checkParty(db, clean, "p1")).toBeNull();
    expect(checks[0]).toMatchObject({ partyId: "p1", result: "clear", listSource: "OFAC SDN" });
  });

  it.each(["pending", "rejected"])("blocks a party whose KYB is %s, without screening", async (kybStatus) => {
    const { db } = gateDb({ ...approved, kybStatus });
    const screen = vi.fn();
    const hold = await checkParty(db, { screen } as unknown as SanctionsScreener, "p1");
    expect(hold).toMatchObject({ status: 403, error: expect.stringContaining(`KYB is ${kybStatus}`) });
    expect(screen).not.toHaveBeenCalled();
  });

  it("blocks and audits a sanctions match, and keeps blocking on later calls", async () => {
    const { db, checks, audits } = gateDb(approved);
    const hit: SanctionsScreener = {
      screen: async () => ({ matches: [{ type: "name", listed: "ACME", entNum: "9" }], listSource: "OFAC SDN", listLoadedAt: new Date() }),
    };
    expect(await checkParty(db, hit, "p1")).toMatchObject({ status: 403 });
    expect(checks[0]).toMatchObject({ result: "match" });
    expect(audits[0]).toMatchObject({ action: "sanctions.match" });

    // Even a screener that now says clear does not lift a hold: a person has to review it.
    expect(await checkParty(db, clean, "p1")).toMatchObject({ status: 403, error: expect.stringContaining("needs review") });
  });

  it("reuses a recent clear screening and re-screens once it is older than the TTL", async () => {
    const now = new Date("2026-10-08T12:00:00Z");
    const screen = vi.fn(clean.screen);
    const recent = gateDb(approved, [{ partyId: "p1", kind: "sanctions", result: "clear", checkedAt: new Date(now.getTime() - 1000) }]);
    expect(await checkParty(recent.db, { screen }, "p1", now)).toBeNull();
    expect(screen).not.toHaveBeenCalled();

    const old = gateDb(approved, [{ partyId: "p1", kind: "sanctions", result: "clear", checkedAt: new Date(now.getTime() - SCREENING_TTL_MS - 1) }]);
    expect(await checkParty(old.db, { screen }, "p1", now)).toBeNull();
    expect(screen).toHaveBeenCalledTimes(1);
  });

  it("does not hold a party after 25 hours if the match was cleared manually, but holds if a new match appears", async () => {
    const t0 = new Date("2026-10-08T10:00:00Z");
    const t1 = new Date("2026-10-08T11:00:00Z"); // cleared manually 1h later
    const t25 = new Date("2026-10-09T12:00:00Z"); // 25 hours later (26h after t0)

    const matchHistory = [
      {
        partyId: "p1",
        kind: "sanctions",
        result: "clear",
        matches: [],
        listSource: "manual review by alice: different entity, same name",
        checkedAt: t1,
      },
      {
        partyId: "p1",
        kind: "sanctions",
        result: "match",
        matches: [{ type: "name", listed: "ACME CORP", entNum: "999" }],
        listSource: "OFAC SDN",
        checkedAt: t0,
      },
    ];

    const { db, checks } = gateDb(approved, matchHistory);

    // Screener still returns the same false positive match (entNum 999)
    const screenerSameMatch: SanctionsScreener = {
      screen: async () => ({
        matches: [{ type: "name", listed: "ACME CORP", entNum: "999" }],
        listSource: "OFAC SDN",
        listLoadedAt: t25,
      }),
    };

    // After 25 hours, gate should re-screen but pass because entNum 999 was cleared manually
    expect(await checkParty(db, screenerSameMatch, "p1", t25)).toBeNull();
    expect(checks[0].result).toBe("clear");

    // If a brand new match (entNum 1000) appears, party must be held again
    // Must be at least SCREENING_TTL_MS after the previous check at t25
    const t26 = new Date(t25.getTime() + SCREENING_TTL_MS + 1000);
    const screenerNewMatch: SanctionsScreener = {
      screen: async () => ({
        matches: [
          { type: "name", listed: "ACME CORP", entNum: "999" },
          { type: "name", listed: "OTHER ENTITY", entNum: "1000" },
        ],
        listSource: "OFAC SDN",
        listLoadedAt: t26,
      }),
    };

    const hold = await checkParty(db, screenerNewMatch, "p1", t26);
    expect(hold).toMatchObject({ status: 403, error: expect.stringContaining("needs review") });
    expect(checks[0].result).toBe("match");
  });

  it("answers 503, not a pass, when the sanctions list cannot be loaded", async () => {
    const { db } = gateDb(approved);
    const broken: SanctionsScreener = { screen: async () => { throw new ScreeningUnavailableError("sanctions list unavailable: down"); } };
    expect(await checkParty(db, broken, "p1")).toEqual({ status: 503, error: "sanctions list unavailable: down" });
  });

  it("screens the party's name and every account it holds", async () => {
    const { db } = gateDb(approved);
    const screen = vi.fn(clean.screen);
    await checkParty(db, { screen }, "p1");
    expect(screen).toHaveBeenCalledWith({ legalName: "Ballast Treasury Partners Ltd", stellarAccounts: ["GACCOUNT"] });
  });

  it("blocks an unknown party", async () => {
    expect(await checkParty(gateDb(null).db, clean, "ghost")).toMatchObject({ status: 403 });
  });
});

describe("compliance in front of the routes", () => {
  const config: ApiConfig = {
    port: 0, jwtSigningSecret: "test-signing-key",
    sep10ServerSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    sep10HomeDomain: "localhost", sep10WebAuthDomain: "localhost",
    networkPassphrase: "Test SDF Network ; September 2015",
    webhookSecretKey: "00".repeat(32), apiKeySecretKey: "00".repeat(32),
    complianceEnforced: true, consoleOrigin: "http://localhost:5173",
  };
  const bearer = { authorization: `Bearer ${signSessionToken("GACCOUNT", config.jwtSigningSecret)}` };
  const server = (screener: SanctionsScreener, party: Record<string, unknown> | null = approved) =>
    buildServer({ config, db: gateDb(party).db, contracts: {} as ContractClients, screener });

  it("turns a sanctioned caller away before the handler runs", async () => {
    const hit: SanctionsScreener = { screen: async () => ({ matches: [{ type: "name", listed: "X", entNum: "1" }], listSource: "OFAC SDN", listLoadedAt: new Date() }) };
    const res = await server(hit).inject({ method: "POST", url: "/v1/credit-lines/abc/fund", headers: bearer, payload: { amount: "1" } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/compliance hold/);
  });

  it("does not gate reads, repayments or withdrawals", async () => {
    const screen = vi.fn(clean.screen);
    const app = server({ screen });
    await app.inject({ method: "GET", url: "/v1/api-keys", headers: bearer });
    await app.inject({ method: "POST", url: "/v1/credit-lines/abc/repayments", headers: bearer, payload: { amount: "1" } });
    await app.inject({ method: "POST", url: "/v1/credit-lines/abc/withdrawals", headers: bearer, payload: { kind: "undrawn", amount: "1" } });
    expect(screen).not.toHaveBeenCalled();
  });

  it("screens the borrower named on a new credit line as well as the caller", async () => {
    const screen = vi.fn(clean.screen);
    await server({ screen }).inject({
      method: "POST", url: "/v1/credit-lines", headers: bearer,
      payload: { lenderId: "p1", borrowerId: "p2" },
    });
    // The fake serves one party row whatever the id, so what this pins is that a request naming a
    // borrower still passes through the gate (the caller's "clear" is reused for the TTL, so the
    // screener runs once for the first party looked up).
    expect(screen).toHaveBeenCalledTimes(1);
  });
});

describe("SanctionsList parsing variants", () => {
  // Synthetic rows (the ids and addresses are not OFAC's), in SDN.CSV's 12-column layout with remarks last.
  const row = (entNum: string, name: string, remarks: string) =>
    `${entNum},${name},-0- ,"TEST",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"${remarks}"`;
  const XBT = "1TestXbtAddressOne111111111111111";
  const ETH = "0x00000000000000000000000000000000000000Aa";
  const SHARED = "1TestSharedAddress22222222222222";
  const SDN_ROWS = [
    row("900001", '"ORANGE RIVER HOLDINGS"', "f.k.a. 'BLUE HARBOUR MARITIME'; n.k.a. 'GREEN DELTA VENTURES'."),
    row("900002", '"KESTREL WALLET OPERATORS"', `Digital Currency Address - XBT ${XBT}; alt. Digital Currency Address - ETH ${ETH};`),
    row("", '"ORPHAN LISTING NAME"', "a.k.a. 'ORPHAN ALIAS NAME'."),
    row("900004", "-0- ", `a.k.a. 'NAMELESS ALIAS NAME'; Digital Currency Address - XBT 1TestNamelessAddress3333333333;`),
    row("900005", '"FIRST SHARED HOLDER"', `Digital Currency Address - XBT ${SHARED};`),
    row("900006", '"SECOND SHARED HOLDER"', `Digital Currency Address - XBT ${SHARED};`),
  ];
  const ALT_ROWS = ['900001,1,"aka",-0- ,-0- ', '900001,2,"fka",-0-,-0- '].join("\n");
  const list = new SanctionsList(SDN_ROWS.join("\n"), ALT_ROWS);

  it("matches f.k.a. and n.k.a. names in the remarks, not only a.k.a.", () => {
    expect(list.screen({ legalName: "Blue Harbour Maritime" })).toEqual([
      { type: "name", listed: "BLUE HARBOUR MARITIME", entNum: "900001" },
    ]);
    expect(list.screen({ legalName: "Green Delta Ventures" })).toEqual([
      { type: "name", listed: "GREEN DELTA VENTURES", entNum: "900001" },
    ]);
  });

  it("indexes every digital-currency address in one remark, the alt. ones included", () => {
    expect(list.screen({ stellarAccounts: [XBT, ETH.toLowerCase()] })).toEqual([
      { type: "address", listed: `XBT ${XBT}`, entNum: "900002" },
      { type: "address", listed: `ETH ${ETH}`, entNum: "900002" },
    ]);
  });

  it("matches nothing for an ALT.CSV row whose alias is -0-", () => {
    // clean() turns -0- into "", and addName drops keys under 5 characters, so this cannot fail on its own.
    expect(list.screen({ legalName: "-0-" })).toEqual([]);
    expect(list.screen({ legalName: "0" })).toEqual([]);
    expect(list.screen({ legalName: "Orange River Holdings" }).map((m) => m.entNum)).toEqual(["900001"]);
  });

  it("skips an SDN row with no entNum or no name, remarks included", () => {
    expect(list.screen({ legalName: "Orphan Listing Name" })).toEqual([]);
    expect(list.screen({ legalName: "Orphan Alias Name" })).toEqual([]);
    expect(list.screen({ legalName: "Nameless Alias Name" })).toEqual([]);
    expect(list.screen({ stellarAccounts: ["1TestNamelessAddress3333333333"] })).toEqual([]);
  });

  it("keeps the later listing when two entNums publish the same address", () => {
    // The address map holds one listing per address, so the row that comes last in SDN.CSV wins.
    expect(list.screen({ stellarAccounts: [SHARED] })).toEqual([
      { type: "address", listed: `XBT ${SHARED}`, entNum: "900006" },
    ]);
  });

  it("counts every SDN row in entries, the skipped ones too", () => {
    expect(list.entries).toBe(SDN_ROWS.length);
  });
});
