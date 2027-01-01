// Testnet plumbing for scripts/attack-replay.mjs: simulate, sign, submit, wait, and submit a call
// that is known to fail so its refusal is recorded on the ledger.
import dns from "node:dns";
import net from "node:net";
import { createRequire } from "node:module";

// Node gives each address 250ms to connect before trying the next. On a slow line, or one with no
// IPv6 route, that turns every request into a timeout.
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamilyAttemptTimeout(9_000);

const require = createRequire(new URL("../../services/price-guard/", import.meta.url));
export const sdk = require("@stellar/stellar-sdk");
const { rpc, xdr, Address, Operation, SorobanDataBuilder, TransactionBuilder, Networks, scValToNative } = sdk;

export const RPC_URL = process.env.REPLAY_RPC_URL ?? "https://soroban-testnet.stellar.org";
export const HORIZON_URL = "https://horizon-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";
const PASSPHRASE = Networks.TESTNET;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rejects if `promise` has not settled in time. The SDK's own requests can wait on a dead line forever. */
function within(ms, promise) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Repeats a network call that failed in transit or got no answer. Answers from the network are never
 * retried here. Sending a transaction again is safe: the network recognises one it already has.
 */
export async function retry(label, fn, { attempts = 10, timeoutMs = 20_000 } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await within(timeoutMs, fn());
    } catch (err) {
      if (i >= attempts) throw new Error(`${label}: ${err.message}`, { cause: err });
      await sleep(Math.min(3_000, 500 * i));
    }
  }
}

/** Joins footprints. A key that any of them writes is read-write in the result. */
export function mergeFootprints(...datas) {
  const readWrite = new Map();
  const readOnly = new Map();
  const id = (key) => key.toXDR("base64");
  for (const data of datas) {
    for (const key of data.getReadWrite()) readWrite.set(id(key), key);
    for (const key of data.getReadOnly()) readOnly.set(id(key), key);
  }
  for (const key of readWrite.keys()) readOnly.delete(key);
  return { readOnly: [...readOnly.values()], readWrite: [...readWrite.values()] };
}

/**
 * Why a contract call failed, from its diagnostic events. A refusal by the contract is a wasm trap;
 * anything else (missing footprint, budget, missing signature) means the replay itself is broken
 * and must not be reported as a refusal.
 */
export function refusalKind(diagnostics) {
  const text = diagnostics.toLowerCase();
  if (text.includes("footprint") || text.includes("exceededlimit") || text.includes("budget")) return "resources";
  if (/error\(auth|"auth"|unauthorized/.test(text)) return "auth";
  if (text.includes("unreachablecodereached") || /error\(wasmvm, ?invalidaction\)/.test(text)) return "contract";
  return "unknown";
}

const printable = (value) =>
  JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? "bytes" : v));

function describeEvents(events = []) {
  return events
    .map((event) => {
      try {
        const body = (event.event ?? event).body.value;
        const v0 = typeof body === "function" ? event.event.body.value() : body;
        const native = (scv) => {
          try {
            const value = scValToNative(scv);
            return value instanceof Error || value?.type ? printable(value) : printable(value);
          } catch {
            return scv.toXDR("base64");
          }
        };
        return [...v0.topics.map(native), native(v0.data)].join(" ");
      } catch (err) {
        return `undecoded: ${err.message}`;
      }
    })
    .join("\n");
}

export class Chain {
  /** `onSent(label, result)` is called after each transaction lands. */
  constructor(onSent = () => {}) {
    this.onSent = onSent;
    this.server = new rpc.Server(RPC_URL);
    this.sequences = new Map();
    /** Highest ledger one of our transactions landed in. Answers older than this are asked again. */
    this.seen = 0;
    this.sent = 0;
  }

  async fund(publicKey) {
    await retry("friendbot", async () => {
      const res = await fetch(`${FRIENDBOT_URL}/?addr=${publicKey}`, { signal: AbortSignal.timeout(30_000) });
      // 400 is also the answer for an account an earlier, timed-out attempt already created.
      if (!res.ok && res.status !== 400) throw new Error(`HTTP ${res.status}`);
      await this.server.getAccount(publicKey);
    }, { timeoutMs: 45_000 });
  }

  async account(publicKey) {
    if (!this.sequences.has(publicKey)) {
      const account = await retry("account", () => this.server.getAccount(publicKey));
      this.sequences.set(publicKey, BigInt(account.sequenceNumber()));
    }
    return new sdk.Account(publicKey, this.sequences.get(publicKey).toString());
  }

