#![cfg_attr(not(test), no_std)]
// Contract entry points take their inputs as flat arguments (that's the on-chain interface), and
// `#[contractimpl]` generates client functions with the same arity.
#![allow(clippy::too_many_arguments)]
// Events are published with `Events::publish`, which soroban-sdk now deprecates in favour of
// `#[contractevent]`. Moving over changes how events are encoded on-chain, so it has to be done
// together with the off-chain readers (services/indexer, services/ledger) and a redeploy.
#![allow(deprecated)]

//! `RepoDvP` (PRD §5 Phase 3, §8): bilateral repo of RWA tokens against USDC with atomic DvP on
//! leg 1 and a scheduled unwind on leg 2.
//!
//! **Skeleton simplification (Registry decoupling):** haircut and margin-threshold parameters are
//! admin-set directly on this contract per asset (`configure_asset`), and the USDC token address
//! is admin-set once (`set_usdc`), rather than read from `Registry` — `Registry` is being
//! rewritten concurrently and is not stable to depend on. `PriceGuard` is still consulted, but
//! dynamically by stored `Address` via a local `contractclient` trait, never a path dependency.
//!
//! **Skeleton simplification (custody during the term):** the architecture table (PRD §6.2) says
//! `RepoDvP` "holds RWA and USDC during the term". This skeleton only escrows the RWA leg in this
//! contract for the life of the trade; both USDC legs (the initial cash-out in
//! `accept_and_settle` and the cash-back-plus-interest in `unwind`) move directly between the two
//! parties' wallets. That is enough to satisfy DvP atomicity (invariant 7) without this contract
//! needing to track a USDC float, and it is a reasonable skeleton simplification to note for
//! anyone extending this later.
//!
//! **Cash-leg authorization:** because the cash legs aren't escrowed, each one moves USDC out of
//! the wallet of a party who is *not* signing that call, so each is pre-authorized with a token
//! allowance by the call that party *does* sign:
//!
//! - Leg 1 pays out of the cash lender's wallet when the borrower calls `accept_and_settle`. The
//!   lender's `propose` therefore `approve`s this contract for `cash_amount`, and
//!   `accept_and_settle` (which refuses a proposal past its maturity) spends it with
//!   `transfer_from`.
//! - Leg 2 collects principal + interest from the cash borrower at maturity, possibly triggered
//!   by the lender or the keeper. `accept_and_settle` therefore has the borrower `approve` this
//!   contract for a ceiling on what leg 2 can owe (principal plus interest from the proposal to
//!   maturity), valid until at least [`UNWIND_ALLOWANCE_GRACE_LEDGERS`] past maturity, and a
//!   non-borrower `unwind` spends what is actually due out of that.
//!
//! One live proposal per (lender, token) at a time: an allowance is a single number per
//! owner/spender pair, so a lender's second `propose` replaces the first one's allowance.
//! If a proposal is cancelled via `cancel_proposal` by the lender, the allowance is reset to 0
//! if this was the lender's latest proposal. When a proposal is cancelled by the borrower,
//! the trade status moves to `Cancelled` preventing acceptance, but the lender's allowance
//! remains unchanged as the borrower does not hold authorization to modify the lender's allowance.
//!
//! The borrower side has the same replace semantics but a different answer: a borrower may have
//! several settled trades at once, and each one's keeper/lender `unwind` must stay collectable.
//! `accept_and_settle` therefore approves the **sum** of the borrower's outstanding leg-2 due
//! ceilings (tracked per borrower in contract storage, added on settle, released on
//! `unwind`/`default_close`), with the allowance expiry never shortened below what an
//! earlier-settled trade still needs. A non-borrower `unwind` consumes its own trade's share of
//! that sum via `transfer_from`.
//!
//! What is left of that allowance when a trade closes depends on who signed the closing call
//! (#843):
//!
//! - A **borrower-signed `unwind`** shrinks the live allowance to the sum still owed on the
//!   borrower's other settled trades, so it is zero when this was the last one. The borrower signs
//!   the call, so this contract may `approve` on their behalf, as `accept_and_settle` does.
//! - A **lender or keeper `unwind`** spends only what the trade owed, and the borrower did not
//!   sign, so whatever the ceiling exceeded that by stays in the live allowance.
//! - **`default_close` and `default_at_maturity`** are signed by the keeper or the lender, so the
//!   defaulted trade's whole share stays in the live allowance.
//!
//! In the last two cases the leftover can only be spent by `unwind` of a `Settled` trade, which is
//! why it is not an immediate loss, and it ends when the next settle re-approves the accurate sum,
//! when the borrower unwinds a trade themselves, or when the allowance expires (at most about a
//! week past maturity). The borrower can also clear it at any time with `approve` on the USDC
//! token.
//!
//! **Margin default path (PRD §5 Phase 3 "Fail path"):**
//! If the cash borrower has not cured an outstanding margin call by `cure_deadline`, the trade
//! can be closed via `default_close` (keeper-only). The position is re-evaluated at default
//! time: if the price has recovered since the call, the borrower has cured and this refuses.
//! The collateral is valued at the guarded price with no haircut; the cash lender receives
//! `ceil(exposure / price)` units, capped at what is pledged, and any surplus units above that
//! return to the borrower. If the collateral is worth less than the exposure, the lender takes
//! all pledged units and bears the shortfall. No USDC moves on default.
//!
//! **Maturity default path (PRD §5 Phase 3 "Fail path"):**
//! If the cash borrower fails to fund leg 2 at maturity, `unwind` reverts. Once the trade remains
//! unpaid past `maturity_at + maturity_grace` (default 24h, admin-configurable with a 60s floor),
//! the cash lender or keeper can trigger `default_at_maturity`. Like `default_close`, this values
//! the pledged RWA at the guarded price with no haircut, transfers `ceil(total_due / price)` units
//! to the cash lender (capped at what is pledged), and returns any surplus units to the borrower.
//! If collateral value is less than `total_due`, the lender takes all units and bears the shortfall.
//!
//! **Yield during the repo (PRD §5 Phase 3 "Yield during repo", #833):** a
//! `YieldType::Distributing` asset pays its holders in new units, and during the term the holder
//! is this contract. Those units belong to the cash borrowers of the trades that were open when
//! they arrived, in proportion to the units each has pledged:
//!
//! - The contract tracks, per asset, the units pledged across settled trades and the other units it
//!   has already accounted for (`YieldPool`). Any balance above the two is yield that has just
//!   arrived. It raises a cumulative yield-per-unit index, and each trade earns its units times the
//!   growth of that index since it was last touched.
//! - Every call that changes pledged units first brings the index up to date, so a trade never earns
//!   on units it had not pledged yet, and never loses what it earned on units it gives up.
//! - `claim_yield` is permissionless and pays only the trade's cash borrower, during the term or
//!   after the trade closed. `unwind` and the default paths record what is owed but do not send it:
//!   a borrower who cannot receive the asset must not be able to block a default.
//! - On a default the borrower keeps the yield that arrived before it, even if the lender ends up
//!   short. Yield is not collateral: it is not in the margin value, and the lender's claim is on the
//!   pledged units only. What arrives after the default on units already sent to the lender is the
//!   lender's own, paid to its wallet by the issuer.
//! - Yield is credited when it arrives, not by the issuer's record date, and only when it is paid in
//!   the pledged asset itself. A distribution in another token is not passed through.
//! - Units that arrive while no trade in the asset is open have no owner here. They are set aside
//!   and never credited to a later trade.
//!
//! Accumulating assets raise their price instead of paying units, so their balance never moves on
//! its own and nothing is ever credited; no per-asset setting is needed to tell the two apart.
//!
//! **Storage lifetime:** an entry that is written and never extended lives only for the
//! network's minimum persistent TTL, which is 120,960 ledgers (about 7 days) on testnet and
//! 2,073,600 (about 120 days) on mainnet, as read from both networks' state-archival settings on
//! 2026-11-22. A trade is typically written at `propose` and `accept_and_settle` and then left
//! alone until maturity, so:
//!
//! - every entry point extends the contract instance (roles, USDC, cure and maturity grace, asset
//!   configs, pause flags) with the shared `ttl::extend_instance`;
//! - every write of a trade extends its entry to outlast `maturity_at` plus
//!   [`UNWIND_ALLOWANCE_GRACE_LEDGERS`] plus a two-day margin, and never to less than the shared
//!   ~30 days (see `trade_ttl_ledgers`);
//! - the borrower's outstanding leg-2 sum is extended to outlast the allowance it describes;
//! - `extend_ttl` is a permissionless keep-alive for one trade, for a trade longer than the
//!   network's maximum entry TTL (3,110,400 ledgers, about 180 days, on both networks).
//!
//! ## Contract Events
//!
//! The trade-lifecycle entry points publish events with the shape `((Symbol, id), payload)`, listed
//! below. `disable`/`enable` (keyed by the asset) and the pause events are in `contracts/EVENTS.md`.
//! The admin setters publish `usdc`, `curegrace` and `matgrace` with `(old, new)`, and
//! `configure_asset` publishes `cfgasset` keyed by the asset with the full new config (see README).
//!
//! | Event | Topics | Data | Emitted by | Description |
//! |---|---|---|---|---|
//! | `propose` | `(Symbol("propose"), id: u64)` | `(cash_lender: Address, cash_borrower: Address, asset: Address, units: i128, cash_amount: i128, maturity_at: u64)` | `propose` | Published when a new repo trade proposal is created. |
//! | `cancel` | `(Symbol("cancel"), id: u64)` | `caller: Address` | `cancel_proposal` | Published when a proposal is cancelled by the lender or borrower. |
//! | `settle` | `(Symbol("settle"), id: u64)` | `units: i128` | `accept_and_settle` | Published when the borrower accepts and settles leg 1 of the trade. |
//! | `unwind` | `(Symbol("unwind"), id: u64)` | `total_due: i128` | `unwind` | Published when leg 2 unwinds successfully at or past maturity. |
//! | `mcall` | `(Symbol("mcall"), id: u64)` | `margin_call_amount: i128` | `call_margin` | Published when a trade's collateral breaches the margin call threshold. |
//! | `cured` | `(Symbol("cured"), id: u64)` | `0i128` | `call_margin` | Published when an open margin call is cured via price recovery. |
//! | `topup` | `(Symbol("topup"), id: u64)` | `(units: i128, cured: bool)` | `top_up` | Published when the borrower adds collateral to top up a trade. |
//! | `default` | `(Symbol("default"), id: u64)` | `(lender_units: i128, borrower_units: i128)` | `default_close` | Published when an uncured margin call is defaulted by the keeper. |
//! | `mat_def` | `(Symbol("mat_def"), id: u64)` | `(lender_units: i128, borrower_units: i128)` | `default_at_maturity` | Published when an unpaid trade past maturity grace is defaulted. |
//! | `yield` | `(Symbol("yield"), id: u64)` | `(cash_borrower: Address, units: i128)` | `claim_yield` | Published when yield earned on a trade's pledged units is paid to its cash borrower. |

