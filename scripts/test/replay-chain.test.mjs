// Offline tests for scripts/lib/replay-chain.mjs: `pnpm test:replay`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { mergeFootprints, refusalKind, retry } from "../lib/replay-chain.mjs";

const key = (name) => ({ name, toXDR: () => name });
const data = (readOnly, readWrite) => ({
  getReadOnly: () => readOnly.map(key),
  getReadWrite: () => readWrite.map(key),
});
const names = (keys) => keys.map((k) => k.name).sort();

test("a key any call writes ends up read-write, once", () => {
  const merged = mergeFootprints(data(["a", "b"], ["c"]), data(["c", "d"], ["a"]));
  assert.deepEqual(names(merged.readWrite), ["a", "c"]);
  assert.deepEqual(names(merged.readOnly), ["b", "d"]);
});

test("a wasm trap counts as the contract refusing", () => {
  assert.equal(refusalKind("host_fn_failed Error(WasmVm, InvalidAction)"), "contract");
  assert.equal(refusalKind("VM call trapped: UnreachableCodeReached"), "contract");
});

test("a replay that broke is never reported as a refusal", () => {
  const trap = "Error(WasmVm, InvalidAction)";
  assert.equal(refusalKind(`trying to access key outside of the footprint\n${trap}`), "resources");
  assert.equal(refusalKind(`Error(Budget, ExceededLimit)\n${trap}`), "resources");
  assert.equal(refusalKind(`Error(Auth, InvalidAction)\n${trap}`), "auth");
  assert.equal(refusalKind(""), "unknown");
});

test("retry gives up after the last attempt and names the call", async () => {
  let calls = 0;
  await assert.rejects(
    retry("lookup", async () => {
      calls++;
      throw new Error("offline");
    }, { attempts: 2 }),
    /lookup: offline/,
  );
  assert.equal(calls, 2);
});

test("retry asks again when a request gets no answer", async () => {
  let calls = 0;
  const answer = await retry("lookup", () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve("ok")), {
    timeoutMs: 30,
  });
  assert.equal(answer, "ok");
  assert.equal(calls, 2);
});

test("the script and the contract test use the same amounts", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const script = read("../attack-replay.mjs");
  const rust = read("../../contracts/integration-tests/tests/attack_replay.rs");
  const pairs = [
    [/const HONEST_PRICE = ([\d_]+)n/, /const HONEST_PRICE: i128 = ([\d_]+)/],
    [/const POOL = ([\d_]+)n/, /const POOL_USDC: i128 = ([\d_]+)/],
    [/const ATTACK_SHARES = ([\d_]+)n/, /const ATTACK_SHARES: i128 = ([\d_]+)/],
    [/const CREEP = ([\d_]+)n/, /const CREEP_USDC: i128 = ([\d_]+)/],
    [/const PUMP = ([\d_]+)n/, /const PUMP_USDC: i128 = ([\d_]+)/],
  ];
  for (const [inScript, inRust] of pairs) {
    assert.equal(script.match(inScript)?.[1], rust.match(inRust)?.[1], String(inScript));
  }
});
