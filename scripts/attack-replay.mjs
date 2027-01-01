#!/usr/bin/env node
// Replays the thin-market price attack on Stellar testnet against two lenders at once: a pool that
// trusts one market price, and Ballast. Same attacker, same shares, same ask, same faked price.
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
import { Chain, HORIZON_URL, refusalKind, retry, sdk } from "./lib/replay-chain.mjs";

const { Address, Asset, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, xdr } = sdk;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RECORD = resolve(ROOT, "proofs/attack-replay.json");
const SCALE = 10_000_000n;
const WASM = ["price_guard", "credit_line", "pledge_vault", "replay_market", "replay_naive_pool"];

// Kept equal to contracts/integration-tests/tests/attack_replay.rs.
const HONEST_PRICE = 10_600_000n; // $1.06
const POOL = 100_000n * SCALE;
const ATTACK_SHARES = 1_500n * SCALE;
const PUMP = 9_540n * SCALE;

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
  const SHARE = share.contractId(Networks.TESTNET);
  const USDC = usdc.contractId(Networks.TESTNET);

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

  say("Setting up: 8 accounts, 2 test tokens, 5 contracts");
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
      pay(fundIssuer, lender, share, 1_000n * SCALE),
      pay(fundIssuer, attacker, share, 2n * ATTACK_SHARES),
      pay(fundIssuer, honest, share, 2_000n * SCALE),
      pay(usdcIssuer, lender, usdc, 300_000n * SCALE),
      pay(usdcIssuer, attacker, usdc, PUMP),
    ],
    [admin, lender, attacker, honest, fundIssuer, usdcIssuer],
  );
  await Promise.all([
    chain.run("share token", admin, Operation.createStellarAssetContract({ asset: share })),
    chain.run("usdc token", lender, Operation.createStellarAssetContract({ asset: usdc })),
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
  const [NAIVE] = await Promise.all([
    deploy(lender, "replay_naive_pool", [addr(MARKET), addr(SHARE), addr(USDC), u32(7_500)]),
    chain.invoke(admin, GUARD, "initialize", roleArgs),
    chain.invoke(publisher, CREDIT, "initialize", roleArgs),
    chain.invoke(risk, VAULT, "initialize", roleArgs),
  ]);

  say("Configuring both lenders");
  await Promise.all([
    (async () => {
      await chain.invoke(admin, GUARD, "configure_asset", [
        addr(admin), addr(SHARE), u32(50), u32(100), u64(86_400n), u32(100), u64(46_800n),
      ]);
      await chain.invoke(admin, GUARD, "configure_source", [addr(admin), addr(SHARE), sym("market"), nativeToScVal(true)]);
      await chain.invoke(admin, GUARD, "configure_issuer_key", [
        addr(admin), addr(SHARE), bytes(Buffer.from("FUND")), bytes(Buffer.from(navKey.rawPublicKey())),
      ]);
      await chain.invoke(admin, CREDIT, "configure_asset", [
        addr(admin), addr(SHARE), addr(GUARD), addr(USDC), u32(500),
        struct({ warning_bps: u32(7_000), margin_call_bps: u32(8_000), liquidation_bps: u32(9_000) }),
      ]);
      await chain.invoke(admin, VAULT, "configure_asset", [addr(admin), addr(SHARE), addr(CREDIT), variant("Escrow")]);
      await chain.invoke(admin, CREDIT, "set_vault", [addr(admin), addr(VAULT)]);
    })(),
    (async () => {
      await chain.invoke(lender, MARKET, "seed", [addr(lender), i128(1_000n * SCALE), i128(1_060n * SCALE)]);
      await chain.invoke(lender, NAIVE, "fund", [addr(lender), i128(POOL)]);
    })(),
  ]);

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
    publishNav(HONEST_PRICE).then(relayMarket),
  ]);

  settingUp = false;
  const steps = [];
  const readings = async () => {
    const [marketPrice, guarded, naiveUsdc, ballastUsdc] = await Promise.all([
      chain.read(risk, MARKET, "price"),
      chain.read(risk, GUARD, "guarded_price", [addr(SHARE)]),
      chain.read(risk, NAIVE, "available"),
      chain.read(risk, USDC, "balance", [addr(CREDIT)]),
    ]);
    return {
      marketPrice: String(marketPrice),
      guardPrice: String(guarded.value),
      guardStatus: guarded.status[0],
      naiveUsdc: String(naiveUsdc),
      ballastUsdc: String(ballastUsdc),
    };
  };
  const record = async (id, lane, outcome, text, result) => {
    const after = await readings();
    steps.push({ id, lane, outcome, text, hash: result.hash, ledger: result.ledger, at: result.at, after });
    say(`  ${outcome.toUpperCase().padEnd(8)} ${text}\n           guard ${after.guardStatus}, ${explorer(result.hash)}`);
    return after;
  };
  const refuse = async (id, text, who, line, amount, prepared) => {
    const price = await chain.probe(risk, GUARD, "guarded_price", [addr(SHARE)]);
    const result = await chain.refuse(id, who, CREDIT, "draw", drawArgs(who, line, amount), [prepared, price.data]);
    const kind = refusalKind(`${result.diagnostics}\n${result.simulated}`);
    if (kind !== "contract") {
      throw new Error(`${id}: ${result.hash} failed for the wrong reason (${kind}):\n${result.diagnostics}\n${result.simulated}`);
    }
    return record(id, "ballast", "refused", text, result);
  };

  say("Before the attack");
  await record(
    "honest-draw", "ballast", "paid", "An honest borrower draws 500 from Ballast",
    await chain.invoke(honest, CREDIT, "draw", drawArgs(honest, honestLine, 500n * SCALE)),
  );
  const prepared = {
    attacker: (await chain.probe(attacker, CREDIT, "draw", drawArgs(attacker, attackerLine, SCALE))).data,
    honest: (await chain.probe(honest, CREDIT, "draw", drawArgs(honest, honestLine, SCALE))).data,
  };

  say("Round one: the market price is faked");
  await record(
    "pump", "market", "traded", "The attacker spends 9,540 in a thin market and the price goes from $1.06 to $106",
    await chain.invoke(attacker, MARKET, "buy", [addr(attacker), i128(PUMP)]),
  );
  await record(
    "naive-borrow", "naive", "paid", "The one-price pool lends 100,000 against shares worth 1,590",
    await chain.invoke(attacker, NAIVE, "borrow", [addr(attacker), i128(ATTACK_SHARES), i128(POOL)]),
  );
  await record("relay-fake", "guard", "noted", "Ballast is told the same faked price", await relayMarket());
  await refuse("ballast-refuses", "Ballast refuses the same loan", attacker, attackerLine, POOL, prepared.attacker);
  await record(
    "honest-repay", "ballast", "paid", "The honest borrower can still pay back 100",
    await chain.invoke(honest, CREDIT, "repay", [addr(honest), u64(honestLine), i128(100n * SCALE)]),
  );

  say("Round two: the fund's own price is faked too");
  await record(
    "stolen-key", "guard", "noted", "With the fund's stolen key, the attacker signs $106 as the official price",
    await publishNav(106n * SCALE),
  );
  await refuse("ballast-refuses-again", "Both sources agree on the lie, and Ballast still refuses", attacker, attackerLine, POOL, prepared.attacker);

  say("Afterwards");
  await record(
    "unwind", "market", "traded", "The attacker sells back and the market returns to $1.06",
    await chain.invoke(attacker, MARKET, "sell", [addr(attacker), i128(900n * SCALE)]),
  );
  await relayMarket();
  await record("truth", "guard", "noted", "Both sources tell the truth again, and lending stays shut", await publishNav(HONEST_PRICE));
  await refuse("still-shut", "Even an honest loan waits until a person has looked", honest, honestLine, 100n * SCALE, prepared.honest);
  await record(
    "reopen", "guard", "noted", "A person checks the price and reopens lending",
    await chain.invoke(risk, GUARD, "confirm_halt_cleared", [addr(risk), addr(SHARE)]),
  );
  await record(
    "honest-draw-again", "ballast", "paid", "The honest borrower draws 100 again",
    await chain.invoke(honest, CREDIT, "draw", drawArgs(honest, honestLine, 100n * SCALE)),
  );

  const [attackerUsdc, attackerDebt] = await Promise.all([
    chain.read(risk, USDC, "balance", [addr(attacker)]),
    chain.read(risk, CREDIT, "debt_of", [u64(attackerLine)]),
  ]);
  const result = {
    network: "testnet",
    startedAt,
    finishedAt: new Date().toISOString(),
    transactions: chain.sent,
    contracts: { priceGuard: GUARD, creditLine: CREDIT, pledgeVault: VAULT, thinMarket: MARKET, naivePool: NAIVE, share: SHARE, usdc: USDC },
    accounts: Object.fromEntries(roles.map((name) => [name, keys[name].publicKey()])),
    lines: { attacker: String(attackerLine), honest: String(honestLine) },
    wasm: hashes,
    amounts: { pool: String(POOL), pledgedShares: String(ATTACK_SHARES), honestPrice: String(HONEST_PRICE), pump: String(PUMP) },
    steps,
    final: { attackerUsdc: String(attackerUsdc), attackerDebtToBallast: String(attackerDebt) },
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  if (out === RECORD) writeReadme(result);
  say(`\nOne-price pool: ${usd(steps.at(-1).after.naiveUsdc)} left of ${usd(POOL)}.  Lent to the attacker by Ballast: ${usd(attackerDebt)}.`);
  say(`${chain.sent} transactions. Record: ${out}`);
}