  async build(signer, operations, { sorobanData, fee = "1000000" } = {}) {
    const builder = new TransactionBuilder(await this.account(signer.publicKey()), {
      fee,
      networkPassphrase: PASSPHRASE,
    });
    for (const op of operations) builder.addOperation(op);
    if (sorobanData) builder.setSorobanData(sorobanData);
    return builder.setTimeout(240).build();
  }

  /** Simulates against a ledger that already contains everything this run has submitted. */
  async simulate(tx) {
    for (let i = 0; i < 20; i++) {
      const sim = await retry("simulate", () => this.server.simulateTransaction(tx));
      if (sim.latestLedger >= this.seen) return sim;
      await sleep(600);
    }
    throw new Error("simulate: the RPC node is behind the ledger this run has reached");
  }

  async submit(tx, signers) {
    tx.sign(...signers);
    const hash = Buffer.from(tx.hash()).toString("hex");
    for (let i = 0; ; i++) {
      const sent = await retry("send", () => this.server.sendTransaction(tx));
      if (sent.status === "PENDING" || sent.status === "DUPLICATE") break;
      if (sent.status !== "TRY_AGAIN_LATER" || i >= 10) {
        throw new Error(`send ${hash}: ${sent.status} ${sent.errorResult?.toXDR?.("base64") ?? ""}`);
      }
      await sleep(1500);
    }
    this.sequences.set(tx.source, BigInt(tx.sequence));
    this.sent++;
    const deadline = Date.now() + 250_000;
    while (Date.now() < deadline) {
      const got = await retry("status", () => this.server.getTransaction(hash));
      if (got.status !== "NOT_FOUND") {
        this.seen = Math.max(this.seen, got.ledger);
        return { hash, ledger: got.ledger, at: Number(got.createdAt), ok: got.status === "SUCCESS", raw: got };
      }
      await sleep(1000);
    }
    throw new Error(`transaction ${hash} did not reach a ledger in time`);
  }

  /** Classic operations, one transaction, possibly several signers. */
  async classic(operations, signers) {
    const result = await this.submit(await this.build(signers[0], operations), signers);
    if (!result.ok) throw new Error(`setup transaction ${result.hash} failed`);
    return result;
  }

  /** One Soroban operation that must succeed. */
  async run(label, signer, operation) {
    const tx = await this.build(signer, [operation]);
    const sim = await this.simulate(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${label}: ${sim.error}`);
    const result = await this.submit(rpc.assembleTransaction(tx, sim).build(), [signer]);
    if (!result.ok) throw new Error(`${label}: transaction ${result.hash} failed on the ledger`);
    this.onSent(label, result);
    return { ...result, value: result.raw.returnValue && scValToNative(result.raw.returnValue) };
  }

  invoke(signer, contract, fn, args) {
    return this.run(fn, signer, Operation.invokeContractFunction({ contract, function: fn, args }));
  }

  /** A read: simulated, never submitted. Needs any existing account as the nominal source. */
  async read(source, contract, fn, args = []) {
    const { value } = await this.probe(source, contract, fn, args);
    return value;
  }

  async probe(source, contract, fn, args = []) {
    const tx = await this.build(source, [Operation.invokeContractFunction({ contract, function: fn, args })]);
    const sim = await this.simulate(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
    return { value: scValToNative(sim.result.retval), data: sim.transactionData, ledger: sim.latestLedger };
  }

  /**
   * Submits a call the contract is expected to refuse, so the refusal is a transaction anyone can
   * open. Simulation cannot prepare a failing call, so the footprint comes from calls that did
   * simulate: the same function while it was allowed, and the price read as it stands now.
   */
  async refuse(label, signer, contract, fn, args, footprints) {
    const call = {
      contractAddress: Address.fromString(contract).toScAddress(),
      functionName: fn,
      args,
    };
    const auth = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs(call)),
        subInvocations: [],
      }),
    });
    const operation = Operation.invokeContractFunction({ contract, function: fn, args, auth: [auth] });

    const sim = await this.simulate(await this.build(signer, [operation]));
    if (!rpc.Api.isSimulationError(sim)) throw new Error(`${label}: expected a refusal, but it would succeed`);

    const { readOnly, readWrite } = mergeFootprints(...footprints);
    const sorobanData = new SorobanDataBuilder()
      .setFootprint(readOnly, readWrite)
      .setResources(60_000_000, 150_000, 20_000)
      .setResourceFee(30_000_000)
      .build();
    const tx = await this.build(signer, [operation], { sorobanData, fee: "31000000" });
    const result = await this.submit(tx, [signer]);
    if (result.ok) throw new Error(`${label}: expected a refusal, but transaction ${result.hash} succeeded`);
    const diagnostics = `${describeEvents(result.raw.diagnosticEventsXdr)}`;
    return { ...result, diagnostics, simulated: sim.error };
  }
}