use ballast_common::{
    access::{self, Roles},
    margin::{self, MarginState, MarginThresholds},
    pause::{self, PauseScope},
    price::{GuardedPrice, PRICE_SCALE},
    risk, timelock, ttl,
};
use soroban_sdk::{
    contract, contractclient, contractimpl, contracttype, symbol_short, token, Address, BytesN,
    Env, MuxedAddress, Symbol,
};

/// Grace period after a margin call before `default_close` may act (PRD §5 Phase 1 "Top-up and
/// cure": default 24h cure window, reused here for repo margin calls).
pub const MARGIN_CURE_GRACE_SECONDS: u64 = 24 * 60 * 60;

/// The shortest cure window the admin may configure. A window shorter than a minute leaves a
/// borrower no real chance to respond, whatever a keeper's schedule.
pub const MIN_CURE_GRACE_SECONDS: u64 = 60;

/// Grace period past maturity before `default_at_maturity` may act.
pub const DEFAULT_MATURITY_GRACE_SECONDS: u64 = 24 * 60 * 60;

/// The shortest maturity grace window the admin may configure.
pub const MIN_MATURITY_GRACE_SECONDS: u64 = 60;

/// How long past maturity the borrower's leg-2 allowance stays spendable (about one week of
/// ~5s ledgers), so a late keeper run can still unwind.
pub const UNWIND_ALLOWANCE_GRACE_LEDGERS: u32 = 120_960;
const SECONDS_PER_LEDGER: u64 = 5;
/// About one day of ledgers; see [`allowance_expiry`].
const ALLOWANCE_EXPIRY_BUCKET_LEDGERS: u32 = 17_280;
/// Ledgers a trade's entry is kept alive beyond its maturity and the unwind grace. The leg-2
/// allowance that the grace exists for is rounded up by as much as two expiry buckets (see
/// [`allowance_expiry`]), and the trade must not be archived before that allowance runs out.
const TRADE_TTL_MARGIN_LEDGERS: u32 = 2 * ALLOWANCE_EXPIRY_BUCKET_LEDGERS;

const SECONDS_PER_YEAR: i128 = 365 * 24 * 60 * 60;
const BPS_DENOMINATOR: i128 = 10_000;
/// Fixed-point scale of [`YieldPool::index`].
const YIELD_INDEX_SCALE: i128 = 1_000_000_000_000;

#[contractclient(name = "PriceGuardClient")]
pub trait PriceGuardInterface {
    fn guarded_price(env: Env, asset: Address) -> GuardedPrice;
}

fn to_muxed(addr: &Address) -> MuxedAddress {
    MuxedAddress::from(addr.clone())
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RepoKind {
    Intraday,
    Overnight,
    Open,
    Term,
}

/// The longest a [`RepoKind::Intraday`] repo may run, from `propose` to `maturity_at` (PRD §5
/// Phase 3: "same-day unwind").
pub const MAX_INTRADAY_TERM_SECONDS: u64 = 24 * 60 * 60;

/// The longest a [`RepoKind::Overnight`] repo may run: out one day and back the next, with room
/// for a proposal made early on the first day.
pub const MAX_OVERNIGHT_TERM_SECONDS: u64 = 48 * 60 * 60;

/// The longest a [`RepoKind::Term`] repo may run (PRD §5 Phase 3: "term (up to 30 days)").
pub const MAX_TERM_REPO_SECONDS: u64 = 30 * 24 * 60 * 60;

/// The furthest out a [`RepoKind::Open`] repo's `maturity_at` may be. The PRD's open repo is
/// callable and has no agreed end date, but this contract needs one: `unwind` is gated on
/// `maturity_at`, and the borrower's leg-2 allowance and the default path are sized from it. So
/// for an open repo `maturity_at` is the date it must be unwound by, held to the same 30 days as
/// the longest term repo. Calling an open repo before that date is not implemented.
pub const MAX_OPEN_TERM_SECONDS: u64 = MAX_TERM_REPO_SECONDS;

/// The highest `rate_bps` that `propose` accepts: 100% a year. Repo rates are money-market rates,
/// so nothing real comes close. The cap is a guard against a mistyped rate, refused before the
/// lender's allowance is granted, and it keeps `accrue_interest` far from overflow.
pub const MAX_RATE_BPS: u32 = 10_000;

/// Panics unless a repo of `kind` may run for `term_seconds`, counted from `propose` to
/// `maturity_at`. `kind` is what indexers and the console classify a trade by, so a trade whose
/// term does not fit its kind is refused rather than stored under a label that misdescribes it.
fn require_term_fits_kind(kind: &RepoKind, term_seconds: u64) {
    match kind {
        RepoKind::Intraday => assert!(
            term_seconds <= MAX_INTRADAY_TERM_SECONDS,
            "repo-dvp: an intraday repo must mature within 24 hours"
        ),
        RepoKind::Overnight => assert!(
            term_seconds <= MAX_OVERNIGHT_TERM_SECONDS,
            "repo-dvp: an overnight repo must mature within 48 hours"
        ),
        RepoKind::Open => assert!(
            term_seconds <= MAX_OPEN_TERM_SECONDS,
            "repo-dvp: an open repo must mature within 30 days"
        ),
        RepoKind::Term => assert!(
            term_seconds <= MAX_TERM_REPO_SECONDS,
            "repo-dvp: a term repo must mature within 30 days"
        ),
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RepoStatus {
    Proposed,
    Settled,
    Unwound,
    Defaulted,
    Cancelled,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct RepoAssetConfig {
    pub price_guard: Address,
    pub haircut_bps: u32,
    pub thresholds: MarginThresholds,
    pub max_cash_per_trade: i128,
    pub max_term_seconds: u64,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct RepoTrade {
    pub id: u64,
    pub cash_lender: Address,
    pub cash_borrower: Address,
    pub asset: Address,
    pub units: i128,
    pub cash_amount: i128,
    pub rate_bps: u32,
    pub kind: RepoKind,
    pub maturity_at: u64,
    pub agreement_hash: BytesN<32>,
    /// Ledger timestamp of `propose`. Fixes the size of the borrower's leg-2 allowance — see
    /// `accept_and_settle`.
    pub proposed_at: u64,
    pub status: RepoStatus,
    /// The ledger sequence number leg 1 settled at — the in-contract stand-in for a tx hash
    /// (contracts cannot see their own transaction hash).
    pub leg1_ledger: Option<u32>,
    /// The ledger timestamp leg 1 settled at, used to compute leg-2 interest over the actual term.
    pub settled_at: Option<u64>,
    pub pending_margin_call: bool,
    pub margin_call_amount: i128,
    pub cure_deadline: Option<u64>,
    /// The asset's yield index when this trade's yield was last brought up to date.
    pub yield_index: i128,
    /// Yield owed to the cash borrower as of `yield_index` and not yet claimed, in units of
    /// `asset`. `accrued_yield` adds what has arrived since.
    pub yield_accrued: i128,
}

/// How this contract's balance of one asset divides between pledges and yield (see the module docs).
#[contracttype]
#[derive(Clone, Debug)]
struct YieldPool {
    /// Units pledged across the asset's settled trades.
    pledged_units: i128,
    /// Units already accounted for that are not a pledge: yield credited to trades and not yet
    /// claimed, its rounding dust, and anything that arrived while no trade was open.
    reserved: i128,
    /// Cumulative yield per pledged unit, scaled by [`YIELD_INDEX_SCALE`]. Never decreases.
    index: i128,
}

/// A read-only margin snapshot of a settled trade, so a keeper can tell whether a transaction is
/// needed before paying for one. `price_ok` is false when the guard's price cannot be used (and the
/// other fields are then zero); a position is only judged on a price the guard stands behind.
#[contracttype]
#[derive(Clone, Debug)]
pub struct RepoMarginView {
    pub exposure: i128,
    pub collateral_value: i128,
    pub ltv_bps: u32,
    pub state: MarginState,
    pub price_ok: bool,
    pub settled: bool,
}

/// A configuration change queued by `queue_asset_config`, applied by `execute_asset_config` once
/// `executes_at` has passed. The queued config is a full replacement.
#[contracttype]
#[derive(Clone, Debug)]
pub struct PendingAssetConfig {
    pub asset: Address,
    pub config: RepoAssetConfig,
    pub executes_at: u64,
}

#[contracttype]
struct PendingUnpause {
    scope: PauseScope,
    executes_at: u64,
}

#[contracttype]
enum DataKey {
    Usdc,
    AssetConfig(Address),
    AssetDisabled(Address),
    Trade(u64),
    CureGrace,
    /// Sum of the leg-2 due ceilings of a borrower's live settled trades. A
    /// SEP-41 `approve` replaces the (owner, spender) allowance, so each settle
    /// approves this sum rather than its own trade's figure — otherwise a
    /// second settled trade would overwrite the first one's allowance and break
    /// every non-borrower `unwind` of it.
    BorrowerDue(Address),
    /// The furthest allowance expiry granted for [`DataKey::BorrowerDue`], so a
    /// later-settling, earlier-maturing trade can never shorten the window an
    /// earlier trade's keeper unwind still needs.
    BorrowerDueExpiry(Address),

    MaturityGrace,

    PendingUnpause(u64),
    PendingAssetConfig(u64),

    LatestProposal(Address),

    YieldPool(Address),
}

/// The cure window a margin call opens with: the admin's setting, else the 24h default.
fn cure_grace(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::CureGrace)
        .unwrap_or(MARGIN_CURE_GRACE_SECONDS)
}

/// The grace period past maturity before default_at_maturity may act: the admin's setting, else default 24h.
fn maturity_grace(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::MaturityGrace)
        .unwrap_or(DEFAULT_MATURITY_GRACE_SECONDS)
}

fn read_asset_config(env: &Env, asset: &Address) -> RepoAssetConfig {
    env.storage()
        .instance()
        .get(&DataKey::AssetConfig(asset.clone()))
        .expect("repo-dvp: asset not configured")
}

fn is_asset_disabled(env: &Env, asset: &Address) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::AssetDisabled(asset.clone()))
        .unwrap_or(false)
}

fn require_asset_enabled(env: &Env, asset: &Address) {
    if is_asset_disabled(env, asset) {
        panic!("repo-dvp: asset is disabled");
    }
}

fn read_trade(env: &Env, id: u64) -> RepoTrade {
    env.storage()
        .persistent()
        .get(&DataKey::Trade(id))
        .expect("repo-dvp: trade not found")
}

fn write_trade(env: &Env, trade: &RepoTrade) {
    env.storage()
        .persistent()
        .set(&DataKey::Trade(trade.id), trade);
    // `set()` does not move the expiration ledger; extend explicitly on every write.
    extend_trade_ttl(env, trade);
}

/// How many ledgers from now a trade's entry has to stay live: until `maturity_at`, plus the
/// [`UNWIND_ALLOWANCE_GRACE_LEDGERS`] a late `unwind` is given, plus
/// [`TRADE_TTL_MARGIN_LEDGERS`]. Never less than the shared ~30-day target, so a short trade, or
/// one that has just closed, stays readable for the parties and the indexer. Never more than the
/// network lets an entry live: a trade longer than that is topped up by its later writes or by
/// `extend_ttl`.
fn trade_ttl_ledgers(env: &Env, trade: &RepoTrade) -> u32 {
    let seconds_to_maturity = trade.maturity_at.saturating_sub(env.ledger().timestamp());
    // Rounded up: a part of a ledger still has to be covered.
    let ledgers_to_maturity = seconds_to_maturity
        .div_ceil(SECONDS_PER_LEDGER)
        .min(u32::MAX as u64) as u32;
    ledgers_to_maturity
        .saturating_add(UNWIND_ALLOWANCE_GRACE_LEDGERS)
        .saturating_add(TRADE_TTL_MARGIN_LEDGERS)
        .max(ttl::PERSISTENT_EXTEND_TO_LEDGERS)
        .min(env.storage().max_ttl())
}

/// Extends a persistent entry to live `ledgers` more ledgers, unless it already has all but a
/// day of that left. The shared `ttl::extend_persistent` only acts on an entry within a day of
/// expiring, which is too late here: a trade written once at settlement has to be given its whole
/// lifetime at that write, because nothing may touch it again before maturity.
fn extend_entry_to(env: &Env, key: &DataKey, ledgers: u32) {
    let threshold = ledgers.saturating_sub(ttl::PERSISTENT_LIFETIME_THRESHOLD_LEDGERS);
    env.storage()
        .persistent()
        .extend_ttl(key, threshold, ledgers);
}

/// Keeps a trade's entry alive for as long as the trade can still be acted on (see
/// [`trade_ttl_ledgers`]), and the contract instance with it: `unwind`, `top_up` and the default
/// paths need the instance as much as the trade, so a trade that outlasts the shared ~30-day
/// instance target must take the instance along.
fn extend_trade_ttl(env: &Env, trade: &RepoTrade) {
    let ledgers = trade_ttl_ledgers(env, trade);
    extend_entry_to(env, &DataKey::Trade(trade.id), ledgers);
    env.storage().instance().extend_ttl(
        ledgers.saturating_sub(ttl::INSTANCE_LIFETIME_THRESHOLD_LEDGERS),
        ledgers,
    );
}

fn read_usdc(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&DataKey::Usdc)
        .expect("repo-dvp: usdc not configured")
}

