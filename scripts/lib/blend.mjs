// A private copy of Blend, the lending protocol, on testnet: Blend's own contract code, unmodified,
// found on testnet by the hashes it runs under on mainnet. Blend's shared testnet deployment cannot
// be used, because opening a pool there takes a deposit of tokens only Blend can issue.
import { randomBytes } from "node:crypto";
import { retry, sdk } from "./replay-chain.mjs";

const { Address, Contract, Operation, nativeToScVal, rpc, xdr } = sdk;
const ONE = 10_000_000n;

/** sha256 of Blend's contract code on mainnet, from contracts in use there. */
export const BLEND_WASM = {
  comet: "8abc28913035c07411ed5d134e6bfeab4723d97ddd4d1a22a0605d35c94d1a36",
  emitter: "438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89",
  backstop: "c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2",
  poolFactory: "31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9",
  pool: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
};
/** The mainnet pool that was drained in February 2026. */
export const YIELDBLOX_POOL = "CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS";
export const MAINNET_RPC_URL = process.env.MAINNET_RPC_URL ?? "https://mainnet.sorobanrpc.com";

export const SUPPLY = 0;
export const SUPPLY_COLLATERAL = 2;
export const BORROW = 4;

const i128 = (v) => nativeToScVal(v, { type: "i128" });
const u32 = (v) => nativeToScVal(v, { type: "u32" });
const addr = (v) => new Address(typeof v === "string" ? v : v.publicKey()).toScVal();
const vec = (items) => xdr.ScVal.scvVec(items);
const bytes = (v) => xdr.ScVal.scvBytes(v);
const struct = (fields) =>
  xdr.ScVal.scvMap(
    Object.entries(fields)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, val]) => new xdr.ScMapEntry({ key: nativeToScVal(key, { type: "symbol" }), val })),
  );

/** SEP-40's `Asset::Stellar(token)`. */
export const oracleAsset = (token) => vec([nativeToScVal("Stellar", { type: "symbol" }), addr(token)]);

/** Arguments of a pool's `submit` for one request made by, paid by and paid to `who`. */
export const submitArgs = (who, type, token, amount) => [
  addr(who), addr(who), addr(who),
  vec([struct({ address: addr(token), amount: i128(amount), request_type: u32(type) })]),
];

/** The hash of the code a contract runs. */
export async function codeHash(server, contract) {
  const found = await retry("contract code", () => server.getLedgerEntries(new Contract(contract).getFootprint()), { attempts: 5 });
  // ContractExecutable::Wasm is the tag 0 right before the hash, inside the instance value (tag 19).
  const match = found.entries[0]?.val.toXDR("hex").match(/0000001300000000([0-9a-f]{64})/);
  if (!match) throw new Error(`${contract} has no contract code on this network`);
  return match[1];
}

export const mainnet = () => new rpc.Server(MAINNET_RPC_URL);

/** The protocol itself: BLND/USDC liquidity, backstop and pool factory. */
export async function deployBlend(chain, { funder, helper, blnd, usdc }) {
  const create = (signer, name, constructorArgs = [], salt = randomBytes(32)) =>
    Operation.createCustomContract({
      address: new Address(signer.publicKey()),
      wasmHash: Buffer.from(BLEND_WASM[name], "hex"),
      salt,
      constructorArgs,
    });
  const deploy = async (signer, name, args, salt) =>
    (await chain.run(`deploy Blend ${name}`, signer, create(signer, name, args, salt))).value;
  const factoryArgs = (backstop) => [
    struct({ backstop: addr(backstop), blnd_id: addr(blnd), pool_hash: bytes(Buffer.from(BLEND_WASM.pool, "hex")) }),
  ];

  // The backstop and the factory each need the other's address. A contract's address depends only on
  // who deploys it and the salt, so a dry run of the factory's deployment gives it in advance.
  const salt = randomBytes(32);
  const [comet, emitter, expected] = await Promise.all([
    deploy(funder, "comet"),
    deploy(helper, "emitter"),
    chain.simulate(await chain.build(helper, [create(helper, "poolFactory", factoryArgs(helper), salt)])),
  ]);
  const factory = sdk.scValToNative(expected.result.retval);
  const [backstop] = await Promise.all([
    deploy(helper, "backstop", [addr(comet), addr(emitter), addr(blnd), addr(usdc), addr(factory), vec([])]),
    chain.invoke(funder, comet, "init", [
      addr(funder),
      vec([addr(blnd), addr(usdc)]),
      vec([i128(8_000_000n), i128(2_000_000n)]),
      vec([i128(1_000n * ONE), i128(25n * ONE)]),
      i128(30_000n),
    ]),
  ]);
  const deployed = await deploy(helper, "poolFactory", factoryArgs(backstop), salt);
  if (deployed !== factory) throw new Error(`Blend factory landed at ${deployed}, not ${factory}`);
  await Promise.all([
    chain.invoke(helper, emitter, "initialize", [addr(blnd), addr(backstop), addr(comet)]),
    chain.invoke(funder, comet, "join_pool", [
      i128(50_000n * ONE), vec([i128(510_000n * ONE), i128(13_000n * ONE)]), addr(funder),
    ]),
  ]);
  return { comet, emitter, backstop, factory };
}

/** One pool that lends USDC against the fund share, reading its prices from `oracle`. */
export async function openPool(chain, blend, { admin, funder, name, oracle, share, usdc }) {
  const { value: pool } = await chain.invoke(admin, blend.factory, "deploy", [
    addr(admin), nativeToScVal(name), bytes(randomBytes(32)), addr(oracle), u32(1_000_000), u32(4), i128(0n),
  ]);
  const reserve = (index, collateral, liability) =>
    struct({
      index: u32(index), decimals: u32(7), c_factor: u32(collateral), l_factor: u32(liability),
      util: u32(8_000_000), max_util: u32(10_000_000),
      r_base: u32(100_000), r_one: u32(400_000), r_two: u32(2_000_000), r_three: u32(7_500_000), reactivity: u32(200),
      supply_cap: i128(1_000_000_000n * ONE), enabled: nativeToScVal(true),
    });
  for (const [token, config] of [[share, reserve(0, 9_000_000, 0)], [usdc, reserve(1, 0, 9_500_000)]]) {
    await chain.invoke(admin, pool, "queue_set_reserve", [addr(token), config]);
    await chain.invoke(admin, pool, "set_reserve", [addr(token)]);
  }
  await chain.invoke(funder, blend.backstop, "deposit", [addr(funder), addr(pool), i128(25_000n * ONE)]);
  await chain.invoke(admin, pool, "set_status", [u32(0)]);
  return pool;
}
