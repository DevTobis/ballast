#!/usr/bin/env node
// Downloads every USTRY/USDC trade on the Stellar DEX from 23 January to 22 February 2026, the month
// that ended in the YieldBlox attack, into the fixture real_trades.rs replays through PriceGuard.
//
//   node scripts/fetch-ustry-trades.mjs [FILE]      about a minute, read-only, no keys
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { retry } from "./lib/replay-chain.mjs";

const HORIZON = "https://horizon.stellar.org";
const FILE =
  process.argv[2] ??
  fileURLToPath(new URL("../contracts/integration-tests/fixtures/ustry-usdc-trades-2026-02.csv", import.meta.url));
const FROM = "2026-01-23T00:00:00Z";
const TO = "2026-02-23T00:00:00Z";
const PAIR = new URLSearchParams({
  base_asset_type: "credit_alphanum12",
  base_asset_code: "USTRY",
  base_asset_issuer: "GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC",
  counter_asset_type: "credit_alphanum4",
  counter_asset_code: "USDC",
  counter_asset_issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  limit: "200",
  order: "asc",
});
const SLICES = 12;

const get = (path) =>
  retry(path.slice(0, 40), async () => {
    const res = await fetch(`${HORIZON}${path}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }, { timeoutMs: 25_000 });
const closedAt = async (ledger) => Date.parse((await get(`/ledgers/${ledger}`)).closed_at);

/** The last ledger that closed before `iso`. */
async function ledgerBefore(iso) {
  const target = Date.parse(iso);
  let low = 60_000_000;
  let high = 62_000_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if ((await closedAt(middle)) < target) low = middle;
    else high = middle;
  }
  return low;
}

const [first, last] = await Promise.all([ledgerBefore(FROM), ledgerBefore(TO)]);
const edge = (i) => first + 1 + Math.floor(((last - first) * i) / SLICES);
const trades = [];
await Promise.all(
  Array.from({ length: SLICES }, async (_, i) => {
    let cursor = `${BigInt(edge(i)) << 32n}-0`;
    for (let more = true; more; ) {
      const { records } = (await get(`/trades?${PAIR}&cursor=${cursor}`))._embedded;
      more = records.length === 200;
      for (const trade of records) {
        const [operation, offer] = trade.id.split("-").map(BigInt);
        if (operation >> 32n >= BigInt(edge(i + 1))) {
          more = false;
          break;
        }
        const price = (BigInt(trade.price.n) * 10_000_000n) / BigInt(trade.price.d);
        trades.push({ operation, offer, line: `${Date.parse(trade.ledger_close_time) / 1000},${price}` });
      }
      cursor = records.at(-1)?.paging_token ?? cursor;
    }
  }),
);
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
trades.sort((a, b) => order(a.operation, b.operation) || order(a.offer, b.offer));
writeFileSync(FILE, `unix_time,usdc_per_ustry_7_decimals\n${trades.map((t) => t.line).join("\n")}\n`);
console.log(`${trades.length} trades written to ${FILE}`);
