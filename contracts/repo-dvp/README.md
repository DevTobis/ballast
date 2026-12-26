# RepoDvP

The `RepoDvP` contract provides bilateral repos of Real World Asset (RWA) tokens against USDC on Stellar via Soroban with atomic Delivery-versus-Payment (DvP) on leg 1 and scheduled unwind on leg 2 (PRD §5 Phase 3, §8).

## Architecture & Settlement Lifecycle

1. **Proposal**: A cash lender calls `propose` with terms (units, cash amount, interest rate in bps, maturity, agreement hash). The lender pre-authorizes the leg-1 cash transfer via an allowance.
2. **Settlement (Leg 1)**: The cash borrower calls `accept_and_settle`. RWA collateral is escrowed into the contract, USDC is transferred directly from lender to borrower, and leg 2 repayment allowance is pre-authorized.
3. **Margin Monitoring & Top-up**: While settled, positions can be monitored against price fluctuations via `call_margin`. If undercollateralized, a margin call opens with a cure grace deadline. Borrowers can cure by topping up collateral via `top_up` or via price recovery.
4. **Unwind (Leg 2)**: At or past maturity, `unwind` transfers total cash due (principal + interest) to the lender and releases escrowed collateral back to the borrower.
5. **Default**:
   - `default_close`: If a margin call expires uncured, the keeper defaults the trade, transferring collateral to the lender up to exposure and returning surplus to the borrower.
   - `default_at_maturity`: If an unpaid trade remains past `maturity_at + maturity_grace`, the lender or keeper defaults the trade.
