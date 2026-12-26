# Contract events reference

This is the reference for every event that `CreditLine`, `PledgeVault`, `RepoDvp` and `ExitDesk`
publish, with the exact topics, payload order and types. It also lists the events that open feature
issues propose, marked **planned**.

## Payload order is a compatibility contract

Off-chain services do not decode these events against a schema. `services/indexer` stores each
event in `chain_event` like this:

- `topic`: the first topic, decoded to a string (the event name)
- `data.topics`: the remaining topics, decoded with `scValToNative`
- `data.value`: the payload, decoded with `scValToNative`. A tuple payload becomes a plain JSON
  array, and `i128`/`u64` values become decimal strings.

Consumers then read fields **by name match on `topic` and by position in `data.value`**. For
example, `services/ledger/src/reconcile.ts` takes the asset from `data.value[0]` and the units from
`data.value[1]` for `pledged`, `released` and `liquidated`.

So the following are breaking changes, even though the contract still compiles and its own tests
still pass:

- renaming a topic symbol
- reordering, removing or inserting a field in a payload tuple
- changing a field's type (for example `i128` to `u64`, or a tuple to a struct)
- changing what a field means (for example from "units moved" to "units after")

Appending a new field at the **end** of a tuple is safe for the consumers listed here, because they
read by index and ignore extra fields. Any other change needs the consumer updated in the same PR,
a row in this file, and a note in [`../CHANGELOG.md`](../CHANGELOG.md).

### The `#[contractevent]` migration

Every contract here publishes with `env.events().publish`, which soroban-sdk deprecates in favour
of `#[contractevent]`. Each crate silences the warning with `#![allow(deprecated)]`, and the
`lib.rs` headers explain why:

> Moving over changes how events are encoded on-chain, so it has to be done together with the
> off-chain readers (services/indexer, services/ledger) and a redeploy.

