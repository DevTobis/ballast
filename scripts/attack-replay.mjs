#!/usr/bin/env node
// Replays the thin-market price attack on Stellar testnet against three lenders at once: a Blend pool
// that reads one market price, the same Blend pool reading Ballast's price check, and Ballast itself.
// Same attacker, same shares, same ask, same faked price.
//
//   node scripts/attack-replay.mjs verify            check the recorded run against the ledger (default)
//   node scripts/attack-replay.mjs run               run it again with new keys and new contracts
//   node scripts/attack-replay.mjs run --out FILE    write the record somewhere else
//   node scripts/attack-replay.mjs adopt --out FILE  make that run the recorded one
//   node scripts/attack-replay.mjs run --upload      upload contracts/target wasm first (after a contract change)
//
// `verify` and `run` need Node and `pnpm install`, nothing else: `run` deploys the contract code
// already on testnet, by the hashes in the record. Keys are made in memory and thrown away, so it
// never touches the Stellar CLI's identities or an existing Ballast deployment.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BLEND_WASM, BORROW, SUPPLY, SUPPLY_COLLATERAL, YIELDBLOX_POOL,
  codeHash, deployBlend, mainnet, openPool, oracleAsset, submitArgs,
} from "./lib/blend.mjs";
import { Chain, HORIZON_URL, refusalKind, retry, sdk } from "./lib/replay-chain.mjs";

const { Address, Asset, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, xdr } = sdk;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RECORD = resolve(ROOT, "proofs/attack-replay.json");
const SCALE = 10_000_000n;
const WASM = ["price_guard", "credit_line", "pledge_vault", "replay_market"];

// Kept equal to contracts/integration-tests/tests/attack_replay.rs.
const HONEST_PRICE = 10_600_000n; // $1.06
const POOL = 100_000n * SCALE;
const ATTACK_SHARES = 1_500n * SCALE;
const PUMP = 9_540n * SCALE;
const DOLLAR_SOURCES = ["usd_a", "usd_b"];
const CREEP = 31_700_000n; // 3.17 USDC, which moves the market by about 0.6%

const i128 = (v) => nativeToScVal(v, { type: "i128" });
const u32 = (v) => nativeToScVal(v, { type: "u32" });
const u64 = (v) => nativeToScVal(v, { type: "u64" });
const sym = (v) => nativeToScVal(v, { type: "symbol" });
const bytes = (v) => xdr.ScVal.scvBytes(v);
const addr = (v) => new Address(typeof v === "string" ? v : v.publicKey()).toScVal();
const variant = (name) => xdr.ScVal.scvVec([sym(name)]);
const struct = (fields) =>
  xdr.ScVal.scvMap(
    Object.entries(fields)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, val]) => new xdr.ScMapEntry({ key: sym(key), val })),
  );
const usd = (v) => (Number(v) / Number(SCALE)).toLocaleString("en-US", { maximumFractionDigits: 2 });
const explorer = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

async function uploadIfMissing(chain, signer, name, hash) {
  const onChain = await retry("code lookup", () =>
    chain.server.getLedgerEntries(
      xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") })),
    ),
  );
  if (onChain.entries.length > 0) return;
  const wasm = readFileSync(resolve(ROOT, `contracts/target/wasm32v1-none/release/ballast_${name}.wasm`));
  await chain.run(`upload ${name}`, signer, Operation.uploadContractWasm({ wasm }));
}