fn validate_asset_config(config: &RepoAssetConfig) {
    assert!(
        config.haircut_bps as i128 <= BPS_DENOMINATOR,
        "repo-dvp: haircut exceeds 100%"
    );
    config.thresholds.validate();
    assert!(
        config.max_cash_per_trade > 0,
        "repo-dvp: max_cash_per_trade must be positive"
    );
    assert!(
        config.max_term_seconds > 0,
        "repo-dvp: max_term_seconds must be positive"
    );
}

/// Whether moving from `current` to `next` could hide a margin call, delay a default, make a
/// default seize more, or let larger or longer repos in: a different price source, a lower
/// haircut, any higher threshold, or a higher per-trade cash or term cap. Such changes are
/// timelocked (#215).
fn loosens(current: &RepoAssetConfig, next: &RepoAssetConfig) -> bool {
    next.price_guard != current.price_guard
        || next.haircut_bps < current.haircut_bps
        || next.thresholds.warning_bps > current.thresholds.warning_bps
        || next.thresholds.margin_call_bps > current.thresholds.margin_call_bps
        || next.thresholds.liquidation_bps > current.thresholds.liquidation_bps
        || next.max_cash_per_trade > current.max_cash_per_trade
        || next.max_term_seconds > current.max_term_seconds
}

fn write_asset_config(env: &Env, asset: &Address, config: &RepoAssetConfig) {
    env.storage()
        .instance()
        .set(&DataKey::AssetConfig(asset.clone()), config);
    env.events().publish(
        (symbol_short!("cfgasset"), asset.clone()),
        (
            config.price_guard.clone(),
            config.haircut_bps,
            config.thresholds.clone(),
            config.max_cash_per_trade,
            config.max_term_seconds,
        ),
    );
}

fn require_admin_is(env: &Env, admin: &Address) {
    let stored_admin = access::require_admin(env);
    assert_eq!(&stored_admin, admin, "repo-dvp: admin argument mismatch");
}

/// Authenticates the stored keeper and checks it is the address the caller named, like
/// `require_admin_is` does for the admin. Without the comparison the `keeper` argument carried no
/// meaning: any address could be passed as long as it also signed, and a client could not rely on
/// what a transaction said (#844).
fn require_keeper_is(env: &Env, keeper: &Address) {
    let stored_keeper = access::require_keeper(env);
    assert_eq!(&stored_keeper, keeper, "repo-dvp: keeper argument mismatch");
}

/// Principal plus interest over the trade's fixed term, i.e. exactly what `unwind` moves.
fn total_due(trade: &RepoTrade, settled_at: u64) -> i128 {
    let term_seconds = trade.maturity_at.saturating_sub(settled_at);
    let interest = accrue_interest(trade.cash_amount, trade.rate_bps, term_seconds);
    trade
        .cash_amount
        .checked_add(interest)
        .expect("repo-dvp: overflow computing total due")
}

/// A ledger sequence at least `seconds_ahead` (plus `grace_ledgers`) from now for an allowance
/// to expire at, capped at the furthest expiry the host accepts.
///
/// Rounded up to a whole [`ALLOWANCE_EXPIRY_BUCKET_LEDGERS`] on purpose. The `approve` this feeds
/// is a nested call authorized by the transaction's signer, and that authorization covers the
/// call's exact arguments as they were when the transaction was *simulated*. An expiry derived
/// straight from the current ledger would come out different when the transaction actually
/// executes a ledger or two later, and the host would reject the `approve` as unauthorized.
/// Bucketing makes simulation and execution agree unless a bucket boundary falls between them.
fn read_borrower_due(env: &Env, borrower: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::BorrowerDue(borrower.clone()))
        .unwrap_or(0)
}

fn read_borrower_due_expiry(env: &Env, borrower: &Address) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::BorrowerDueExpiry(borrower.clone()))
        .unwrap_or(0)
}

fn write_borrower_due(env: &Env, borrower: &Address, due: i128, expiry: u32) {
    if due > 0 {
        env.storage()
            .persistent()
            .set(&DataKey::BorrowerDue(borrower.clone()), &due);
        env.storage()
            .persistent()
            .set(&DataKey::BorrowerDueExpiry(borrower.clone()), &expiry);
        extend_borrower_due_ttl(env, borrower, expiry);
    } else {
        env.storage()
            .persistent()
            .remove(&DataKey::BorrowerDue(borrower.clone()));
        env.storage()
            .persistent()
            .remove(&DataKey::BorrowerDueExpiry(borrower.clone()));
    }
}