By default `#[contractevent]` puts the payload in a map keyed by field name instead of a
positional tuple (`data_format = "vec"` keeps a vector), so a consumer that reads `data.value[1]` breaks even when the field order stays the same. The
migration (issue #821 for `PledgeVault`) therefore has to ship together with the indexer and
consumer changes and a redeploy, and this file has to be updated in the same PR.

## Conventions

- Shape: `((Symbol(name), key), payload)`. The key is the line id (`u64`) for per-line events.
  Contract-wide config events use a different key, noted per row.
- Each event is published after the state write, so "after" values (`funded_after`,
  `claimable_after`) already include the change.
- A call that panics publishes nothing. Read-only calls publish nothing.
- Enums (`MarginState`, `LiquidationRoute`) are `#[contracttype]` unit variants. `scValToNative`
  decodes them as a one-element array holding the variant name, for example `["Liquidation"]`.

## CreditLine (`contracts/credit-line`)

| Topic | Topic arguments | Payload (in order) | Emitted by | Consumers |
|---|---|---|---|---|
| `asset_configured` | `asset: Address` | `(price_guard: Address, usdc: Address, haircut_bps: u32, thresholds: MarginThresholds)` | `configure_asset` (admin) | indexer (stored only) |
| `vault_set` | none (topic is the 1-tuple `(Symbol,)`) | `vault: Address` (bare value, not a tuple) | `set_vault` (admin) | indexer (stored only) |
| `collateral_synced` | `line: u64` | `(asset: Address, units: i128, source: Symbol)` | `sync_from_vault` (`source = "vault"`), `sync_collateral` (`source = "keeper"` or `"admin"`) | indexer (stored only) |
| `line_funded` | `line: u64` | `(lender: Address, amount: i128, funded_total: i128)` | `fund` (lender) | indexer (stored only) |
| `line_opened` | `line: u64` | `(lender: Address, borrower: Address, asset: Address, limit: i128, rate_bps: u32, cure_s: u64)` | `open` (lender) | indexer (stored only) |
| `drawn` | `line: u64` | `(amount: i128, to: Address, drawn_total: i128, ltv_bps: u32)` | `draw` (borrower) | indexer (stored only) |
| `repaid` | `line: u64` | `(payer: Address, interest_paid: i128, principal_paid: i128, drawn_after: i128)` | `repay` (any payer) | indexer (stored only) |
| `margin_state_changed` | `line: u64` | `(from: MarginState, to: MarginState, ltv_bps: u32, price: i128)` | `poke`, only when the state changes | indexer (stored only) |
| `liquidation_started` | `line: u64` | `(route: LiquidationRoute, seized_units: i128, price: i128, debt: i128)` | `liquidate` (keeper) | indexer (stored only) |
| `line_closed` | `line: u64` | `(debt: i128, recovered: i128, surplus: i128, shortfall: i128)` | `close_liquidated` (lender), or `close_expired` (borrower or keeper, after 7 days) | indexer (stored only) |
| `surplus_claimed` | `line: u64` | `(borrower: Address, lender: Address, amount: i128)` | `claim_surplus` (borrower) | indexer (stored only) |
| `line_closed_repaid` | `line: u64` | `caller: Address` (bare value) | `close` (lender or borrower) on a fully repaid `Open` line | indexer (stored only) |
| `undrawn_withdrawn` | `line: u64` | `(lender: Address, amount: i128, funded_after: i128)` | `withdraw_undrawn` (lender) | indexer (stored only) |
| `interest_withdrawn` | `line: u64` | `(lender: Address, amount: i128, claimable_after: i128)` | `withdraw_interest` (lender) | indexer (stored only) |

Field notes:

- `MarginThresholds` is the struct `{ warning_bps: u32, margin_call_bps: u32, liquidation_bps: u32 }`
  from `ballast-common`. It decodes as an object keyed by field name, not by position.
- `margin_state_changed.price` and `liquidation_started.price` are the guarded price that
  `read_ltv` used for that call.
- `liquidation_started.debt` is `LtvView.debt` at the moment of seizure. The lender's debt
  recorded in `LiquidationRecord` (and later reported as `line_closed.debt`) leaves out unpaid
  platform fees, so the two values can differ.
- `line_closed`: `recovered = seized_units * price` with no haircut. Then either `surplus > 0` or
  `shortfall > 0`, or both are zero.


## PledgeVault (`contracts/pledge-vault`)

| Topic | Topic arguments | Payload (in order) | Emitted by | Consumers |
|---|---|---|---|---|
| `pledged` | `line: u64` | `(asset: Address, units: i128)` | `pledge` (borrower) | indexer; **ledger reconciler** (`+units`) |
| `lien_recorded` | `line: u64` | `(asset: Address, units: i128, lien_ref: Bytes)` | `record_lien` (gateway) | indexer (stored only) |
| `lien_rejected` | `line: u64` | `(asset: Address, units: i128, reason: Bytes)` | `reject_lien` (gateway) | indexer (stored only) |
| `pending_cancelled` | `line: u64` | `(asset: Address, units: i128)` | `cancel_pending` (borrower) | indexer (stored only) |
| `asset_configured` | `asset: Address` | `(credit_line: Address, custody_mode: CustodyMode)` | `configure_asset` (admin) | indexer (stored only) |
| `gateway_set` | none (topic is the 1-tuple `(Symbol,)`) | `gateway: Address` (bare value, not a tuple) | `set_gateway` (admin) | indexer (stored only) |
| `released` | `line: u64` | `(asset: Address, units: i128)` | `release` (borrower) | indexer; **ledger reconciler** (`-units`) |
| `liquidated` | `line: u64` | `(asset: Address, units: i128, to: Address)` | `liquidate` (keeper) | indexer; **ledger reconciler** (`-units`); off-chain custodian/issuer delivery in lien modes (see the crate README) |

Field notes:

- `units` is the amount moved by this call, not the position total.
- In `IssuerLien` and `CustodianLien` modes, `pledge` adds to `pending_lien_units` rather than
  `units`, but `pledged` is still published with the requested amount. The confirmation shows up
  later as one or more `lien_recorded` events. The reconciler currently counts `pledged` units
  straight away in every mode.
- `lien_rejected` (gateway) and `pending_cancelled` (borrower) take back pending units that a
  `pledged` event already announced. The reconciler does not subtract them yet, so a rejected or
  cancelled lien shows up as a reconciliation break until it does.
- `lien_ref` is the gateway's opaque reference. `position.lien_ref` keeps only the latest one
  (issue #824), so earlier tranche references can only be recovered from these events.
- `pledge` and `record_lien` also call `CreditLine::sync_from_vault`. As a result, the same
  transaction also contains a `collateral_synced` event from `CreditLine` with `source = "vault"`.

The ledger reconciler (`services/ledger/src/reconcile.ts`) filters `chain_event` on these three
topic names, matches `data.value[0]` against `asset.contract_c`, and parses `data.value[1]` as the
unit delta. If `asset` or `units` moves to another index, every active pledge will show up as a
reconciliation break, and nothing fails at compile time.

## RepoDvp (`contracts/repo-dvp`)

Per-trade events are keyed by the trade id (`id: u64`). Short names use `symbol_short!`, and the
longer pause names use `Symbol::new`. Both decode to the same plain string in `chain_event.topic`.

| Topic | Topic arguments | Payload (in order) | Emitted by | When |
|---|---|---|---|---|
| `propose` | `id: u64` | `(cash_lender: Address, cash_borrower: Address, asset: Address, units: i128, cash_amount: i128, maturity_at: u64)` | `propose` (cash lender) | A new trade is `Proposed` and the lender's leg-1 allowance is granted |
| `cancel` | `id: u64` | `caller: Address` | `cancel_proposal` (cash lender or cash borrower) | A `Proposed` trade moves to `Cancelled` |
| `settle` | `id: u64` | `units: i128` (bare value) | `accept_and_settle` (cash borrower) | Leg 1 settled: `units` of RWA pledged, USDC paid out |
| `unwind` | `id: u64` | `total_due: i128` (bare value) | `unwind` (either party, or keeper) | Leg 2 at or after maturity: borrower repaid principal plus interest, RWA returned |
| `mcall` | `id: u64` | `(margin_call_amount: i128, exposure: i128, ltv_bps: u32, price: i128, cure_deadline: u64)` | `call_margin` (keeper) | Position at `MarginCall` or worse. Emitted on every such call, including repeats that only update the amount; the cure deadline does not move |
| `cured` | `id: u64` | `(exposure: i128, ltv_bps: u32, price: i128)` | `call_margin` (keeper) | A call was open and the position is back under the margin-call threshold (the price recovered) |
| `topup` | `id: u64` | `(extra_units: i128, cured: bool)` | `top_up` (cash borrower; not pause-gated) | Borrower added collateral. `cured` is true when this cleared an open call |
| `release` | `id: u64` | `units: i128` (bare value) | `release_excess` (cash borrower; refused while `Repos` is paused) | Borrower took back `units` of excess collateral; the post-release LTV is under `warning_bps` |
| `default` | `id: u64` | `(lender_units: i128, borrower_units: i128)` | `default_close` (keeper) | Cure deadline passed without a cure: lender takes `lender_units`, the rest goes back to the borrower |
| `mat_def` | `id: u64` | `(lender_units: i128, borrower_units: i128)` | `default_at_maturity` (cash lender or keeper) | Leg 2 not repaid by `maturity_at + maturity_grace`; same split as `default` |
| `yield` | `id: u64` | `(cash_borrower: Address, units: i128)` | `claim_yield` (anyone; not pause-gated) | Yield earned on the trade's pledged units paid to its borrower, in units of the pledged asset. Can follow `unwind`, `default` or `mat_def` |
| `usdc` | none (topic is the 1-tuple `(Symbol,)`) | `(old_usdc: Option<Address>, new_usdc: Address)` | `set_usdc` (admin) | Cash-leg token set or changed; `old_usdc` is `None` on the first call |
| `curegrace` | none | `(old_seconds: u64, new_seconds: u64)` | `set_cure_grace` (admin) | Cure window for margin calls opened from now on |
| `matgrace` | none | `(old_seconds: u64, new_seconds: u64)` | `set_maturity_grace` (admin) | Grace past maturity before `default_at_maturity` |
| `cfgasset` | `asset: Address` | `(price_guard: Address, haircut_bps: u32, thresholds: MarginThresholds, max_cash_per_trade: i128, max_term_seconds: u64)` | `configure_asset` (admin) | Asset risk config set; the payload is the full new config |
| `cfg_q` | `id: u64` (timelock id) | `(asset: Address, config: RepoAssetConfig, executes_at: u64)` | `queue_asset_config` (admin) | Config change queued behind the 48h timelock |
| `cfg_exec` | `id: u64` | `asset: Address` (bare value) | `execute_asset_config` (anyone) | Queued config applied; a `cfgasset` with the new config precedes it in the same call |
| `cfg_canc` | `id: u64` | `asset: Address` (bare value) | `cancel_asset_config` (admin) | Queued config dropped |
| `disable` | `asset: Address` | `()` | `disable_asset` (admin) | `propose` and `accept_and_settle` for `asset` refused; open trades can still unwind, top up and default |
| `enable` | `asset: Address` | `()` | `enable_asset` (admin) | `asset` re-enabled |
| `paused` | `scope: PauseScope` | `true: bool` | `pause` (pauser) | Scope paused |
| `unpause_queued` | `id: u64` (timelock id) | `(scope: PauseScope, executes_at: u64)` | `queue_unpause` (admin) | Unpause queued behind the 48h timelock |
| `unpause_cancelled` | `id: u64` | `scope: PauseScope` | `cancel_unpause` (admin) | Queued unpause dropped |
| `unpause_executed` | `id: u64` | `scope: PauseScope` | `execute_unpause` (anyone) | Scope unpaused |

Field notes:

- `default` and `mat_def`: `lender_units = min(ceil(owed / price), units)` at the guarded price
  with no haircut, and `borrower_units = units - lender_units`. When `borrower_units = 0`, the
  lender may still bear a shortfall; the event does not report it.
- `mcall` and `cured`: `exposure` is principal plus interest accrued to `min(now, maturity_at)`,
  `price` is the guarded price used (before the haircut), and `ltv_bps` is `exposure` over the
  post-haircut collateral value. `cure_deadline` is a ledger timestamp in seconds.
- `cfgasset` shares no name with CreditLine's `asset_configured`; filter on `chain_event.contract`
  as well as `topic`.
- `cfg_q`, `cfg_exec` and `cfg_canc` also exist on ExitDesk with a different payload shape (ExitDesk's
  `cfg_exec` carries `(asset, config)`); filter on the contract before decoding. `tighten_asset_config`
  (risk) publishes `cfgasset` too.

## ExitDesk (`contracts/exit-desk`)

All topics use `symbol_short!`.

| Topic | Topic arguments | Payload (in order) | Emitted by | When |
|---|---|---|---|---|
| `exit` | `holder: Address, asset: Address` | `(units: i128, usdc_out: i128, price: i128, to: Address)` | `exit`, `exit_before` (holder) | Atomic swap done: `units` of `asset` in, `usdc_out` USDC paid to `to` |
| `fund` | `admin_or_keeper: Address` | `amount: i128` (bare value) | `fund` (admin or keeper) | USDC float topped up |
| `withdraw` | `token: Address` | `amount: i128` (bare value) | `withdraw` (admin) | USDC float or RWA inventory taken out. For an RWA, also reduces `Inventory(token)` |
| `set_usdc` | `admin: Address` | `usdc: Address` | `set_usdc` (admin) | Payout token set |
| `disable` | `asset: Address` | `()` | `disable_asset` (admin) | Quotes and exits for `asset` refused |
| `enable` | `asset: Address` | `()` | `enable_asset` (admin) | `asset` re-enabled |
| `paused` | `pauser: Address` | `scope: PauseScope` | `pause` (pauser) | Scope paused |
| `unp_q` | `id: u64` (timelock id) | `(scope: PauseScope, executes_at: u64)` | `queue_unpause` (admin) | Unpause queued behind the 48h timelock |
| `unp_exec` | `id: u64` | `scope: PauseScope` | `execute_unpause` (anyone) | Scope unpaused |
| `unp_canc` | `id: u64` | `scope: PauseScope` | `cancel_unpause` (admin) | Queued unpause dropped |
| `cfg_q` | `id: u64` (timelock id) | `(asset: Address, config: AssetConfig, executes_at: u64)` | `queue_configure_asset` (admin) | A loosening (or any) config change queued behind the 48h timelock |
| `cfg_exec` | `id: u64` | `(asset: Address, config: AssetConfig)` | `execute_configure_asset` (anyone) | Queued config applied; it fully replaces the asset's config |
| `cfg_canc` | `id: u64` | `asset: Address` (bare value) | `cancel_configure_asset` (admin) | Queued config dropped |

Field notes:

- `exit` publishes `(units, usdc_out, price, to)` so reconciliation and payout consumers can read
  all fill fields directly from the event (updated from a bare `usdc_out` in #831).
- `configure_asset` itself publishes nothing (issue #835). The timelocked path from #214
  (`queue_configure_asset` / `execute_configure_asset` / `cancel_configure_asset`) publishes
  `cfg_q`, `cfg_exec` and `cfg_canc`; `AssetConfig` is ExitDesk's own struct
  `{ price_guard, spread_bps, per_holder_daily_cap, desk_daily_cap, desk_inventory_cap }`.

### Same topic name, different shape

The indexer keys on the first topic only. Both `disable`/`enable` and `paused` exist in RepoDvp
and ExitDesk, and `asset_configured` exists in both CreditLine and PledgeVault with different payloads. The
two `paused` events have **different shapes**:

| Contract | Topic arguments | Payload |
|---|---|---|
| RepoDvp | `scope: PauseScope` | `true: bool` |
| ExitDesk | `pauser: Address` | `scope: PauseScope` |

A consumer must filter on `chain_event.contract` as well as `topic` before it reads the payload.

## Other consumers

- `services/indexer` (`poller.ts`, `backfill.ts`) stores every event from the configured contracts
  without filtering on topic. It is the source of every `chain_event` row.
- `services/margin-monitor` and `services/keeper` do not read `chain_event` today. They recompute
  margin state from contract reads and Postgres.
- `services/ledger` reconciles only the `PledgeVault` topics. RepoDvp and ExitDesk events are
  stored but not read by any service yet (the reconciler's module doc lists repo trades and exit
  fills as deferred).
- `services/api` webhooks (`webhooks/outbox.ts`) come from Postgres rows (`margin_event`,
  `price_snapshot`, `liquidation`, `tx_intent` and similar), not from on-chain events.

If you add a consumer that reads a payload by index, add it to the Consumers column above.

## Planned events

These come from open feature issues. They are **not emitted yet**. The shapes below are the ones
the issues propose and may change during review. When one lands, move it into the table for its
contract.

| Contract | Topic | Topic arguments | Proposed payload | Emitter | Issue |
|---|---|---|---|---|---|
| CreditLine | not named yet | `line: u64` | not specified | `reduce_limit` (new) | #813 |
| ExitDesk | `cfgasset` | `asset: Address` | `(price_guard: Address, spread_bps: u32, per_holder_daily_cap: i128, desk_daily_cap: i128, desk_inventory_cap: i128)` | `configure_asset` | #835 |
| ExitDesk | `exit` (**breaking**: bare value becomes a tuple) | `holder: Address, asset: Address` | `(units: i128, usdc_out: i128, price: i128, to: Address)` | `exit`, `exit_before` | #831 |

The **breaking** rows change an existing payload, so they need the coordinated consumer change
described above.

Also tracked: #821 moves `PledgeVault` events to `#[contractevent]` with a documented schema.