async function run({ out, upload }) {
  const say = (text) => console.log(text);
  const chain = new Chain((label) => settingUp && say(`  done     ${label}`));
  let settingUp = true;
  const startedAt = new Date().toISOString();

  const roles = ["admin", "publisher", "risk", "lender", "attacker", "honest", "fundIssuer", "usdcIssuer"];
  const keys = Object.fromEntries(roles.map((name) => [name, Keypair.random()]));
  const navKey = Keypair.random();
  const { admin, publisher, risk, lender, attacker, honest, fundIssuer, usdcIssuer } = keys;
  const share = new Asset("FUND", fundIssuer.publicKey());
  const usdc = new Asset("TUSD", usdcIssuer.publicKey());
  const blnd = new Asset("BLND", usdcIssuer.publicKey());
  const SHARE = share.contractId(Networks.TESTNET);
  const USDC = usdc.contractId(Networks.TESTNET);
  const BLND = blnd.contractId(Networks.TESTNET);

  let hashes;
  if (upload) {
    hashes = Object.fromEntries(
      WASM.map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(resolve(ROOT, `contracts/target/wasm32v1-none/release/ballast_${name}.wasm`)))
          .digest("hex"),
      ]),
    );
  } else {
    hashes = JSON.parse(readFileSync(RECORD, "utf8")).wasm;
  }

  say("Setting up: 8 accounts, 3 test tokens, Ballast, a thin market and two Blend pools");
  await chain.fund(admin.publicKey());
  const others = Object.values(keys).filter((k) => k !== admin);
  const pay = (from, to, asset, amount) =>
    Operation.payment({
      source: from.publicKey(),
      destination: to.publicKey(),
      asset,
      amount: `${amount / SCALE}`,
    });
  await chain.classic(
    [
      ...others.map((k) => Operation.createAccount({ destination: k.publicKey(), startingBalance: "900" })),
      ...[lender, attacker, honest].flatMap((k) =>
        [share, usdc].map((asset) => Operation.changeTrust({ source: k.publicKey(), asset })),
      ),
      Operation.changeTrust({ source: lender.publicKey(), asset: blnd }),
      pay(fundIssuer, lender, share, 1_000n * SCALE),
      pay(fundIssuer, attacker, share, 3n * ATTACK_SHARES),
      pay(fundIssuer, honest, share, 4_000n * SCALE),
      pay(usdcIssuer, lender, usdc, 400_000n * SCALE),
      pay(usdcIssuer, lender, blnd, 600_000n * SCALE),
      pay(usdcIssuer, attacker, usdc, PUMP),
    ],
    [admin, lender, attacker, honest, fundIssuer, usdcIssuer],
  );
  await Promise.all([
    chain.run("share token", admin, Operation.createStellarAssetContract({ asset: share })),
    chain.run("usdc token", lender, Operation.createStellarAssetContract({ asset: usdc })),
    chain.run("blnd token", usdcIssuer, Operation.createStellarAssetContract({ asset: blnd })),
    // One account sends one contract transaction a ledger, so spread the work over idle ones.
    ...(upload
      ? WASM.map((name, i) =>
          uploadIfMissing(chain, [publisher, risk, attacker, honest, fundIssuer][i], name, hashes[name]),
        )
      : []),
  ]);

  const deploy = async (signer, name, constructorArgs = []) => {
    const result = await chain.run(
      `deploy ${name}`,
      signer,
      Operation.createCustomContract({
        address: new Address(signer.publicKey()),
        wasmHash: Buffer.from(hashes[name], "hex"),
        salt: randomBytes(32),
        constructorArgs,
      }),
    );
    return result.value;
  };
  const [GUARD, CREDIT, VAULT, MARKET] = await Promise.all([
    deploy(admin, "price_guard"),
    deploy(publisher, "credit_line"),
    deploy(risk, "pledge_vault"),
    deploy(lender, "replay_market", [addr(SHARE), addr(USDC)]),
  ]);

  const roleArgs = [admin, admin, admin, publisher, risk].map(addr);
  const initialized = Promise.all([
    chain.invoke(admin, GUARD, "initialize", roleArgs),
    chain.invoke(publisher, CREDIT, "initialize", roleArgs),
    chain.invoke(risk, VAULT, "initialize", roleArgs),
  ]);
  const [blend] = await Promise.all([
    deployBlend(chain, { funder: lender, helper: usdcIssuer, blnd: BLND, usdc: USDC }),
    initialized,
  ]);

  say("Configuring the lenders");
  await Promise.all([
    (async () => {
      await chain.invoke(admin, GUARD, "configure_asset", [
        addr(admin), addr(SHARE), u32(100), u32(100), u64(86_400n), u32(100), u64(46_800n),
      ]);
      await chain.invoke(admin, GUARD, "configure_source", [addr(admin), addr(SHARE), sym("market"), nativeToScVal(true)]);
      await chain.invoke(admin, GUARD, "configure_issuer_key", [
        addr(admin), addr(SHARE), bytes(Buffer.from("FUND")), bytes(Buffer.from(navKey.rawPublicKey())),
      ]);
      // Blend asks its price source about the dollar too, and the guard wants two sources for that as well.
      await chain.invoke(admin, GUARD, "configure_asset", [
        addr(admin), addr(USDC), u32(100), u32(100), u64(86_400n), u32(100), u64(46_800n),
      ]);
      for (const name of DOLLAR_SOURCES) {
        await chain.invoke(admin, GUARD, "configure_source", [addr(admin), addr(USDC), sym(name), nativeToScVal(true)]);
      }
      await chain.invoke(admin, CREDIT, "configure_asset", [
        addr(admin), addr(SHARE), addr(GUARD), addr(USDC), u32(500),
        struct({ warning_bps: u32(7_000), margin_call_bps: u32(8_000), liquidation_bps: u32(9_000) }),
      ]);
      await chain.invoke(admin, VAULT, "configure_asset", [addr(admin), addr(SHARE), addr(CREDIT), variant("Escrow")]);
      await chain.invoke(admin, CREDIT, "set_vault", [addr(admin), addr(VAULT)]);
    })(),
    chain.invoke(lender, MARKET, "seed", [addr(lender), i128(1_000n * SCALE), i128(1_060n * SCALE)]),
  ]);
  // Two pools with the same code, settings and borrowers. Only the price source differs.
  const pool = { funder: lender, share: SHARE, usdc: USDC };
  const OPEN = await openPool(chain, blend, { ...pool, admin: fundIssuer, name: "Reads one market", oracle: MARKET });
  const GUARDED = await openPool(chain, blend, { ...pool, admin: risk, name: "Reads Ballast", oracle: GUARD });
  const submit = (who, contract, type, token, amount) =>
    chain.invoke(who, contract, "submit", submitArgs(who, type, token, amount));

  const openLine = async (borrower, limit) => {
    const { value: line } = await chain.invoke(lender, CREDIT, "open", [
      addr(lender), addr(borrower), addr(SHARE), i128(limit), u32(0), u32(0), u64(86_400n), bytes(randomBytes(32)),
    ]);
    await chain.invoke(lender, CREDIT, "fund", [addr(lender), u64(line), i128(limit)]);
    return line;
  };
  const attackerLine = await openLine(attacker, POOL);
  const honestLine = await openLine(honest, 1_000n * SCALE);

  const now = () => BigInt(Math.floor(Date.now() / 1000));
  const publishNav = (value) => {
    const ts = now();
    const sig = navKey.sign(Buffer.from(`ballast-nav-v1:${GUARD}:FUND:${ts}:${value}`, "utf8"));
    return chain.invoke(publisher, GUARD, "publish_nav", [
      addr(publisher), addr(SHARE), i128(value), u64(ts), bytes(Buffer.from(sig)),
    ]);
  };
  const relayMarket = async () => {
    const price = await chain.read(publisher, MARKET, "price");
    return chain.invoke(publisher, GUARD, "publish_source", [
      addr(publisher), addr(SHARE), sym("market"), i128(price), u64(now()),
    ]);
  };
  const pledge = (who, line, units) =>
    chain.invoke(who, VAULT, "pledge", [addr(who), u64(line), addr(SHARE), i128(units)]);
  const drawArgs = (who, line, amount) => [addr(who), u64(line), i128(amount), addr(who)];

  await Promise.all([
    pledge(attacker, attackerLine, ATTACK_SHARES),
    pledge(honest, honestLine, 2_000n * SCALE),
    (async () => {
      await publishNav(HONEST_PRICE);
      await relayMarket();
      for (const name of DOLLAR_SOURCES) {
        await chain.invoke(publisher, GUARD, "publish_source", [
          addr(publisher), addr(USDC), sym(name), i128(SCALE), u64(now()),
        ]);
      }
    })(),
    (async () => {
      // Blend never lends the very last unit, so each pool holds a little more than the attacker asks for.
      await submit(lender, OPEN, SUPPLY, USDC, POOL + SCALE);
      await submit(lender, GUARDED, SUPPLY, USDC, POOL + 1_000n * SCALE);
    })(),
  ]);
  await Promise.all([
    submit(attacker, OPEN, SUPPLY_COLLATERAL, SHARE, ATTACK_SHARES).then(() =>
      submit(attacker, GUARDED, SUPPLY_COLLATERAL, SHARE, ATTACK_SHARES),
    ),
    submit(honest, GUARDED, SUPPLY_COLLATERAL, SHARE, 2_000n * SCALE),
  ]);

  settingUp = false;
  const steps = [];
  const readings = async () => {
    const [marketPrice, guarded, openUsdc, guardedUsdc, ballastUsdc] = await Promise.all([
      chain.read(risk, MARKET, "price"),
      chain.read(risk, GUARD, "guarded_price", [addr(SHARE)]),
      chain.read(risk, USDC, "balance", [addr(OPEN)]),
      chain.read(risk, USDC, "balance", [addr(GUARDED)]),
      chain.read(risk, USDC, "balance", [addr(CREDIT)]),
    ]);
    return {
      marketPrice: String(marketPrice),
      guardPrice: String(guarded.value),
      guardStatus: guarded.status[0],
      openUsdc: String(openUsdc),
      guardedUsdc: String(guardedUsdc),
      ballastUsdc: String(ballastUsdc),
    };
  };
  const record = async (id, lane, outcome, text, result) => {
    const after = await readings();
    steps.push({ id, lane, outcome, text, hash: result.hash, ledger: result.ledger, at: result.at, after });
    say(`  ${outcome.toUpperCase().padEnd(8)} ${text}\n           guard ${after.guardStatus}, ${explorer(result.hash)}`);
    return after;
  };
  const refused = async (id, lane, text, who, contract, fn, args, footprints) => {
    const result = await chain.refuse(id, who, contract, fn, args, footprints);
    const kind = refusalKind(`${result.diagnostics}\n${result.simulated}`);
    if (kind !== "contract") {
      throw new Error(`${id}: ${result.hash} failed for the wrong reason (${kind}):\n${result.diagnostics}\n${result.simulated}`);
    }
    return record(id, lane, "refused", text, result);
  };
  const ballastRefuses = async (id, text, who, line, amount, prepared) => {
    const price = await chain.probe(risk, GUARD, "guarded_price", [addr(SHARE)]);
    return refused(id, "ballast", text, who, CREDIT, "draw", drawArgs(who, line, amount), [prepared, price.data]);
  };
  const blendRefuses = async (id, text, who, amount, prepared) => {
    const [price, dollar] = await Promise.all(
      [SHARE, USDC].map((token) => chain.probe(risk, GUARD, "lastprice", [oracleAsset(token)])),
    );
    // Blend must be refusing for want of a price, not because the loan was too big.
    if (price.value != null) throw new Error(`${id}: the guard still gives Blend a price`);
    return refused(id, "guarded", text, who, GUARDED, "submit", submitArgs(who, BORROW, USDC, amount), [
      prepared, price.data, dollar.data,
    ]);
  };

  say("Before the attack");
  await record(
    "honest-draw", "ballast", "paid", "An honest borrower draws 500 from Ballast",
    await chain.invoke(honest, CREDIT, "draw", drawArgs(honest, honestLine, 500n * SCALE)),
  );
  await record(
    "blend-honest", "guarded", "paid", "And 500 from the Blend pool that reads Ballast's price check",
    await submit(honest, GUARDED, BORROW, USDC, 500n * SCALE),
  );
  const ready = async (who, contract, fn, args) => (await chain.probe(who, contract, fn, args)).data;
  const prepared = {
    attacker: await ready(attacker, CREDIT, "draw", drawArgs(attacker, attackerLine, SCALE)),
    honest: await ready(honest, CREDIT, "draw", drawArgs(honest, honestLine, SCALE)),
    attackerBlend: await ready(attacker, GUARDED, "submit", submitArgs(attacker, BORROW, USDC, SCALE)),
    honestBlend: await ready(honest, GUARDED, "submit", submitArgs(honest, BORROW, USDC, SCALE)),
  };
  // The open pool is not careless about anything but the price: at $1.06 it turns this loan down too.
  const early = await chain.simulate(
    await chain.build(attacker, [
      Operation.invokeContractFunction({ contract: OPEN, function: "submit", args: submitArgs(attacker, BORROW, USDC, POOL) }),
    ]),
  );
  if (!/Error\(Contract, #1205\)/.test(early.error ?? "")) {
    throw new Error(`the open pool should refuse this loan at the honest price, but: ${early.error ?? "it would lend"}`);
  }

  say("Round one: the market price is faked");
  await record(
    "pump", "market", "traded", "The attacker spends 9,540 in a thin market and the price goes from $1.06 to $106",
    await chain.invoke(attacker, MARKET, "buy", [addr(attacker), i128(PUMP)]),
  );
  await record(
    "open-borrow", "open", "paid", "The Blend pool that reads this market lends 100,000 against shares worth 1,590",
    await submit(attacker, OPEN, BORROW, USDC, POOL),
  );
  await record("relay-fake", "guard", "noted", "Ballast's price check is told the same faked price", await relayMarket());
  await ballastRefuses("ballast-refuses", "Ballast refuses the same loan", attacker, attackerLine, POOL, prepared.attacker);
  await blendRefuses("blend-refuses", "So does the Blend pool that asks Ballast for its price", attacker, POOL, prepared.attackerBlend);
  await record(
    "honest-repay", "ballast", "paid", "The honest borrower can still pay back 100",
    await chain.invoke(honest, CREDIT, "repay", [addr(honest), u64(honestLine), i128(100n * SCALE)]),
  );

  say("Round two: the fund's own price is faked too");
  await record(
    "stolen-key", "guard", "noted", "With the fund's stolen key, the attacker signs $106 as the official price",
    await publishNav(106n * SCALE),
  );
  await ballastRefuses("ballast-refuses-again", "Both sources agree on the lie, and Ballast still refuses", attacker, attackerLine, POOL, prepared.attacker);

  say("Afterwards");
  await record(
    "unwind", "market", "traded", "The attacker sells back and the market returns to $1.06",
    await chain.invoke(attacker, MARKET, "sell", [addr(attacker), i128(900n * SCALE)]),
  );
  await relayMarket();
  await record("truth", "guard", "noted", "Both sources tell the truth again, and lending stays shut", await publishNav(HONEST_PRICE));
  await ballastRefuses("still-shut", "Even an honest loan waits until a person has looked", honest, honestLine, 100n * SCALE, prepared.honest);
  await blendRefuses("blend-still-shut", "The Blend pool waits too", honest, 100n * SCALE, prepared.honestBlend);
  await record(
    "reopen", "guard", "noted", "A person checks the price and reopens lending",
    await chain.invoke(risk, GUARD, "confirm_halt_cleared", [addr(risk), addr(SHARE)]),
  );
  await record(
    "honest-draw-again", "ballast", "paid", "The honest borrower draws 100 again",
    await chain.invoke(honest, CREDIT, "draw", drawArgs(honest, honestLine, 100n * SCALE)),
  );
  await record(
    "blend-honest-again", "guarded", "paid", "And borrows 100 from the Blend pool",
    await submit(honest, GUARDED, BORROW, USDC, 100n * SCALE),
  );

  say("Round three: both sources again, slowly");
  const creep = async () => {
    await chain.invoke(attacker, MARKET, "buy", [addr(attacker), i128(CREEP)]);
    await relayMarket();
    return publishNav(await chain.read(publisher, MARKET, "price"));
  };
  const slow = await record("creep", "guard", "noted", "The attacker still holds both sources and now goes slowly: up 0.6%, and lending stays open", await creep());
  if (slow.guardStatus !== "Ok") throw new Error(`creep: expected Ok, got ${slow.guardStatus}`);
  const caught = await record("creep-caught", "guard", "noted", "Another 0.6% is too far for one day, and lending shuts", await creep());
  if (caught.guardStatus !== "Halted") throw new Error(`creep-caught: expected Halted, got ${caught.guardStatus}`);
  await ballastRefuses("creep-refused", "Now even 500 is refused, a loan these shares could carry at the honest price", attacker, attackerLine, 500n * SCALE, prepared.attacker);

  const owed = async (contract) => {
    const { liabilities } = await chain.read(risk, contract, "get_positions", [addr(attacker)]);
    return Object.values(liabilities).length === 0 ? 0n : POOL;
  };
  const [attackerUsdc, attackerDebt] = await Promise.all([
    chain.read(risk, USDC, "balance", [addr(attacker)]),
    chain.read(risk, CREDIT, "debt_of", [u64(attackerLine)]),
  ]);
  const result = {
    network: "testnet",
    startedAt,
    finishedAt: new Date().toISOString(),
    transactions: chain.sent,
    contracts: { priceGuard: GUARD, creditLine: CREDIT, pledgeVault: VAULT, thinMarket: MARKET, openPool: OPEN, guardedPool: GUARDED, share: SHARE, usdc: USDC, blnd: BLND, blendComet: blend.comet, blendEmitter: blend.emitter, blendBackstop: blend.backstop, blendFactory: blend.factory },
    accounts: Object.fromEntries(roles.map((name) => [name, keys[name].publicKey()])),
    lines: { attacker: String(attackerLine), honest: String(honestLine) },
    wasm: hashes,
    amounts: { pool: String(POOL), pledgedShares: String(ATTACK_SHARES), honestPrice: String(HONEST_PRICE), pump: String(PUMP), creep: String(CREEP) },
    steps,
    final: { attackerUsdc: String(attackerUsdc), attackerDebtToBallast: String(attackerDebt), attackerDebtToOpenPool: String(await owed(OPEN)), attackerDebtToGuardedPool: String(await owed(GUARDED)) },
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  if (out === RECORD) writeReadme(result);
  say(`\nBlend pool reading the market: ${usd(steps.at(-1).after.openUsdc)} left of ${usd(POOL + SCALE)}.  Lent to the attacker by Ballast: ${usd(attackerDebt)}.`);
  say(`${chain.sent} transactions. Record: ${out}`);
}

/** Rewrites the results in FULL_ORBIT.md, so the text can never describe an older run. */
function writeReadme(r) {
  const contract = (id) => `[\`${id}\`](https://stellar.expert/explorer/testnet/contract/${id})`;
  const rows = r.steps.map((s, i) => `| ${i + 1} | ${s.text} | ${s.outcome === "refused" ? "**refused**" : s.outcome} | [open](${explorer(s.hash)}) |`);
  const block = [
    "| | Blend pool reading one market | Same Blend pool, asking Ballast | Ballast |",
    "|---|---|---|---|",
    `| The attacker asked for | ${usd(r.amounts.pool)} | ${usd(r.amounts.pool)} | ${usd(r.amounts.pool)} |`,
    `| The attacker got | **${usd(r.final.attackerDebtToOpenPool)}** | **${usd(r.final.attackerDebtToGuardedPool)}** | **${usd(r.final.attackerDebtToBallast)}** |`,
    "",
    "Every step is a transaction, the refusals included:",
    "",
    "| | What happened | Result | Transaction |",
    "|---|---|---|---|",
    ...rows,
    "",
    "| Contract | Testnet address |",
    "|---|---|",
    `| Ballast price check | ${contract(r.contracts.priceGuard)} |`,
    `| Ballast credit line | ${contract(r.contracts.creditLine)} |`,
    `| Ballast collateral vault | ${contract(r.contracts.pledgeVault)} |`,
    `| Blend pool reading one market | ${contract(r.contracts.openPool)} |`,
    `| Blend pool asking Ballast | ${contract(r.contracts.guardedPool)} |`,
    `| Thin market | ${contract(r.contracts.thinMarket)} |`,
  ].join("\n");
  const path = resolve(ROOT, "FULL_ORBIT.md");
  const [before, rest] = readFileSync(path, "utf8").split("<!-- replay:start -->");
  const after = rest.split("<!-- replay:end -->")[1];
  writeFileSync(path, `${before}<!-- replay:start -->\n${block}\n<!-- replay:end -->${after}`);
}

/** The contract, function and arguments a recorded transaction really called. */
function calledBy(envelopeXdr) {
  const [op] = TransactionBuilder.fromXDR(envelopeXdr, Networks.TESTNET).operations;
  const call = op.func.value.args ? op.func.value : op.func.invokeContract;
  return {
    contract: Address.fromScAddress(call.contractAddress).toString(),
    fn: String(call.functionName),
    args: call.args.map((arg) => sdk.scValToNative(arg)),
  };
}

/** What each step must have called. A record that points at some other transaction fails. */
function expectedCalls(r) {
  const { priceGuard, creditLine, thinMarket, openPool, guardedPool, usdc } = r.contracts;
  const { attacker, honest } = r.accounts;
  const pool = BigInt(r.amounts.pool);
  const borrow = (who, amount) => ({ 0: who, 2: who, 3: [{ address: usdc, amount, request_type: BORROW }] });
  return {
    "honest-draw": [creditLine, "draw", { 0: honest, 2: 500n * SCALE }],
    "blend-honest": [guardedPool, "submit", borrow(honest, 500n * SCALE)],
    pump: [thinMarket, "buy", { 0: attacker, 1: BigInt(r.amounts.pump) }],
    "open-borrow": [openPool, "submit", borrow(attacker, pool)],
    "relay-fake": [priceGuard, "publish_source", { 3: 106n * SCALE }],
    "ballast-refuses": [creditLine, "draw", { 0: attacker, 2: pool }],
    "blend-refuses": [guardedPool, "submit", borrow(attacker, pool)],
    "honest-repay": [creditLine, "repay", { 0: honest, 2: 100n * SCALE }],
    "stolen-key": [priceGuard, "publish_nav", { 2: 106n * SCALE }],
    "ballast-refuses-again": [creditLine, "draw", { 0: attacker, 2: pool }],
    unwind: [thinMarket, "sell", { 0: attacker }],
    truth: [priceGuard, "publish_nav", { 2: BigInt(r.amounts.honestPrice) }],
    "still-shut": [creditLine, "draw", { 0: honest, 2: 100n * SCALE }],
    "blend-still-shut": [guardedPool, "submit", borrow(honest, 100n * SCALE)],
    reopen: [priceGuard, "confirm_halt_cleared", {}],
    "honest-draw-again": [creditLine, "draw", { 0: honest, 2: 100n * SCALE }],
    "blend-honest-again": [guardedPool, "submit", borrow(honest, 100n * SCALE)],
    creep: [priceGuard, "publish_nav", {}],
    "creep-caught": [priceGuard, "publish_nav", {}],
    "creep-refused": [creditLine, "draw", { 0: attacker, 2: 500n * SCALE }],
  };
}

const same = (a, b) => {
  const text = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));
  return text(a) === text(b);
};

