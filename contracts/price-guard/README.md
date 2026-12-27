# PriceGuard

The `PriceGuard` contract protects Ballast lending, credit lines, repos, and exit desks against oracle manipulation, stale feeds, and extreme market moves (PRD §6.2, §6.4, §8).

The guard enforces median, band, staleness, and halt latch rules across at least two fresh, agreeing independent sources before any draw, exit, repo, or liquidation can proceed.

---

## Contract Events

To support real-time monitoring (PRD §11 alerts for `Degraded` and `Halted` states) and off-chain indexing (`services/indexer` populating `price_snapshot.ledger`), `PriceGuard` emits granular events in the same transaction as each state transition or configuration update.

### Events Catalog

| Event Name | Topics Tuple | Data Payload | Emitted By | Description |
|---|---|---|---|---|
| `configure_asset` | `(Symbol("configure_asset"), asset: Address)` | `(band_bps: u32, daily_move_band_bps: u32, window_seconds: u64, window_move_band_bps: u32, max_staleness_s: u64)` | `configure_asset` | Emitted when an asset's guard thresholds and staleness bounds are configured or updated. |
| `configure_issuer_key` | `(Symbol("configure_issuer_key"), asset: Address)` | `(asset_code: Bytes, issuer_pubkey: BytesN<32>)` | `configure_issuer_key` | Emitted when an asset's Ed25519 issuer public key is registered or rotated. |
| `configure_signature_requirement` | `(Symbol("configure_signature_requirement"), asset: Address)` | `required: bool` | `configure_signature_requirement` | Emitted whenever an asset's signature requirement is set directly (`execute_config` emits `config_executed` instead). |
| `nav_published` | `(Symbol("nav_published"), asset: Address)` | `(source: Symbol, value: i128, ts: u64)` | `publish_nav` | Emitted when an issuer-signed NAV reading is published. |
| `source_published` | `(Symbol("source_published"), asset: Address)` | `(source: Symbol, value: i128, ts: u64)` | `publish_source` | Emitted when a secondary oracle feed (e.g., RedStone, redemption price) is published. |
| `status_changed` | `(Symbol("status_changed"), asset: Address)` | `(from: PriceStatus, to: PriceStatus, value: i128)` | `evaluate` | Emitted whenever evaluation produces a `PriceStatus` differing from the previous status (`Ok`, `Degraded`, or `Halted`). |
| `halt_latched` | `(Symbol("halt_latched"), asset: Address)` | `(last_good: i128, pending: i128)` | `evaluate` | Emitted when a sudden price move exceeds `daily_move_band_bps`, latching a sticky halt. |
| `halt_cleared` | `(Symbol("halt_cleared"), asset: Address)` | `new_last_good: i128` | `confirm_halt_cleared` | Emitted when risk operators confirm a legitimate market move and clear the halt. |

---

## Topic Indexing & Off-Chain Ingestion

- **Asset Filtering**: All asset-scoped events place `asset: Address` as the second topic element `(topic[1])`, allowing indexers and RPC subscribers to filter events per asset without decoding data payloads.
- **Status State Machine**:
  - `PriceStatus::Ok`: Sufficient fresh sources agreeing within `band_bps` and within `daily_move_band_bps`.
  - `PriceStatus::Degraded`: Fewer than 2 fresh sources, or sources disagree beyond `band_bps`.
  - `PriceStatus::Halted`: Daily move exceeds `daily_move_band_bps`. Requires human risk confirmation via `confirm_halt_cleared`.
- **Halt Cycle**:
  1. `evaluate` identifies a jump $> \text{daily\_move\_band\_bps}$ against `LastGood`.
  2. Emits `halt_latched(asset)` with `(last_good, pending)`.
  3. Emits `status_changed(asset)` with `(from: Ok, to: Halted, value: last_good)`.
  4. Operator verifies off-chain and calls `confirm_halt_cleared(risk, asset)`.
  5. Emits `halt_cleared(asset)` with `new_last_good`.
  6. `confirm_halt_cleared` only clears the latch; the next publish re-evaluates and emits `status_changed(asset)` with `(from: Halted, to: Ok, ...)`.

## SEP-40 interface (#795)

PriceGuard answers the Oracle Consumer Interface, [SEP-40](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0040.md), **version 0.1.0** (Draft, last updated 2023-05-13; the version is `SEP40_VERSION` in the contract). Other protocols such as Blend and Templar can read a guarded price without knowing about Ballast's `GuardedPrice` type. Ballast's own contracts keep calling `guarded_price`, which carries the status.

The two types are the SEP's: `Asset` is `Stellar(Address)` or `Other(Symbol)`, and `PriceData` is `{ price: i128, timestamp: u64 }`.