/// Keeps a borrower's outstanding leg-2 sum, and the expiry recorded with it, alive until the
/// allowance they describe has run out at ledger `expiry`. If the sum were archived while a
/// settled trade was still open, the next settle would start again from zero and approve too
/// little, which is the failure the sum exists to prevent.
fn extend_borrower_due_ttl(env: &Env, borrower: &Address, expiry: u32) {
    let ledgers = expiry
        .saturating_sub(env.ledger().sequence())
        .saturating_add(TRADE_TTL_MARGIN_LEDGERS)
        .max(ttl::PERSISTENT_EXTEND_TO_LEDGERS)
        .min(env.storage().max_ttl());
    extend_entry_to(env, &DataKey::BorrowerDue(borrower.clone()), ledgers);
    extend_entry_to(env, &DataKey::BorrowerDueExpiry(borrower.clone()), ledgers);
}

/// Takes a closed trade's ceiling back out of the borrower's outstanding leg-2
/// sum. The live token allowance is untouched — shrinking it would need the
/// borrower's own signature — but a non-borrower `unwind` has already consumed
/// this trade's share via `transfer_from`, and a default's unconsumed share is
/// simply replaced by the next settle's accurate sum (or dies at expiry).
fn release_borrower_due(env: &Env, trade: &RepoTrade) {
    let ceiling = total_due(trade, trade.proposed_at);
    let remaining = (read_borrower_due(env, &trade.cash_borrower) - ceiling).max(0);
    let expiry = read_borrower_due_expiry(env, &trade.cash_borrower);
    write_borrower_due(env, &trade.cash_borrower, remaining, expiry);
}

/// After the borrower closed a trade by signing `unwind`, cuts the borrower's live USDC allowance
/// to the leg-2 sum still owed on their other settled trades (zero if none), so the ceiling that
/// covered this trade does not stay spendable for up to a week (#843).
///
/// Only the borrower's own signature allows this, which is why `unwind` by the lender or keeper
/// and both default paths leave the allowance as it is. The `approve` is a nested call the
/// borrower authorizes, so its arguments must come out the same when the transaction is simulated
/// and when it executes: the amount is the tracked sum and the expiry is the one recorded at
/// settlement, never one computed from the current ledger.
///
/// An allowance that has already expired is worth zero, and the token refuses to approve a
/// positive amount that expires in the past, so it is left alone; otherwise a borrower with a
/// stale record could not unwind at all.
fn shrink_leg2_allowance(env: &Env, usdc_client: &token::Client, borrower: &Address, expiry: u32) {
    if expiry < env.ledger().sequence() {
        return;
    }
    usdc_client.approve(
        borrower,
        &env.current_contract_address(),
        &read_borrower_due(env, borrower),
        &expiry,
    );
}

fn allowance_expiry(env: &Env, seconds_ahead: u64, grace_ledgers: u32) -> u32 {
    let ledgers_ahead = (seconds_ahead / SECONDS_PER_LEDGER).min(u32::MAX as u64) as u32;
    let sequence = env.ledger().sequence();
    let earliest = sequence
        .saturating_add(ledgers_ahead)
        .saturating_add(grace_ledgers);
    let bucketed = (earliest / ALLOWANCE_EXPIRY_BUCKET_LEDGERS)
        .saturating_add(2)
        .saturating_mul(ALLOWANCE_EXPIRY_BUCKET_LEDGERS);
    let furthest = sequence
        .saturating_add(env.storage().max_ttl())
        .saturating_sub(1);
    bucketed.min(furthest / ALLOWANCE_EXPIRY_BUCKET_LEDGERS * ALLOWANCE_EXPIRY_BUCKET_LEDGERS)
}

/// Simple interest: `cash_amount * rate_bps * elapsed_seconds / (365d) / 10_000`.
fn accrue_interest(cash_amount: i128, rate_bps: u32, elapsed_seconds: u64) -> i128 {
    cash_amount
        .checked_mul(rate_bps as i128)
        .expect("repo-dvp: overflow accruing interest (rate)")
        .checked_mul(elapsed_seconds as i128)
        .expect("repo-dvp: overflow accruing interest (term)")
        / SECONDS_PER_YEAR
        / BPS_DENOMINATOR
}

/// The asset's yield pool with everything that has reached this contract's balance credited. Writes
/// nothing.
///
/// This runs inside `unwind` and both default paths, so nothing about the balance may make it
/// panic: a shortfall (an issuer clawback) credits nothing, and a surplus too large for the index
/// arithmetic is left uncredited.
fn synced_yield_pool(env: &Env, asset: &Address) -> YieldPool {
    let mut pool = env
        .storage()
        .instance()
        .get(&DataKey::YieldPool(asset.clone()))
        .unwrap_or(YieldPool {
            pledged_units: 0,
            reserved: 0,
            index: 0,
        });
    let balance = token::Client::new(env, asset).balance(&env.current_contract_address());
    let arrived = balance - pool.pledged_units - pool.reserved;
    if arrived <= 0 {
        return pool;
    }
    if pool.pledged_units == 0 {
        pool.reserved += arrived;
        return pool;
    }
    let index = arrived
        .checked_mul(YIELD_INDEX_SCALE)
        .and_then(|scaled| pool.index.checked_add(scaled / pool.pledged_units));
    if let Some(index) = index {
        pool.index = index;
        pool.reserved += arrived;
    }
    pool
}

/// Yield owed on `trade` as of `pool`. Only a settled trade has units in the pool, so any other
/// keeps the figure it closed with. Rounds down, so the trades together never earn more than
/// arrived; saturating for the reason given on [`synced_yield_pool`].
fn yield_owed(pool: &YieldPool, trade: &RepoTrade) -> i128 {
    if trade.status != RepoStatus::Settled {
        return trade.yield_accrued;
    }
    let growth = pool.index - trade.yield_index;
    trade
        .yield_accrued
        .saturating_add(trade.units.saturating_mul(growth) / YIELD_INDEX_SCALE)
}

/// Brings `trade`'s yield up to date at its current units, then changes the asset's pledged total by
/// `units_change`. Must run before the matching token transfer and before `trade.units` or
/// `trade.status` change; otherwise the moving pledge itself would look like yield. The caller
/// writes the trade.
fn checkpoint_yield(env: &Env, trade: &mut RepoTrade, units_change: i128) {
    let mut pool = synced_yield_pool(env, &trade.asset);
    trade.yield_accrued = yield_owed(&pool, trade);
    trade.yield_index = pool.index;
    pool.pledged_units += units_change;
    write_yield_pool(env, &trade.asset, &pool);
}

fn write_yield_pool(env: &Env, asset: &Address, pool: &YieldPool) {
    env.storage()
        .instance()
        .set(&DataKey::YieldPool(asset.clone()), pool);
}

/// Clears an open margin call (the borrower cured it, by price recovery or by topping up).
fn clear_margin_call(trade: &mut RepoTrade) {
    trade.pending_margin_call = false;
    trade.margin_call_amount = 0;
    trade.cure_deadline = None;
}

/// Computes the post-haircut collateral value shortfall required to return LTV to `margin_call_bps`.
fn compute_margin_call_amount(exposure: i128, collateral_value: i128, margin_call_bps: u32) -> i128 {
    let target_collateral = exposure
        .checked_mul(BPS_DENOMINATOR)
        .expect("repo-dvp: overflow computing margin target")
        / margin_call_bps as i128;
    (target_collateral - collateral_value).max(0)
}

/// Reads the guarded price and returns `(exposure, collateral_value, margin_state, price)` for a
/// settled trade, or `None` when the price is not one the guard stands behind (`Degraded` or
/// `Halted`). `exposure` is principal plus interest accrued up to `maturity_at`; `collateral_value` has the
/// asset's haircut applied.
fn evaluate_margin(
    env: &Env,
    trade: &RepoTrade,
    config: &RepoAssetConfig,
) -> Option<(i128, i128, MarginState, i128)> {
    let guarded = PriceGuardClient::new(env, &config.price_guard).guarded_price(&trade.asset);
    if !guarded.is_usable_for_new_risk() {
        return None;
    }

    let collateral_value = risk::collateral_value(trade.units, guarded.value, config.haircut_bps);
    let now = env.ledger().timestamp();
    let settled_at = trade.settled_at.unwrap_or(now);
    let accrual_end = now.min(trade.maturity_at);
    let accrued = accrue_interest(
        trade.cash_amount,
        trade.rate_bps,
        accrual_end.saturating_sub(settled_at),
    );
    let exposure = trade
        .cash_amount
        .checked_add(accrued)
        .expect("repo-dvp: overflow computing exposure");

    let state = margin::classify(risk::ltv_bps(exposure, collateral_value), &config.thresholds);
    Some((exposure, collateral_value, state, guarded.value))
}

#[contract]
pub struct RepoDvp;

#[contractimpl]
impl RepoDvp {
    pub fn initialize(
        env: Env,
        admin: Address,
        pauser: Address,
        keeper: Address,
        price_publisher: Address,
        risk: Address,
    ) {
        ttl::extend_instance(&env);
        if access::has_roles(&env) {
            panic!("repo-dvp: already initialized");
        }
        access::write_roles(
            &env,
            &Roles {
                admin,
                pauser,
                keeper,
                price_publisher,
                risk,
            },
        );
    }

    /// Admin-set once; both repo cash legs use this token. See module docs for why this isn't
    /// read from `Registry`.
    pub fn set_usdc(env: Env, admin: Address, usdc: Address) {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        let old_usdc: Option<Address> = env.storage().instance().get(&DataKey::Usdc);
        env.storage().instance().set(&DataKey::Usdc, &usdc);
        env.events()
            .publish((symbol_short!("usdc"),), (old_usdc, usdc));
    }

    /// Sets how long a borrower has to cure a margin call opened from now on (default 24h, at
    /// least [`MIN_CURE_GRACE_SECONDS`]). Calls already open keep the deadline they were given.
    pub fn set_cure_grace(env: Env, admin: Address, seconds: u64) {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        assert!(
            seconds >= MIN_CURE_GRACE_SECONDS,
            "repo-dvp: cure window is shorter than the minimum"
        );
        let old_grace = cure_grace(&env);
        env.storage().instance().set(&DataKey::CureGrace, &seconds);
        env.events()
            .publish((symbol_short!("curegrace"),), (old_grace, seconds));
    }