async function verify(file) {
  const r = JSON.parse(readFileSync(file, "utf8"));
  const expected = expectedCalls(r);
  const chain = new Chain();
  let bad = 0;
  const check = (ok, text) => {
    if (!ok) bad++;
    console.log(`${ok ? "ok  " : "FAIL"} ${text}`);
  };
  console.log(`Checking the run of ${r.startedAt} against Stellar testnet\n`);

  const missing = Object.keys(expected).filter((id) => !r.steps.some((s) => s.id === id));
  if (missing.length > 0) check(false, `the record has no step for: ${missing.join(", ")}`);
  const results = await Promise.all(
    r.steps.map((step) =>
      retry(step.id, async () => {
        const res = await fetch(`${HORIZON_URL}/transactions/${step.hash}`, { signal: AbortSignal.timeout(15_000) });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      }),
    ),
  );
  r.steps.forEach((step, i) => {
    const tx = results[i];
    if (!tx) return check(false, `${step.text}: transaction ${step.hash} is not on the ledger`);
    const [contract, fn, args] = expected[step.id] ?? [];
    const call = calledBy(tx.envelope_xdr);
    const sameCall =
      call.contract === contract && call.fn === fn && Object.entries(args).every(([n, want]) => same(call.args[n], want));
    const sameOutcome = tx.successful === (step.outcome !== "refused");
    check(sameCall && sameOutcome, `${step.outcome.padEnd(8)}${step.text}\n     ${explorer(step.hash)}`);
  });

  const source = { publicKey: () => r.accounts.lender };
  const { openPool: open, guardedPool: guarded, usdc, priceGuard, thinMarket, creditLine } = r.contracts;
  const [left, debt, openConfig, guardedConfig, openCode, guardedCode, yieldblox] = await Promise.all([
    chain.read(source, usdc, "balance", [addr(open)]),
    chain.read(source, creditLine, "debt_of", [u64(BigInt(r.lines.attacker))]),
    chain.read(source, open, "get_config"),
    chain.read(source, guarded, "get_config"),
    codeHash(chain.server, open),
    codeHash(chain.server, guarded),
    codeHash(mainnet(), YIELDBLOX_POOL),
  ]);
  check(left === SCALE, `the Blend pool that read the market holds ${usd(left)} right now, of ${usd(POOL + SCALE)}`);
  check(debt === 0n, `the attacker owes Ballast ${usd(debt)} right now, because nothing was lent`);
  check(
    openConfig.oracle === thinMarket && guardedConfig.oracle === priceGuard,
    "one Blend pool reads its prices from the thin market, the other from Ballast's price check",
  );
  check(
    [openCode, guardedCode, yieldblox].every((hash) => hash === BLEND_WASM.pool),
    `both pools run the same code as the real YieldBlox pool on mainnet (${yieldblox.slice(0, 12)}...)`,
  );
  console.log(bad === 0 ? "\nEverything matches the ledger." : `\n${bad} check(s) failed.`);
  if (bad > 0) process.exitCode = 1;
}

const [mode = "verify", ...flags] = process.argv.slice(2);
const outFlag = flags.indexOf("--out");
const file = outFlag >= 0 ? resolve(flags[outFlag + 1]) : RECORD;
if (mode === "run") await run({ out: file, upload: flags.includes("--upload") });
else if (mode === "verify") await verify(file);
else if (mode === "adopt") {
  const adopted = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(RECORD, `${JSON.stringify(adopted, null, 2)}\n`);
  writeReadme(adopted);
}
else {
  console.error("usage: attack-replay.mjs [verify|run|adopt] [--out FILE] [--upload]");
  process.exitCode = 2;
}