| Function | Returns |
|---|---|
| `base()` | `Asset::Other("USD")`: every price is USD per unit. |
| `assets()` | Every configured asset as `Asset::Stellar`, in the order it was first configured. An asset configured before this list existed shows up once `configure_asset` is called for it again with the same values. |
| `decimals()` | `7`, so a price is `price / 10^7` (the same scale as `PRICE_SCALE`). |
| `resolution()` | `60` seconds, the publisher's default cycle. Like `decimals()`, it never changes once deployed. |
| `lastprice(asset)` | `Some(PriceData)` only when the guard's status is **`Ok`**. `None` for `Degraded` and for `Halted`, even though a last good value exists (read `guarded_price` for that), and `None` for an asset that is not configured or is an `Asset::Other`. It does not revert for any of them. |
| `price(asset, timestamp)` | The same reading when `timestamp` falls in the tick `lastprice` reports, `None` for any other tick. The guard keeps no price history. |
| `prices(asset, records)` | A list holding the one current reading when `records` is at least 1 (so shorter than `records` when it is more than 1), `None` when `records` is 0 or `lastprice` would be `None`. |

`PriceData.timestamp` is the ledger time the sources were evaluated at, trimmed to the start of its 60-second tick (`floor(now / 60) * 60`), as the SEP describes. It can be up to `resolution()` seconds behind the ledger. `Ok` already means every source it used was fresh, within the asset's `max_staleness_s`, so a consumer's own age check passes whenever a price comes back.

`lastprice` used to be an alias of `guarded_price` with the same `GuardedPrice` return and an `Address` argument. That is gone: its signature is now the SEP's. Nothing in this repository called it (`guarded_price` is the function the TypeScript client, the scripts and the other contracts use).
## What a publish accepts

`publish_nav` and `publish_source` refuse a reading, and store nothing, when:

- the price is not positive (`price-guard: price must be positive`);
- the price is above `MAX_PRICE`, 1,000,000,000.0000000 in the 7-decimal fixed point (10^16 stored)
  (`price-guard: price exceeds the maximum`, #783). The cap is the same for every asset. A larger
  value is almost always a units mistake, and the band and move checks multiply a difference by
  10,000, so an unbounded price could overflow them and make every later publish revert until the
  reading went stale;
- its timestamp is more than `MAX_FUTURE_SKEW_S` (60 seconds) ahead of the ledger.

If a check's arithmetic ever cannot be represented in `i128` (only possible for a value stored before
the cap existed), the result is the safe one: sources outside the band give `Degraded`, a move outside
the daily or window band gives `Halted`. It does not revert.

## Read-only getters

None of these require auth and none change guard state.