    pub fn cure_grace_seconds(env: Env) -> u64 {
        ttl::extend_instance(&env);
        cure_grace(&env)
    }

    /// Sets how long past maturity an unpaid trade must wait before `default_at_maturity` may act
    /// (default 24h, at least [`MIN_MATURITY_GRACE_SECONDS`]).
    pub fn set_maturity_grace(env: Env, admin: Address, seconds: u64) {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        assert!(
            seconds >= MIN_MATURITY_GRACE_SECONDS,
            "repo-dvp: maturity grace is shorter than the minimum"
        );
        let old_grace = maturity_grace(&env);
        env.storage()
            .instance()
            .set(&DataKey::MaturityGrace, &seconds);
        env.events()
            .publish((symbol_short!("matgrace"),), (old_grace, seconds));
    }

    pub fn maturity_grace_seconds(env: Env) -> u64 {
        ttl::extend_instance(&env);
        maturity_grace(&env)
    }

    /// Immediate, no timelock — the pauser can only ever *stop* things (PRD §6.2).
    /// Pause flags live in this contract's own instance storage, which is where
    /// `accept_and_settle`'s `require_not_paused` reads them; `Registry::pause`
    /// writes Registry's storage and so cannot gate this contract.
    pub fn pause(env: Env, pauser: Address, scope: PauseScope) {
        pauser.require_auth();
        access::require_pauser(&env);
        ttl::extend_instance(&env);
        pause::set_paused(&env, &scope, true);
        env.events().publish((Symbol::new(&env, "paused"), scope), true);
    }

    /// Queues an unpause, executable after the 48h timelock (PRD §8) — unlike
    /// `pause`, lifting a stop is not urgent and deserves the same notice period
    /// as any other risk-loosening change.
    pub fn queue_unpause(env: Env, admin: Address, scope: PauseScope) -> u64 {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        let id = timelock::next_id(&env);
        let key = DataKey::PendingUnpause(id);
        let executes_at = timelock::executes_at(&env);
        env.storage().persistent().set(
            &key,
            &PendingUnpause {
                scope: scope.clone(),
                executes_at,
            },
        );
        timelock::extend_entry_ttl(&env, &key);
        env.events()
            .publish((Symbol::new(&env, "unpause_queued"), id), (scope, executes_at));
        id
    }

    /// Cancels a pending unpause and removes its persistent storage entry. Admin only.
    pub fn cancel_unpause(env: Env, admin: Address, id: u64) {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        let key = DataKey::PendingUnpause(id);
        let pending: PendingUnpause = env
            .storage()
            .persistent()
            .get(&key)
            .expect("repo-dvp: no such pending unpause");
        env.storage().persistent().remove(&key);
        env.events()
            .publish((Symbol::new(&env, "unpause_cancelled"), id), pending.scope);
    }

    pub fn execute_unpause(env: Env, id: u64) {
        ttl::extend_instance(&env);
        let key = DataKey::PendingUnpause(id);
        let pending: PendingUnpause = env
            .storage()
            .persistent()
            .get(&key)
            .expect("repo-dvp: no such pending unpause");
        assert!(
            timelock::is_ready(&env, pending.executes_at),
            "repo-dvp: timelock has not elapsed"
        );
        pause::set_paused(&env, &pending.scope, false);
        env.storage().persistent().remove(&key);
        env.events()
            .publish((Symbol::new(&env, "unpause_executed"), id), pending.scope);
    }

    pub fn is_paused(env: Env, scope: PauseScope) -> bool {
        ttl::extend_instance(&env);
        pause::is_paused(&env, &scope)
    }

    /// Sets an asset's risk config. The first listing applies immediately, and so does any
    /// change that cannot loosen risk (same price guard, haircut not lower, no threshold or cap
    /// higher). Anything else panics here and must go through `queue_asset_config` and the 48h
    /// timelock (#215): repointing `price_guard` at a contract that returns a low price would let a
    /// keeper `default_close` an open call into a total seizure, and a lower haircut or higher
    /// thresholds would hide a margin call. The risk role tightens with `tighten_asset_config`.
    pub fn configure_asset(
        env: Env,
        admin: Address,
        asset: Address,
        price_guard: Address,
        haircut_bps: u32,
        thresholds: MarginThresholds,
        max_cash_per_trade: i128,
        max_term_seconds: u64,
    ) {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        let config = RepoAssetConfig {
            price_guard,
            haircut_bps,
            thresholds,
            max_cash_per_trade,
            max_term_seconds,
        };
        validate_asset_config(&config);
        let current: Option<RepoAssetConfig> = env
            .storage()
            .instance()
            .get(&DataKey::AssetConfig(asset.clone()));
        if let Some(current) = current {
            assert!(
                !loosens(&current, &config),
                "repo-dvp: change loosens the asset config; use queue_asset_config"
            );
        }
        write_asset_config(&env, &asset, &config);
    }

    /// The risk role's emergency brake (#215): raises the haircut and/or lowers the margin
    /// thresholds of an already-configured asset immediately, keeping its price guard and caps.
    /// Refuses anything that would loosen. Like `configure_asset`, it publishes `cfgasset`.
    pub fn tighten_asset_config(
        env: Env,
        risk: Address,
        asset: Address,
        haircut_bps: u32,
        thresholds: MarginThresholds,
    ) {
        ttl::extend_instance(&env);
        let stored_risk = access::require_risk(&env);
        assert_eq!(stored_risk, risk, "repo-dvp: risk argument mismatch");
        let current = read_asset_config(&env, &asset);
        let config = RepoAssetConfig {
            price_guard: current.price_guard.clone(),
            haircut_bps,
            thresholds,
            max_cash_per_trade: current.max_cash_per_trade,
            max_term_seconds: current.max_term_seconds,
        };
        validate_asset_config(&config);
        assert!(
            !loosens(&current, &config),
            "repo-dvp: tighten_asset_config cannot loosen the asset config"
        );
        write_asset_config(&env, &asset, &config);
    }

    /// Queues a full replacement config for an already-configured asset, applied by
    /// `execute_asset_config` after the 48h timelock. This is the only path for changes
    /// `configure_asset` refuses (a new price guard, a lower haircut, a higher threshold or cap).
    /// Validation runs here, when the change is queued. Returns the id.
    pub fn queue_asset_config(
        env: Env,
        admin: Address,
        asset: Address,
        price_guard: Address,
        haircut_bps: u32,
        thresholds: MarginThresholds,
        max_cash_per_trade: i128,
        max_term_seconds: u64,
    ) -> u64 {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        read_asset_config(&env, &asset);
        let config = RepoAssetConfig {
            price_guard,
            haircut_bps,
            thresholds,
            max_cash_per_trade,
            max_term_seconds,
        };
        validate_asset_config(&config);
        let id = timelock::next_id(&env);
        let key = DataKey::PendingAssetConfig(id);
        let executes_at = timelock::executes_at(&env);
        env.storage().persistent().set(
            &key,
            &PendingAssetConfig {
                asset: asset.clone(),
                config: config.clone(),
                executes_at,
            },
        );
        timelock::extend_entry_ttl(&env, &key);
        env.events()
            .publish((symbol_short!("cfg_q"), id), (asset, config, executes_at));
        id
    }

    /// Applies a queued config once its timelock has elapsed. Permissionless, like
    /// `execute_unpause`: the change was authorised and published when it was queued.
    pub fn execute_asset_config(env: Env, id: u64) {
        ttl::extend_instance(&env);
        let key = DataKey::PendingAssetConfig(id);
        let pending: PendingAssetConfig = env
            .storage()
            .persistent()
            .get(&key)
            .expect("repo-dvp: no such pending asset config");
        assert!(
            timelock::is_ready(&env, pending.executes_at),
            "repo-dvp: timelock has not elapsed"
        );
        env.storage().persistent().remove(&key);
        write_asset_config(&env, &pending.asset, &pending.config);
        env.events()
            .publish((symbol_short!("cfg_exec"), id), pending.asset);
    }

    /// Drops a queued config before it executes. Admin only.
    pub fn cancel_asset_config(env: Env, admin: Address, id: u64) {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        let key = DataKey::PendingAssetConfig(id);
        let pending: PendingAssetConfig = env
            .storage()
            .persistent()
            .get(&key)
            .expect("repo-dvp: no such pending asset config");
        env.storage().persistent().remove(&key);
        env.events()
            .publish((symbol_short!("cfg_canc"), id), pending.asset);
    }

    pub fn pending_asset_config(env: Env, id: u64) -> Option<PendingAssetConfig> {
        ttl::extend_instance(&env);
        env.storage()
            .persistent()
            .get(&DataKey::PendingAssetConfig(id))
    }

    /// Reads the active configuration for an asset.
    pub fn asset_config(env: Env, asset: Address) -> RepoAssetConfig {
        ttl::extend_instance(&env);
        read_asset_config(&env, &asset)
    }

    /// Disables an asset so that new proposals and settlements are refused. Admin only.
    pub fn disable_asset(env: Env, admin: Address, asset: Address) {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        let _ = read_asset_config(&env, &asset);
        env.storage()
            .instance()
            .set(&DataKey::AssetDisabled(asset.clone()), &true);
        env.events()
            .publish((symbol_short!("disable"), asset), ());
    }

    /// Re-enables a disabled asset. Admin only.
    pub fn enable_asset(env: Env, admin: Address, asset: Address) {
        require_admin_is(&env, &admin);
        ttl::extend_instance(&env);
        let _ = read_asset_config(&env, &asset);
        env.storage()
            .instance()
            .remove(&DataKey::AssetDisabled(asset.clone()));
        env.events()
            .publish((symbol_short!("enable"), asset), ());
    }

