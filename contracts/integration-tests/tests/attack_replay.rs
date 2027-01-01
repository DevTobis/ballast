//! The price attack replay (`scripts/attack-replay.mjs`), run against the real PriceGuard,
//! CreditLine and PledgeVault next to a lender that trusts one market price.
//!
//! The same attacker brings the same shares, asks for the same amount and moves the same market.
//! Amounts match the script's, so a change here that breaks the story breaks it there too.

use ballast_common::{
    asset::CustodyMode,
    margin::MarginThresholds,
    price::{PriceStatus, PRICE_SCALE},
};
use ballast_credit_line::{CreditLine, CreditLineClient};
use ballast_pledge_vault::{PledgeVault, PledgeVaultClient};
use ballast_price_guard::{PriceGuard, PriceGuardClient};
use ballast_replay_market::{ReplayMarket, ReplayMarketClient};
use ballast_replay_naive_pool::{ReplayNaivePool, ReplayNaivePoolClient};
use ballast_test_utils::{
    mock_price_guard::{MockPriceGuard, MockPriceGuardClient},
    mock_token::{MockToken, MockTokenClient},
};
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    Address, Bytes, BytesN, Env, Symbol,
};

const HONEST_PRICE: i128 = 10_600_000; // $1.06
const FAKE_PRICE: i128 = 106 * PRICE_SCALE;
const POOL_USDC: i128 = 100_000 * PRICE_SCALE;
const ATTACK_SHARES: i128 = 1_500 * PRICE_SCALE;
const PUMP_USDC: i128 = 9_540 * PRICE_SCALE;

struct World {
    env: Env,
    guard: PriceGuardClient<'static>,
    credit: CreditLineClient<'static>,
    vault: PledgeVaultClient<'static>,
    market: ReplayMarketClient<'static>,
    pool: ReplayNaivePoolClient<'static>,
    usdc: MockTokenClient<'static>,
    shares: MockTokenClient<'static>,
    publisher: Address,
    risk: Address,
    attacker: Address,
    honest: Address,
    attacker_line: u64,
    honest_line: u64,
    nav_key: SigningKey,
}

impl World {
    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    /// A NAV reading signed with the fund's key, exactly as the deployed guard requires.
    fn publish_nav(&self, value: i128) {
        let contract = self.guard.address.to_string();
        let mut address = [0u8; 56];
        contract.copy_into_slice(&mut address);
        let message = format!(
            "ballast-nav-v1:{}:FUND:{}:{}",
            core::str::from_utf8(&address).unwrap(),
            self.now(),
            value
        );
        let sig = self.nav_key.sign(message.as_bytes()).to_bytes();
        self.guard.publish_nav(
            &self.publisher,
            &self.shares.address,
            &value,
            &self.now(),
            &BytesN::from_array(&self.env, &sig),
        );
    }

    /// Passes on whatever the thin market says, true or not.
    fn relay_market(&self) {
        self.guard.publish_source(
            &self.publisher,
            &self.shares.address,
            &Symbol::new(&self.env, "market"),
            &self.market.price(),
            &self.now(),
        );
    }

    fn status(&self) -> PriceStatus {
        self.guard.guarded_price(&self.shares.address).status
    }

    fn tick(&self) {
        self.env.ledger().with_mut(|l| {
            l.timestamp += 5;
            l.sequence_number += 1;
        });
    }

    fn attacker_asks_ballast(&self) -> bool {
        self.credit
            .try_draw(
                &self.attacker,
                &self.attacker_line,
                &POOL_USDC,
                &self.attacker,
            )
            .is_ok()
    }

    fn honest_draws(&self, usdc: i128) -> bool {
        self.credit
            .try_draw(
                &self.honest,
                &self.honest_line,
                &(usdc * PRICE_SCALE),
                &self.honest,
            )
            .is_ok()
    }

    fn pump(&self) {
        self.market.buy(&self.attacker, &PUMP_USDC);
        assert_eq!(self.market.price(), FAKE_PRICE);
    }
}