| Function | Returns | Notes |
|---|---|---|
| `asset_config(asset)` | `Option<AssetGuardConfig>` | Bands, window and staleness settings for the asset. |
| `issuer_pubkey(asset)` | `Option<BytesN<32>>` | Ed25519 key `publish_nav` verifies against. |
| `require_nav_signature(asset)` | `bool` | Per-asset signature requirement flag (#95). Defaults to `true` when never configured for asset. |
| `last_good(asset)` | `Option<i128>` | Last value that reached `Ok`; `None` if it never has. |
| `halt_info(asset)` | `Option<HaltInfo>` | `None` unless the asset is halted. While halted, `last_good` is the baseline being held and `pending` is the value `confirm_halt_cleared` would promote: the median that tripped the halt, or a later agreed median if the price has moved back towards `last_good`. |

Operators can read `halt_info` before calling `confirm_halt_cleared` to see both values.

---

## Storage Layout & Migration (#96)

All per-asset state is stored in Soroban persistent storage, one entry per key, rather than in the single contract instance entry:
- `DataKey::Config(Address)`
- `DataKey::Source(Address, Symbol)`
- `DataKey::SourceNames(Address)`
- `DataKey::NavRecord(Address)`
- `DataKey::LastGood(Address)`
- `DataKey::RollingReference(Address)`
- `DataKey::RollingReferenceUpdated(Address)`
- `DataKey::Halted(Address)`
- `DataKey::PendingHaltValue(Address)`
- `DataKey::IssuerPubKey(Address)`
- `DataKey::RequireNavSignature(Address)`
- `DataKey::LastStatus(Address)`
- `DataKey::SourceAllowed(Address, Symbol)` (the source allowlist, #84)
- `DataKey::SourceMaxStaleness(Address, Symbol)` (per-source staleness windows, #86)
- `DataKey::Assets` (every configured asset, in order, for SEP-40 `assets()`, #795)

Every per-asset entry's TTL is extended (`ttl::extend_persistent`) whenever it is read or written. Queued config changes (`DataKey::PendingConfig(id)`), role changes and upgrades are persistent too. The instance entry holds only the roles, a pending admin transfer and the timelock id counter, so its size does not depend on how many assets are configured (`instance_storage_is_independent_of_asset_count_with_20_assets`).

### Migration / Redeploy Note

Earlier builds kept these keys in instance storage, and this build never reads them there, so an existing deployment must be **redeployed**, not upgraded in place with `queue_upgrade`/`execute_upgrade`: after an in-place upgrade every asset reads as unconfigured, and reconfiguring it brings it back without its `LastGood` baseline, `Halted` latch or issuer key. On testnet/local, `scripts/redeploy-price-guard.sh` deploys the new contract, configures `RWA1`, registers the NAV key, requires signatures and repoints the consumers; any other asset needs `configure_asset`, `configure_issuer_key` and `configure_signature_requirement` on the new contract. See `contracts/README.md` for the full steps.

## Functions

Every function in the contract. "Signed by" is the role that must authorize the call.

| Function | Arguments and result | Signed by |
|---|---|---|
| `initialize` | `(admin, pauser, keeper, price_publisher, risk)` | once, at setup |
| `roles` | `() -> Roles` | none |
| `propose_admin` | `(new_admin)` | admin |
| `accept_admin` | `()` | the proposed admin |
| `pending_admin` | `() -> Option<Address>` | none |
| `queue_role_change` | `(role, new_address) -> u64` | admin |
| `execute_role_change` | `(id)` | none (after 48h) |
| `pending_role_change` | `(id) -> Option<PendingRoleChange>` | none |
| `queue_upgrade` | `(admin, new_wasm_hash) -> u64` | admin |
| `cancel_upgrade` | `(admin, id)` | admin |
| `execute_upgrade` | `(id)` | none (after 48h) |
| `pending_upgrade` | `(id) -> Option<PendingUpgrade>` | none |
| `configure_asset` | `(admin, asset, band_bps, daily_move_band_bps, window_seconds, window_move_band_bps, max_staleness_s)` | admin |
| `configure_issuer_key` | `(admin, asset, asset_code, issuer_pubkey)` | admin |
| `asset_code` | `(asset) -> Option<Bytes>` | none |
| `configure_signature_requirement` | `(admin, asset, required)` | admin |
| `configure_source` | `(admin, asset, name, enabled)` | admin |
| `is_source_allowed` | `(asset, name) -> bool` | none |
| `configure_source_staleness` | `(admin, asset, name, max_staleness_s)` | admin |
| `source_staleness` | `(asset, name) -> Option<u64>` | none |
| `remove_source` | `(admin, asset, name)` | admin |
| `queue_config` | `(admin, change) -> u64` | admin |
| `cancel_config` | `(admin, id)` | admin |
| `execute_config` | `(id)` | none (after 48h) |
| `pending_config` | `(id) -> Option<PendingConfigChange>` | none |
| `asset_config` | `(asset) -> Option<AssetGuardConfig>` | none |
| `require_nav_signature` | `(asset) -> bool` | none |
| `issuer_pubkey` | `(asset) -> Option<BytesN<32>>` | none |
| `halt_info` | `(asset) -> Option<HaltInfo>` | none |
| `last_good` | `(asset) -> Option<i128>` | none |
| `publish_nav` | `(publisher, asset, value, ts, sig)` | price publisher |
| `nav_record` | `(asset) -> Option<NavRecord>` | none |
| `publish_source` | `(publisher, asset, source, value, ts)` | price publisher |
| `guarded_price` | `(asset) -> GuardedPrice` | none |
| `base` | `() -> Asset` | none |
| `assets` | `() -> Vec<Asset>` | none |
| `decimals` | `() -> u32` | none |
| `resolution` | `() -> u32` | none |
| `lastprice` | `(asset) -> Option<PriceData>` | none |
| `price` | `(asset, timestamp) -> Option<PriceData>` | none |
| `prices` | `(asset, records) -> Option<Vec<PriceData>>` | none |
| `confirm_halt_cleared` | `(risk, asset)` | risk |

## Status decision flow

Only allowlisted sources that are not stale are counted.

1. If the asset is already halted, it stays `Halted` and reports the last good value until the risk role calls `confirm_halt_cleared`.
2. Else if there are fewer than two fresh sources, or they are not all within `band_bps` of each other, the status is `Degraded`.
3. Else take their median. If it moved more than `daily_move_band_bps` from the last good value, the asset latches `Halted`.
4. Else if it drifted more than `window_move_band_bps` from the rolling reference, the asset latches `Halted`.
5. Else the status is `Ok` and the median becomes the last good value. The rolling reference is renewed once it is `window_seconds` old.

`confirm_halt_cleared` promotes the pending value, if there is one, to both the last good value and the rolling reference, then removes the latch.

## Constants and limits

| Name | Value | Meaning |
|---|---|---|
| `MAX_FUTURE_SKEW_S` | `60` | A reading may be dated at most this many seconds ahead of ledger time |
| `MAX_PRICE` | `1_000_000_000 * PRICE_SCALE` | Largest accepted price (7-decimal fixed point) |
| `MAX_BAND_BPS` | `10_000` | `band_bps` and `daily_move_band_bps` must each be between 1 and this |
| `MIN_STALENESS_S`, `MAX_STALENESS_S` | `60`, `604_800` (7 days) | `max_staleness_s` must be in this range |
| Fresh sources | at most 8 | More than 8 fresh sources for one asset is refused |
| `require_nav_signature` | defaults to `true` | Per asset |
