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

## Read-only getters

None of these require auth and none change guard state.

| Function | Returns | Notes |
|---|---|---|
| `asset_config(asset)` | `Option<AssetGuardConfig>` | Bands, window and staleness settings for the asset. |
| `issuer_pubkey(asset)` | `Option<BytesN<32>>` | Ed25519 key `publish_nav` verifies against. |
| `require_nav_signature(asset)` | `bool` | Per-asset signature requirement flag (#95). Defaults to `true` when never configured for asset. |
| `last_good(asset)` | `Option<i128>` | Last value that reached `Ok`; `None` if it never has. |
| `halt_info(asset)` | `Option<HaltInfo>` | `None` unless the asset is halted. While halted, `last_good` is the baseline being held and `pending` is the value `confirm_halt_cleared` would promote. |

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

Every per-asset entry's TTL is extended (`ttl::extend_persistent`) whenever it is read or written. Queued config changes (`DataKey::PendingConfig(id)`), role changes and upgrades are persistent too. The instance entry holds only the roles, a pending admin transfer and the timelock id counter, so its size does not depend on how many assets are configured (`instance_storage_is_independent_of_asset_count_with_20_assets`).

## Functions

| Function | Signature | Description |
|---|---|---|
| `initialize` | `(env: Env, admin: Address, pauser: Address, keeper: Address, price_publisher: Address, risk: Address)` | Initialize the contract with admin roles |
| `roles` | `(env: Env) -> Roles` | Read current roles |
| `propose_admin` | `(env: Env, new_admin: Address)` | Queue a new admin |
| `accept_admin` | `(env: Env)` | Apply pending admin |
| `pending_admin` | `(env: Env) -> Option<Address>` | Read pending admin |
| `queue_role_change` | `(env: Env, role: access::RoleKind, new_address: Address) -> u64` | Queue a role change |
| `execute_role_change` | `(env: Env, id: u64)` | Apply queued role change |
| `pending_role_change` | `(env: Env, id: u64) -> Option<access::PendingRoleChange>` | Read pending role change |
| `queue_upgrade` | `(env: Env, admin: Address, new_wasm_hash: BytesN<32>) -> u64` | Queue a Wasm upgrade |
| `cancel_upgrade` | `(env: Env, admin: Address, id: u64)` | Cancel queued upgrade |
| `execute_upgrade` | `(env: Env, id: u64)` | Apply queued upgrade |
| `pending_upgrade` | `(env: Env, id: u64) -> Option<upgrade::PendingUpgrade>` | Read pending upgrade state |
| `configure_asset` | `(env: Env, admin: Address, asset: Address, price_guard: mock_price_guard::MockPriceGuardClient<'static>, &haircut_bps: u32, &thresholds: MarginThresholds)` | Configure per-asset guard thresholds and staleness bounds |
| `configure_issuer_key` | `(env: Env, admin: Address, asset: Address, &asset_code: Bytes)` | Register an Ed25519 issuer public key for an asset |
| `asset_code` | `(env: Env, asset: Address) -> Option<Bytes>` | Read the asset's on-chain code |
| `configure_signature_requirement` | `(env: Env, admin: Address, asset: Address, required: bool)` | Set per-asset NAV signature requirement |
| `configure_source` | `(env: Env, publisher: Address, asset: Address, name: Symbol, value: i128, ts: u64)` | Publish a price source (off-chain caller) |
| `is_source_allowed` | `(env: Env, asset: Address, name: Symbol) -> bool` | Check if a source name is on the allowlist |
| `configure_source_staleness` | `(env: Env, admin: Address, asset: Address, name: Symbol, max_staleness_s: u64)` | Set per-source max staleness override |
| `source_staleness` | `(env: Env, asset: Address, name: Symbol) -> Option<u64>` | Read per-source max staleness |
| `remove_source` | `(env: Env, admin: Address, asset: Address, name: Symbol)` | Remove a source from the allowlist |
| `queue_config` | `(env: Env, admin: Address, change: ConfigChange) -> u64` | Queue a config change |
| `cancel_config` | `(env: Env, admin: Address, id: u64)` | Cancel queued config change |
| `execute_config` | `(env: Env, id: u64)` | Apply queued config change |
| `pending_config` | `(env: Env, id: u64) -> Option<PendingConfigChange>` | Read pending config change |
| `asset_config` | `(env: Env, asset: Address) -> Option<AssetGuardConfig>` | Read per-asset guard config |
| `require_nav_signature` | `(env: Env, asset: Address) -> bool` | Check if NAV signatures are required for an asset (defaults to `true`) |
| `issuer_pubkey` | `(env: Env, asset: Address) -> Option<BytesN<32>>` | Read the Ed25519 issuer key for an asset |
| `halt_info` | `(env: Env, asset: Address) -> Option<HaltInfo>` | Read halt state: `(last_good: Option<i128>, pending: Option<i128>)` |
| `last_good` | `(env: Env, asset: Address) -> Option<i128>` | Read last value that reached `Ok` |
| `publish_nav` | `(env: Env, publisher: Address, asset: Address, value: i128, ts: u64, sig: BytesN<64>)` | Publish a signed NAV reading |
| `publish_source` | `(env: Env, publisher: Address, asset: Address, name: Symbol, value: i128, ts: u64)` | Publish a price source reading |
| `guarded_price` | `(env: Env, asset: Address) -> GuardedPrice` | Evaluate price status and return guarded price |
| `lastprice` | `(env: Env, asset: Address) -> GuardedPrice` | Read-only last price view |

## Status Decision Flow

1. `evaluate` reads fresh sources (≥2 required) and checks band/bps agreement.
2. **If** enough sources agree within `band_bps` **and** within `daily_move_band_bps` → `PriceStatus::Ok`.
3. **Else if** fewer than 2 fresh sources, or sources disagree beyond `band_bps` → `PriceStatus::Degraded`.
4. **Else if** daily move exceeds `daily_move_band_bps` → emit `halt_latched`, `status_changed(Halted)`.
5. Operator off-chain verifies and calls `confirm_halt_cleared(risk, asset)`.
6. `confirm_halt_cleared` clears the halt latch; next publish re-evaluates and emits `status_changed(Ok)` or `status_changed(Halted→Ok)`.

## Constants

| Constant | Value | Description |
|---|---|---|
| `MAX_FUTURE_SKEW_S` | `60` | Maximum ledger timestamp skew (seconds); readings at `now + 60s` are fresh, at `now + 61s` are refused |
| Default `require_nav_signature` | `true` | Per-asset flag; `true` when never configured; production should leave at default once real issuer keys are set |
| 8 sources | — | Total sources = NAV reading + 7 secondary feeds (`feed_1`..`feed_7`); `publish_nav` + 7× `publish_source` → total 8 |

## Storage Keys (per-asset, persistent)

| Key | Storage Type | Purpose |
|---|---|---|
| `DataKey::Config(Address)` | persistent | Per-asset guard config (`band_bps`, `daily_move_band_bps`, windows, staleness) |
| `DataKey::Source(Address, Symbol)` | persistent | Source record: `(name, value, ts, observed_at)` |
| `DataKey::SourceNames(Address)` | persistent | Allowlist of source name symbols |
| `DataKey::NavRecord(Address)` | persistent | Latest NAV reading: `(value, ts, sig)` |
| `DataKey::LastGood(Address)` | persistent | Last value that reached `Ok` |
| `DataKey::RollingReference(Address)` | persistent | Rolling reference for stale detection |
| `DataKey::RollingReferenceUpdated(Address)` | persistent | Timestamp of last reference update |
| `DataKey::Halted(Address)` | persistent | Boolean: is the asset currently halted? |
| `DataKey::PendingHaltValue(Address)` | persistent | Value `confirm_halt_cleared` would promote |
| `DataKey::IssuerPubKey(Address)` | persistent | Ed25519 issuer public key (set via `configure_issuer_key`) |
| `DataKey::RequireNavSignature(Address)` | persistent | Per-asset flag: `true` when never configured |
| `DataKey::LastStatus(Address)` | persistent | Last emitted `PriceStatus` |
| `DataKey::SourceAllowed(Address, Symbol)` | persistent | Source allowlist entries (issue #84) |
| `DataKey::SourceMaxStaleness(Address, Symbol)` | persistent | Per-source max staleness windows (issue #86) |

### Migration / Redeploy Note

Earlier builds kept these keys in instance storage, and this build never reads them there, so an existing deployment must be **redeployed**, not upgraded in place with `queue_upgrade`/`execute_upgrade`: after an in-place upgrade every asset reads as unconfigured, and reconfiguring it brings it back without its `LastGood` baseline, `Halted` latch or issuer key. On testnet/local, `scripts/redeploy-price-guard.sh` deploys the new contract, configures `RWA1`, registers the NAV key, requires signatures and repoints the consumers; any other asset needs `configure_asset`, `configure_issuer_key` and `configure_signature_requirement` on the new contract. See `contracts/README.md` for the full steps.