    /// Checks whether an asset is currently enabled.
    pub fn is_asset_enabled(env: Env, asset: Address) -> bool {
        ttl::extend_instance(&env);
        let _ = read_asset_config(&env, &asset);
        !is_asset_disabled(&env, &asset)
    }

    /// Mints a trade id and stores the proposed terms (PRD §8 `propose(cash_lender, terms) -> id`,
    /// flattened into explicit params here for clarity).
    pub fn propose(
        env: Env,
        cash_lender: Address,
        cash_borrower: Address,
        asset: Address,
        units: i128,
        cash_amount: i128,
        rate_bps: u32,
        kind: RepoKind,
        maturity_at: u64,
        agreement_hash: BytesN<32>,
    ) -> u64 {
        cash_lender.require_auth();
        ttl::extend_instance(&env);
        pause::require_not_paused(&env, &PauseScope::Repos);
        if cash_lender == cash_borrower {
            panic!("repo-dvp: cash_lender and cash_borrower must differ");
        }
        require_asset_enabled(&env, &asset);
        if units <= 0 {
            panic!("repo-dvp: units must be positive");
        }
        if cash_amount <= 0 {
            panic!("repo-dvp: cash_amount must be positive");
        }
        if maturity_at <= env.ledger().timestamp() {
            panic!("repo-dvp: maturity_at must be in the future");
        }
        // Both checked before the lender's allowance is granted further down: a mistyped rate, or
        // a term that does not fit `kind`, should cost the lender nothing.
        assert!(
            rate_bps <= MAX_RATE_BPS,
            "repo-dvp: rate_bps exceeds the maximum rate"
        );
        let term_seconds = maturity_at - env.ledger().timestamp();
        require_term_fits_kind(&kind, term_seconds);

        // Refuse before any allowance is granted: a trade in an asset that was never
        // passed to `configure_asset` would settle leg 1 and then strand the lender
        // with no margin protection — `call_margin` and `default_close` read this
        // config and would revert until maturity.
        let config = read_asset_config(&env, &asset);
        assert!(
            cash_amount <= config.max_cash_per_trade,
            "repo-dvp: cash_amount exceeds asset max_cash_per_trade"
        );
        assert!(
            term_seconds <= config.max_term_seconds,
            "repo-dvp: term exceeds asset max_term_seconds"
        );

        // Pre-authorize leg 1 (see the module docs): the lender signs this call, not the
        // borrower's later `accept_and_settle`.
        token::Client::new(&env, &read_usdc(&env)).approve(
            &cash_lender,
            &env.current_contract_address(),
            &cash_amount,
            &allowance_expiry(&env, maturity_at - env.ledger().timestamp(), 0),
        );

        let id = timelock::next_id(&env);
        env.storage()
            .instance()
            .set(&DataKey::LatestProposal(cash_lender.clone()), &id);
        let trade = RepoTrade {
            id,
            cash_lender: cash_lender.clone(),
            cash_borrower: cash_borrower.clone(),
            asset: asset.clone(),
            units,
            cash_amount,
            rate_bps,
            kind,
            maturity_at,
            agreement_hash,
            proposed_at: env.ledger().timestamp(),
            status: RepoStatus::Proposed,
            leg1_ledger: None,
            settled_at: None,
            pending_margin_call: false,
            margin_call_amount: 0,
            cure_deadline: None,
            yield_index: 0,
            yield_accrued: 0,
        };
        write_trade(&env, &trade);
        env.events().publish(
            (symbol_short!("propose"), id),
            (
                cash_lender,
                cash_borrower,
                asset,
                units,
                cash_amount,
                maturity_at,
            ),
        );
        id
    }

    /// Cancels a proposal that is still in `Proposed` status. Callable by either the cash lender
    /// or the cash borrower.
    ///
    /// If cancelled by the cash lender, the contract's leg-1 USDC allowance is reset to 0 if this
    /// was the lender's latest proposal. If cancelled by the cash borrower, the trade status moves
    /// to `Cancelled` (blocking settlement) without modifying the lender's token allowance, as the
    /// borrower is not authorized to sign for the lender.
    pub fn cancel_proposal(env: Env, caller: Address, id: u64) {
        caller.require_auth();
        ttl::extend_instance(&env);

        let mut trade = read_trade(&env, id);
        if trade.status != RepoStatus::Proposed {
            panic!("repo-dvp: trade is not in proposed status");
        }
        if caller != trade.cash_lender && caller != trade.cash_borrower {
            panic!("repo-dvp: caller is neither lender nor borrower");
        }

        if caller == trade.cash_lender {
            let latest: Option<u64> = env
                .storage()
                .instance()
                .get(&DataKey::LatestProposal(trade.cash_lender.clone()));
            if latest == Some(id) {
                let usdc = read_usdc(&env);
                token::Client::new(&env, &usdc).approve(
                    &trade.cash_lender,
                    &env.current_contract_address(),
                    &0,
                    &allowance_expiry(&env, 0, 0),
                );
            }
        }

        trade.status = RepoStatus::Cancelled;
        write_trade(&env, &trade);

        env.events()
            .publish((symbol_short!("cancel"), id), caller);
    }

    /// Leg 1, atomic (PRD invariant 7): within this single function, `units` of `asset` move from
    /// `cash_borrower` into this contract, and `cash_amount` USDC moves from `cash_lender`
    /// straight to `cash_borrower` (out of the allowance `propose` granted). Both token calls happen unconditionally,
    /// with no early return between them — if either panics, the Soroban host aborts the whole
    /// invocation and neither leg's storage/token effects apply.
    pub fn accept_and_settle(env: Env, cash_borrower: Address, id: u64) {
        cash_borrower.require_auth();
        ttl::extend_instance(&env);
        pause::require_not_paused(&env, &PauseScope::Repos);

        let mut trade = read_trade(&env, id);
        require_asset_enabled(&env, &trade.asset);
        if trade.status != RepoStatus::Proposed {
            panic!("repo-dvp: trade is not in proposed status");
        }
        if trade.cash_borrower != cash_borrower {
            panic!("repo-dvp: caller is not the trade's cash borrower");
        }
        // The lender's leg-1 allowance outlives maturity by up to a couple of days (its expiry is
        // bucketed), so a stale proposal has to be refused here rather than by the token.
        if env.ledger().timestamp() >= trade.maturity_at {
            panic!("repo-dvp: proposal is past its maturity");
        }
        // Belt and braces for proposals that predate the check in `propose`: never
        // move either leg for an asset with no margin parameters.
        let config = read_asset_config(&env, &trade.asset);
        assert!(
            trade.cash_amount <= config.max_cash_per_trade,
            "repo-dvp: cash_amount exceeds asset max_cash_per_trade"
        );
        let now = env.ledger().timestamp();
        assert!(
            trade.maturity_at.saturating_sub(now) <= config.max_term_seconds,
            "repo-dvp: term exceeds asset max_term_seconds"
        );
        // PRD invariant 2: no repos on a bad price. Settling opens the position, so it needs an
        // `Ok` price, the same rule `ExitDesk::exit` applies. Only new risk is gated here: the
        // risk-reducing paths (`unwind`, `call_margin`, `default_close`) get no such check, so a
        // bad price can never trap a borrower in an open repo.
        let guarded = PriceGuardClient::new(&env, &config.price_guard).guarded_price(&trade.asset);
        if !guarded.is_usable_for_new_risk() {
            panic!("repo-dvp: price is not Ok, refusing to settle");
        }

        let units = trade.units;
        checkpoint_yield(&env, &mut trade, units);
        let asset_client = token::Client::new(&env, &trade.asset);
        asset_client.transfer(
            &cash_borrower,
            to_muxed(&env.current_contract_address()),
            &trade.units,
        );

        let usdc_client = token::Client::new(&env, &read_usdc(&env));
        usdc_client.transfer_from(
            &env.current_contract_address(),
            &trade.cash_lender,
            &cash_borrower,
            &trade.cash_amount,
        );

        // Pre-authorize leg 2 (see the module docs): the borrower signs this call, so this is
        // the one moment the contract can be granted the right to collect at maturity.
        //
        // Sized as if the trade had settled the moment it was proposed: a ceiling on what leg 2
        // can owe (settlement is never earlier than the proposal) that, unlike the exact figure,
        // doesn't depend on which ledger this call executes in. It's an argument to a nested
        // authorized call, so it has to come out the same at simulation and at execution — see
        // `allowance_expiry`.
        // Additive across the borrower's settled trades: `approve` replaces the
        // (owner, spender) allowance, so approving only this trade's ceiling
        // would strand every earlier settled trade's keeper/lender `unwind`
        // behind an allowance that is now too small. The sum is tracked in
        // [`DataKey::BorrowerDue`]; each non-borrower `unwind` consumes its own
        // trade's share out of it via `transfer_from`.
        let now = env.ledger().timestamp();
        let outstanding = read_borrower_due(&env, &cash_borrower)
            .checked_add(total_due(&trade, trade.proposed_at))
            .expect("repo-dvp: overflow summing the borrower's leg-2 due");
        let expiry = allowance_expiry(
            &env,
            trade.maturity_at.saturating_sub(now),
            UNWIND_ALLOWANCE_GRACE_LEDGERS,
        )
        .max(read_borrower_due_expiry(&env, &cash_borrower));
        usdc_client.approve(
            &cash_borrower,
            &env.current_contract_address(),
            &outstanding,
            &expiry,
        );
        write_borrower_due(&env, &cash_borrower, outstanding, expiry);

        trade.status = RepoStatus::Settled;
        trade.leg1_ledger = Some(env.ledger().sequence());
        trade.settled_at = Some(now);
        write_trade(&env, &trade);

        env.events()
            .publish((symbol_short!("settle"), id), trade.units);
    }