fn world() -> World {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_800_000_000);
    env.ledger().set_sequence_number(1_000);

    let shares = MockTokenClient::new(&env, &env.register(MockToken, ()));
    let usdc = MockTokenClient::new(&env, &env.register(MockToken, ()));
    let guard = PriceGuardClient::new(&env, &env.register(PriceGuard, ()));
    let credit = CreditLineClient::new(&env, &env.register(CreditLine, ()));
    let vault = PledgeVaultClient::new(&env, &env.register(PledgeVault, ()));
    let market = ReplayMarketClient::new(
        &env,
        &env.register(ReplayMarket, (&shares.address, &usdc.address)),
    );
    let pool = ReplayNaivePoolClient::new(
        &env,
        &env.register(
            ReplayNaivePool,
            (&market.address, &shares.address, &usdc.address, 7_500u32),
        ),
    );

    let [admin, pauser, keeper, publisher, risk, lender, attacker, honest] =
        core::array::from_fn(|_| Address::generate(&env));
    guard.initialize(&admin, &pauser, &keeper, &publisher, &risk);
    credit.initialize(&admin, &pauser, &keeper, &publisher, &risk);
    vault.initialize(&admin, &pauser, &keeper, &publisher, &risk);

    let nav_key = SigningKey::from_bytes(&[7u8; 32]);
    guard.configure_asset(&admin, &shares.address, &50, &100, &86_400, &100, &46_800);
    guard.configure_source(
        &admin,
        &shares.address,
        &Symbol::new(&env, "market"),
        &true,
    );
    guard.configure_issuer_key(
        &admin,
        &shares.address,
        &Bytes::from_slice(&env, b"FUND"),
        &BytesN::from_array(&env, &nav_key.verifying_key().to_bytes()),
    );
    credit.configure_asset(
        &admin,
        &shares.address,
        &guard.address,
        &usdc.address,
        &500,
        &MarginThresholds {
            warning_bps: 7_000,
            margin_call_bps: 8_000,
            liquidation_bps: 9_000,
        },
    );
    vault.configure_asset(
        &admin,
        &shares.address,
        &credit.address,
        &CustodyMode::Escrow,
    );
    credit.set_vault(&admin, &vault.address);

    usdc.mint(&lender, &(300_000 * PRICE_SCALE));
    usdc.mint(&attacker, &PUMP_USDC);
    shares.mint(&lender, &(1_000 * PRICE_SCALE));
    shares.mint(&attacker, &(2 * ATTACK_SHARES));
    shares.mint(&honest, &(2_000 * PRICE_SCALE));
    market.seed(&lender, &(1_000 * PRICE_SCALE), &(1_060 * PRICE_SCALE));
    pool.fund(&lender, &POOL_USDC);

    let open = |borrower: &Address, limit: i128, pledge: i128| {
        let line = credit.open(
            &lender,
            borrower,
            &shares.address,
            &limit,
            &0,
            &0,
            &86_400,
            &BytesN::from_array(&env, &[1u8; 32]),
        );
        credit.fund(&lender, &line, &limit);
        vault.pledge(borrower, &line, &shares.address, &pledge);
        line
    };
    let attacker_line = open(&attacker, POOL_USDC, ATTACK_SHARES);
    let honest_line = open(&honest, 1_000 * PRICE_SCALE, 2_000 * PRICE_SCALE);

    let w = World {
        env,
        guard,
        credit,
        vault,
        market,
        pool,
        usdc,
        shares,
        publisher,
        risk,
        attacker,
        honest,
        attacker_line,
        honest_line,
        nav_key,
    };
    w.publish_nav(HONEST_PRICE);
    w.relay_market();
    assert_eq!(w.status(), PriceStatus::Ok);
    assert!(w.honest_draws(500));
    w.tick();
    w
}

#[test]
fn one_faked_market_empties_the_naive_pool_and_gets_nothing_from_ballast() {
    let w = world();
    w.pump();

    w.pool.borrow(&w.attacker, &ATTACK_SHARES, &POOL_USDC);
    assert_eq!(w.pool.available(), 0);
    assert_eq!(w.usdc.balance(&w.attacker), POOL_USDC);

    let held = w.usdc.balance(&w.credit.address);
    w.relay_market();
    let guarded = w.guard.guarded_price(&w.shares.address);
    assert_eq!(guarded.status, PriceStatus::Degraded);
    assert_eq!(guarded.value, HONEST_PRICE);
    assert!(!w.attacker_asks_ballast());
    assert_eq!(w.usdc.balance(&w.credit.address), held);
    assert_eq!(w.credit.debt_of(&w.attacker_line), 0);
}