/** Rewrites the results in FULL_ORBIT.md, so the text can never describe an older run. */
function writeReadme(r) {
  const contract = (id) => `[\`${id}\`](https://stellar.expert/explorer/testnet/contract/${id})`;
  const rows = r.steps.map((s, i) => `| ${i + 1} | ${s.text} | ${s.outcome === "refused" ? "**refused**" : s.outcome} | [open](${explorer(s.hash)}) |`);
  const block = [
    `| | One-price lender | Ballast |`,
    `|---|---|---|`,
    `| Asked for | ${usd(r.amounts.pool)} | ${usd(r.amounts.pool)} |`,
    `| Lent to the attacker | **${usd(POOL - BigInt(r.steps.at(-1).after.naiveUsdc))}** | **${usd(r.final.attackerDebtToBallast)}** |`,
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
    `| One-price lender | ${contract(r.contracts.naivePool)} |`,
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
  const { priceGuard, creditLine, thinMarket, naivePool } = r.contracts;
  const { attacker, honest } = r.accounts;
  const pool = BigInt(r.amounts.pool);
  return {
    "honest-draw": [creditLine, "draw", { 0: honest, 2: 500n * SCALE }],
    pump: [thinMarket, "buy", { 0: attacker, 1: BigInt(r.amounts.pump) }],
    "naive-borrow": [naivePool, "borrow", { 0: attacker, 2: pool }],
    "relay-fake": [priceGuard, "publish_source", { 3: 106n * SCALE }],
    "ballast-refuses": [creditLine, "draw", { 0: attacker, 2: pool }],
    "honest-repay": [creditLine, "repay", { 0: honest, 2: 100n * SCALE }],
    "stolen-key": [priceGuard, "publish_nav", { 2: 106n * SCALE }],
    "ballast-refuses-again": [creditLine, "draw", { 0: attacker, 2: pool }],
    unwind: [thinMarket, "sell", { 0: attacker }],
    truth: [priceGuard, "publish_nav", { 2: BigInt(r.amounts.honestPrice) }],
    "still-shut": [creditLine, "draw", { 0: honest, 2: 100n * SCALE }],
    reopen: [priceGuard, "confirm_halt_cleared", {}],
    "honest-draw-again": [creditLine, "draw", { 0: honest, 2: 100n * SCALE }],
  };
}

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
      call.contract === contract && call.fn === fn && Object.entries(args).every(([n, want]) => call.args[n] === want);
    const sameOutcome = tx.successful === (step.outcome !== "refused");
    check(sameCall && sameOutcome, `${step.outcome.padEnd(8)}${step.text}\n     ${explorer(step.hash)}`);
  });

  const source = { publicKey: () => r.accounts.lender };
  const [left, debt] = await Promise.all([
    chain.read(source, r.contracts.naivePool, "available"),
    chain.read(source, r.contracts.creditLine, "debt_of", [u64(BigInt(r.lines.attacker))]),
  ]);
  check(left === 0n, `the one-price pool holds ${usd(left)} right now`);
  check(debt === 0n, `the attacker owes Ballast ${usd(debt)} right now, because nothing was lent`);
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