    /// Leg 2: either party may unwind at or after maturity; a keeper may do so as the fallback
    /// "someone triggers it if both are absent" path (PRD §5 Phase 3 "Leg 2").
    pub fn unwind(env: Env, caller: Address, id: u64) {
        caller.require_auth();
        ttl::extend_instance(&env);

        let mut trade = read_trade(&env, id);
        if trade.status != RepoStatus::Settled {
            panic!("repo-dvp: trade is not settled");
        }
        let is_party = caller == trade.cash_lender || caller == trade.cash_borrower;
        if !is_party {
            let roles = access::read_roles(&env);
            if caller != roles.keeper {
                panic!("repo-dvp: caller is neither party nor keeper");
            }
        }
        if env.ledger().timestamp() < trade.maturity_at {
            panic!("repo-dvp: not yet at maturity");
        }

        let settled_at = trade
            .settled_at
            .expect("repo-dvp: trade has no settlement time");
        let total_due = total_due(&trade, settled_at);

        let usdc_client = token::Client::new(&env, &read_usdc(&env));
        // Read before `release_borrower_due`, which forgets the expiry once nothing is owed.
        let leg2_expiry = read_borrower_due_expiry(&env, &trade.cash_borrower);
        if caller == trade.cash_borrower {
            usdc_client.transfer(
                &trade.cash_borrower,
                to_muxed(&trade.cash_lender),
                &total_due,
            );
        } else {
            // The borrower didn't sign this call; spend the allowance they granted at settlement.
            usdc_client.transfer_from(
                &env.current_contract_address(),
                &trade.cash_borrower,
                &trade.cash_lender,
                &total_due,
            );
        }

        let units = trade.units;
        checkpoint_yield(&env, &mut trade, -units);
        let asset_client = token::Client::new(&env, &trade.asset);
        asset_client.transfer(
            &env.current_contract_address(),
            to_muxed(&trade.cash_borrower),
            &trade.units,
        );

        clear_margin_call(&mut trade);
        trade.status = RepoStatus::Unwound;
        write_trade(&env, &trade);
        release_borrower_due(&env, &trade);
        if caller == trade.cash_borrower {
            shrink_leg2_allowance(&env, &usdc_client, &trade.cash_borrower, leg2_expiry);
        }

        env.events()
            .publish((symbol_short!("unwind"), id), total_due);
    }

    /// Cross-calls `PriceGuard` for the trade's asset and re-evaluates the margin on the pledged
    /// collateral against the outstanding exposure (principal + accrued interest).
    ///
    /// - At `MarginCall` or worse it records a call and starts the cure clock. Calling it again
    ///   while a call is open updates the amount owed but does **not** move the deadline, so the
    ///   keeper can neither extend nor restart a borrower's cure window.
    /// - If a call is open and the position is back under the margin-call threshold (the price
    ///   recovered), it clears the call: the borrower has cured and `default_close` is no longer
    ///   available.
    ///
    /// Does not notify anyone off-chain — that is the `margin-monitor` service's job (PRD §6.5).
    pub fn call_margin(env: Env, keeper: Address, id: u64) {
        require_keeper_is(&env, &keeper);
        ttl::extend_instance(&env);

        let mut trade = read_trade(&env, id);
        if trade.status != RepoStatus::Settled {
            panic!("repo-dvp: trade is not settled");
        }

        let config = read_asset_config(&env, &trade.asset);
        let (exposure, collateral_value, state, price) = evaluate_margin(&env, &trade, &config)
            .expect("repo-dvp: price is not Ok, cannot evaluate margin");

        let now = env.ledger().timestamp();
        let ltv_bps = risk::ltv_bps(exposure, collateral_value);
        if matches!(state, MarginState::MarginCall | MarginState::Liquidation) {
            // The collateral value needed to bring the LTV back down to exactly the
            // margin-call threshold, minus what's actually there. This is guaranteed
            // non-negative whenever `classify` returns `MarginCall`/`Liquidation`, since that
            // only happens when `ltv_bps >= margin_call_bps`, i.e. `collateral_value` is already
            // at or below this target.
            trade.margin_call_amount =
                compute_margin_call_amount(exposure, collateral_value, config.thresholds.margin_call_bps);
            if !trade.pending_margin_call {
                trade.pending_margin_call = true;
                trade.cure_deadline = Some(now + cure_grace(&env));
            }
            write_trade(&env, &trade);
            let cure_deadline = trade
                .cure_deadline
                .expect("repo-dvp: open margin call has no cure deadline");
            env.events().publish(
                (symbol_short!("mcall"), id),
                (
                    trade.margin_call_amount,
                    exposure,
                    ltv_bps,
                    price,
                    cure_deadline,
                ),
            );
        } else if trade.pending_margin_call {
            clear_margin_call(&mut trade);
            write_trade(&env, &trade);
            env.events()
                .publish((symbol_short!("cured"), id), (exposure, ltv_bps, price));
        }
    }

    /// The cash borrower adds collateral to a settled trade, which is how a margin call is cured
    /// by the borrower. The RWA moves into this contract's escrow and counts toward the trade
    /// immediately; if the position is then back under the margin-call threshold the call is
    /// cleared in the same transaction.
    pub fn top_up(env: Env, cash_borrower: Address, id: u64, extra_units: i128) {
        // Deliberately not pause-gated: adding collateral only reduces risk, and a borrower must
        // be able to cure a call even while the contract is paused.
        cash_borrower.require_auth();
        ttl::extend_instance(&env);
        assert!(extra_units > 0, "repo-dvp: top-up must be positive");

        let mut trade = read_trade(&env, id);
        if trade.status != RepoStatus::Settled {
            panic!("repo-dvp: trade is not settled");
        }
        assert_eq!(
            trade.cash_borrower, cash_borrower,
            "repo-dvp: only the cash borrower can top up"
        );

        checkpoint_yield(&env, &mut trade, extra_units);
        token::Client::new(&env, &trade.asset).transfer(
            &cash_borrower,
            to_muxed(&env.current_contract_address()),
            &extra_units,
        );
        trade.units = trade
            .units
            .checked_add(extra_units)
            .expect("repo-dvp: overflow adding collateral");

        let mut cured = false;
        if trade.pending_margin_call {
            let config = read_asset_config(&env, &trade.asset);
            // Without a usable price the call stays open: the keeper clears it on its next
            // evaluation. Never clear a call on a price the guard does not stand behind.
            if let Some((exposure, collateral_value, state, _)) = evaluate_margin(&env, &trade, &config) {
                if !matches!(state, MarginState::MarginCall | MarginState::Liquidation) {
                    clear_margin_call(&mut trade);
                    cured = true;
                } else {
                    // Recompute shortfall with the new units; leave cure_deadline unchanged.
                    trade.margin_call_amount = compute_margin_call_amount(
                        exposure,
                        collateral_value,
                        config.thresholds.margin_call_bps,
                    );
                }
            }
        }
        write_trade(&env, &trade);
        env.events()
            .publish((symbol_short!("topup"), id), (extra_units, cured));
    }

    /// The cash borrower takes back `units` of collateral from a settled trade that is
    /// over-collateralised (PRD Phase 3 variation margin in the borrower's favour, #212). Refused
    /// while a margin call is open, on a price that is not usable for new risk, while `Repos` is
    /// paused (releasing collateral adds risk), or if the LTV after the release would reach
    /// `warning_bps`. The post-release position is valued exactly as `call_margin` values it
    /// (`evaluate_margin`: interest accrued to now, capped at maturity).
    pub fn release_excess(env: Env, cash_borrower: Address, id: u64, units: i128) {
        cash_borrower.require_auth();
        ttl::extend_instance(&env);
        pause::require_not_paused(&env, &PauseScope::Repos);
        assert!(units > 0, "repo-dvp: release amount must be positive");

        let mut trade = read_trade(&env, id);
        assert_eq!(trade.status, RepoStatus::Settled, "repo-dvp: trade is not settled");
        assert_eq!(
            trade.cash_borrower, cash_borrower,
            "repo-dvp: only the cash borrower can release excess"
        );
        assert!(
            !trade.pending_margin_call,
            "repo-dvp: cannot release with an open margin call"
        );
        assert!(
            units < trade.units,
            "repo-dvp: cannot release all collateral"
        );

        let config = read_asset_config(&env, &trade.asset);
        let mut after = trade.clone();
        after.units = trade.units - units;
        let (exposure, collateral_value, _, _) =
            evaluate_margin(&env, &after, &config).expect("repo-dvp: price is not usable");
        assert!(
            risk::ltv_bps(exposure, collateral_value) < config.thresholds.warning_bps,
            "repo-dvp: post-release LTV exceeds warning threshold"
        );

        checkpoint_yield(&env, &mut trade, -units);
        trade.units = after.units;
        write_trade(&env, &trade);
        token::Client::new(&env, &trade.asset).transfer(
            &env.current_contract_address(),
            to_muxed(&cash_borrower),
            &units,
        );
        env.events()
            .publish((symbol_short!("release"), id), units);
    }