/// The control. With a guard that believes the fake price, CreditLine pays the attacker: the draw
/// is well-formed and inside every other limit, so PriceGuard alone is what stops it above.
#[test]
fn the_same_draw_goes_through_if_the_guard_believes_the_fake_price() {
    let w = world();
    let gullible = MockPriceGuardClient::new(&w.env, &w.env.register(MockPriceGuard, ()));
    gullible.set_price(&w.shares.address, &FAKE_PRICE, &PriceStatus::Ok, &w.now());
    w.credit.configure_asset(
        &w.attacker, // unused: the stored admin is what is checked
        &w.shares.address,
        &gullible.address,
        &w.usdc.address,
        &500,
        &MarginThresholds {
            warning_bps: 7_000,
            margin_call_bps: 8_000,
            liquidation_bps: 9_000,
        },
    );
    assert!(w.attacker_asks_ballast());
    assert_eq!(w.credit.debt_of(&w.attacker_line), POOL_USDC);
}

#[test]
fn both_sources_faked_halts_the_price_until_a_person_reopens_it() {
    let w = world();
    w.pump();
    w.relay_market();
    // The attacker also has the fund's signing key, so the two sources now agree on the lie.
    w.publish_nav(FAKE_PRICE);
    let guarded = w.guard.guarded_price(&w.shares.address);
    assert_eq!(guarded.status, PriceStatus::Halted);
    assert_eq!(guarded.value, HONEST_PRICE);
    assert!(!w.attacker_asks_ballast());

    // The attacker unwinds and every source tells the truth again. The halt stays.
    w.tick();
    w.market.sell(&w.attacker, &(900 * PRICE_SCALE));
    w.relay_market();
    w.publish_nav(HONEST_PRICE);
    assert_eq!(w.status(), PriceStatus::Halted);
    assert!(!w.honest_draws(100));

    w.guard.confirm_halt_cleared(&w.risk, &w.shares.address);
    let reopened = w.guard.guarded_price(&w.shares.address);
    assert_eq!(reopened.status, PriceStatus::Ok);
    assert_eq!(reopened.value, HONEST_PRICE);
    assert!(w.honest_draws(100));
    assert!(!w.attacker_asks_ballast());
}

/// Order must not matter: a stolen NAV key used before the market is moved gets no further.
#[test]
fn faking_the_fund_price_first_is_refused_too() {
    let w = world();
    w.publish_nav(FAKE_PRICE);
    assert_eq!(w.status(), PriceStatus::Degraded);
    assert!(!w.attacker_asks_ballast());
    w.pump();
    w.relay_market();
    assert_eq!(w.status(), PriceStatus::Halted);
    assert!(!w.attacker_asks_ballast());
}

/// Stopping new loans must not trap people who already have one.
#[test]
fn an_honest_borrower_can_repay_and_leave_during_the_attack() {
    let w = world();
    w.pump();
    w.relay_market();
    w.publish_nav(FAKE_PRICE);
    assert_eq!(w.status(), PriceStatus::Halted);

    w.credit
        .repay(&w.honest, &w.honest_line, &(500 * PRICE_SCALE));
    assert_eq!(w.credit.debt_of(&w.honest_line), 0);
    w.vault.release(
        &w.honest,
        &w.honest_line,
        &w.shares.address,
        &(2_000 * PRICE_SCALE),
    );
    assert_eq!(w.shares.balance(&w.honest), 2_000 * PRICE_SCALE);
}

/// One faked market clears by itself once it reads true again: no halt, nobody to call.
#[test]
fn a_single_faked_market_recovers_without_a_person() {
    let w = world();
    w.pump();
    w.relay_market();
    assert_eq!(w.status(), PriceStatus::Degraded);
    w.tick();
    w.market.sell(&w.attacker, &(900 * PRICE_SCALE));
    w.relay_market();
    assert_eq!(w.status(), PriceStatus::Ok);
    assert!(w.honest_draws(100));
}