6. **Yield**: Units a distributing RWA pays on the escrowed collateral belong to the cash borrower. `claim_yield` sends them, during the term or after the trade closes; see [Yield on pledged units](#yield-on-pledged-units).

---

## Contract Events

The trade-lifecycle entry points publish events with the shape `((Symbol, id), payload)`, listed
below. The asset toggles (`disable`, `enable`, keyed by the asset) and the pause events
(`paused`, `unpause_queued`, `unpause_cancelled`, `unpause_executed`) are listed with their exact
shapes in [`../EVENTS.md`](../EVENTS.md). Admin events are in the second table below.

| Event | Topics | Data | Emitted by | Description |
|---|---|---|---|---|
| `propose` | `(Symbol("propose"), id: u64)` | `(cash_lender: Address, cash_borrower: Address, asset: Address, units: i128, cash_amount: i128, maturity_at: u64)` | `propose` | Published when a new repo trade proposal is created. |
| `cancel` | `(Symbol("cancel"), id: u64)` | `caller: Address` | `cancel_proposal` | Published when a pending proposal is cancelled by the lender or borrower. |
| `settle` | `(Symbol("settle"), id: u64)` | `units: i128` | `accept_and_settle` | Published when the borrower accepts and settles leg 1 of the trade. |
| `unwind` | `(Symbol("unwind"), id: u64)` | `total_due: i128` | `unwind` | Published when leg 2 unwinds successfully at or past maturity. |
| `mcall` | `(Symbol("mcall"), id: u64)` | `(margin_call_amount: i128, exposure: i128, ltv_bps: u32, price: i128, cure_deadline: u64)` | `call_margin` | Published when a trade's collateral breaches the margin call threshold. |
| `cured` | `(Symbol("cured"), id: u64)` | `(exposure: i128, ltv_bps: u32, price: i128)` | `call_margin` | Published when an open margin call is cured via price recovery. |
| `topup` | `(Symbol("topup"), id: u64)` | `(units: i128, cured: bool)` | `top_up` | Published when the borrower adds collateral to top up a trade. |
| `release` | `(Symbol("release"), id: u64)` | `units: i128` | `release_excess` | Published when the borrower takes back excess collateral; the LTV after the release stays under `warning_bps`. |
| `default` | `(Symbol("default"), id: u64)` | `(lender_units: i128, borrower_units: i128)` | `default_close` | Published when an uncured margin call is defaulted by the keeper. |
| `mat_def` | `(Symbol("mat_def"), id: u64)` | `(lender_units: i128, borrower_units: i128)` | `default_at_maturity` | Published when an unpaid trade past maturity grace is defaulted. |
| `yield` | `(Symbol("yield"), id: u64)` | `(cash_borrower: Address, units: i128)` | `claim_yield` | Published when yield earned on a trade's pledged units is paid to its cash borrower. |

### Admin events

Admin changes publish the new value (and the old one where it is cheap to read), so an auditor or
the ledger service can see when a risk parameter changed without diffing storage:

| Event | Topics | Data | Emitted by | Description |
|---|---|---|---|---|
| `usdc` | `(Symbol("usdc"),)` | `(old_usdc: Option<Address>, new_usdc: Address)` | `set_usdc` | Cash-leg token set or changed. `old_usdc` is `None` on the first call. |
| `curegrace` | `(Symbol("curegrace"),)` | `(old_seconds: u64, new_seconds: u64)` | `set_cure_grace` | Margin-call cure window changed (applies to calls opened from then on). |
| `matgrace` | `(Symbol("matgrace"),)` | `(old_seconds: u64, new_seconds: u64)` | `set_maturity_grace` | Grace after maturity before `default_at_maturity` can act. |
| `cfgasset` | `(Symbol("cfgasset"), asset: Address)` | `(price_guard: Address, haircut_bps: u32, thresholds: MarginThresholds, max_cash_per_trade: i128, max_term_seconds: u64)` | `configure_asset` | Asset risk parameters set; the payload is the full new config. |
| `cfg_q` | `(Symbol("cfg_q"), id: u64)` | `(asset: Address, config: RepoAssetConfig, executes_at: u64)` | `queue_asset_config` | A config change queued behind the 48h timelock (#215). |
| `cfg_exec` | `(Symbol("cfg_exec"), id: u64)` | `asset: Address` | `execute_asset_config` | Queued config applied; a `cfgasset` with the new config is published in the same call. |
| `cfg_canc` | `(Symbol("cfg_canc"), id: u64)` | `asset: Address` | `cancel_asset_config` | Queued config dropped. |

`tighten_asset_config` (risk role) publishes the same `cfgasset` event as `configure_asset`.

## Changing an asset's configuration (48h timelock, #215)

| Change | Path |
|---|---|
| First listing of the asset | `configure_asset` (admin), immediate |
| Same values, a higher haircut, lower thresholds, a lower `max_cash_per_trade` or `max_term_seconds` | `configure_asset` (admin), immediate |
| A higher haircut and/or lower thresholds, keeping guard and caps | `tighten_asset_config` (risk), immediate |
| A different `price_guard`, a lower haircut, any higher threshold or cap | `queue_asset_config` (admin), then `execute_asset_config` (anyone) after 48h; `cancel_asset_config` (admin) until then |

If a change touches several fields and any one of them loosens, the whole change is timelocked, and
`configure_asset` refuses it with `repo-dvp: change loosens the asset config; use queue_asset_config`.
The queued config is a full replacement: it overwrites whatever the asset has when it executes,
including tightening applied in the meantime. `scripts/configure-desks.sh` queues the switch when
the asset already reads a different PriceGuard, and `scripts/e2e-repo-margin.sh` queues its threshold
restore.

---

## Trade lifecycle

```mermaid
stateDiagram-v2
    [*] --> Proposed: propose() [cash lender]
    Proposed --> Cancelled: cancel_proposal() [cash lender or cash borrower]
    Proposed --> Settled: accept_and_settle() [cash borrower, before maturity]

    state Settled {
        [*] --> NoCall
        NoCall --> CallOpen: call_margin() [keeper, LTV >= margin_call_bps]
        CallOpen --> CallOpen: call_margin() [keeper, amount refreshed, deadline unchanged]
        CallOpen --> NoCall: call_margin() [price recovered] / top_up() [enough collateral]
        NoCall --> NoCall: top_up() / release_excess() [cash borrower]
    }

    Settled --> Unwound: unwind() [lender, borrower or keeper, at or after maturity]
    Settled --> Defaulted: default_close() [keeper, call open past cure_deadline]
    Settled --> Defaulted: default_at_maturity() [lender or keeper, past maturity + maturity grace]

    Cancelled --> [*]
    Unwound --> [*]
    Defaulted --> [*]
```

- **Proposed.** The cash lender fixes the terms (`cash_borrower`, `asset`, `units`, `cash_amount`,
  `rate_bps`, `kind`, `maturity_at`, `agreement_hash`) and approves this contract to spend
  `cash_amount` of its USDC (leg 1).
- **Cancelled.** Either party cancels a proposal that has not settled. A lender cancelling its
  latest proposal also resets its leg-1 allowance to zero; a borrower cancelling cannot touch the
  lender's allowance, so it stays until the lender's next `propose` replaces it or it expires.
- **Settled.** The borrower accepts before `maturity_at`: the RWA moves into this contract and the
  USDC moves from the lender to the borrower in the same call (leg 1).
- **Unwound.** At or after maturity the borrower pays principal plus interest to the lender and gets
  the RWA back (leg 2). The lender or the keeper may trigger it; they spend the borrower's leg-2
  allowance.
- **Defaulted.** No USDC moves. The RWA is split at the guarded price with no haircut; see
  [Default settlement](#default-settlement).

## Cash-leg authorisation

No USDC is ever held by this contract. Both legs pay wallet to wallet out of token allowances that
the paying party grants in a call it signs:

- **Leg 1.** `propose` has the lender approve this contract for `cash_amount`; `accept_and_settle`
  spends it with `transfer_from`. One live proposal per (lender, token): an allowance is a single
  number, so a lender's second `propose` replaces the first one's allowance.
- **Leg 2.** `accept_and_settle` has the borrower approve this contract for the **sum of that
  borrower's outstanding leg-2 dues** across all their settled trades (each trade's principal plus
  interest from settlement to maturity), valid until at least `UNWIND_ALLOWANCE_GRACE_LEDGERS` past
  maturity. The sum is tracked per borrower, added on settle and released on `unwind` /
  `default_close`, so one trade's re-approval never strands another trade's unwind. A non-borrower
  `unwind` spends that trade's share with `transfer_from`.
  What is left in the live allowance when a trade closes depends on who signed (#843). A
  **borrower-signed `unwind`** cuts it to the sum still owed on the borrower's other settled trades
  (zero when there are none), with an `approve` the borrower authorizes as part of the same call; a
  client gets it by simulating the transaction. A **lender or keeper `unwind`** spends only what the
  trade owed, and **`default_close` / `default_at_maturity`** spend nothing, and the borrower signs
  none of those, so the unspent part of the ceiling stays until the next settle, a borrower-signed
  `unwind`, or expiry. The borrower can clear it at any time with `approve` on the USDC token.

## Margin and default maths

All values use 7 decimals (`PRICE_SCALE = 10_000_000`) and floor division.

- **Interest** is simple and linear: `cash_amount * rate_bps * elapsed / (365 * 86_400) / 10_000`.
  For margin (`call_margin`, `top_up`, `release_excess`, `margin_view`) `elapsed` runs from
  settlement to now, capped at `maturity_at`. Leg 2 (`unwind`, `default_at_maturity`) charges the
  full term from settlement to maturity.
- **Exposure** = `cash_amount + interest`.
- **Collateral value** = `units * guarded_price / PRICE_SCALE * (10_000 - haircut_bps) / 10_000`.
- **LTV (bps)** = `exposure * 10_000 / collateral_value`, classified against the asset's
  `MarginThresholds` (`warning_bps < margin_call_bps < liquidation_bps`): Healthy below warning,
  Warning, MarginCall from `margin_call_bps`, Liquidation from `liquidation_bps`.
- **Margin call amount**: when the state is MarginCall or Liquidation, `call_margin` sets
  `margin_call_amount = exposure * 10_000 / margin_call_bps - collateral_value` (the collateral
  value still missing to get back to the margin-call threshold). The first call sets
  `cure_deadline = now + cure_grace` (default 24h, admin-set, at least 60s); later calls refresh
  the amount but never move the deadline.
- **Release.** `release_excess` is allowed only while the LTV after the release stays below
  `warning_bps`.

### Default settlement

`default_close` and `default_at_maturity` value the pledged RWA at the guarded price with **no
haircut**. The lender receives `ceil(owed * PRICE_SCALE / price)` units, capped at what is pledged,
and the rest goes back to the borrower. `owed` is the margin exposure for `default_close` and the
full leg-2 `total_due` for `default_at_maturity`. If the collateral is worth less than what is
owed, the lender takes all of it and bears the shortfall.

## Yield on pledged units

A distributing RWA (`YieldType::Distributing`) pays its holders in new units, and during a repo the
holder is this contract. That yield goes to the cash borrowers (#833); accumulating assets raise their
price instead, so nothing here applies to them.

- **Attribution.** Per asset, the contract tracks the units pledged by settled trades and the other
  units it has already accounted for. Balance above the two is new yield. It is shared across the
  trades open at that moment, pro rata to pledged units, through a cumulative yield-per-unit index.
  Every call that changes pledged units credits what has arrived first, so opening or topping up a
  trade after a distribution earns nothing from it.
- **Payment.** Anyone may call `claim_yield(id)`; it pays only that trade's cash borrower. It works
  while the trade is settled and after it was unwound or defaulted, and it is not pause-gated.
  `unwind` and the default paths record the yield but do not send it, so a borrower who cannot receive
  the asset cannot block a default. `accrued_yield(id)` reads the amount owed.
- **Default.** The borrower keeps yield that arrived before the default, even when the lender bears a
  shortfall. Yield is never counted as collateral.
- **Example.** Trades A (100 units) and B (300 units) are open and the issuer pays the contract 8
  units: A is owed 2 and B is owed 6.

Limits:

- Yield is credited when it reaches the contract, not by the issuer's record date. A trade that closes
  between the two earns nothing from that distribution; the trades open when it lands share it.
- Only yield paid in the pledged asset is passed through. A distribution in another token, such as
  USDC, is not.
- Units that arrive while no trade in the asset is open are set aside. They are never credited to a
  later trade, and no entry point pays them out.
- Shares round down. The dust stays in the contract.
- If the issuer claws units back from the contract, a claim pays only what is held above the pledged
  units, and later yield fills the gap before any of it is credited.

## Entry points

| Function | Caller | Preconditions | Pause-gated | Event |
|---|---|---|---|---|
| `initialize` | anyone, once | not yet initialized; records admin, pauser, keeper, price publisher, risk | no | none |
| `set_usdc` | admin | | no | `usdc` |
| `set_cure_grace` | admin | `seconds >= 60` | no | `curegrace` |
| `set_maturity_grace` | admin | `seconds >= 60` | no | `matgrace` |
| `cure_grace_seconds`, `maturity_grace_seconds` | anyone | read-only | no | none |
| `configure_asset` | admin | valid haircut, ordered thresholds, positive caps; refuses loosening an existing config | no | `cfgasset` |
| `tighten_asset_config` | risk | asset configured; refuses loosening | no | `cfgasset` |
| `queue_asset_config` | admin | asset configured; valid config | no | `cfg_q` |
| `execute_asset_config` | anyone | 48h elapsed | no | `cfgasset`, `cfg_exec` |
| `cancel_asset_config` | admin | pending | no | `cfg_canc` |
| `pending_asset_config`, `asset_config` | anyone | read-only | no | none |
| `disable_asset`, `enable_asset` | admin | | no | `disable`, `enable` |
| `is_asset_enabled` | anyone | read-only | no | none |
| `pause` | pauser | | no | `paused` |
| `queue_unpause` | admin | | no | `unpause_queued` |
| `cancel_unpause` | admin | pending | no | `unpause_cancelled` |
| `execute_unpause` | anyone | 48h elapsed | no | `unpause_executed` |
| `is_paused` | anyone | read-only | no | none |
| `propose` | cash lender | asset enabled and configured; positive units and cash; future maturity; term fits `kind`; `rate_bps <= 10_000`; within the asset's cash and term caps | no (#846) | `propose` |
| `cancel_proposal` | cash lender or cash borrower | status `Proposed` | no | `cancel` |
| `accept_and_settle` | cash borrower | status `Proposed`; before maturity; asset enabled; within caps | **yes** (`Repos` / `All`) | `settle` |
| `unwind` | cash lender, cash borrower or keeper | status `Settled`; at or after maturity | no | `unwind` |
| `call_margin` | keeper | status `Settled`; price `Ok` | no | `mcall` or `cured` |
| `top_up` | cash borrower | status `Settled`; `extra_units > 0` | no | `topup` |
| `release_excess` | cash borrower | status `Settled`; no open call; price usable; post-release LTV below `warning_bps` | **yes** (`Repos` / `All`) | `release` |
| `default_close` | keeper | status `Settled`; call open; past `cure_deadline`; price `Ok`; still MarginCall or worse | no | `default` |
| `default_at_maturity` | cash lender or keeper | status `Settled`; past `maturity_at + maturity_grace`; price `Ok` | no | `mat_def` |
| `claim_yield` | anyone (pays the cash borrower) | yield owed on the trade; any status | no | `yield` |
| `margin_view`, `trade`, `accrued_yield` | anyone | read-only | no | none |
| `extend_ttl` | anyone | permissionless keep-alive for one trade and the instance | no | none |

## Failure modes

Every message below is copied from `src/lib.rs` (and, for the `margin:` and `collateral_value` rows, from `ballast-common`). A test in `src/test.rs` fails if a message in `src/lib.rs` is not listed here, so a renamed message cannot go unnoticed. Strings are the only identifier a string panic has: match on the whole message, prefix included, and treat a reworded message as a change to this table.

**Can the caller fix it?**

- **Yes**: the caller changes an argument, the account it signs with, or the call it makes, and retries.
- **Wait**: the call is valid but early, or the price is unusable for now. The same call succeeds later without any change.
- **Admin**: only an operator can change the state that refused it: the contract's admin, risk or pauser role, or the price feed. The caller can only tell the user it is unavailable.
- **No**: an internal guard that realistic values cannot reach. Report it with the transaction.

### Setup, roles, pausing and configuration

| Message | Raised by | Cause | Caller can fix? |
|---|---|---|---|
| `repo-dvp: already initialized` | `initialize` | Roles are already stored; it runs once per deployment. | No |
| `repo-dvp: admin argument mismatch` | `set_usdc`, `set_cure_grace`, `set_maturity_grace`, `queue_unpause`, `cancel_unpause`, `configure_asset`, `queue_asset_config`, `cancel_asset_config`, `disable_asset`, `enable_asset` | The `admin` argument is not the stored admin. The stored admin is authenticated first, so the transaction must also be signed by it. | Yes: pass the stored admin |
| `repo-dvp: risk argument mismatch` | `tighten_asset_config` | The `risk` argument is not the stored risk role. | Yes: pass the stored risk role |
| `repo-dvp: keeper argument mismatch` | `call_margin`, `default_close` | The `keeper` argument is not the stored keeper. The stored keeper is authenticated first, so the transaction must also be signed by it. | Yes: pass the stored keeper |
| `repo-dvp: usdc not configured` | `propose`, `accept_and_settle`, `cancel_proposal`, `unwind` | `set_usdc` was never called, so there is no cash token. | Admin |
| `repo-dvp: cure window is shorter than the minimum` | `set_cure_grace` | `seconds` is below 60. | Yes |
| `repo-dvp: maturity grace is shorter than the minimum` | `set_maturity_grace` | `seconds` is below 60. | Yes |
| `repo-dvp: no such pending unpause` | `cancel_unpause`, `execute_unpause` | The id was never queued, or the unpause already ran or was cancelled. | Yes: use a live id |
| `repo-dvp: no such pending asset config` | `execute_asset_config`, `cancel_asset_config` | The id was never queued, or the change already ran or was cancelled. | Yes: use a live id |
| `repo-dvp: timelock has not elapsed` | `execute_unpause`, `execute_asset_config` | Less than 48 hours (172,800 seconds) since the change was queued. | Wait |
| `repo-dvp: haircut exceeds 100%` | `configure_asset`, `queue_asset_config`, `tighten_asset_config` | `haircut_bps` is above 10,000. | Yes |
| `repo-dvp: max_cash_per_trade must be positive` | the same three | `max_cash_per_trade` is zero or negative. | Yes |
| `repo-dvp: max_term_seconds must be positive` | the same three | `max_term_seconds` is zero. | Yes |
| `margin: warning_bps must be greater than zero`, `margin: margin_call_bps must be greater than zero`, `margin: liquidation_bps must be greater than zero` | the same three | A threshold is zero. | Yes |
| `margin: warning_bps must be below margin_call_bps`, `margin: margin_call_bps must be below liquidation_bps` | the same three | The thresholds are not in increasing order. | Yes |
| `margin: liquidation_bps cannot exceed 10000 bps (100%)` | the same three | `liquidation_bps` is above 10,000. | Yes |
| `repo-dvp: change loosens the asset config; use queue_asset_config` | `configure_asset` | The change moves the price guard, lowers the haircut, raises a threshold or raises a cap on an asset that is already listed. | Yes: queue it and wait 48 hours (an admin action) |
| `repo-dvp: tighten_asset_config cannot loosen the asset config` | `tighten_asset_config` | The fast path only raises the haircut or lowers thresholds, keeping the guard and caps. | Yes: use `queue_asset_config` |
| `repo-dvp: asset not configured` | `propose`, `accept_and_settle`, `call_margin`, `default_close`, `default_at_maturity`, `release_excess`, `top_up` (only while a margin call is open), `tighten_asset_config`, `queue_asset_config`, `enable_asset`, `disable_asset`, and the reads `asset_config`, `is_asset_enabled`, `margin_view` | `configure_asset` was never called for the asset. A first listing cannot be queued; it goes through `configure_asset`. | Admin |
| `repo-dvp: asset is disabled` | `propose`, `accept_and_settle` | The admin disabled the asset. These are the only two calls that check it: unwinding, topping up and defaulting an existing trade still work. | Admin |
| `repo-dvp: price is not Ok, refusing to settle` | `accept_and_settle` | The guarded price is not `Ok`, so no new position may be opened. Unwinding, topping up and defaulting are not gated on it. | Wait for the price to return to `Ok` |

### Proposing and settling

| Message | Raised by | Cause | Caller can fix? |
|---|---|---|---|
| `repo-dvp: units must be positive` | `propose` | `units` is zero or negative. | Yes |
| `repo-dvp: cash_amount must be positive` | `propose` | `cash_amount` is zero or negative. | Yes |
| `repo-dvp: maturity_at must be in the future` | `propose` | `maturity_at` is not after the ledger's clock. | Yes: pick a later date |
| `repo-dvp: cash_lender and cash_borrower must differ` | `propose` | Both parties are the same address. | Yes: name a different borrower |
| `repo-dvp: rate_bps exceeds the maximum rate` | `propose` | `rate_bps` is above 10,000 (100% a year). | Yes |
| `repo-dvp: an intraday repo must mature within 24 hours` | `propose` | Kind `Intraday` with a term longer than 24 hours. | Yes: shorten the term or pick another kind |
| `repo-dvp: an overnight repo must mature within 48 hours` | `propose` | Kind `Overnight` with a term longer than 48 hours. | Yes |
| `repo-dvp: an open repo must mature within 30 days` | `propose` | Kind `Open` with a term longer than 30 days. | Yes |
| `repo-dvp: a term repo must mature within 30 days` | `propose` | Kind `Term` with a term longer than 30 days. | Yes |
| `repo-dvp: cash_amount exceeds asset max_cash_per_trade` | `propose`, `accept_and_settle` | The cash amount is above the asset's cap. In `accept_and_settle` it means the cap was lowered after the proposal. | `propose`: Yes. `accept_and_settle`: No, the lender cancels and proposes again |
| `repo-dvp: term exceeds asset max_term_seconds` | `propose`, `accept_and_settle` | The term is above the asset's cap (in `accept_and_settle`, the time left to maturity). | `propose`: Yes. `accept_and_settle`: No, the lender cancels and proposes again |
| `repo-dvp: trade not found` | every call that takes a trade id (`cancel_proposal`, `accept_and_settle`, `unwind`, `call_margin`, `top_up`, `release_excess`, `default_close`, `default_at_maturity`, `claim_yield`), and the reads `trade`, `margin_view`, `accrued_yield`, `extend_ttl` | This contract has no trade with that id. | Yes: check the id and the contract address |
| `repo-dvp: trade is not in proposed status` | `cancel_proposal`, `accept_and_settle` | The trade is already settled, cancelled, unwound or defaulted. | No: nothing is left to do on it |
| `repo-dvp: caller is neither lender nor borrower` | `cancel_proposal` | The caller is not a party to the trade. | Yes: sign as the lender or the borrower |
| `repo-dvp: caller is not the trade's cash borrower` | `accept_and_settle` | The caller is not the borrower the lender named. | Yes: sign as that borrower |
| `repo-dvp: proposal is past its maturity` | `accept_and_settle` | The ledger's clock is at or past `maturity_at`: the proposal is stale. | No: the lender proposes again |
| `repo-dvp: overflow summing the borrower's leg-2 due` | `accept_and_settle` | The sum of the borrower's leg-2 dues overflowed `i128`. | No |

### While a trade is settled

| Message | Raised by | Cause | Caller can fix? |
|---|---|---|---|
| `repo-dvp: trade is not settled` | `unwind`, `call_margin`, `top_up`, `release_excess`, `default_close`, `default_at_maturity` | The trade is still proposed, or already unwound, defaulted or cancelled. | No |
| `repo-dvp: caller is neither party nor keeper` | `unwind` | The caller is not the lender, the borrower or the keeper. | Yes: sign as one of them |
| `repo-dvp: not yet at maturity` | `unwind` | The ledger's clock is before `maturity_at`. | Wait |
| `repo-dvp: trade has no settlement time` | `unwind`, `default_at_maturity` | A settled trade with no `settled_at`. `accept_and_settle` always sets it, so the contract's own flow cannot get here. | No |
| `repo-dvp: price is not Ok, cannot evaluate margin` | `call_margin` | PriceGuard reports the price as `Degraded` or `Halted`. `margin_view` returns `price_ok: false` for the same state instead of failing. | Wait |
| `repo-dvp: top-up must be positive` | `top_up` | `extra_units` is zero or negative. | Yes |
| `repo-dvp: only the cash borrower can top up` | `top_up` | The caller is not the trade's borrower. | Yes: sign as the borrower |
| `repo-dvp: release amount must be positive` | `release_excess` | `units` is zero or negative. | Yes |
| `repo-dvp: only the cash borrower can release excess` | `release_excess` | The caller is not the trade's borrower. | Yes: sign as the borrower |
| `repo-dvp: cannot release with an open margin call` | `release_excess` | A margin call is open. | Yes: cure it first (a `top_up`, or a `call_margin` once the price has recovered) |
| `repo-dvp: open margin call has no cure deadline` | `call_margin` | An open call with no deadline while its event is being built. The same call sets one when it opens a margin call, so the contract's own flow cannot get here. | No |
| `repo-dvp: cannot release all collateral` | `release_excess` | `units` is not below the pledged units. | Yes: release less |
| `repo-dvp: price is not usable` | `release_excess` | PriceGuard reports the price as `Degraded` or `Halted`. | Wait |
| `repo-dvp: post-release LTV exceeds warning threshold` | `release_excess` | After the release the position would sit at or above `warning_bps`. | Yes: release less |
| `repo-dvp: no yield to claim` | `claim_yield` | No yield has arrived on this trade's units since the last claim, or an issuer clawback left nothing above the pledged units. Also raised for a closed trade that has been paid in full. | Wait for a distribution |

### Defaults

| Message | Raised by | Cause | Caller can fix? |
|---|---|---|---|
| `repo-dvp: no active margin call to default on` | `default_close` | No margin call is open on the trade. | No: `call_margin` has to open one first |
| `repo-dvp: margin call has no cure deadline` | `default_close` | An open call with no deadline. `call_margin` always sets one, so the contract's own flow cannot get here. | No |
| `repo-dvp: cure window has not expired yet` | `default_close` | The ledger's clock is before the call's `cure_deadline`. | Wait |
| `repo-dvp: margin call has been cured` | `default_close` | Re-evaluated at the current price, the position is back under the margin-call threshold. `call_margin` then clears the call. | No: the borrower has cured it |
| `repo-dvp: caller is neither lender nor keeper` | `default_at_maturity` | The caller is not the lender or the keeper. | Yes: sign as one of them |
| `repo-dvp: maturity grace period has not expired yet` | `default_at_maturity` | The ledger's clock is before `maturity_at` plus the maturity grace (24 hours unless the admin changed it). | Wait |
| `repo-dvp: price is not Ok, cannot default` | `default_close`, `default_at_maturity` | PriceGuard reports the price as `Degraded` or `Halted`; a default is only settled on a price the guard stands behind. | Wait |
| `repo-dvp: guarded price is not positive` | `default_close`, `default_at_maturity` | PriceGuard returned a usable status with a price of zero or less. | Admin: the price feed is wrong |

### Arithmetic guards

`i128` overflow guards. They trip only on values far outside any real repo (`propose` caps the rate at 100% a year and the term at 30 days), so none of them is something a caller can fix. If one shows up, the inputs or the stored trade are wrong: report it with the transaction.

| Message | Raised by |
|---|---|
| `repo-dvp: overflow accruing interest (rate)`, `repo-dvp: overflow accruing interest (term)` | interest accrual, reached from `accept_and_settle`, `unwind`, `call_margin`, `top_up` (while a call is open), `release_excess`, `default_close`, `default_at_maturity`, `margin_view` |
| `repo-dvp: overflow computing total due` | `accept_and_settle`, `unwind`, `default_close`, `default_at_maturity` (the last three also use it to release the borrower's leg-2 allowance) |
| `repo-dvp: overflow computing exposure` | margin evaluation: `call_margin`, `top_up` (while a call is open), `release_excess`, `default_close`, `margin_view` |
| `repo-dvp: overflow computing margin target` | `call_margin` |
| `repo-dvp: overflow adding collateral` | `top_up` |
| `repo-dvp: overflow computing maturity grace` | `default_at_maturity` |
| `repo-dvp: overflow valuing the exposure` | `default_close` |
| `repo-dvp: overflow valuing total due` | `default_at_maturity` |
| `collateral_value: overflow`, `ltv_bps: overflow` (from `ballast-common`) | margin evaluation, as above |

### Typed errors

These come from `ballast_common::Error` and carry a number rather than a message, so a service can match on the code. They show as `Error(Contract, #N)`.

| Error | Raised by | Cause | Caller can fix? |
|---|---|---|---|
| `NotInitialized` (`Error(Contract, #1)`) | any call that reads the stored roles before `initialize` ran: every admin, pauser, keeper and risk entry point, and `unwind` or `default_at_maturity` from a caller who is not a party | The contract has not been initialized. | Admin |
| `Paused` (`Error(Contract, #3)`) | `accept_and_settle`, `release_excess` | `Repos` or `All` is paused. Adding risk is stopped; `propose`, `cancel_proposal`, `unwind`, `top_up`, `call_margin`, `claim_yield` and the default paths are deliberately not gated. | Wait: an unpause is queued and executes after 48 hours |

The other codes in `ballast_common::Error` (`AlreadyInitialized`, `TimelockNotElapsed`, `NotFound`, `InvalidInput`, `Unauthorized`) are not raised by RepoDvp's entry points: `initialize` and the timelock and not-found checks above still panic with the strings in the tables.

### Failures that carry none of these messages

- A missing signature fails in the host's authorization check, before any message above.
- A failing cash or collateral transfer (a short balance, a missing, spent or expired allowance, a frozen account) fails inside the token contract, so its error comes from that token.
- A PriceGuard that itself fails, such as an asset it does not know, fails inside PriceGuard.

See [`../AUDIT_NOTES.md`](../AUDIT_NOTES.md#repodvp) for trust assumptions and known limits.