    /// If the cash borrower has not cured an outstanding margin call by `cure_deadline`, the cash
    /// lender takes title to as much of the pledged RWA as covers what is owed and the trade
    /// closes. See the module docs for exactly what bookkeeping this does and does not do.
    ///
    /// The position is re-evaluated at default time: if the price has recovered since the call, the
    /// borrower has cured and this refuses (the keeper's `call_margin` then clears the call). The
    /// collateral is valued at the guarded price with no haircut; the lender receives
    /// `ceil(exposure / price)` units, capped at what is pledged, and any units above that go back
    /// to the borrower. If the collateral is worth less than the exposure the lender takes all of
    /// it and bears the shortfall.
    pub fn default_close(env: Env, keeper: Address, id: u64) {
        require_keeper_is(&env, &keeper);
        ttl::extend_instance(&env);

        let mut trade = read_trade(&env, id);
        if trade.status != RepoStatus::Settled {
            panic!("repo-dvp: trade is not settled");
        }
        if !trade.pending_margin_call {
            panic!("repo-dvp: no active margin call to default on");
        }
        let deadline = trade
            .cure_deadline
            .expect("repo-dvp: margin call has no cure deadline");
        if env.ledger().timestamp() < deadline {
            panic!("repo-dvp: cure window has not expired yet");
        }

        let config = read_asset_config(&env, &trade.asset);
        let (exposure, _collateral_value, state, price) = evaluate_margin(&env, &trade, &config)
            .expect("repo-dvp: price is not Ok, cannot default");
        if !matches!(state, MarginState::MarginCall | MarginState::Liquidation) {
            panic!("repo-dvp: margin call has been cured");
        }

        assert!(price > 0, "repo-dvp: guarded price is not positive");
        // Units worth `exposure` at the guarded price, rounded up so the lender is never short by
        // rounding; ceil(a / b) = (a + b - 1) / b.
        let owed_units = exposure
            .checked_mul(PRICE_SCALE)
            .expect("repo-dvp: overflow valuing the exposure")
            .checked_add(price - 1)
            .expect("repo-dvp: overflow valuing the exposure")
            / price;
        let lender_units = owed_units.min(trade.units);
        let borrower_units = trade.units - lender_units;

        let units = trade.units;
        checkpoint_yield(&env, &mut trade, -units);
        let asset_client = token::Client::new(&env, &trade.asset);
        asset_client.transfer(
            &env.current_contract_address(),
            to_muxed(&trade.cash_lender),
            &lender_units,
        );
        if borrower_units > 0 {
            asset_client.transfer(
                &env.current_contract_address(),
                to_muxed(&trade.cash_borrower),
                &borrower_units,
            );
        }

        clear_margin_call(&mut trade);
        trade.status = RepoStatus::Defaulted;
        write_trade(&env, &trade);
        release_borrower_due(&env, &trade);

        env.events()
            .publish((symbol_short!("default"), id), (lender_units, borrower_units));
    }

    /// If the cash borrower fails to repay leg 2 at maturity, the cash lender or keeper can
    /// default the trade once `now >= maturity_at + maturity_grace`. The cash lender receives
    /// units covering `total_due` at the guarded price with no haircut, capped at what is pledged,
    /// and any surplus units return to the borrower. If the collateral is worth less than `total_due`,
    /// the lender takes all units and bears the shortfall. No USDC moves.
    pub fn default_at_maturity(env: Env, caller: Address, id: u64) {
        caller.require_auth();
        ttl::extend_instance(&env);

        let mut trade = read_trade(&env, id);
        if trade.status != RepoStatus::Settled {
            panic!("repo-dvp: trade is not settled");
        }
        let is_lender = caller == trade.cash_lender;
        if !is_lender {
            let roles = access::read_roles(&env);
            if caller != roles.keeper {
                panic!("repo-dvp: caller is neither lender nor keeper");
            }
        }
        let grace = maturity_grace(&env);
        let default_after = trade
            .maturity_at
            .checked_add(grace)
            .expect("repo-dvp: overflow computing maturity grace");
        if env.ledger().timestamp() < default_after {
            panic!("repo-dvp: maturity grace period has not expired yet");
        }

        let settled_at = trade
            .settled_at
            .expect("repo-dvp: trade has no settlement time");
        let total_due = total_due(&trade, settled_at);

        let config = read_asset_config(&env, &trade.asset);
        let guarded = PriceGuardClient::new(&env, &config.price_guard).guarded_price(&trade.asset);
        if !guarded.is_usable_for_new_risk() {
            panic!("repo-dvp: price is not Ok, cannot default");
        }
        let price = guarded.value;
        assert!(price > 0, "repo-dvp: guarded price is not positive");

        // Units worth `total_due` at the guarded price, rounded up so the lender is never short by
        // rounding; ceil(a / b) = (a + b - 1) / b.
        let owed_units = total_due
            .checked_mul(PRICE_SCALE)
            .expect("repo-dvp: overflow valuing total due")
            .checked_add(price - 1)
            .expect("repo-dvp: overflow valuing total due")
            / price;
        let lender_units = owed_units.min(trade.units);
        let borrower_units = trade.units - lender_units;

        let units = trade.units;
        checkpoint_yield(&env, &mut trade, -units);
        let asset_client = token::Client::new(&env, &trade.asset);
        asset_client.transfer(
            &env.current_contract_address(),
            to_muxed(&trade.cash_lender),
            &lender_units,
        );
        if borrower_units > 0 {
            asset_client.transfer(
                &env.current_contract_address(),
                to_muxed(&trade.cash_borrower),
                &borrower_units,
            );
        }

        clear_margin_call(&mut trade);
        trade.status = RepoStatus::Defaulted;
        write_trade(&env, &trade);
        // Like `unwind` and `default_close`: this trade is closed, so its ceiling leaves the
        // borrower's outstanding leg-2 sum and the next settle approves only what is still owed.
        release_borrower_due(&env, &trade);

        env.events()
            .publish((symbol_short!("mat_def"), id), (lender_units, borrower_units));
    }

    /// Pays the yield earned on a trade's pledged units to its cash borrower and returns the units
    /// paid (#833; see the module docs). Callable by anyone, because the borrower is the only
    /// possible recipient. Works during the term and after the trade was unwound or defaulted, while
    /// `Repos` is paused and while a margin call is open: yield is not collateral, so paying it out
    /// changes no position's margin.
    pub fn claim_yield(env: Env, id: u64) -> i128 {
        ttl::extend_instance(&env);
        let mut trade = read_trade(&env, id);
        checkpoint_yield(&env, &mut trade, 0);

        // Never pay yield out of pledged units. The two only compete after an issuer clawback;
        // the unpaid part stays owed.
        let mut pool = synced_yield_pool(&env, &trade.asset);
        let asset_client = token::Client::new(&env, &trade.asset);
        let not_pledged =
            asset_client.balance(&env.current_contract_address()) - pool.pledged_units;
        let units = trade.yield_accrued.min(not_pledged);
        assert!(units > 0, "repo-dvp: no yield to claim");

        pool.reserved -= units;
        write_yield_pool(&env, &trade.asset, &pool);
        trade.yield_accrued -= units;
        write_trade(&env, &trade);
        asset_client.transfer(
            &env.current_contract_address(),
            to_muxed(&trade.cash_borrower),
            &units,
        );
        env.events().publish(
            (symbol_short!("yield"), id),
            (trade.cash_borrower.clone(), units),
        );
        units
    }

    /// Pure read: the yield owed to the trade's cash borrower right now, including what has arrived
    /// since the trade was last written.
    pub fn accrued_yield(env: Env, id: u64) -> i128 {
        ttl::extend_instance(&env);
        let trade = read_trade(&env, id);
        yield_owed(&synced_yield_pool(&env, &trade.asset), &trade)
    }

    /// Pure read: where the trade's margin stands right now. Changes nothing.
    /// Returns a zeroed `Healthy` view with `settled: false` for non-`Settled` trades,
    /// and `price_ok: false` if the asset has no `AssetConfig` or no usable price.
    pub fn margin_view(env: Env, id: u64) -> RepoMarginView {
        ttl::extend_instance(&env);
        let trade = read_trade(&env, id);
        if trade.status != RepoStatus::Settled {
            return RepoMarginView {
                exposure: 0,
                collateral_value: 0,
                ltv_bps: 0,
                state: MarginState::Healthy,
                price_ok: false,
                settled: false,
            };
        }
        let Some(config): Option<RepoAssetConfig> = env
            .storage()
            .instance()
            .get(&DataKey::AssetConfig(trade.asset.clone()))
        else {
            return RepoMarginView {
                exposure: 0,
                collateral_value: 0,
                ltv_bps: 0,
                state: MarginState::Healthy,
                price_ok: false,
                settled: true,
            };
        };
        match evaluate_margin(&env, &trade, &config) {
            Some((exposure, collateral_value, state, _)) => RepoMarginView {
                exposure,
                collateral_value,
                ltv_bps: risk::ltv_bps(exposure, collateral_value),
                state,
                price_ok: true,
                settled: true,
            },
            None => RepoMarginView {
                exposure: 0,
                collateral_value: 0,
                ltv_bps: 0,
                state: MarginState::Healthy,
                price_ok: false,
                settled: true,
            },
        }
    }

    pub fn trade(env: Env, id: u64) -> RepoTrade {
        ttl::extend_instance(&env);
        read_trade(&env, id)
    }

    /// Permissionless keep-alive, as on `PledgeVault`: anyone may pay to extend the instance, one
    /// trade's entry and, for a settled trade, the borrower's outstanding leg-2 sum. `propose` and
    /// `accept_and_settle` already give a trade a lifetime that outlasts its maturity and the
    /// unwind grace. This is for a trade that runs longer than the network lets one extension
    /// reach, and for a keeper that would rather not depend on that arithmetic.
    pub fn extend_ttl(env: Env, id: u64) {
        ttl::extend_instance(&env);
        let trade = read_trade(&env, id);
        extend_trade_ttl(&env, &trade);

        let borrower = &trade.cash_borrower;
        if trade.status == RepoStatus::Settled
            && env
                .storage()
                .persistent()
                .has(&DataKey::BorrowerDue(borrower.clone()))
        {
            extend_borrower_due_ttl(&env, borrower, read_borrower_due_expiry(&env, borrower));
        }
    }
}

#[cfg(test)]
mod test;
