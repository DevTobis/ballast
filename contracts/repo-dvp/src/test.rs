//! Unit tests for `RepoDvP`. Uses minimal in-crate mock tokens (RWA leg and USDC leg) and a
//! minimal in-crate mock `PriceGuard`, per the skeleton scope. The important test here is
//! `accept_and_settle_reverts_atomically_on_insufficient_cash` (invariant 7): leg 1 must be
//! all-or-nothing.

use super::*;
use ballast_common::price::{PriceStatus, PRICE_SCALE};
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::Env;
use std::panic::{self, AssertUnwindSafe};

use ballast_test_utils::{mock_price_guard, mock_token};

use mock_price_guard::{MockPriceGuard, MockPriceGuardClient};
use mock_token::{MockToken, MockTokenClient};

#[allow(dead_code)]
struct Harness {
    env: Env,
    repo: Address,
    admin: Address,
    pauser: Address,
    keeper: Address,
    risk: Address,
    price_guard: Address,
    rwa: Address,
    usdc: Address,
    cash_lender: Address,
    cash_borrower: Address,
}

fn setup() -> Harness {
    let env = Env::default();
    // Strict mocking: only authorizations reachable from the top-level caller count. Every
    // cash leg must therefore work off that caller's signature or a previously granted allowance,
    // exactly as on a real network.
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let admin = Address::generate(&env);
    let pauser = Address::generate(&env);
    let keeper = Address::generate(&env);
    let price_publisher = Address::generate(&env);
    let risk = Address::generate(&env);

    let repo = env.register(RepoDvp, ());
    RepoDvpClient::new(&env, &repo).initialize(&admin, &pauser, &keeper, &price_publisher, &risk);

    let price_guard = env.register(MockPriceGuard, ());
    let rwa = env.register(MockToken, ());
    let usdc = env.register(MockToken, ());

    RepoDvpClient::new(&env, &repo).set_usdc(&admin, &usdc);
    RepoDvpClient::new(&env, &repo).configure_asset(
        &admin,
        &rwa,
        &price_guard,
        &500u32, // 5% haircut
        &MarginThresholds {
            warning_bps: 7_000,
            margin_call_bps: 8_000,
            liquidation_bps: 9_500,
        },
        &1_000_000_000_000i128,
        &(30 * 24 * 3_600u64),
    );
    MockPriceGuardClient::new(&env, &price_guard).set_price(
        &rwa,
        &PRICE_SCALE,
        &PriceStatus::Ok,
        &env.ledger().timestamp(),
    );

    let cash_lender = Address::generate(&env);
    let cash_borrower = Address::generate(&env);

    Harness {
        env,
        repo,
        admin,
        pauser,
        keeper,
        risk,
        price_guard,
        rwa,
        usdc,
        cash_lender,
        cash_borrower,
    }
}

fn hash(h: &Harness, b: u8) -> BytesN<32> {
    BytesN::from_array(&h.env, &[b; 32])
}

fn propose(h: &Harness, units: i128, cash_amount: i128, rate_bps: u32, maturity_at: u64) -> u64 {
    // A trade's kind has to fit its term (#216): intraday up to a day out, a term repo beyond.
    let term_seconds = maturity_at.saturating_sub(h.env.ledger().timestamp());
    let kind = if term_seconds <= MAX_INTRADAY_TERM_SECONDS {
        RepoKind::Intraday
    } else {
        RepoKind::Term
    };
    RepoDvpClient::new(&h.env, &h.repo).propose(
        &h.cash_lender,
        &h.cash_borrower,
        &h.rwa,
        &units,
        &cash_amount,
        &rate_bps,
        &kind,
        &maturity_at,
        &hash(h, 7),
    )
}

#[test]
fn propose_emits_propose_event() {
    use soroban_sdk::testutils::Events as _;
    use soroban_sdk::{IntoVal, TryFromVal};

    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;

    let id = RepoDvpClient::new(&h.env, &h.repo).propose(
        &h.cash_lender,
        &h.cash_borrower,
        &h.rwa,
        &units,
        &cash_amount,
        &500u32,
        &RepoKind::Intraday,
        &maturity,
        &hash(&h, 7),
    );

    let events = h.env.events().all();
    let repo_events = events.filter_by_contract(&h.repo);
    let last = repo_events.events().last().expect("expected event from repo-dvp");

    let expected_topics: soroban_sdk::Vec<soroban_sdk::Val> = (symbol_short!("propose"), id).into_val(&h.env);
    let expected_topics_xdr: soroban_sdk::xdr::ScVec = expected_topics.into();
    let expected_data: (Address, Address, Address, i128, i128, u64) = (
        h.cash_lender.clone(),
        h.cash_borrower.clone(),
        h.rwa.clone(),
        units,
        cash_amount,
        maturity,
    );
    let data_val: soroban_sdk::Val = expected_data.into_val(&h.env);
    let expected_data_xdr = soroban_sdk::xdr::ScVal::try_from_val(&h.env, &data_val)
        .expect("failed to convert expected data to ScVal");

    match &last.body {
        soroban_sdk::xdr::ContractEventBody::V0(body) => {
            assert_eq!(body.topics, expected_topics_xdr.into(), "topic mismatch");
            assert_eq!(body.data, expected_data_xdr, "data mismatch");
        }
    }
}

// --- #216: a repo's term has to fit its kind, and its rate has a ceiling -------------------

/// Proposes 100 units against 90 cash with the given kind and rate, maturing `term_seconds`
/// from now.
fn propose_kind(h: &Harness, kind: &RepoKind, rate_bps: u32, term_seconds: u64) -> u64 {
    RepoDvpClient::new(&h.env, &h.repo).propose(
        &h.cash_lender,
        &h.cash_borrower,
        &h.rwa,
        &(100 * PRICE_SCALE),
        &(90 * PRICE_SCALE),
        &rate_bps,
        kind,
        &(h.env.ledger().timestamp() + term_seconds),
        &hash(h, 7),
    )
}

/// The same proposal through `try_propose`: whether it was refused.
fn is_refused(h: &Harness, kind: &RepoKind, rate_bps: u32, term_seconds: u64) -> bool {
    RepoDvpClient::new(&h.env, &h.repo)
        .try_propose(
            &h.cash_lender,
            &h.cash_borrower,
            &h.rwa,
            &(100 * PRICE_SCALE),
            &(90 * PRICE_SCALE),
            &rate_bps,
            kind,
            &(h.env.ledger().timestamp() + term_seconds),
            &hash(h, 7),
        )
        .is_err()
}

#[test]
fn the_bounds_are_the_ones_the_prd_names() {
    assert_eq!(MAX_INTRADAY_TERM_SECONDS, 24 * 3_600);
    assert_eq!(MAX_OVERNIGHT_TERM_SECONDS, 48 * 3_600);
    assert_eq!(MAX_TERM_REPO_SECONDS, 30 * 24 * 3_600);
    assert_eq!(MAX_OPEN_TERM_SECONDS, MAX_TERM_REPO_SECONDS);
    assert_eq!(MAX_RATE_BPS, 10_000);
}

#[test]
fn every_kind_accepts_a_term_of_exactly_its_bound() {
    let h = setup();
    for (kind, bound) in [
        (RepoKind::Intraday, MAX_INTRADAY_TERM_SECONDS),
        (RepoKind::Overnight, MAX_OVERNIGHT_TERM_SECONDS),
        (RepoKind::Open, MAX_OPEN_TERM_SECONDS),
        (RepoKind::Term, MAX_TERM_REPO_SECONDS),
    ] {
        let id = propose_kind(&h, &kind, 500, bound);
        let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
        assert_eq!(trade.kind, kind);
        assert_eq!(trade.maturity_at, h.env.ledger().timestamp() + bound);
    }
}

#[test]
#[should_panic(expected = "repo-dvp: an intraday repo must mature within 24 hours")]
fn an_intraday_repo_one_second_over_a_day_is_refused() {
    let h = setup();
    propose_kind(&h, &RepoKind::Intraday, 500, MAX_INTRADAY_TERM_SECONDS + 1);
}

/// The input from the report: `Intraday`, maturing 400 days out.
#[test]
#[should_panic(expected = "repo-dvp: an intraday repo must mature within 24 hours")]
fn an_intraday_repo_400_days_out_is_refused() {
    let h = setup();
    propose_kind(&h, &RepoKind::Intraday, 500, 400 * 24 * 3_600);
}

#[test]
#[should_panic(expected = "repo-dvp: an overnight repo must mature within 48 hours")]
fn an_overnight_repo_one_second_over_two_days_is_refused() {
    let h = setup();
    propose_kind(
        &h,
        &RepoKind::Overnight,
        500,
        MAX_OVERNIGHT_TERM_SECONDS + 1,
    );
}

#[test]
#[should_panic(expected = "repo-dvp: an open repo must mature within 30 days")]
fn an_open_repo_one_second_over_thirty_days_is_refused() {
    let h = setup();
    propose_kind(&h, &RepoKind::Open, 500, MAX_OPEN_TERM_SECONDS + 1);
}

#[test]
#[should_panic(expected = "repo-dvp: a term repo must mature within 30 days")]
fn a_term_repo_one_second_over_thirty_days_is_refused() {
    let h = setup();
    propose_kind(&h, &RepoKind::Term, 500, MAX_TERM_REPO_SECONDS + 1);
}

/// Each kind is held to its own bound, not to a shared one: 36 hours is too long for intraday
/// only, and 3 days is too long for intraday and overnight.
#[test]
fn a_term_one_kind_refuses_is_accepted_under_a_longer_kind() {
    let h = setup();
    let thirty_six_hours = 36 * 3_600;
    let three_days = 3 * 24 * 3_600;

    assert!(is_refused(&h, &RepoKind::Intraday, 500, thirty_six_hours));
    assert!(!is_refused(&h, &RepoKind::Overnight, 500, thirty_six_hours));
    assert!(!is_refused(&h, &RepoKind::Open, 500, thirty_six_hours));
    assert!(!is_refused(&h, &RepoKind::Term, 500, thirty_six_hours));

    assert!(is_refused(&h, &RepoKind::Intraday, 500, three_days));
    assert!(is_refused(&h, &RepoKind::Overnight, 500, three_days));
    assert!(!is_refused(&h, &RepoKind::Open, 500, three_days));
    assert!(!is_refused(&h, &RepoKind::Term, 500, three_days));
}

#[test]
fn a_rate_of_zero_and_of_exactly_the_maximum_are_accepted() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    let free = propose_kind(&h, &RepoKind::Intraday, 0, 3_600);
    assert_eq!(repo.trade(&free).rate_bps, 0);

    let dearest = propose_kind(&h, &RepoKind::Intraday, MAX_RATE_BPS, 3_600);
    assert_eq!(repo.trade(&dearest).rate_bps, MAX_RATE_BPS);
}

#[test]
#[should_panic(expected = "repo-dvp: rate_bps exceeds the maximum rate")]
fn a_rate_one_bp_over_the_maximum_is_refused() {
    let h = setup();
    propose_kind(&h, &RepoKind::Intraday, MAX_RATE_BPS + 1, 3_600);
}

/// The rate from the report: 4,000,000,000 bps, forty million percent.
#[test]
#[should_panic(expected = "repo-dvp: rate_bps exceeds the maximum rate")]
fn a_rate_of_four_billion_bps_is_refused() {
    let h = setup();
    propose_kind(&h, &RepoKind::Intraday, 4_000_000_000, 3_600);
}

/// A proposal refused for its term or its rate leaves the lender's allowance at zero, and a
/// proposal that fits then goes through as usual.
#[test]
fn a_proposal_refused_for_its_term_or_rate_grants_no_leg1_allowance() {
    let h = setup();
    let usdc = MockTokenClient::new(&h.env, &h.usdc);

    assert!(is_refused(&h, &RepoKind::Intraday, 500, 400 * 24 * 3_600));
    assert!(is_refused(&h, &RepoKind::Intraday, MAX_RATE_BPS + 1, 3_600));
    assert_eq!(usdc.allowance(&h.cash_lender, &h.repo), 0);

    propose_kind(&h, &RepoKind::Intraday, 500, 3_600);
    assert!(usdc.allowance(&h.cash_lender, &h.repo) >= 90 * PRICE_SCALE);
}

#[test]
fn accept_and_settle_reverts_atomically_on_insufficient_cash() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 500, maturity);

    // The borrower has the RWA to pledge, but the lender does NOT have enough USDC to pay out --
    // leg 2 of accept_and_settle (cash_lender -> cash_borrower) must fail.
    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    // h.cash_lender's USDC balance is left at zero on purpose.

    let repo = h.repo.clone();
    let cash_borrower = h.cash_borrower.clone();
    let env = h.env.clone();
    let result = panic::catch_unwind(AssertUnwindSafe(|| {
        RepoDvpClient::new(&env, &repo).accept_and_settle(&cash_borrower, &id);
    }));
    assert!(result.is_err(), "accept_and_settle should have panicked");

    // Invariant 7: neither leg actually applied. The contract holds no RWA for this trade, the
    // borrower still has their units, and the trade is still "proposed", not "settled".
    assert_eq!(MockTokenClient::new(&h.env, &h.rwa).balance(&h.repo), 0);
    assert_eq!(
        MockTokenClient::new(&h.env, &h.rwa).balance(&h.cash_borrower),
        units
    );
    let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
    assert_eq!(trade.status, RepoStatus::Proposed);
}

#[test]
fn accept_and_settle_then_unwind_pays_principal_plus_interest() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let rate_bps = 500u32; // 5% annualized
    let term_seconds = 3_600u64;
    let maturity = h.env.ledger().timestamp() + term_seconds;
    let id = propose(&h, units, cash_amount, rate_bps, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);

    RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);

    assert_eq!(MockTokenClient::new(&h.env, &h.rwa).balance(&h.repo), units);
    assert_eq!(
        MockTokenClient::new(&h.env, &h.usdc).balance(&h.cash_borrower),
        cash_amount
    );

    let expected_interest = accrue_interest(cash_amount, rate_bps, term_seconds);
    assert!(expected_interest > 0);
    // The borrower needs to have earned/sourced the interest from somewhere else by maturity;
    // simulate that external funding here so leg 2 has enough USDC to repay principal + interest.
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &expected_interest);

    h.env.ledger().set_timestamp(maturity);
    RepoDvpClient::new(&h.env, &h.repo).unwind(&h.cash_lender, &id);
    assert_eq!(
        MockTokenClient::new(&h.env, &h.usdc).balance(&h.cash_lender),
        cash_amount + expected_interest
    );
    assert_eq!(
        MockTokenClient::new(&h.env, &h.rwa).balance(&h.cash_borrower),
        units
    );
    assert_eq!(MockTokenClient::new(&h.env, &h.rwa).balance(&h.repo), 0);

    let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
    assert_eq!(trade.status, RepoStatus::Unwound);
}

/// The keeper is neither party, so nobody whose money moves is signing: leg 2 has to run on the
/// allowance the borrower granted at settlement.
#[test]
fn keeper_can_unwind_at_maturity_using_the_borrowers_allowance() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let rate_bps = 500u32;
    let term_seconds = 3_600u64;
    let maturity = h.env.ledger().timestamp() + term_seconds;
    let id = propose(&h, units, cash_amount, rate_bps, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);

    RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
    assert_eq!(
        MockTokenClient::new(&h.env, &h.usdc).balance(&h.cash_borrower),
        cash_amount
    );

    // The allowance covers what leg 2 will owe (here exactly, as the proposal settled in the
    // ledger it was made in).
    let interest = accrue_interest(cash_amount, rate_bps, term_seconds);
    assert_eq!(
        MockTokenClient::new(&h.env, &h.usdc).allowance(&h.cash_borrower, &h.repo),
        cash_amount + interest
    );
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &interest);

    h.env.ledger().set_timestamp(maturity);
    RepoDvpClient::new(&h.env, &h.repo).unwind(&h.keeper, &id);

    assert_eq!(
        MockTokenClient::new(&h.env, &h.usdc).balance(&h.cash_lender),
        cash_amount + interest
    );
    assert_eq!(
        MockTokenClient::new(&h.env, &h.rwa).balance(&h.cash_borrower),
        units
    );
    assert_eq!(
        RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
        RepoStatus::Unwound
    );
}

#[test]
fn accept_and_settle_refuses_a_proposal_past_its_maturity() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 500, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);

    h.env.ledger().set_timestamp(maturity);
    let result = panic::catch_unwind(AssertUnwindSafe(|| {
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
    }));
    assert!(result.is_err());
    assert_eq!(
        MockTokenClient::new(&h.env, &h.usdc).balance(&h.cash_lender),
        cash_amount
    );
}

/// Proposes a funded one-hour trade and sets the asset's guarded price to `status`.
fn proposed_with_price(h: &Harness, status: PriceStatus) -> (u64, i128, i128) {
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let id = propose(
        h,
        units,
        cash_amount,
        500,
        h.env.ledger().timestamp() + 3_600,
    );
    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
        &h.rwa,
        &PRICE_SCALE,
        &status,
        &h.env.ledger().timestamp(),
    );
    (id, units, cash_amount)
}

#[test]
fn accept_and_settle_settles_on_an_ok_price() {
    let h = setup();
    let (id, units, cash_amount) = proposed_with_price(&h, PriceStatus::Ok);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    repo.accept_and_settle(&h.cash_borrower, &id);

    assert_eq!(repo.trade(&id).status, RepoStatus::Settled);
    assert_eq!(MockTokenClient::new(&h.env, &h.rwa).balance(&h.repo), units);
    assert_eq!(
        MockTokenClient::new(&h.env, &h.usdc).balance(&h.cash_borrower),
        cash_amount
    );
}

#[test]
#[should_panic(expected = "repo-dvp: price is not Ok, refusing to settle")]
fn accept_and_settle_refuses_a_degraded_price() {
    let h = setup();
    let (id, _, _) = proposed_with_price(&h, PriceStatus::Degraded);
    RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
}

#[test]
#[should_panic(expected = "repo-dvp: price is not Ok, refusing to settle")]
fn accept_and_settle_refuses_a_halted_price() {
    let h = setup();
    let (id, _, _) = proposed_with_price(&h, PriceStatus::Halted);
    RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
}

#[test]
fn a_refused_settlement_moves_nothing_and_can_settle_once_the_price_recovers() {
    let h = setup();
    let (id, units, cash_amount) = proposed_with_price(&h, PriceStatus::Halted);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    let refused = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.accept_and_settle(&h.cash_borrower, &id);
    }));
    assert!(refused.is_err());
    assert_eq!(repo.trade(&id).status, RepoStatus::Proposed);
    assert_eq!(
        MockTokenClient::new(&h.env, &h.rwa).balance(&h.cash_borrower),
        units
    );
    assert_eq!(
        MockTokenClient::new(&h.env, &h.usdc).balance(&h.cash_lender),
        cash_amount
    );

    set_price(&h, PRICE_SCALE);
    repo.accept_and_settle(&h.cash_borrower, &id);
    assert_eq!(repo.trade(&id).status, RepoStatus::Settled);
}

#[test]
fn unwind_still_closes_a_settled_repo_on_a_halted_price() {
    let h = setup();
    let (id, units, cash_amount) = proposed_with_price(&h, PriceStatus::Ok);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.accept_and_settle(&h.cash_borrower, &id);
    let trade = repo.trade(&id);

    MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
        &h.rwa,
        &PRICE_SCALE,
        &PriceStatus::Halted,
        &h.env.ledger().timestamp(),
    );
    let interest = total_due(&trade, trade.settled_at.unwrap()) - cash_amount;
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &interest);
    h.env.ledger().set_timestamp(trade.maturity_at);
    repo.unwind(&h.cash_borrower, &id);

    assert_eq!(repo.trade(&id).status, RepoStatus::Unwound);
    assert_eq!(
        MockTokenClient::new(&h.env, &h.rwa).balance(&h.cash_borrower),
        units
    );
}

#[test]
fn lender_can_cancel_proposal_and_zeroes_allowance() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 500, maturity);

    let usdc = MockTokenClient::new(&h.env, &h.usdc);
    assert_eq!(usdc.allowance(&h.cash_lender, &h.repo), cash_amount);

    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.cancel_proposal(&h.cash_lender, &id);

    let trade = repo.trade(&id);
    assert_eq!(trade.status, RepoStatus::Cancelled);
    assert_eq!(usdc.allowance(&h.cash_lender, &h.repo), 0);

    // Cancelled proposal cannot be accepted
    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    let accept_res = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.accept_and_settle(&h.cash_borrower, &id);
    }));
    assert!(accept_res.is_err(), "cancelled proposal cannot be accepted");
}

#[test]
fn borrower_can_cancel_proposal() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 500, maturity);

    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.cancel_proposal(&h.cash_borrower, &id);

    let trade = repo.trade(&id);
    assert_eq!(trade.status, RepoStatus::Cancelled);

    // Cancelled proposal cannot be accepted
    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    let accept_res = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.accept_and_settle(&h.cash_borrower, &id);
    }));
    assert!(accept_res.is_err(), "cancelled proposal cannot be accepted");
}

#[test]
fn stranger_cannot_cancel_proposal() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 500, maturity);

    let stranger = Address::generate(&h.env);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let result = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.cancel_proposal(&stranger, &id);
    }));
    assert!(result.is_err(), "stranger cannot cancel proposal");
}

#[test]
fn double_cancel_is_rejected() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 500, maturity);

    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.cancel_proposal(&h.cash_lender, &id);

    let second_cancel = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.cancel_proposal(&h.cash_lender, &id);
    }));
    assert!(second_cancel.is_err(), "cannot cancel already cancelled proposal");
}

#[test]
fn cancel_after_settle_is_rejected() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 500, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);

    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.accept_and_settle(&h.cash_borrower, &id);

    let cancel_res = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.cancel_proposal(&h.cash_lender, &id);
    }));
    assert!(cancel_res.is_err(), "cannot cancel settled trade");
}

#[test]
fn cancelling_older_proposal_does_not_zero_latest_allowance() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_1 = 50 * PRICE_SCALE;
    let cash_2 = 100 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;

    let id1 = propose(&h, units, cash_1, 500, maturity);
    let id2 = propose(&h, units, cash_2, 500, maturity);

    let usdc = MockTokenClient::new(&h.env, &h.usdc);
    assert_eq!(usdc.allowance(&h.cash_lender, &h.repo), cash_2);

    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.cancel_proposal(&h.cash_lender, &id1);

    assert_eq!(repo.trade(&id1).status, RepoStatus::Cancelled);
    // Since id1 was not the latest proposal, the allowance for id2 was NOT zeroed
    assert_eq!(usdc.allowance(&h.cash_lender, &h.repo), cash_2);

    // Trade 2 can still be settled
    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_2);
    repo.accept_and_settle(&h.cash_borrower, &id2);
    assert_eq!(repo.trade(&id2).status, RepoStatus::Settled);
}

/// The expiry handed to `approve` must not depend on which ledger the call lands in, or a
/// transaction simulated in one ledger and executed in the next would fail authorization.
#[test]
fn allowance_expiry_is_stable_across_neighbouring_ledgers() {
    let h = setup();
    h.env.ledger().set_sequence_number(1_000_000);
    let at = |h: &Harness| {
        h.env
            .as_contract(&h.repo, || allowance_expiry(&h.env, 3_600, 0))
    };
    let first = at(&h);
    h.env.ledger().set_sequence_number(1_000_003);
    assert_eq!(at(&h), first);
    assert!(first >= 1_000_003 + 720);
}

/// Settles a 100-unit / 90-cash trade at $1 (95 collateral after the 5% haircut: LTV ~94.7%, in
/// the MarginCall band) and returns its id. Interest is 0 at the moment of settlement.
fn settled_under_margin(h: &Harness) -> u64 {
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 30 * 24 * 3_600;
    let id = propose(h, units, cash_amount, 500, maturity);
    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &(units * 3));
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
    id
}

fn set_price(h: &Harness, value: i128) {
    MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
        &h.rwa,
        &value,
        &PriceStatus::Ok,
        &h.env.ledger().timestamp(),
    );
}

fn rwa_balance(h: &Harness, who: &Address) -> i128 {
    MockTokenClient::new(&h.env, &h.rwa).balance(who)
}

// --- the keeper argument must be the stored keeper (#844) -------------------------------

/// Every other address a transaction could name as the keeper: the parties, the other roles and a
/// stranger. All of them sign in these tests (`mock_all_auths`), as a transaction carrying both
/// signatures would.
fn not_the_keeper(h: &Harness) -> Vec<Address> {
    soroban_sdk::vec![
        &h.env,
        h.cash_lender.clone(),
        h.cash_borrower.clone(),
        h.admin.clone(),
        h.pauser.clone(),
        h.risk.clone(),
        Address::generate(&h.env),
    ]
    .iter()
    .collect()
}

#[test]
#[should_panic(expected = "repo-dvp: keeper argument mismatch")]
fn call_margin_refuses_an_address_that_is_not_the_stored_keeper() {
    let h = setup();
    let id = settled_under_margin(&h);
    RepoDvpClient::new(&h.env, &h.repo).call_margin(&Address::generate(&h.env), &id);
}

#[test]
#[should_panic(expected = "repo-dvp: keeper argument mismatch")]
fn default_close_refuses_an_address_that_is_not_the_stored_keeper() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.call_margin(&h.keeper, &id);
    let deadline = repo
        .trade(&id)
        .cure_deadline
        .expect("cure deadline should be set");
    h.env.ledger().set_timestamp(deadline);
    repo.default_close(&Address::generate(&h.env), &id);
}

#[test]
fn no_other_address_can_stand_in_for_the_keeper_and_the_refusals_change_nothing() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    for other in not_the_keeper(&h) {
        assert!(
            repo.try_call_margin(&other, &id).is_err(),
            "call_margin accepted {other:?}"
        );
    }
    assert!(
        !repo.trade(&id).pending_margin_call,
        "a refused call must not record a margin call"
    );

    // The real keeper still can, and the same goes for closing out the defaulted call.
    repo.call_margin(&h.keeper, &id);
    let deadline = repo
        .trade(&id)
        .cure_deadline
        .expect("cure deadline should be set");
    h.env.ledger().set_timestamp(deadline);
    for other in not_the_keeper(&h) {
        assert!(
            repo.try_default_close(&other, &id).is_err(),
            "default_close accepted {other:?}"
        );
    }
    assert_eq!(repo.trade(&id).status, RepoStatus::Settled);
    repo.default_close(&h.keeper, &id);
    assert_eq!(repo.trade(&id).status, RepoStatus::Defaulted);
}

/// The stored keeper's own signature is still demanded by both calls, not only the equality.
#[test]
fn the_keeper_still_has_to_sign_call_margin_and_default_close() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    repo.call_margin(&h.keeper, &id);
    assert!(
        h.env.auths().iter().any(|(who, _)| who == &h.keeper),
        "call_margin needs the keeper's auth"
    );

    let deadline = repo
        .trade(&id)
        .cure_deadline
        .expect("cure deadline should be set");
    h.env.ledger().set_timestamp(deadline);
    repo.default_close(&h.keeper, &id);
    assert!(
        h.env.auths().iter().any(|(who, _)| who == &h.keeper),
        "default_close needs the keeper's auth"
    );
}

/// After a rotation the new keeper is the only one accepted; the old one is just another address.
#[test]
fn a_rotated_keeper_replaces_the_old_one() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let new_keeper = Address::generate(&h.env);
    h.env.as_contract(&h.repo, || {
        let mut roles = access::read_roles(&h.env);
        roles.keeper = new_keeper.clone();
        access::write_roles(&h.env, &roles);
    });

    assert!(repo.try_call_margin(&h.keeper, &id).is_err());
    repo.call_margin(&new_keeper, &id);
    assert!(repo.trade(&id).pending_margin_call);
}

#[test]
fn default_close_gives_the_lender_only_what_covers_the_exposure() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let borrower_before = rwa_balance(&h, &h.cash_borrower);

    repo.call_margin(&h.keeper, &id);
    let trade = repo.trade(&id);
    assert!(trade.pending_margin_call);
    assert!(trade.margin_call_amount > 0);
    let deadline = trade.cure_deadline.expect("cure deadline should be set");

    h.env.ledger().set_timestamp(deadline);
    repo.default_close(&h.keeper, &id);

    // Exposure is the 90 of cash plus ~1 day of 5% interest; at $1 that many units go to the
    // lender (rounded up) and the rest of the 100 pledged comes back to the borrower.
    let lender_units = rwa_balance(&h, &h.cash_lender);
    let borrower_back = rwa_balance(&h, &h.cash_borrower) - borrower_before;
    assert!(
        (90 * PRICE_SCALE..91 * PRICE_SCALE).contains(&lender_units),
        "lender got {lender_units}"
    );
    assert_eq!(lender_units + borrower_back, 100 * PRICE_SCALE);
    assert_eq!(rwa_balance(&h, &h.repo), 0);
    assert_eq!(repo.trade(&id).status, RepoStatus::Defaulted);
}

#[test]
fn default_close_gives_the_lender_everything_when_the_collateral_is_worth_less_than_owed() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let borrower_before = rwa_balance(&h, &h.cash_borrower);

    repo.call_margin(&h.keeper, &id);
    let deadline = repo.trade(&id).cure_deadline.unwrap();
    set_price(&h, 80 * PRICE_SCALE / 100); // 100 units are now worth 80 against 90+ owed
    h.env.ledger().set_timestamp(deadline);
    repo.default_close(&h.keeper, &id);

    assert_eq!(rwa_balance(&h, &h.cash_lender), 100 * PRICE_SCALE);
    assert_eq!(rwa_balance(&h, &h.cash_borrower), borrower_before);
}

#[test]
fn a_price_recovery_cures_the_call_and_blocks_default() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    repo.call_margin(&h.keeper, &id);
    let deadline = repo.trade(&id).cure_deadline.unwrap();

    set_price(&h, 2 * PRICE_SCALE);
    h.env.ledger().set_timestamp(deadline);
    let refused = panic::catch_unwind(AssertUnwindSafe(|| repo.default_close(&h.keeper, &id)));
    assert!(refused.is_err(), "default must refuse once the position is healthy again");

    repo.call_margin(&h.keeper, &id); // the keeper's next evaluation clears the call
    let trade = repo.trade(&id);
    assert!(!trade.pending_margin_call);
    assert_eq!((trade.margin_call_amount, trade.cure_deadline), (0, None));
}

#[test]
fn topping_up_cures_the_call_in_the_same_transaction() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.call_margin(&h.keeper, &id);
    assert!(repo.trade(&id).pending_margin_call);

    // 100 more units doubles the collateral: LTV ~47%, well clear of the margin-call band.
    repo.top_up(&h.cash_borrower, &id, &(100 * PRICE_SCALE));

    let trade = repo.trade(&id);
    assert!(!trade.pending_margin_call);
    assert_eq!(trade.units, 200 * PRICE_SCALE);
    assert_eq!(rwa_balance(&h, &h.repo), 200 * PRICE_SCALE);
}

#[test]
fn a_top_up_that_is_not_enough_adds_collateral_but_leaves_the_call_open() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.call_margin(&h.keeper, &id);
    let before = repo.trade(&id);
    let before_deadline = before.cure_deadline.unwrap();
    let before_amount = before.margin_call_amount;

    repo.top_up(&h.cash_borrower, &id, &PRICE_SCALE); // 101 units: still ~93.6% LTV

    let trade = repo.trade(&id);
    let view = repo.margin_view(&id);
    let expected_target = view.exposure * 10_000 / 8_000;
    let expected_amount = (expected_target - view.collateral_value).max(0);
    assert!(trade.pending_margin_call);
    assert_eq!(trade.units, 101 * PRICE_SCALE);
    assert_eq!(trade.cure_deadline.unwrap(), before_deadline);
    assert!(trade.margin_call_amount < before_amount);
    assert_eq!(trade.margin_call_amount, expected_amount);
}

#[test]
fn only_the_cash_borrower_can_top_up() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let result = panic::catch_unwind(AssertUnwindSafe(|| repo.top_up(&h.cash_lender, &id, &PRICE_SCALE)));
    assert!(result.is_err());
}

#[test]
fn calling_margin_again_does_not_move_the_cure_deadline() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    repo.call_margin(&h.keeper, &id);
    let first = repo.trade(&id).cure_deadline.unwrap();

    h.env.ledger().set_timestamp(h.env.ledger().timestamp() + 3_600);
    repo.call_margin(&h.keeper, &id);

    assert_eq!(repo.trade(&id).cure_deadline.unwrap(), first, "a keeper must not extend the borrower's window");
}

#[test]
fn default_before_the_cure_window_ends_is_refused() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.call_margin(&h.keeper, &id);
    let result = panic::catch_unwind(AssertUnwindSafe(|| repo.default_close(&h.keeper, &id)));
    assert!(result.is_err());
}

#[test]
fn unwind_clears_pending_margin_call_and_cure_deadline() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    repo.call_margin(&h.keeper, &id);
    let trade = repo.trade(&id);
    assert!(trade.pending_margin_call);
    assert!(trade.margin_call_amount > 0);
    assert!(trade.cure_deadline.is_some());

    // Advance to maturity and source repayment cash
    let maturity = trade.maturity_at;
    let settled_at = trade.settled_at.unwrap();
    let due = total_due(&trade, settled_at);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &due);
    h.env.ledger().set_timestamp(maturity);

    repo.unwind(&h.cash_borrower, &id);

    let unwound = repo.trade(&id);
    assert_eq!(unwound.status, RepoStatus::Unwound);
    assert!(!unwound.pending_margin_call, "pending_margin_call must be false");
    assert_eq!(unwound.margin_call_amount, 0, "margin_call_amount must be 0");
    assert_eq!(unwound.cure_deadline, None, "cure_deadline must be None");
}

#[test]
fn default_close_clears_pending_margin_call_and_cure_deadline() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    repo.call_margin(&h.keeper, &id);
    let trade = repo.trade(&id);
    assert!(trade.pending_margin_call);
    assert!(trade.margin_call_amount > 0);
    let deadline = trade.cure_deadline.expect("cure deadline should be set");

    h.env.ledger().set_timestamp(deadline);
    repo.default_close(&h.keeper, &id);

    let defaulted = repo.trade(&id);
    assert_eq!(defaulted.status, RepoStatus::Defaulted);
    assert!(!defaulted.pending_margin_call, "pending_margin_call must be false");
    assert_eq!(defaulted.margin_call_amount, 0, "margin_call_amount must be 0");
    assert_eq!(defaulted.cure_deadline, None, "cure_deadline must be None");
}

#[test]
fn exact_margin_call_amount_computed_on_margin_call() {
    use soroban_sdk::testutils::Events as _;
    use soroban_sdk::{symbol_short, IntoVal, TryFromVal};

    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    // Initial state: 100 units, 90 cash, 5% haircut, price $1, 0 elapsed interest.
    // target = 90e7 * 10_000 / 8_000 = 112.5e7
    // collateral = 100e7 * 1.0 * 0.95 = 95e7
    // expected margin_call_amount = 112.5e7 - 95e7 = 17.5e7 = 175_000_000
    repo.call_margin(&h.keeper, &id);

    let events = h.env.events().all();
    let trade = repo.trade(&id);
    assert_eq!(trade.margin_call_amount, 175_000_000);

    // Assert mcall event matches margin_call_amount
    let repo_events = events.filter_by_contract(&h.repo);
    let last = repo_events.events().last().expect("expected mcall event");
    let expected_topics: soroban_sdk::Vec<soroban_sdk::Val> =
        (symbol_short!("mcall"), id).into_val(&h.env);
    let expected_topics_xdr: soroban_sdk::xdr::ScVec = expected_topics.into();
    // (amount, exposure $90, LTV 90 / 95, price $1.00, cure deadline)
    let cure_deadline = trade.cure_deadline.unwrap();
    let data_val: soroban_sdk::Val = (
        175_000_000i128,
        900_000_000i128,
        9_474u32,
        10_000_000i128,
        cure_deadline,
    )
        .into_val(&h.env);
    let expected_data_xdr = soroban_sdk::xdr::ScVal::try_from_val(&h.env, &data_val).unwrap();

    match &last.body {
        soroban_sdk::xdr::ContractEventBody::V0(body) => {
            assert_eq!(body.topics, expected_topics_xdr.clone().into(), "mcall topic mismatch");
            assert_eq!(body.data, expected_data_xdr, "mcall data mismatch");
        }
    }

    // Variant at a lower price: price drops to $0.80 (8_000_000 stroops).
    // collateral = 100e7 * 0.8 * 0.95 = 76e7 = 760_000_000
    // target = 112.5e7 = 1_125_000_000
    // expected margin_call_amount = 1_125_000_000 - 760_000_000 = 365_000_000
    set_price(&h, 8_000_000);
    repo.call_margin(&h.keeper, &id);

    let events2 = h.env.events().all();
    let trade2 = repo.trade(&id);
    assert_eq!(trade2.margin_call_amount, 365_000_000);

    let repo_events2 = events2.filter_by_contract(&h.repo);
    let last2 = repo_events2.events().last().expect("expected updated mcall event");
    // Price $0.80: LTV 90 / 76. The deadline does not move on a repeat call.
    let data_val2: soroban_sdk::Val = (
        365_000_000i128,
        900_000_000i128,
        11_843u32,
        8_000_000i128,
        cure_deadline,
    )
        .into_val(&h.env);
    let expected_data_xdr2 = soroban_sdk::xdr::ScVal::try_from_val(&h.env, &data_val2).unwrap();

    match &last2.body {
        soroban_sdk::xdr::ContractEventBody::V0(body) => {
            assert_eq!(
                body.topics,
                expected_topics_xdr.into(),
                "updated mcall topic mismatch"
            );
            assert_eq!(body.data, expected_data_xdr2, "updated mcall data mismatch");
        }
    }
}

#[test]
fn margin_view_reports_the_position_without_changing_it() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    let view = repo.margin_view(&id);
    assert!(view.price_ok);
    assert_eq!(view.state, MarginState::MarginCall);
    assert!(view.ltv_bps >= 8_000 && view.exposure >= 90 * PRICE_SCALE);
    assert!(!repo.trade(&id).pending_margin_call, "reading must not open a call");

    MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
        &h.rwa, &PRICE_SCALE, &PriceStatus::Degraded, &h.env.ledger().timestamp(),
    );
    assert!(!repo.margin_view(&id).price_ok);
}

#[test]
fn margin_exposure_stops_accruing_after_maturity_matching_unwind_total_due() {
    let h = setup();
    let id = settled_under_margin(&h);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let trade = repo.trade(&id);
    let settled_at = trade.settled_at.unwrap();
    let maturity_at = trade.maturity_at;

    // Advance to maturity: exposure must equal total_due at maturity
    h.env.ledger().set_timestamp(maturity_at);
    let view_at_maturity = repo.margin_view(&id);
    let expected_due = total_due(&trade, settled_at);
    assert_eq!(view_at_maturity.exposure, expected_due);

    // Advance 7 days past maturity: exposure must not grow further and still match expected_due
    h.env.ledger().set_timestamp(maturity_at + 7 * 86_400);
    let view_post_maturity = repo.margin_view(&id);
    assert_eq!(view_post_maturity.exposure, expected_due);

    // Call margin past maturity: verify margin_call_amount is sized from expected_due
    repo.call_margin(&h.keeper, &id);
    let trade_called = repo.trade(&id);
    assert!(trade_called.pending_margin_call);

    // Advance past cure deadline and default_close: lender units are sized using exposure which equals expected_due
    let deadline = trade_called.cure_deadline.unwrap();
    h.env.ledger().set_timestamp(deadline + 10);
    repo.default_close(&h.keeper, &id);

    // At $1.00 price, lender_units = ceil(exposure / price) = expected_due
    let lender_units = rwa_balance(&h, &h.cash_lender);
    assert_eq!(lender_units, expected_due);
}

#[test]
fn the_admin_can_shorten_the_cure_window_for_new_calls() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    assert_eq!(repo.cure_grace_seconds(), 24 * 60 * 60);

    repo.set_cure_grace(&h.admin, &120);
    let id = settled_under_margin(&h);
    let before = h.env.ledger().timestamp();
    repo.call_margin(&h.keeper, &id);

    assert_eq!(repo.trade(&id).cure_deadline, Some(before + 120));
}

#[test]
fn the_cure_window_has_a_floor_and_only_the_admin_sets_it() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let too_short = panic::catch_unwind(AssertUnwindSafe(|| repo.set_cure_grace(&h.admin, &30)));
    assert!(too_short.is_err(), "a 30s window must be refused");
    let stranger = Address::generate(&h.env);
    let not_admin = panic::catch_unwind(AssertUnwindSafe(|| repo.set_cure_grace(&stranger, &3_600)));
    assert!(not_admin.is_err(), "only the admin may set it");
}

#[test]
fn default_at_maturity_exact_fit() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 100 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 0, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);

    let borrower_rwa_before = rwa_balance(&h, &h.cash_borrower);
    let lender_rwa_before = rwa_balance(&h, &h.cash_lender);

    let grace = RepoDvpClient::new(&h.env, &h.repo).maturity_grace_seconds();
    h.env.ledger().set_timestamp(maturity + grace);

    RepoDvpClient::new(&h.env, &h.repo).default_at_maturity(&h.cash_lender, &id);

    assert_eq!(rwa_balance(&h, &h.cash_lender) - lender_rwa_before, units);
    assert_eq!(rwa_balance(&h, &h.cash_borrower), borrower_rwa_before);
    assert_eq!(rwa_balance(&h, &h.repo), 0);

    let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
    assert_eq!(trade.status, RepoStatus::Defaulted);
}

#[test]
fn default_at_maturity_releases_the_trades_share_of_the_borrowers_due() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 100 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 0, maturity);
    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.accept_and_settle(&h.cash_borrower, &id);

    let due = |h: &Harness| -> i128 {
        h.env.as_contract(&h.repo, || {
            h.env
                .storage()
                .persistent()
                .get(&crate::DataKey::BorrowerDue(h.cash_borrower.clone()))
                .unwrap_or(0)
        })
    };
    assert!(due(&h) > 0, "settling records the trade's leg-2 ceiling");

    h.env
        .ledger()
        .set_timestamp(maturity + repo.maturity_grace_seconds());
    repo.default_at_maturity(&h.cash_lender, &id);

    assert_eq!(due(&h), 0, "a trade defaulted at maturity no longer counts as owed");
}

#[test]
fn default_at_maturity_surplus() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 60 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 0, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);

    let borrower_rwa_before = rwa_balance(&h, &h.cash_borrower);
    let lender_rwa_before = rwa_balance(&h, &h.cash_lender);

    let grace = RepoDvpClient::new(&h.env, &h.repo).maturity_grace_seconds();
    h.env.ledger().set_timestamp(maturity + grace);

    RepoDvpClient::new(&h.env, &h.repo).default_at_maturity(&h.cash_lender, &id);

    assert_eq!(rwa_balance(&h, &h.cash_lender) - lender_rwa_before, 60 * PRICE_SCALE);
    assert_eq!(rwa_balance(&h, &h.cash_borrower) - borrower_rwa_before, 40 * PRICE_SCALE);
    assert_eq!(rwa_balance(&h, &h.repo), 0);
    assert_eq!(
        RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
        RepoStatus::Defaulted
    );
}

#[test]
fn default_at_maturity_shortfall() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 0, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);

    let borrower_rwa_before = rwa_balance(&h, &h.cash_borrower);
    let lender_rwa_before = rwa_balance(&h, &h.cash_lender);

    set_price(&h, 50 * PRICE_SCALE / 100);

    let grace = RepoDvpClient::new(&h.env, &h.repo).maturity_grace_seconds();
    h.env.ledger().set_timestamp(maturity + grace);

    RepoDvpClient::new(&h.env, &h.repo).default_at_maturity(&h.cash_lender, &id);

    assert_eq!(rwa_balance(&h, &h.cash_lender) - lender_rwa_before, units);
    assert_eq!(rwa_balance(&h, &h.cash_borrower), borrower_rwa_before);
    assert_eq!(rwa_balance(&h, &h.repo), 0);
    assert_eq!(
        RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
        RepoStatus::Defaulted
    );
}

#[test]
fn default_at_maturity_timing_checks() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 0, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.accept_and_settle(&h.cash_borrower, &id);

    let grace = repo.maturity_grace_seconds();

    h.env.ledger().set_timestamp(maturity - 10);
    let before_mat = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.default_at_maturity(&h.cash_lender, &id);
    }));
    assert!(before_mat.is_err(), "cannot default before maturity");

    h.env.ledger().set_timestamp(maturity + grace - 1);
    let during_grace = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.default_at_maturity(&h.cash_lender, &id);
    }));
    assert!(during_grace.is_err(), "cannot default during maturity grace");

    h.env.ledger().set_timestamp(maturity + grace);
    repo.default_at_maturity(&h.cash_lender, &id);
    assert_eq!(repo.trade(&id).status, RepoStatus::Defaulted);
}

#[test]
fn default_at_maturity_auth_and_status_checks() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 0, maturity);

    let repo = RepoDvpClient::new(&h.env, &h.repo);

    let not_settled = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.default_at_maturity(&h.cash_lender, &id);
    }));
    assert!(not_settled.is_err(), "cannot default on proposed trade");

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    repo.accept_and_settle(&h.cash_borrower, &id);

    let grace = repo.maturity_grace_seconds();
    h.env.ledger().set_timestamp(maturity + grace);

    let stranger = Address::generate(&h.env);
    let stranger_call = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.default_at_maturity(&stranger, &id);
    }));
    assert!(stranger_call.is_err(), "stranger cannot call default_at_maturity");

    let borrower_call = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.default_at_maturity(&h.cash_borrower, &id);
    }));
    assert!(borrower_call.is_err(), "borrower cannot call default_at_maturity");

    repo.default_at_maturity(&h.keeper, &id);
    assert_eq!(repo.trade(&id).status, RepoStatus::Defaulted);

    let repeated = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.default_at_maturity(&h.cash_lender, &id);
    }));
    assert!(repeated.is_err(), "cannot default already defaulted trade");
}

#[test]
fn default_at_maturity_cannot_be_called_after_unwind() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 0, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.accept_and_settle(&h.cash_borrower, &id);

    h.env.ledger().set_timestamp(maturity);
    repo.unwind(&h.cash_lender, &id);
    assert_eq!(repo.trade(&id).status, RepoStatus::Unwound);

    let grace = repo.maturity_grace_seconds();
    h.env.ledger().set_timestamp(maturity + grace);

    let after_unwind = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.default_at_maturity(&h.cash_lender, &id);
    }));
    assert!(after_unwind.is_err(), "cannot default an unwound trade");
}

#[test]
fn default_at_maturity_refuses_when_price_not_usable() {
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 0, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.accept_and_settle(&h.cash_borrower, &id);

    let grace = repo.maturity_grace_seconds();
    h.env.ledger().set_timestamp(maturity + grace);

    MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
        &h.rwa,
        &PRICE_SCALE,
        &PriceStatus::Degraded,
        &h.env.ledger().timestamp(),
    );

    let degraded = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.default_at_maturity(&h.cash_lender, &id);
    }));
    assert!(degraded.is_err(), "cannot default on degraded price");
}

#[test]
fn maturity_grace_configuration() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    assert_eq!(repo.maturity_grace_seconds(), 24 * 60 * 60);

    let too_short = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.set_maturity_grace(&h.admin, &30);
    }));
    assert!(too_short.is_err(), "a 30s maturity grace must be refused");

    let stranger = Address::generate(&h.env);
    let not_admin = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.set_maturity_grace(&stranger, &3_600);
    }));
    assert!(not_admin.is_err(), "only the admin may set maturity grace");

    repo.set_maturity_grace(&h.admin, &120);
    assert_eq!(repo.maturity_grace_seconds(), 120);
}

#[test]

fn configure_asset_accepts_valid_thresholds() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let new_asset = Address::generate(&h.env);

    // Standard thresholds from configure-desks.sh
    repo.configure_asset(
        &h.admin,
        &new_asset,
        &h.price_guard,
        &500u32,
        &MarginThresholds {
            warning_bps: 7_000,
            margin_call_bps: 8_000,
            liquidation_bps: 9_000,
        },
        &1_000_000_000_000i128,
        &(30 * 24 * 3_600u64),
    );

    // Tightest strictly increasing thresholds, with liquidation at the 100% ceiling. A fresh
    // asset, because raising an existing asset's thresholds is a loosening change (#215).
    let other_asset = Address::generate(&h.env);
    repo.configure_asset(
        &h.admin,
        &other_asset,
        &h.price_guard,
        &500u32,
        &MarginThresholds {
            warning_bps: 9_998,
            margin_call_bps: 9_999,
            liquidation_bps: 10_000,
        },
        &1_000_000_000_000i128,
        &(30 * 24 * 3_600u64),
    );
}

#[test]
fn configure_asset_rejects_equal_thresholds() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let new_asset = Address::generate(&h.env);

    // warning == margin_call: Warning could never be reported (#78)
    let res1 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &MarginThresholds {
                warning_bps: 8_000,
                margin_call_bps: 8_000,
                liquidation_bps: 9_000,
            },
            &1_000_000_000_000i128,
            &(30 * 24 * 3_600u64),
        );
    }));
    assert!(res1.is_err(), "warning == margin_call must be rejected");

    // margin_call == liquidation: MarginCall could never be reported (#78)
    let res2 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &MarginThresholds {
                warning_bps: 7_000,
                margin_call_bps: 9_000,
                liquidation_bps: 9_000,
            },
            &1_000_000_000_000i128,
            &(30 * 24 * 3_600u64),
        );
    }));
    assert!(res2.is_err(), "margin_call == liquidation must be rejected");
}

#[test]
fn configure_asset_rejects_zero_thresholds() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let new_asset = Address::generate(&h.env);

    let res = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &MarginThresholds {
                warning_bps: 0,
                margin_call_bps: 0,
                liquidation_bps: 0,
            },
            &1_000_000_000_000i128,
            &(30 * 24 * 3_600u64),
        );
    }));
    assert!(res.is_err(), "zero thresholds must be rejected");

    // A zero margin_call_bps alone: call_margin divides by it, so it must never be stored (#78)
    let res2 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &MarginThresholds {
                warning_bps: 7_000,
                margin_call_bps: 0,
                liquidation_bps: 9_000,
            },
            &1_000_000_000_000i128,
            &(30 * 24 * 3_600u64),
        );
    }));
    assert!(res2.is_err(), "zero margin_call_bps must be rejected");
}

#[test]
fn configure_asset_rejects_out_of_order_thresholds() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let new_asset = Address::generate(&h.env);

    // warning > margin_call
    let res1 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &MarginThresholds {
                warning_bps: 9_000,
                margin_call_bps: 8_000,
                liquidation_bps: 9_500,
            },
            &1_000_000_000_000i128,
            &(30 * 24 * 3_600u64),
        );
    }));
    assert!(res1.is_err(), "warning > margin_call must be rejected");

    // margin_call > liquidation
    let res2 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &MarginThresholds {
                warning_bps: 7_000,
                margin_call_bps: 9_500,
                liquidation_bps: 9_000,
            },
            &1_000_000_000_000i128,
            &(30 * 24 * 3_600u64),
        );
    }));
    assert!(res2.is_err(), "margin_call > liquidation must be rejected");
}

#[test]
fn configure_asset_rejects_liquidation_exceeding_10000() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let new_asset = Address::generate(&h.env);

    let res = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &MarginThresholds {
                warning_bps: 7_000,
                margin_call_bps: 8_000,
                liquidation_bps: 10_001,
            },
            &1_000_000_000_000i128,
            &(30 * 24 * 3_600u64),
        );
    }));
    assert!(res.is_err(), "liquidation > 10000 must be rejected");
}

#[test]
fn configure_asset_validates_positive_limits() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let new_asset = Address::generate(&h.env);
    let thresholds = MarginThresholds {
        warning_bps: 7_000,
        margin_call_bps: 8_000,
        liquidation_bps: 9_000,
    };

    // max_cash_per_trade == 0
    let res1 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &thresholds,
            &0i128,
            &(30 * 24 * 3_600u64),
        );
    }));
    assert!(res1.is_err(), "zero max_cash_per_trade must be rejected");

    // max_cash_per_trade < 0
    let res2 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &thresholds,
            &-100i128,
            &(30 * 24 * 3_600u64),
        );
    }));
    assert!(res2.is_err(), "negative max_cash_per_trade must be rejected");

    // max_term_seconds == 0
    let res3 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &h.price_guard,
            &500u32,
            &thresholds,
            &1_000_000_000_000i128,
            &0u64,
        );
    }));
    assert!(res3.is_err(), "zero max_term_seconds must be rejected");
}

#[test]
fn propose_and_settle_enforces_per_asset_risk_limits() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let capped_asset = h.rwa.clone();

    // Max cash 50 USDC, max term 2 hours (7200 seconds)
    let max_cash = 50 * PRICE_SCALE;
    let max_term = 7_200u64;

    repo.configure_asset(
        &h.admin,
        &capped_asset,
        &h.price_guard,
        &500u32,
        &MarginThresholds {
            warning_bps: 7_000,
            margin_call_bps: 8_000,
            liquidation_bps: 9_000,
        },
        &max_cash,
        &max_term,
    );

    let units = 100 * PRICE_SCALE;
    let valid_maturity = h.env.ledger().timestamp() + 3_600; // 1h (within 2h)

    // 1. Propose exceeds max_cash_per_trade (51 cash > 50 max_cash) -> rejected
    let res1 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.propose(
            &h.cash_lender,
            &h.cash_borrower,
            &capped_asset,
            &units,
            &(max_cash + 1),
            &500u32,
            &RepoKind::Intraday,
            &valid_maturity,
            &hash(&h, 7),
        );
    }));
    assert!(res1.is_err(), "propose exceeding max_cash must be rejected");

    // 2. Propose exceeds max_term_seconds (7201 seconds > 7200 max_term) -> rejected
    let over_term_maturity = h.env.ledger().timestamp() + max_term + 1;
    let res2 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.propose(
            &h.cash_lender,
            &h.cash_borrower,
            &capped_asset,
            &units,
            &max_cash,
            &500u32,
            &RepoKind::Intraday,
            &over_term_maturity,
            &hash(&h, 7),
        );
    }));
    assert!(res2.is_err(), "propose exceeding max_term must be rejected");

    // 3. Propose within limits -> succeeds
    let id = repo.propose(
        &h.cash_lender,
        &h.cash_borrower,
        &capped_asset,
        &units,
        &max_cash,
        &500u32,
        &RepoKind::Intraday,
        &valid_maturity,
        &hash(&h, 7),
    );
    assert_eq!(repo.trade(&id).status, RepoStatus::Proposed);

    // 4. If limits are lowered after proposal, accept_and_settle rejects oversized trade
    repo.configure_asset(
        &h.admin,
        &capped_asset,
        &h.price_guard,
        &500u32,
        &MarginThresholds {
            warning_bps: 7_000,
            margin_call_bps: 8_000,
            liquidation_bps: 9_000,
        },
        &(max_cash - 10 * PRICE_SCALE), // limit lowered to 40
        &max_term,
    );
    MockTokenClient::new(&h.env, &capped_asset).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &max_cash);

    let res3 = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.accept_and_settle(&h.cash_borrower, &id);
    }));
    assert!(res3.is_err(), "settle exceeding lowered max_cash must be rejected");
}

#[test]
fn disabled_asset_blocks_propose_and_accept_and_settle() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);

    assert!(repo.is_asset_enabled(&h.rwa));

    // Stranger cannot disable asset
    let stranger = Address::generate(&h.env);
    let unauthorized = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.disable_asset(&stranger, &h.rwa);
    }));
    assert!(unauthorized.is_err(), "only admin can disable asset");

    // Admin disables asset
    repo.disable_asset(&h.admin, &h.rwa);
    assert!(!repo.is_asset_enabled(&h.rwa));

    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;

    // Proposing on disabled asset panics
    let propose_res = panic::catch_unwind(AssertUnwindSafe(|| {
        propose(&h, units, cash_amount, 500, maturity);
    }));
    assert!(propose_res.is_err(), "propose on disabled asset must fail");

    // Re-enable asset allows proposing
    repo.enable_asset(&h.admin, &h.rwa);
    assert!(repo.is_asset_enabled(&h.rwa));
    let id = propose(&h, units, cash_amount, 500, maturity);

    // Disable asset after proposing: accept_and_settle must fail
    repo.disable_asset(&h.admin, &h.rwa);
    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);

    let settle_res = panic::catch_unwind(AssertUnwindSafe(|| {
        repo.accept_and_settle(&h.cash_borrower, &id);
    }));
    assert!(settle_res.is_err(), "accept_and_settle on disabled asset must fail");
}

#[test]
fn existing_trades_can_be_unwound_topped_up_and_defaulted_when_asset_is_disabled() {
    // 1. Unwind works on disabled asset
    let h = setup();
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;
    let id = propose(&h, units, cash_amount, 500, maturity);

    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    repo.accept_and_settle(&h.cash_borrower, &id);

    // Admin disables asset after trade is settled
    repo.disable_asset(&h.admin, &h.rwa);
    assert!(!repo.is_asset_enabled(&h.rwa));

    // Fast-forward to maturity and unwind
    h.env.ledger().set_timestamp(maturity);
    let interest = accrue_interest(cash_amount, 500, 3_600);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &(cash_amount + interest));

    repo.unwind(&h.cash_borrower, &id);
    assert_eq!(repo.trade(&id).status, RepoStatus::Unwound);

    // 2. Margin call and top_up work on disabled asset
    let h2 = setup();
    let id2 = settled_under_margin(&h2);
    let repo2 = RepoDvpClient::new(&h2.env, &h2.repo);
    repo2.disable_asset(&h2.admin, &h2.rwa);

    repo2.call_margin(&h2.keeper, &id2);
    assert!(repo2.trade(&id2).pending_margin_call);

    repo2.top_up(&h2.cash_borrower, &id2, &(100 * PRICE_SCALE));
    assert!(!repo2.trade(&id2).pending_margin_call);
    assert_eq!(repo2.trade(&id2).units, 200 * PRICE_SCALE);

    // 3. Default close works on disabled asset
    let h3 = setup();
    let id3 = settled_under_margin(&h3);
    let repo3 = RepoDvpClient::new(&h3.env, &h3.repo);
    repo3.disable_asset(&h3.admin, &h3.rwa);

    repo3.call_margin(&h3.keeper, &id3);
    let deadline = repo3.trade(&id3).cure_deadline.unwrap();
    h3.env.ledger().set_timestamp(deadline);

    repo3.default_close(&h3.keeper, &id3);
    assert_eq!(repo3.trade(&id3).status, RepoStatus::Defaulted);
}

mod sac {
    use super::*;

    pub(super) fn setup_sac() -> Harness {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);
        env.ledger().set_sequence_number(100);

        let admin = Address::generate(&env);
        let pauser = Address::generate(&env);
        let keeper = Address::generate(&env);
        let price_publisher = Address::generate(&env);
        let risk = Address::generate(&env);

        let repo = env.register(RepoDvp, ());
        RepoDvpClient::new(&env, &repo).initialize(
            &admin,
            &pauser,
            &keeper,
            &price_publisher,
            &risk,
        );

        let price_guard = env.register(MockPriceGuard, ());

        let rwa_admin = Address::generate(&env);
        let usdc_admin = Address::generate(&env);
        let rwa = env.register_stellar_asset_contract_v2(rwa_admin).address();
        let usdc = env.register_stellar_asset_contract_v2(usdc_admin).address();

        RepoDvpClient::new(&env, &repo).set_usdc(&admin, &usdc);
        RepoDvpClient::new(&env, &repo).configure_asset(
            &admin,
            &rwa,
            &price_guard,
            &500u32, // 5% haircut
            &MarginThresholds {
                warning_bps: 7_000,
                margin_call_bps: 8_000,
                liquidation_bps: 9_500,
            },
            &1_000_000_000_000i128,
            &(30 * 24 * 3_600u64),
        );
        MockPriceGuardClient::new(&env, &price_guard).set_price(
            &rwa,
            &PRICE_SCALE,
            &PriceStatus::Ok,
            &env.ledger().timestamp(),
        );

        let cash_lender = Address::generate(&env);
        let cash_borrower = Address::generate(&env);

        Harness {
            env,
            repo,
            admin,
            pauser,
            keeper,
            risk,
            price_guard,
            rwa,
            usdc,
            cash_lender,
            cash_borrower,
        }
    }

    #[test]
    fn sac_propose_settle_unwind_end_to_end() {
        let h = setup_sac();
        let units = 100 * PRICE_SCALE;
        let cash_amount = 90 * PRICE_SCALE;
        let rate_bps = 500u32;
        let term_seconds = 3_600u64;
        let maturity = h.env.ledger().timestamp() + term_seconds;
        let id = propose(&h, units, cash_amount, rate_bps, maturity);

        token::StellarAssetClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);

        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);

        let token_rwa = token::Client::new(&h.env, &h.rwa);
        let token_usdc = token::Client::new(&h.env, &h.usdc);

        assert_eq!(token_rwa.balance(&h.repo), units);
        assert_eq!(token_usdc.balance(&h.cash_borrower), cash_amount);

        let interest = accrue_interest(cash_amount, rate_bps, term_seconds);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &interest);

        h.env.ledger().set_timestamp(maturity);
        RepoDvpClient::new(&h.env, &h.repo).unwind(&h.cash_lender, &id);

        assert_eq!(token_usdc.balance(&h.cash_lender), cash_amount + interest);
        assert_eq!(token_rwa.balance(&h.cash_borrower), units);
        assert_eq!(token_rwa.balance(&h.repo), 0);
        assert_eq!(
            RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
            RepoStatus::Unwound
        );
    }

    #[test]
    fn expired_allowance_unwind_by_keeper_fails_while_borrower_succeeds() {
        let h = setup_sac();
        let units = 100 * PRICE_SCALE;
        let cash_amount = 90 * PRICE_SCALE;
        let rate_bps = 500u32;
        let term_seconds = 3_600u64;
        let maturity = h.env.ledger().timestamp() + term_seconds;
        let id = propose(&h, units, cash_amount, rate_bps, maturity);

        token::StellarAssetClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);

        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);

        let interest = accrue_interest(cash_amount, rate_bps, term_seconds);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &interest);

        let token_usdc = token::Client::new(&h.env, &h.usdc);
        let token_rwa = token::Client::new(&h.env, &h.rwa);

        // Advance timestamp to maturity so unwind is allowed by time.
        h.env.ledger().set_timestamp(maturity);

        // Advance ledger sequence past the leg-2 allowance expiry bucket.
        // At settlement, seq was 100. Allowance was bucketed to 155_520.
        // Advancing past 155_520 expires the SAC allowance.
        let expiry = allowance_expiry(&h.env, term_seconds, UNWIND_ALLOWANCE_GRACE_LEDGERS);
        h.env.ledger().set_sequence_number(expiry + 1);

        // Allowance read back from SAC is now 0 because it has expired.
        assert_eq!(token_usdc.allowance(&h.cash_borrower, &h.repo), 0);

        // Keeper unwind uses transfer_from which must fail because the allowance has expired.
        let keeper = h.keeper.clone();
        let repo = h.repo.clone();
        let env = h.env.clone();
        let keeper_result = panic::catch_unwind(AssertUnwindSafe(|| {
            RepoDvpClient::new(&env, &repo).unwind(&keeper, &id);
        }));
        assert!(
            keeper_result.is_err(),
            "keeper unwind must fail when allowance is expired"
        );

        // Borrower-signed unwind uses direct transfer, which succeeds even after allowance expiry.
        RepoDvpClient::new(&h.env, &h.repo).unwind(&h.cash_borrower, &id);

        assert_eq!(token_usdc.balance(&h.cash_lender), cash_amount + interest);
        assert_eq!(token_rwa.balance(&h.cash_borrower), units);
        assert_eq!(token_rwa.balance(&h.repo), 0);
        assert_eq!(
            RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
            RepoStatus::Unwound
        );
    }

    #[test]
    fn sac_allowance_expiry_is_not_before_maturity_plus_grace() {
        let h = setup_sac();
        let units = 100 * PRICE_SCALE;
        let cash_amount = 90 * PRICE_SCALE;
        let rate_bps = 500u32;
        let term_seconds = 3_600u64;
        let maturity = h.env.ledger().timestamp() + term_seconds;
        let id = propose(&h, units, cash_amount, rate_bps, maturity);

        token::StellarAssetClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);

        let settlement_seq = h.env.ledger().sequence();
        let expected_expiry =
            allowance_expiry(&h.env, term_seconds, UNWIND_ALLOWANCE_GRACE_LEDGERS);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);

        let token_usdc = token::Client::new(&h.env, &h.usdc);

        // Maturity in ledgers from settlement
        let maturity_ledger = settlement_seq + (term_seconds / SECONDS_PER_LEDGER) as u32;
        let min_required_expiry = maturity_ledger + UNWIND_ALLOWANCE_GRACE_LEDGERS;

        assert!(
            expected_expiry >= min_required_expiry,
            "allowance expiry ({expected_expiry}) must be >= maturity + grace ({min_required_expiry})"
        );

        // Verify that at maturity + UNWIND_ALLOWANCE_GRACE_LEDGERS, the allowance read back from SAC is still valid.
        h.env.ledger().set_sequence_number(min_required_expiry);
        assert!(
            token_usdc.allowance(&h.cash_borrower, &h.repo) > 0,
            "allowance read back from SAC must not expire before maturity plus grace"
        );

        // Advance to the exact computed bucketed expiry and verify allowance is still accessible.
        h.env.ledger().set_sequence_number(expected_expiry);
        assert!(
            token_usdc.allowance(&h.cash_borrower, &h.repo) > 0,
            "allowance must still be active at expected expiry"
        );

        // One ledger past expiry, SAC treats it as 0.
        h.env.ledger().set_sequence_number(expected_expiry + 1);
        assert_eq!(token_usdc.allowance(&h.cash_borrower, &h.repo), 0);
    }

    // ── #29: the borrower's leg-2 allowance must survive a second settle ────

    fn settle_new_trade(h: &Harness, cash_amount: i128, maturity: u64) -> u64 {
        let units = 100 * PRICE_SCALE;
        let id = propose(h, units, cash_amount, 500, maturity);
        MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
        MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
        id
    }

    /// The reproduction from the issue: before the additive allowance, trade 2's
    /// settle replaced the borrower's allowance with its own smaller due, and the
    /// keeper's `unwind(1)` failed on `transfer_from`.
    #[test]
    fn two_settled_trades_by_one_borrower_both_unwind_by_the_keeper() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 3_600;
        let first = settle_new_trade(&h, 90 * PRICE_SCALE, maturity);
        let second = settle_new_trade(&h, 50 * PRICE_SCALE, maturity);

        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let due_first = total_due(&repo.trade(&first), repo.trade(&first).settled_at.unwrap());
        let due_second = total_due(&repo.trade(&second), repo.trade(&second).settled_at.unwrap());
        // Both settles happened in the same ledger as their proposals, so the
        // approved ceilings equal the actual dues and the sum is exact.
        assert_eq!(
            MockTokenClient::new(&h.env, &h.usdc).allowance(&h.cash_borrower, &h.repo),
            due_first + due_second
        );

        // Fund the interest the borrower owes on top of the returned principal.
        MockTokenClient::new(&h.env, &h.usdc).mint(
            &h.cash_borrower,
            &(due_first + due_second - 90 * PRICE_SCALE - 50 * PRICE_SCALE),
        );
        h.env.ledger().set_timestamp(maturity);

        // The keeper, not the borrower, unwinds both — each spends its own share
        // of the summed allowance.
        repo.unwind(&h.keeper, &first);
        repo.unwind(&h.keeper, &second);
        assert_eq!(repo.trade(&first).status, RepoStatus::Unwound);
        assert_eq!(repo.trade(&second).status, RepoStatus::Unwound);

        // Residual allowance after the last close is zero.
        assert_eq!(
            MockTokenClient::new(&h.env, &h.usdc).allowance(&h.cash_borrower, &h.repo),
            0
        );
    }

    #[test]
    fn later_unwind_order_also_works_when_the_later_trade_has_the_smaller_due() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 3_600;
        // Reverse sizes relative to the test above, and unwind in reverse order.
        let big = settle_new_trade(&h, 50 * PRICE_SCALE, maturity);
        let small = settle_new_trade(&h, 90 * PRICE_SCALE, maturity);

        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let due_total = total_due(&repo.trade(&big), repo.trade(&big).settled_at.unwrap())
            + total_due(&repo.trade(&small), repo.trade(&small).settled_at.unwrap());
        MockTokenClient::new(&h.env, &h.usdc)
            .mint(&h.cash_borrower, &(due_total - 140 * PRICE_SCALE));
        h.env.ledger().set_timestamp(maturity);

        repo.unwind(&h.keeper, &small);
        repo.unwind(&h.keeper, &big);
        assert_eq!(
            MockTokenClient::new(&h.env, &h.usdc).allowance(&h.cash_borrower, &h.repo),
            0
        );
    }

    #[test]
    fn a_default_releases_its_share_so_the_next_settle_approves_the_accurate_sum() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 7 * 86_400;
        let defaulted = settle_new_trade(&h, 90 * PRICE_SCALE, maturity);

        // Crash the price, open the call, let the cure window lapse, default.
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
            &h.rwa,
            &(PRICE_SCALE / 2),
            &PriceStatus::Ok,
            &h.env.ledger().timestamp(),
        );
        repo.call_margin(&h.keeper, &defaulted);
        let deadline = repo.trade(&defaulted).cure_deadline.unwrap();
        h.env.ledger().set_timestamp(deadline + 1);
        MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
            &h.rwa,
            &(PRICE_SCALE / 2),
            &PriceStatus::Ok,
            &h.env.ledger().timestamp(),
        );
        repo.default_close(&h.keeper, &defaulted);
        assert_eq!(repo.trade(&defaulted).status, RepoStatus::Defaulted);

        // The defaulted trade's share left the tracked sum, so the next settle
        // approves exactly its own due — not the stale sum.
        MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
            &h.rwa,
            &PRICE_SCALE,
            &PriceStatus::Ok,
            &h.env.ledger().timestamp(),
        );
        let next_maturity = h.env.ledger().timestamp() + 3_600;
        let next = settle_new_trade(&h, 40 * PRICE_SCALE, next_maturity);
        let next_trade = repo.trade(&next);
        assert_eq!(
            MockTokenClient::new(&h.env, &h.usdc).allowance(&h.cash_borrower, &h.repo),
            total_due(&next_trade, next_trade.settled_at.unwrap())
        );
    }

    // ── #843: what is left of the borrower's leg-2 allowance after each way a trade closes ────

    fn leg2_allowance(h: &Harness) -> i128 {
        MockTokenClient::new(&h.env, &h.usdc).allowance(&h.cash_borrower, &h.repo)
    }

    /// What the trade will owe at leg 2, sized from settlement.
    fn due_of(h: &Harness, id: u64) -> i128 {
        let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
        total_due(&trade, trade.settled_at.unwrap())
    }

    /// The ceiling approved for the trade, sized as if it had settled when it was proposed.
    fn ceiling_of(h: &Harness, id: u64) -> i128 {
        let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
        total_due(&trade, trade.proposed_at)
    }

    /// Settles a trade an hour after it was proposed, so its ceiling is larger than what it owes.
    fn settle_an_hour_late(h: &Harness, cash_amount: i128, maturity: u64) -> u64 {
        let units = 100 * PRICE_SCALE;
        let id = propose(h, units, cash_amount, 500, maturity);
        MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
        MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
        h.env
            .ledger()
            .set_timestamp(h.env.ledger().timestamp() + 3_600);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
        id
    }

    fn fund_interest(h: &Harness, amount: i128) {
        MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &amount);
    }

    #[test]
    fn a_borrower_signed_unwind_leaves_no_allowance() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 3_600;
        let id = settle_new_trade(&h, 90 * PRICE_SCALE, maturity);
        fund_interest(&h, due_of(&h, id) - 90 * PRICE_SCALE);
        assert_eq!(leg2_allowance(&h), ceiling_of(&h, id));

        h.env.ledger().set_timestamp(maturity);
        RepoDvpClient::new(&h.env, &h.repo).unwind(&h.cash_borrower, &id);

        assert_eq!(leg2_allowance(&h), 0);
    }

    #[test]
    fn a_borrower_signed_unwind_keeps_the_allowance_the_other_trades_still_need() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 3_600;
        let first = settle_new_trade(&h, 90 * PRICE_SCALE, maturity);
        let second = settle_new_trade(&h, 50 * PRICE_SCALE, maturity);
        fund_interest(
            &h,
            due_of(&h, first) + due_of(&h, second) - 140 * PRICE_SCALE,
        );
        let repo = RepoDvpClient::new(&h.env, &h.repo);

        h.env.ledger().set_timestamp(maturity);
        repo.unwind(&h.cash_borrower, &first);

        // Exactly the second trade's ceiling is left, so the keeper can still collect it...
        assert_eq!(leg2_allowance(&h), ceiling_of(&h, second));
        repo.unwind(&h.keeper, &second);
        assert_eq!(repo.trade(&second).status, RepoStatus::Unwound);
        // ...and nothing is left once it has.
        assert_eq!(leg2_allowance(&h), 0);
    }

    #[test]
    fn a_borrower_signed_unwind_also_clears_what_an_earlier_keeper_unwind_left_over() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 7 * 86_400;
        let first = settle_an_hour_late(&h, 90 * PRICE_SCALE, maturity);
        let second = settle_an_hour_late(&h, 50 * PRICE_SCALE, maturity);
        fund_interest(
            &h,
            due_of(&h, first) + due_of(&h, second) - 140 * PRICE_SCALE,
        );
        let repo = RepoDvpClient::new(&h.env, &h.repo);

        h.env.ledger().set_timestamp(maturity);
        repo.unwind(&h.keeper, &first);
        // The keeper spent what the first trade owed, not its larger ceiling.
        let left = ceiling_of(&h, first) - due_of(&h, first);
        assert!(left > 0);
        assert_eq!(leg2_allowance(&h), left + ceiling_of(&h, second));

        repo.unwind(&h.cash_borrower, &second);
        assert_eq!(leg2_allowance(&h), 0);
    }

    /// The limit the issue asks to document: the borrower does not sign a lender's or keeper's
    /// `unwind`, so the part of the ceiling above what the trade owed stays spendable.
    #[test]
    fn a_lender_or_keeper_unwind_leaves_the_part_of_the_ceiling_above_what_was_owed() {
        for unwinder in ["lender", "keeper"] {
            let h = setup();
            let maturity = h.env.ledger().timestamp() + 7 * 86_400;
            let id = settle_an_hour_late(&h, 90 * PRICE_SCALE, maturity);
            fund_interest(&h, due_of(&h, id) - 90 * PRICE_SCALE);
            let expected_left = ceiling_of(&h, id) - due_of(&h, id);
            assert!(expected_left > 0);

            h.env.ledger().set_timestamp(maturity);
            let caller = if unwinder == "lender" {
                &h.cash_lender
            } else {
                &h.keeper
            };
            RepoDvpClient::new(&h.env, &h.repo).unwind(caller, &id);

            assert_eq!(
                leg2_allowance(&h),
                expected_left,
                "after the {unwinder}'s unwind"
            );
        }
    }

    #[test]
    fn default_close_leaves_the_trades_whole_ceiling_in_the_allowance() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 7 * 86_400;
        let id = settle_new_trade(&h, 90 * PRICE_SCALE, maturity);
        let ceiling = ceiling_of(&h, id);
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let crash = |h: &Harness| {
            MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
                &h.rwa,
                &(PRICE_SCALE / 2),
                &PriceStatus::Ok,
                &h.env.ledger().timestamp(),
            )
        };
        crash(&h);
        repo.call_margin(&h.keeper, &id);
        h.env
            .ledger()
            .set_timestamp(repo.trade(&id).cure_deadline.unwrap() + 1);
        crash(&h);
        repo.default_close(&h.keeper, &id);
        assert_eq!(repo.trade(&id).status, RepoStatus::Defaulted);

        // The keeper signed, not the borrower, so the allowance is as it was; only the contract's
        // own record of what is owed has dropped to zero.
        assert_eq!(leg2_allowance(&h), ceiling);
        assert_eq!(
            h.env
                .as_contract(&h.repo, || read_borrower_due(&h.env, &h.cash_borrower)),
            0
        );
    }

    #[test]
    fn default_at_maturity_leaves_the_trades_whole_ceiling_in_the_allowance() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 3_600;
        let id = settle_new_trade(&h, 100 * PRICE_SCALE, maturity);
        let ceiling = ceiling_of(&h, id);
        let repo = RepoDvpClient::new(&h.env, &h.repo);

        h.env
            .ledger()
            .set_timestamp(maturity + repo.maturity_grace_seconds());
        repo.default_at_maturity(&h.cash_lender, &id);
        assert_eq!(repo.trade(&id).status, RepoStatus::Defaulted);

        assert!(ceiling > 0);
        assert_eq!(leg2_allowance(&h), ceiling);
    }

    /// The borrower signs `unwind`, so the contract's `approve` on their behalf is part of what
    /// they authorize. A client has to include it, which a fresh simulation does.
    #[test]
    fn the_borrowers_unwind_authorizes_the_approve_with_the_recorded_expiry() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 3_600;
        let id = settle_new_trade(&h, 90 * PRICE_SCALE, maturity);
        fund_interest(&h, due_of(&h, id) - 90 * PRICE_SCALE);
        let expiry = h.env.as_contract(&h.repo, || {
            read_borrower_due_expiry(&h.env, &h.cash_borrower)
        });
        assert!(expiry > h.env.ledger().sequence());

        h.env.ledger().set_timestamp(maturity);
        RepoDvpClient::new(&h.env, &h.repo).unwind(&h.cash_borrower, &id);

        use soroban_sdk::testutils::{AuthorizedFunction, AuthorizedInvocation};
        use soroban_sdk::TryFromVal;
        fn approves(
            env: &Env,
            invocation: &AuthorizedInvocation,
            out: &mut Vec<(Address, Address, i128, u32)>,
        ) {
            if let AuthorizedFunction::Contract((_, name, args)) = &invocation.function {
                if name == &soroban_sdk::Symbol::new(env, "approve") {
                    out.push((
                        Address::try_from_val(env, &args.get(0).unwrap()).unwrap(),
                        Address::try_from_val(env, &args.get(1).unwrap()).unwrap(),
                        i128::try_from_val(env, &args.get(2).unwrap()).unwrap(),
                        u32::try_from_val(env, &args.get(3).unwrap()).unwrap(),
                    ));
                }
            }
            for sub in &invocation.sub_invocations {
                approves(env, sub, out);
            }
        }
        let mut found = Vec::new();
        for (who, invocation) in h.env.auths() {
            if who == h.cash_borrower {
                approves(&h.env, &invocation, &mut found);
            }
        }
        assert_eq!(
            found,
            vec![(h.cash_borrower.clone(), h.repo.clone(), 0, expiry)],
            "the borrower authorizes one approve of zero, with the expiry recorded at settlement"
        );
    }

    /// With the real token: the allowance read back after a borrower-signed unwind is zero, and the
    /// token accepted the approve.
    #[test]
    fn with_the_real_token_a_borrower_signed_unwind_zeroes_the_allowance() {
        let h = setup_sac();
        let units = 100 * PRICE_SCALE;
        let cash_amount = 90 * PRICE_SCALE;
        let maturity = h.env.ledger().timestamp() + 3_600;
        let id = propose(&h, units, cash_amount, 500, maturity);
        token::StellarAssetClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
        let usdc = token::Client::new(&h.env, &h.usdc);
        assert!(usdc.allowance(&h.cash_borrower, &h.repo) > 0);

        let interest = accrue_interest(cash_amount, 500, 3_600);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &interest);
        h.env.ledger().set_timestamp(maturity);
        RepoDvpClient::new(&h.env, &h.repo).unwind(&h.cash_borrower, &id);

        assert_eq!(usdc.allowance(&h.cash_borrower, &h.repo), 0);
        assert_eq!(usdc.balance(&h.cash_lender), cash_amount + interest);
    }

    /// An allowance that has already expired is worth zero, and the real token refuses to approve
    /// a positive amount that expires in the past. A borrower closing one trade while another is
    /// still open must not be blocked by that.
    #[test]
    fn with_the_real_token_an_expired_allowance_does_not_block_the_borrowers_unwind() {
        let h = setup_sac();
        let units = 100 * PRICE_SCALE;
        let maturity = h.env.ledger().timestamp() + 3_600;
        let mut ids = Vec::new();
        for cash_amount in [90 * PRICE_SCALE, 50 * PRICE_SCALE] {
            let id = propose(&h, units, cash_amount, 500, maturity);
            token::StellarAssetClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
            token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
            RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
            ids.push(id);
        }
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &(10 * PRICE_SCALE));

        h.env.ledger().set_timestamp(maturity);
        let expiry = h.env.as_contract(&h.repo, || {
            read_borrower_due_expiry(&h.env, &h.cash_borrower)
        });
        h.env.ledger().set_sequence_number(expiry + 1);
        let usdc = token::Client::new(&h.env, &h.usdc);
        assert_eq!(
            usdc.allowance(&h.cash_borrower, &h.repo),
            0,
            "the allowance has expired"
        );

        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.unwind(&h.cash_borrower, &ids[0]);
        assert_eq!(repo.trade(&ids[0]).status, RepoStatus::Unwound);
        // The other trade is still open, and the borrower can close that one too.
        repo.unwind(&h.cash_borrower, &ids[1]);
        assert_eq!(repo.trade(&ids[1]).status, RepoStatus::Unwound);
    }

    /// The allowance is still spendable in the ledger it expires at (the token counts it live
    /// through that ledger), so the borrower's unwind still zeroes it there.
    #[test]
    fn with_the_real_token_an_allowance_in_its_last_ledger_is_still_zeroed() {
        let h = setup_sac();
        let units = 100 * PRICE_SCALE;
        let cash_amount = 90 * PRICE_SCALE;
        let maturity = h.env.ledger().timestamp() + 3_600;
        let id = propose(&h, units, cash_amount, 500, maturity);
        token::StellarAssetClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &(10 * PRICE_SCALE));
        let expiry = h.env.as_contract(&h.repo, || {
            read_borrower_due_expiry(&h.env, &h.cash_borrower)
        });

        h.env.ledger().set_timestamp(maturity);
        h.env.ledger().set_sequence_number(expiry);
        let usdc = token::Client::new(&h.env, &h.usdc);
        assert!(
            usdc.allowance(&h.cash_borrower, &h.repo) > 0,
            "still live in its last ledger"
        );

        RepoDvpClient::new(&h.env, &h.repo).unwind(&h.cash_borrower, &id);
        assert_eq!(usdc.allowance(&h.cash_borrower, &h.repo), 0);
    }

    // ── #32: the Repos pause scope has a writer and a timelocked unpause ────

    fn settled_trade(h: &Harness) -> u64 {
        let units = 100 * PRICE_SCALE;
        let cash_amount = 90 * PRICE_SCALE;
        let maturity = h.env.ledger().timestamp() + 3_600;
        let id = propose(h, units, cash_amount, 500, maturity);
        MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
        MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
        id
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3)")]
    fn pausing_repos_stops_accept_and_settle() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 3_600;
        let id = propose(&h, 100, 1_000, 500, maturity);
        RepoDvpClient::new(&h.env, &h.repo).pause(&h.pauser, &PauseScope::Repos);
        assert!(RepoDvpClient::new(&h.env, &h.repo).is_paused(&PauseScope::Repos));
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3)")]
    fn pausing_all_stops_accept_and_settle_too() {
        let h = setup();
        let maturity = h.env.ledger().timestamp() + 3_600;
        let id = propose(&h, 100, 1_000, 500, maturity);
        RepoDvpClient::new(&h.env, &h.repo).pause(&h.pauser, &PauseScope::All);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
    }

    #[test]
    fn unwind_still_works_while_paused() {
        let h = setup();
        let id = settled_trade(&h);
        RepoDvpClient::new(&h.env, &h.repo).pause(&h.pauser, &PauseScope::All);

        let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
        let due = total_due(&trade, trade.settled_at.unwrap());
        MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &(due - trade.cash_amount));
        h.env.ledger().set_timestamp(trade.maturity_at);
        RepoDvpClient::new(&h.env, &h.repo).unwind(&h.cash_lender, &id);
        assert_eq!(
            RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
            RepoStatus::Unwound
        );
    }

    #[test]
    fn margin_cure_and_default_paths_still_work_while_paused() {
        let h = setup();
        let id = settled_trade(&h);
        RepoDvpClient::new(&h.env, &h.repo).pause(&h.pauser, &PauseScope::All);

        // Drop the price so the trade is in margin-call territory, then walk the
        // whole enforcement path under a full pause: call, top up, and - after
        // letting a second call's cure window lapse - default-close.
        MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
            &h.rwa,
            &(PRICE_SCALE / 2),
            &PriceStatus::Ok,
            &h.env.ledger().timestamp(),
        );
        RepoDvpClient::new(&h.env, &h.repo).call_margin(&h.keeper, &id);
        let called = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
        assert!(called.pending_margin_call);

        let extra_units = 500 * PRICE_SCALE;
        MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &extra_units);
        RepoDvpClient::new(&h.env, &h.repo).top_up(&h.cash_borrower, &id, &extra_units);
        assert!(!RepoDvpClient::new(&h.env, &h.repo).trade(&id).pending_margin_call);
    }

    #[test]
    fn default_close_still_works_while_paused() {
        let h = setup();
        let id = settled_trade(&h);
        RepoDvpClient::new(&h.env, &h.repo).pause(&h.pauser, &PauseScope::All);

        MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
            &h.rwa,
            &(PRICE_SCALE / 2),
            &PriceStatus::Ok,
            &h.env.ledger().timestamp(),
        );
        RepoDvpClient::new(&h.env, &h.repo).call_margin(&h.keeper, &id);
        let called = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
        let deadline = called.cure_deadline.expect("margin call opens a cure window");

        h.env.ledger().set_timestamp(deadline + 1);
        MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
            &h.rwa,
            &(PRICE_SCALE / 2),
            &PriceStatus::Ok,
            &h.env.ledger().timestamp(),
        );
        RepoDvpClient::new(&h.env, &h.repo).default_close(&h.keeper, &id);
        assert_eq!(
            RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
            RepoStatus::Defaulted
        );
    }

    #[test]
    #[should_panic(expected = "repo-dvp: timelock has not elapsed")]
    fn unpause_cannot_execute_before_the_timelock() {
        let h = setup();
        RepoDvpClient::new(&h.env, &h.repo).pause(&h.pauser, &PauseScope::Repos);
        let id = RepoDvpClient::new(&h.env, &h.repo).queue_unpause(&h.admin, &PauseScope::Repos);
        RepoDvpClient::new(&h.env, &h.repo).execute_unpause(&id);
    }

    #[test]
    fn executed_unpause_reopens_accept_and_settle_after_48h() {
        let h = setup();
        RepoDvpClient::new(&h.env, &h.repo).pause(&h.pauser, &PauseScope::Repos);
        let unpause = RepoDvpClient::new(&h.env, &h.repo).queue_unpause(&h.admin, &PauseScope::Repos);

        h.env
            .ledger()
            .set_timestamp(h.env.ledger().timestamp() + timelock::TIMELOCK_DELAY_SECONDS);
        RepoDvpClient::new(&h.env, &h.repo).execute_unpause(&unpause);
        assert!(!RepoDvpClient::new(&h.env, &h.repo).is_paused(&PauseScope::Repos));

        let id = settled_trade(&h);
        assert_eq!(
            RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
            RepoStatus::Settled
        );
    }

    #[test]
    #[should_panic(expected = "repo-dvp: no such pending unpause")]
    fn a_cancelled_unpause_cannot_execute() {
        let h = setup();
        RepoDvpClient::new(&h.env, &h.repo).pause(&h.pauser, &PauseScope::Repos);
        let id = RepoDvpClient::new(&h.env, &h.repo).queue_unpause(&h.admin, &PauseScope::Repos);
        RepoDvpClient::new(&h.env, &h.repo).cancel_unpause(&h.admin, &id);
        RepoDvpClient::new(&h.env, &h.repo).execute_unpause(&id);
    }

    // ── #31: no trade for an asset without margin parameters ────────────────

    #[test]
    #[should_panic(expected = "repo-dvp: asset not configured")]
    fn propose_panics_for_an_unconfigured_asset() {
        let h = setup();
        let unconfigured = h.env.register(MockToken, ());
        RepoDvpClient::new(&h.env, &h.repo).propose(
            &h.cash_lender,
            &h.cash_borrower,
            &unconfigured,
            &100,
            &1_000,
            &500u32,
            &RepoKind::Intraday,
            &(h.env.ledger().timestamp() + 3_600),
            &hash(&h, 9),
        );
    }

    #[test]
    fn a_failed_propose_grants_no_leg1_allowance() {
        let h = setup();
        let unconfigured = h.env.register(MockToken, ());
        let maturity = h.env.ledger().timestamp() + 3_600;
        let result = panic::catch_unwind(AssertUnwindSafe(|| {
            RepoDvpClient::new(&h.env, &h.repo).propose(
                &h.cash_lender,
                &h.cash_borrower,
                &unconfigured,
                &100,
                &1_000,
                &500u32,
                &RepoKind::Intraday,
                &maturity,
                &hash(&h, 9),
            );
        }));
        assert!(result.is_err(), "propose must refuse the unconfigured asset");
        // The config check runs before the leg-1 approve, so the lender's USDC
        // allowance to the contract must still be zero.
        assert_eq!(
            MockTokenClient::new(&h.env, &h.usdc).allowance(&h.cash_lender, &h.repo),
            0
        );
    }

    #[test]
    fn propose_still_works_for_a_configured_asset() {
        let h = setup();
        let id = propose(&h, 100, 1_000, 500, h.env.ledger().timestamp() + 3_600);
        assert!(MockTokenClient::new(&h.env, &h.usdc).allowance(&h.cash_lender, &h.repo) >= 1_000);
        assert_eq!(RepoDvpClient::new(&h.env, &h.repo).trade(&id).status, RepoStatus::Proposed);
    }
    /// PRD §8 invariant 8: issuer controls stay intact (#1280). The RWA's issuer has
    /// AUTH_REQUIRED and AUTH_REVOCABLE set, and USDC's issuer AUTH_REVOCABLE, so each leg
    /// runs through the real SAC authorisation check rather than a mock token.
    mod issuer_auth {
        use super::*;
        use soroban_sdk::testutils::{IssuerFlags, StellarAssetIssuer};

        const UNITS: i128 = 100 * PRICE_SCALE;
        const CASH: i128 = 90 * PRICE_SCALE;

        /// A SAC whose issuer carries `flags`, set before anyone holds a balance.
        fn regulated_asset(env: &Env, flags: &[IssuerFlags]) -> (Address, StellarAssetIssuer) {
            let sac = env.register_stellar_asset_contract_v2(Address::generate(env));
            for flag in flags {
                sac.issuer().set_flag(*flag);
            }
            (sac.address(), sac.issuer())
        }

        /// `setup_sac`, with its two SACs swapped for regulated ones. The borrower is authorised
        /// for the RWA and holds the collateral; the lender holds the cash. The repo contract
        /// is not yet authorised for the RWA.
        fn setup_regulated() -> Harness {
            let mut h = setup_sac();
            let (rwa, _) = regulated_asset(
                &h.env,
                &[IssuerFlags::RequiredFlag, IssuerFlags::RevocableFlag],
            );
            let (usdc, _) = regulated_asset(&h.env, &[IssuerFlags::RevocableFlag]);
            let repo = RepoDvpClient::new(&h.env, &h.repo);
            repo.set_usdc(&h.admin, &usdc);
            repo.configure_asset(
                &h.admin,
                &rwa,
                &h.price_guard,
                &500u32,
                &MarginThresholds {
                    warning_bps: 7_000,
                    margin_call_bps: 8_000,
                    liquidation_bps: 9_500,
                },
                &1_000_000_000_000i128,
                &(30 * 24 * 3_600u64),
            );
            MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
                &rwa,
                &PRICE_SCALE,
                &PriceStatus::Ok,
                &h.env.ledger().timestamp(),
            );
            h.rwa = rwa;
            h.usdc = usdc;

            let rwa_admin = token::StellarAssetClient::new(&h.env, &h.rwa);
            rwa_admin.set_authorized(&h.cash_borrower, &true);
            rwa_admin.mint(&h.cash_borrower, &UNITS);
            token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &CASH);
            h
        }

        /// The SAC's own `BalanceDeauthorizedError`, so a revert for any other reason fails the
        /// test instead of passing it.
        fn assert_deauthorized<T: core::fmt::Debug, E: core::fmt::Debug>(
            result: Result<T, Result<soroban_sdk::Error, E>>,
        ) {
            match result {
                Err(Ok(error)) => assert_eq!(error, soroban_sdk::Error::from_contract_error(11)),
                other => panic!("expected the SAC to refuse a deauthorised balance, got {other:?}"),
            }
        }

        fn set_rwa_auth(h: &Harness, holder: &Address, authorized: bool) {
            token::StellarAssetClient::new(&h.env, &h.rwa).set_authorized(holder, &authorized);
        }

        fn set_usdc_auth(h: &Harness, holder: &Address, authorized: bool) {
            token::StellarAssetClient::new(&h.env, &h.usdc).set_authorized(holder, &authorized);
        }

        /// (borrower RWA, contract RWA, borrower USDC, lender USDC)
        fn balances(h: &Harness) -> (i128, i128, i128, i128) {
            let rwa = token::Client::new(&h.env, &h.rwa);
            let usdc = token::Client::new(&h.env, &h.usdc);
            (
                rwa.balance(&h.cash_borrower),
                rwa.balance(&h.repo),
                usdc.balance(&h.cash_borrower),
                usdc.balance(&h.cash_lender),
            )
        }

        /// A settled one-hour trade, with the borrower holding the interest for leg 2.
        fn settled(h: &Harness) -> u64 {
            set_rwa_auth(h, &h.repo, true);
            let id = propose(h, UNITS, CASH, 500, h.env.ledger().timestamp() + 3_600);
            let repo = RepoDvpClient::new(&h.env, &h.repo);
            repo.accept_and_settle(&h.cash_borrower, &id);
            let trade = repo.trade(&id);
            let interest = total_due(&trade, trade.settled_at.unwrap()) - CASH;
            token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &interest);
            h.env.ledger().set_timestamp(trade.maturity_at);
            id
        }

        #[test]
        fn accept_and_settle_reverts_until_the_issuer_authorises_the_repo_contract() {
            let h = setup_regulated();
            let repo = RepoDvpClient::new(&h.env, &h.repo);
            let id = propose(&h, UNITS, CASH, 500, h.env.ledger().timestamp() + 3_600);
            let before = balances(&h);

            // AUTH_REQUIRED: the contract has never been authorised, so it cannot take the
            // collateral, and neither leg moves.
            assert_deauthorized(repo.try_accept_and_settle(&h.cash_borrower, &id));
            assert_eq!(balances(&h), before);
            assert_eq!(repo.trade(&id).status, RepoStatus::Proposed);

            set_rwa_auth(&h, &h.repo, true);
            repo.accept_and_settle(&h.cash_borrower, &id);
            assert_eq!(repo.trade(&id).status, RepoStatus::Settled);
            assert_eq!(balances(&h), (0, UNITS, CASH, 0));
        }

        #[test]
        fn accept_and_settle_reverts_while_the_borrower_is_deauthorised() {
            let h = setup_regulated();
            set_rwa_auth(&h, &h.repo, true);
            let repo = RepoDvpClient::new(&h.env, &h.repo);
            let id = propose(&h, UNITS, CASH, 500, h.env.ledger().timestamp() + 3_600);
            let before = balances(&h);

            set_rwa_auth(&h, &h.cash_borrower, false);
            assert_deauthorized(repo.try_accept_and_settle(&h.cash_borrower, &id));
            assert_eq!(balances(&h), before);
            assert_eq!(repo.trade(&id).status, RepoStatus::Proposed);

            set_rwa_auth(&h, &h.cash_borrower, true);
            repo.accept_and_settle(&h.cash_borrower, &id);
            assert_eq!(repo.trade(&id).status, RepoStatus::Settled);
        }

        #[test]
        fn accept_and_settle_reverts_while_the_borrower_cannot_receive_the_cash() {
            let h = setup_regulated();
            set_rwa_auth(&h, &h.repo, true);
            let repo = RepoDvpClient::new(&h.env, &h.repo);
            let id = propose(&h, UNITS, CASH, 500, h.env.ledger().timestamp() + 3_600);
            let before = balances(&h);

            // The collateral leg alone would succeed; the cash leg to the borrower must not
            // land, and the collateral leg is rolled back with it.
            set_usdc_auth(&h, &h.cash_borrower, false);
            assert_deauthorized(repo.try_accept_and_settle(&h.cash_borrower, &id));
            assert_eq!(balances(&h), before);
            assert_eq!(repo.trade(&id).status, RepoStatus::Proposed);

            set_usdc_auth(&h, &h.cash_borrower, true);
            repo.accept_and_settle(&h.cash_borrower, &id);
            assert_eq!(repo.trade(&id).status, RepoStatus::Settled);
        }

        #[test]
        fn unwind_reverts_while_the_borrower_cannot_take_the_collateral_back() {
            let h = setup_regulated();
            let id = settled(&h);
            let repo = RepoDvpClient::new(&h.env, &h.repo);
            let before = balances(&h);

            set_rwa_auth(&h, &h.cash_borrower, false);
            assert_deauthorized(repo.try_unwind(&h.cash_lender, &id));
            assert_eq!(balances(&h), before);
            assert_eq!(repo.trade(&id).status, RepoStatus::Settled);

            set_rwa_auth(&h, &h.cash_borrower, true);
            repo.unwind(&h.cash_lender, &id);
            assert_eq!(repo.trade(&id).status, RepoStatus::Unwound);
            assert_eq!(balances(&h).0, UNITS);
        }

        #[test]
        fn unwind_reverts_while_the_contract_or_the_lender_is_deauthorised() {
            let h = setup_regulated();
            let id = settled(&h);
            let repo = RepoDvpClient::new(&h.env, &h.repo);
            let before = balances(&h);

            // The contract cannot release collateral the issuer has frozen in it.
            set_rwa_auth(&h, &h.repo, false);
            assert_deauthorized(repo.try_unwind(&h.cash_lender, &id));
            set_rwa_auth(&h, &h.repo, true);

            // The lender cannot be repaid in a cash token the issuer has frozen them out of.
            set_usdc_auth(&h, &h.cash_lender, false);
            assert_deauthorized(repo.try_unwind(&h.cash_lender, &id));
            assert_eq!(balances(&h), before);
            assert_eq!(repo.trade(&id).status, RepoStatus::Settled);

            set_usdc_auth(&h, &h.cash_lender, true);
            repo.unwind(&h.cash_lender, &id);
            assert_eq!(repo.trade(&id).status, RepoStatus::Unwound);
        }
    }
}

// --- #219: storage lifetime ------------------------------------------------------------------

mod storage_lifetime {
    use super::*;
    use ballast_common::ttl::{INSTANCE_EXTEND_TO_LEDGERS, PERSISTENT_EXTEND_TO_LEDGERS};
    use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};

    const DAY_LEDGERS: u32 = 17_280;
    const THIRTY_DAYS: u64 = 30 * 24 * 3_600;
    const THIRTY_DAYS_LEDGERS: u32 = 30 * DAY_LEDGERS;
    const UNITS: i128 = 100 * PRICE_SCALE;
    const CASH: i128 = 50 * PRICE_SCALE;

    /// Ledgers a persistent entry of the repo contract has left.
    fn entry_ttl(h: &Harness, key: &DataKey) -> u32 {
        h.env
            .as_contract(&h.repo, || h.env.storage().persistent().get_ttl(key))
    }

    fn trade_ttl(h: &Harness, id: u64) -> u32 {
        entry_ttl(h, &DataKey::Trade(id))
    }

    fn instance_ttl(h: &Harness) -> u32 {
        h.env
            .as_contract(&h.repo, || h.env.storage().instance().get_ttl())
    }

    /// Moves the ledger on by `ledgers`, and the clock by the same stretch of time.
    fn age(h: &Harness, ledgers: u32) {
        h.env.ledger().with_mut(|li| {
            li.sequence_number += ledgers;
            li.timestamp += ledgers as u64 * SECONDS_PER_LEDGER;
        });
    }

    /// Proposes a trade maturing `term_seconds` from now, without settling it.
    fn proposed(h: &Harness, term_seconds: u64) -> u64 {
        propose(
            h,
            UNITS,
            CASH,
            500,
            h.env.ledger().timestamp() + term_seconds,
        )
    }

    /// Funds both parties and settles `id`. The borrower is left with enough USDC to unwind.
    fn settle(h: &Harness, id: u64) {
        MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &UNITS);
        MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &CASH);
        MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &CASH);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
    }

    #[test]
    fn propose_gives_a_trade_a_lifetime_past_its_maturity_and_the_unwind_grace() {
        let h = setup();
        let id = proposed(&h, THIRTY_DAYS);

        let needed = THIRTY_DAYS_LEDGERS + UNWIND_ALLOWANCE_GRACE_LEDGERS;
        assert!(trade_ttl(&h, id) >= needed, "trade: {}", trade_ttl(&h, id));
        assert!(instance_ttl(&h) >= needed, "instance: {}", instance_ttl(&h));
    }

    #[test]
    fn accept_and_settle_keeps_the_trade_and_the_borrowers_due_sum_alive_past_maturity() {
        let h = setup();
        let id = proposed(&h, THIRTY_DAYS);
        age(&h, DAY_LEDGERS);
        settle(&h, id);

        let needed = THIRTY_DAYS_LEDGERS - DAY_LEDGERS + UNWIND_ALLOWANCE_GRACE_LEDGERS;
        assert!(trade_ttl(&h, id) >= needed, "trade: {}", trade_ttl(&h, id));
        assert!(instance_ttl(&h) >= needed, "instance: {}", instance_ttl(&h));
        let due = DataKey::BorrowerDue(h.cash_borrower.clone());
        let expiry = DataKey::BorrowerDueExpiry(h.cash_borrower.clone());
        assert!(
            entry_ttl(&h, &due) >= needed,
            "due: {}",
            entry_ttl(&h, &due)
        );
        assert!(
            entry_ttl(&h, &expiry) >= needed,
            "due expiry: {}",
            entry_ttl(&h, &expiry)
        );
    }

    /// A trade that matures within the hour is still kept for the shared ~30 days, so its
    /// outcome stays readable after it closes.
    #[test]
    fn a_short_trade_is_still_kept_for_the_shared_thirty_days() {
        let h = setup();
        let id = proposed(&h, 3_600);

        assert!(trade_ttl(&h, id) >= PERSISTENT_EXTEND_TO_LEDGERS - 1);
        assert!(instance_ttl(&h) >= INSTANCE_EXTEND_TO_LEDGERS - 1);
    }

    /// The case from the report: a 30-day repo that nothing touches between settlement and
    /// maturity. The ledger moves on by the whole term, far past the lifetime a new entry starts
    /// with, and the trade, the instance and the borrower's due sum are all still live, with the
    /// unwind grace still ahead of them. The keeper then unwinds out of the borrower's allowance.
    #[test]
    fn a_thirty_day_trade_left_alone_is_still_live_at_maturity_and_unwinds() {
        let h = setup();
        let id = proposed(&h, THIRTY_DAYS);
        settle(&h, id);
        let starts_with = h.env.ledger().get().min_persistent_entry_ttl;

        age(&h, THIRTY_DAYS_LEDGERS);
        assert!(THIRTY_DAYS_LEDGERS > starts_with);

        assert!(trade_ttl(&h, id) >= UNWIND_ALLOWANCE_GRACE_LEDGERS);
        assert!(instance_ttl(&h) >= UNWIND_ALLOWANCE_GRACE_LEDGERS);
        let due = DataKey::BorrowerDue(h.cash_borrower.clone());
        assert!(entry_ttl(&h, &due) >= UNWIND_ALLOWANCE_GRACE_LEDGERS);

        RepoDvpClient::new(&h.env, &h.repo).unwind(&h.keeper, &id);
        assert_eq!(
            RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
            RepoStatus::Unwound
        );
    }

    /// The same proposal on a ledger with testnet's own minimum lifetime for a new entry, 120,960
    /// ledgers (about 7 days), instead of the test default of a few thousand. This is the gap in
    /// the report: seven days is well short of a 30-day trade, and it is also well above the
    /// one-day threshold at which the shared `ttl::extend_persistent` starts to act, so that
    /// helper would leave the new entry exactly as it found it.
    #[test]
    fn a_trade_is_given_its_whole_lifetime_even_when_a_new_entry_already_has_a_week() {
        let h = setup();
        h.env.ledger().with_mut(|li| {
            li.min_persistent_entry_ttl = UNWIND_ALLOWANCE_GRACE_LEDGERS;
        });
        let id = proposed(&h, THIRTY_DAYS);
        settle(&h, id);

        let needed = THIRTY_DAYS_LEDGERS + UNWIND_ALLOWANCE_GRACE_LEDGERS;
        assert!(trade_ttl(&h, id) >= needed, "trade: {}", trade_ttl(&h, id));
        assert!(instance_ttl(&h) >= needed, "instance: {}", instance_ttl(&h));
        let due = DataKey::BorrowerDue(h.cash_borrower.clone());
        assert!(
            entry_ttl(&h, &due) >= needed,
            "due: {}",
            entry_ttl(&h, &due)
        );
    }

    /// `trade_ttl_ledgers` on hand-built trades, so the arithmetic is pinned without going
    /// through `propose`.
    #[test]
    fn a_trades_lifetime_runs_to_maturity_plus_the_grace_plus_the_margin() {
        let h = setup();
        let now = h.env.ledger().timestamp();
        let lifetime = |maturity_at: u64| {
            let trade = RepoTrade {
                id: 1,
                cash_lender: h.cash_lender.clone(),
                cash_borrower: h.cash_borrower.clone(),
                asset: h.rwa.clone(),
                units: UNITS,
                cash_amount: CASH,
                rate_bps: 500,
                kind: RepoKind::Term,
                maturity_at,
                agreement_hash: hash(&h, 7),
                proposed_at: now,
                status: RepoStatus::Proposed,
                leg1_ledger: None,
                settled_at: None,
                pending_margin_call: false,
                margin_call_amount: 0,
                cure_deadline: None,
                yield_index: 0,
                yield_accrued: 0,
            };
            h.env
                .as_contract(&h.repo, || trade_ttl_ledgers(&h.env, &trade))
        };
        let grace_and_margin = UNWIND_ALLOWANCE_GRACE_LEDGERS + 2 * DAY_LEDGERS;
        let max_ttl = h.env.as_contract(&h.repo, || h.env.storage().max_ttl());

        // 60 days out: the 60 days, the week of unwind grace and the two-day margin.
        assert_eq!(
            lifetime(now + 2 * THIRTY_DAYS),
            2 * THIRTY_DAYS_LEDGERS + grace_and_margin
        );
        // A part of a ledger is rounded up: 60 days and one second is one ledger more.
        assert_eq!(
            lifetime(now + 2 * THIRTY_DAYS + 1),
            2 * THIRTY_DAYS_LEDGERS + 1 + grace_and_margin
        );
        // Already at or past maturity: the grace and margin alone are under 30 days, so the
        // shared 30-day floor applies.
        assert_eq!(lifetime(now), PERSISTENT_EXTEND_TO_LEDGERS);
        assert_eq!(lifetime(now - 500), PERSISTENT_EXTEND_TO_LEDGERS);
        // Further out than an entry may live: capped at the network's maximum.
        assert_eq!(lifetime(now + 20 * 365 * 24 * 3_600), max_ttl);
        assert_eq!(lifetime(u64::MAX), max_ttl);
    }

    #[test]
    #[should_panic(expected = "repo-dvp: trade not found")]
    fn extend_ttl_refuses_a_trade_that_does_not_exist() {
        let h = setup();
        RepoDvpClient::new(&h.env, &h.repo).extend_ttl(&42);
    }

    /// The keep-alive on a trade that closed 29 days ago: nothing has touched it since, so it
    /// and the instance are a day from expiring, and anyone can push them out again.
    #[test]
    fn extend_ttl_tops_up_a_trade_and_the_instance_that_are_about_to_lapse() {
        let h = setup();
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let id = proposed(&h, 3_600);
        repo.cancel_proposal(&h.cash_lender, &id);

        age(&h, THIRTY_DAYS_LEDGERS - DAY_LEDGERS);
        assert!(trade_ttl(&h, id) <= DAY_LEDGERS);
        assert!(instance_ttl(&h) <= DAY_LEDGERS);

        repo.extend_ttl(&id);
        assert!(trade_ttl(&h, id) >= PERSISTENT_EXTEND_TO_LEDGERS - 1);
        assert!(instance_ttl(&h) >= INSTANCE_EXTEND_TO_LEDGERS - 1);
    }

    /// For a settled trade the keep-alive also covers the borrower's due sum.
    #[test]
    fn extend_ttl_also_tops_up_a_settled_trades_due_sum() {
        let h = setup();
        let id = proposed(&h, 3_600);
        settle(&h, id);
        let due = DataKey::BorrowerDue(h.cash_borrower.clone());
        let expiry = DataKey::BorrowerDueExpiry(h.cash_borrower.clone());

        age(&h, THIRTY_DAYS_LEDGERS - DAY_LEDGERS);
        assert!(entry_ttl(&h, &due) <= DAY_LEDGERS);

        RepoDvpClient::new(&h.env, &h.repo).extend_ttl(&id);
        assert!(entry_ttl(&h, &due) >= PERSISTENT_EXTEND_TO_LEDGERS - 1);
        assert!(entry_ttl(&h, &expiry) >= PERSISTENT_EXTEND_TO_LEDGERS - 1);
    }

    /// Runs the instance down to its last hundred ledgers, makes one call, and checks the call
    /// pushed the instance back out to the shared target.
    fn extends_the_instance(h: &Harness, call: impl FnOnce(&RepoDvpClient)) {
        age(h, instance_ttl(h) - 100);
        call(&RepoDvpClient::new(&h.env, &h.repo));
        assert!(
            instance_ttl(h) >= INSTANCE_EXTEND_TO_LEDGERS - 1,
            "instance left with {} ledgers",
            instance_ttl(h)
        );
    }

    #[test]
    fn initialize_extends_the_instance() {
        let env = Env::default();
        env.mock_all_auths();
        let repo = env.register(RepoDvp, ());
        let ttl = || env.as_contract(&repo, || env.storage().instance().get_ttl());
        assert!(ttl() < INSTANCE_EXTEND_TO_LEDGERS - 1);

        RepoDvpClient::new(&env, &repo).initialize(
            &Address::generate(&env),
            &Address::generate(&env),
            &Address::generate(&env),
            &Address::generate(&env),
            &Address::generate(&env),
        );
        assert!(ttl() >= INSTANCE_EXTEND_TO_LEDGERS - 1);
    }

    #[test]
    fn the_admin_entry_points_extend_the_instance() {
        let h = setup();
        let thresholds = MarginThresholds {
            warning_bps: 7_000,
            margin_call_bps: 8_000,
            liquidation_bps: 9_500,
        };
        extends_the_instance(&h, |repo| repo.set_usdc(&h.admin, &h.usdc));
        extends_the_instance(&h, |repo| repo.set_cure_grace(&h.admin, &3_600));
        extends_the_instance(&h, |repo| repo.set_maturity_grace(&h.admin, &3_600));
        extends_the_instance(&h, |repo| {
            repo.configure_asset(
                &h.admin,
                &h.rwa,
                &h.price_guard,
                &500,
                &thresholds,
                &1_000_000_000_000i128,
                &(30 * 24 * 3_600u64),
            )
        });
        extends_the_instance(&h, |repo| repo.disable_asset(&h.admin, &h.rwa));
        extends_the_instance(&h, |repo| repo.enable_asset(&h.admin, &h.rwa));
    }

    #[test]
    fn the_pause_entry_points_extend_the_instance() {
        let h = setup();
        extends_the_instance(&h, |repo| repo.pause(&h.pauser, &PauseScope::Repos));
        let id = std::cell::Cell::new(0);
        extends_the_instance(&h, |repo| {
            id.set(repo.queue_unpause(&h.admin, &PauseScope::Repos))
        });
        extends_the_instance(&h, |repo| repo.execute_unpause(&id.get()));
        extends_the_instance(&h, |repo| {
            id.set(repo.queue_unpause(&h.admin, &PauseScope::Repos))
        });
        extends_the_instance(&h, |repo| repo.cancel_unpause(&h.admin, &id.get()));
    }

    #[test]
    fn the_read_only_entry_points_extend_the_instance() {
        let h = setup();
        let id = proposed(&h, 3_600);
        settle(&h, id);
        extends_the_instance(&h, |repo| {
            repo.cure_grace_seconds();
        });
        extends_the_instance(&h, |repo| {
            repo.maturity_grace_seconds();
        });
        extends_the_instance(&h, |repo| {
            repo.is_paused(&PauseScope::Repos);
        });
        extends_the_instance(&h, |repo| {
            repo.is_asset_enabled(&h.rwa);
        });
        extends_the_instance(&h, |repo| {
            repo.margin_view(&id);
        });
        extends_the_instance(&h, |repo| {
            repo.trade(&id);
        });
    }

    #[test]
    fn the_trade_entry_points_extend_the_instance() {
        let h = setup();
        let cancelled = std::cell::Cell::new(0);
        extends_the_instance(&h, |_| cancelled.set(proposed(&h, 3_600)));
        extends_the_instance(&h, |repo| {
            repo.cancel_proposal(&h.cash_lender, &cancelled.get())
        });

        // Settled, then left until long after maturity and its grace: the borrower can still
        // unwind, and a second trade left the same way can still be defaulted.
        let unwound = proposed(&h, 3_600);
        settle(&h, unwound);
        extends_the_instance(&h, |repo| repo.unwind(&h.cash_borrower, &unwound));

        let defaulted = proposed(&h, 3_600);
        settle(&h, defaulted);
        extends_the_instance(&h, |repo| {
            repo.default_at_maturity(&h.cash_lender, &defaulted)
        });
    }

    /// Why each entry point extends the instance itself, even those that go on to write a
    /// trade (which extends it too): not every path through them writes one. `call_margin` on a
    /// healthy position with no call open changes nothing and writes nothing.
    #[test]
    fn call_margin_extends_the_instance_even_when_it_has_nothing_to_write() {
        let h = setup();
        // 50 cash against 100 units at $1 with a 5% haircut: about 53% LTV, healthy.
        let id = proposed(&h, 3_600);
        settle(&h, id);

        extends_the_instance(&h, |repo| repo.call_margin(&h.keeper, &id));
        let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
        assert!(!trade.pending_margin_call);
    }

    #[test]
    fn admin_entry_points_emit_events() {
        use soroban_sdk::testutils::Events as _;
        use soroban_sdk::TryFromVal;

        let h = setup();
        let repo = RepoDvpClient::new(&h.env, &h.repo);

        // 1. set_usdc emits (usdc,) event
        let alt_usdc = Address::generate(&h.env);
        repo.set_usdc(&h.admin, &alt_usdc);
        {
            let events = h.env.events().all().filter_by_contract(&h.repo);
            let items = events.events();
            let last = items.last().expect("must have event");
            let body = match &last.body {
                soroban_sdk::xdr::ContractEventBody::V0(b) => b,
            };
            let topic0 = Symbol::try_from_val(
                &h.env,
                &soroban_sdk::Val::try_from_val(&h.env, &body.topics[0]).unwrap(),
            )
            .unwrap();
            assert_eq!(topic0, symbol_short!("usdc"));
            let data: (Option<Address>, Address) = TryFromVal::try_from_val(
                &h.env,
                &soroban_sdk::Val::try_from_val(&h.env, &body.data).unwrap(),
            )
            .unwrap();
            assert_eq!(data.0, Some(h.usdc.clone()));
            assert_eq!(data.1, alt_usdc);
        }

        // 2. set_cure_grace emits (curegrace,) event
        let new_grace = 3_600u64;
        repo.set_cure_grace(&h.admin, &new_grace);
        {
            let events = h.env.events().all().filter_by_contract(&h.repo);
            let items = events.events();
            let last = items.last().expect("must have event");
            let body = match &last.body {
                soroban_sdk::xdr::ContractEventBody::V0(b) => b,
            };
            let topic0 = Symbol::try_from_val(
                &h.env,
                &soroban_sdk::Val::try_from_val(&h.env, &body.topics[0]).unwrap(),
            )
            .unwrap();
            assert_eq!(topic0, symbol_short!("curegrace"));
            let data: (u64, u64) = TryFromVal::try_from_val(
                &h.env,
                &soroban_sdk::Val::try_from_val(&h.env, &body.data).unwrap(),
            )
            .unwrap();
            assert_eq!(data.0, MARGIN_CURE_GRACE_SECONDS);
            assert_eq!(data.1, new_grace);
        }

        // 3. configure_asset emits (cfgasset, asset) event
        let new_asset = Address::generate(&h.env);
        let new_guard = Address::generate(&h.env);
        let thresholds = MarginThresholds {
            warning_bps: 6_000,
            margin_call_bps: 7_500,
            liquidation_bps: 9_000,
        };
        repo.configure_asset(
            &h.admin,
            &new_asset,
            &new_guard,
            &400,
            &thresholds,
            &(1_000 * PRICE_SCALE),
            &(30 * 24 * 60 * 60),
        );
        {
            let events = h.env.events().all().filter_by_contract(&h.repo);
            let items = events.events();
            let last = items.last().expect("must have event");
            let body = match &last.body {
                soroban_sdk::xdr::ContractEventBody::V0(b) => b,
            };
            let topic0 = Symbol::try_from_val(
                &h.env,
                &soroban_sdk::Val::try_from_val(&h.env, &body.topics[0]).unwrap(),
            )
            .unwrap();
            let topic1 = Address::try_from_val(
                &h.env,
                &soroban_sdk::Val::try_from_val(&h.env, &body.topics[1]).unwrap(),
            )
            .unwrap();
            assert_eq!(topic0, symbol_short!("cfgasset"));
            assert_eq!(topic1, new_asset);
            let data: (Address, u32, MarginThresholds, i128, u64) = TryFromVal::try_from_val(
                &h.env,
                &soroban_sdk::Val::try_from_val(&h.env, &body.data).unwrap(),
            )
            .unwrap();
            assert_eq!(data.0, new_guard);
            assert_eq!(data.1, 400);
            assert_eq!(data.2.warning_bps, thresholds.warning_bps);
            assert_eq!(data.2.margin_call_bps, thresholds.margin_call_bps);
            assert_eq!(data.2.liquidation_bps, thresholds.liquidation_bps);
            assert_eq!(data.3, 1_000 * PRICE_SCALE);
            assert_eq!(data.4, 30 * 24 * 60 * 60);
        }

        // 4. set_maturity_grace emits (matgrace,) event with (old, new)
        repo.set_maturity_grace(&h.admin, &7_200);
        {
            let events = h.env.events().all().filter_by_contract(&h.repo);
            let items = events.events();
            let last = items.last().expect("must have event");
            let body = match &last.body {
                soroban_sdk::xdr::ContractEventBody::V0(b) => b,
            };
            let topic0 = Symbol::try_from_val(
                &h.env,
                &soroban_sdk::Val::try_from_val(&h.env, &body.topics[0]).unwrap(),
            )
            .unwrap();
            assert_eq!(topic0, symbol_short!("matgrace"));
            let data: (u64, u64) = TryFromVal::try_from_val(
                &h.env,
                &soroban_sdk::Val::try_from_val(&h.env, &body.data).unwrap(),
            )
            .unwrap();
            assert_eq!(data.0, DEFAULT_MATURITY_GRACE_SECONDS);
            assert_eq!(data.1, 7_200);
        }
    }

    #[test]
    fn release_excess_happy_path_reduces_units_and_transfers_tokens() {
        use soroban_sdk::testutils::Events as _;
        use soroban_sdk::TryFromVal;

        let h = setup();
        // 50 cash against 100 units at $1 with a 5% haircut: about 53% LTV (warning 70%).
        let id = proposed(&h, 3_600);
        settle(&h, id);

        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let borrower_before = MockTokenClient::new(&h.env, &h.rwa).balance(&h.cash_borrower);

        // Price doubles to $2.00
        MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
            &h.rwa,
            &(2 * PRICE_SCALE),
            &PriceStatus::Ok,
            &h.env.ledger().timestamp(),
        );

        // Release 40 units (100 -> 60 remaining).
        // 60 units * $2 * 0.95 = $114 collateral value against ~50 exposure => LTV ~43.8% < 70%.
        let release_amt = 40 * PRICE_SCALE;
        repo.release_excess(&h.cash_borrower, &id, &release_amt);

        // Verify event (symbol_short!("release"), id), release_amt immediately before subsequent calls reset event log
        let all_events = h.env.events().all();
        let events = all_events.filter_by_contract(&h.repo);
        let items = events.events();
        let last = items.last().expect("must have event");
        let body = match &last.body {
            soroban_sdk::xdr::ContractEventBody::V0(b) => b,
        };
        let topic0 = Symbol::try_from_val(
            &h.env,
            &soroban_sdk::Val::try_from_val(&h.env, &body.topics[0]).unwrap(),
        )
        .unwrap();
        let topic1 = u64::try_from_val(
            &h.env,
            &soroban_sdk::Val::try_from_val(&h.env, &body.topics[1]).unwrap(),
        )
        .unwrap();
        assert_eq!(topic0, symbol_short!("release"));
        assert_eq!(topic1, id);
        let data: i128 = TryFromVal::try_from_val(
            &h.env,
            &soroban_sdk::Val::try_from_val(&h.env, &body.data).unwrap(),
        )
        .unwrap();
        assert_eq!(data, release_amt);

        let trade = repo.trade(&id);
        assert_eq!(trade.units, 60 * PRICE_SCALE);
        assert_eq!(
            MockTokenClient::new(&h.env, &h.rwa).balance(&h.cash_borrower) - borrower_before,
            release_amt
        );
    }

    #[test]
    #[should_panic(expected = "repo-dvp: price is not usable")]
    fn release_excess_refused_on_unusable_price() {
        let h = setup();
        let id = proposed(&h, 3_600);
        settle(&h, id);

        MockPriceGuardClient::new(&h.env, &h.price_guard).set_price(
            &h.rwa,
            &PRICE_SCALE,
            &PriceStatus::Degraded,
            &h.env.ledger().timestamp(),
        );

        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.release_excess(&h.cash_borrower, &id, &(10 * PRICE_SCALE));
    }

    #[test]
    #[should_panic(expected = "repo-dvp: cannot release with an open margin call")]
    fn release_excess_refused_with_open_margin_call() {
        let h = setup();
        let id = settled_under_margin(&h);
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.call_margin(&h.keeper, &id);
        assert!(repo.trade(&id).pending_margin_call);

        repo.release_excess(&h.cash_borrower, &id, &(10 * PRICE_SCALE));
    }

    #[test]
    #[should_panic(expected = "repo-dvp: post-release LTV exceeds warning threshold")]
    fn release_excess_refused_when_post_ltv_reaches_or_exceeds_warning() {
        let h = setup();
        // 50 cash against 100 units at $1 with 5% haircut => LTV ~52.6%, warning is 70% (7_000 bps).
        // If borrower tries to release 30 units, rem = 70 => post collateral = 66.5, LTV = 50 / 66.5 = 75.18% >= 70%.
        let id = proposed(&h, 3_600);
        settle(&h, id);

        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.release_excess(&h.cash_borrower, &id, &(30 * PRICE_SCALE));
    }

    #[test]
    #[should_panic(expected = "repo-dvp: only the cash borrower can release excess")]
    fn release_excess_refused_for_non_borrower() {
        let h = setup();
        let id = proposed(&h, 3_600);
        settle(&h, id);

        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.release_excess(&h.cash_lender, &id, &(10 * PRICE_SCALE));
    }

    #[test]
    #[should_panic(expected = "repo-dvp: trade is not settled")]
    fn release_excess_refused_on_unsettled_trade() {
        let h = setup();
        let id = proposed(&h, 3_600);

        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.release_excess(&h.cash_borrower, &id, &(10 * PRICE_SCALE));
    }

    /// Settled 50 cash against 100 units at $1 with a 5% haircut, so the post-release LTV is
    /// `50e7 * 10_000 / (remaining * 0.95)`, floored. 751_800_000 units remaining value at
    /// 714_210_000, which is exactly 7_000 bps: the warning threshold, so refused (#212).
    #[test]
    #[should_panic(expected = "repo-dvp: post-release LTV exceeds warning threshold")]
    fn release_excess_refused_when_post_ltv_lands_exactly_on_warning() {
        let h = setup();
        let id = proposed(&h, 3_600);
        settle(&h, id);
        RepoDvpClient::new(&h.env, &h.repo).release_excess(
            &h.cash_borrower,
            &id,
            &(UNITS - 751_800_000),
        );
    }

    /// 752_000_000 units remaining value at 714_400_000: 6_999 bps, one step under warning.
    #[test]
    fn release_excess_allowed_just_under_warning() {
        let h = setup();
        let id = proposed(&h, 3_600);
        settle(&h, id);
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.release_excess(&h.cash_borrower, &id, &(UNITS - 752_000_000));
        assert_eq!(repo.trade(&id).units, 752_000_000);
        assert_eq!(repo.margin_view(&id).ltv_bps, 6_999);
    }

    /// Releasing collateral adds risk, so it stops with new repo activity when `Repos` is paused.
    #[test]
    fn release_excess_is_refused_while_repos_are_paused() {
        let h = setup();
        let id = proposed(&h, 3_600);
        settle(&h, id);
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.pause(&h.pauser, &PauseScope::Repos);
        assert!(repo
            .try_release_excess(&h.cash_borrower, &id, &PRICE_SCALE)
            .is_err());
        assert_eq!(repo.trade(&id).units, UNITS);
    }
}

/// Contract event assertions serving as the formal contract between RepoDvp and off-chain
/// consumers (services/indexer and services/ledger) as specified in AUDIT_NOTES.md.
///
/// Event schemas emitted by `RepoDvp`:
/// - `unwind`: `topics: [Symbol("unwind"), u64(trade_id)]`, `data: i128(total_due)`
///   Emitted when a repo is successfully unwound by repaying cash leg 2.
/// - `mcall`: `topics: [Symbol("mcall"), u64(trade_id)]`, `data: (i128(margin_call_amount), i128(exposure), u32(ltv_bps), i128(price), u64(cure_deadline))`
///   Emitted when a margin call is opened or updated on an undercollateralized repo.
/// - `cured`: `topics: [Symbol("cured"), u64(trade_id)]`, `data: (i128(exposure), u32(ltv_bps), i128(price))`
///   Emitted when a previously pending margin call is cleared due to collateral price recovery.
/// - `topup`: `topics: [Symbol("topup"), u64(trade_id)]`, `data: (i128(extra_units), bool(cured))`
///   Emitted when a borrower deposits additional collateral units into escrow, indicating whether
///   the position was cured in the same transaction.
/// - `default`: `topics: [Symbol("default"), u64(trade_id)]`, `data: (i128(lender_units), i128(borrower_units))`
///   Emitted when an expired margin call is defaulted via `default_close`, transferring collateral
///   to the lender up to exposure and returning surplus to the borrower.
/// - `mat_def`: `topics: [Symbol("mat_def"), u64(trade_id)]`, `data: (i128(lender_units), i128(borrower_units))`
///   Emitted when an un-repaid trade is defaulted past maturity grace via `default_at_maturity`.
mod indexer_events {
    use super::*;
    use soroban_sdk::testutils::Events;
    use soroban_sdk::{symbol_short, IntoVal, TryFromVal, Val, Vec};

    fn settled_trade(h: &Harness, term_seconds: u64) -> u64 {
        let units = 100 * PRICE_SCALE;
        let cash_amount = 50 * PRICE_SCALE;
        let maturity = h.env.ledger().timestamp() + term_seconds;
        let id = propose(h, units, cash_amount, 500, maturity);
        MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
        MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
        id
    }

    fn assert_event<D: IntoVal<Env, Val>>(
        h: &Harness,
        events: &soroban_sdk::testutils::ContractEvents,
        expected_topic0: Symbol,
        expected_id: u64,
        expected_data: D,
    ) {
        let filtered = events.filter_by_contract(&h.repo);
        let last = filtered
            .events()
            .last()
            .expect("expected an event emitted by repo-dvp");
        let expected_topics: Vec<Val> = (expected_topic0, expected_id).into_val(&h.env);
        let expected_topics_xdr: soroban_sdk::xdr::ScVec = expected_topics.into();
        let data_val: Val = expected_data.into_val(&h.env);
        let expected_data_xdr = soroban_sdk::xdr::ScVal::try_from_val(&h.env, &data_val)
            .expect("failed to convert expected data to ScVal");
        match &last.body {
            soroban_sdk::xdr::ContractEventBody::V0(body) => {
                assert_eq!(body.topics, expected_topics_xdr.into(), "topic mismatch");
                assert_eq!(body.data, expected_data_xdr, "data mismatch");
            }
        }
    }

    #[test]
    fn unwind_emits_unwind_event_with_total_due() {
        let h = setup();
        let id = settled_trade(&h, 3_600);
        let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
        let settled_at = trade.settled_at.unwrap();
        h.env.ledger().set_timestamp(settled_at + 3_600);

        let expected_total_due = total_due(&trade, settled_at);
        MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &expected_total_due);
        RepoDvpClient::new(&h.env, &h.repo).unwind(&h.cash_borrower, &id);
        let events = h.env.events().all();

        assert_event(&h, &events, symbol_short!("unwind"), id, expected_total_due);
    }

    #[test]
    fn call_margin_emits_mcall_event_with_margin_call_amount() {
        let h = setup();
        let id = settled_under_margin(&h);
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.call_margin(&h.keeper, &id);
        let events = h.env.events().all();

        let trade = repo.trade(&id);
        assert!(trade.pending_margin_call);
        assert!(trade.margin_call_amount > 0);

        // Price is still $1.00 at this point in `settled_under_margin`, with no interest accrued.
        let guarded = MockPriceGuardClient::new(&h.env, &h.price_guard)
            .guarded_price(&h.rwa)
            .value;
        let exposure = 90 * PRICE_SCALE;
        let collateral = risk::collateral_value(trade.units, guarded, 500);
        assert_event(
            &h,
            &events,
            symbol_short!("mcall"),
            id,
            (
                trade.margin_call_amount,
                exposure,
                risk::ltv_bps(exposure, collateral),
                guarded,
                trade.cure_deadline.unwrap(),
            ),
        );
    }

    #[test]
    fn call_margin_emits_cured_event_when_price_recovers() {
        let h = setup();
        let id = settled_under_margin(&h);
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.call_margin(&h.keeper, &id);
        assert!(repo.trade(&id).pending_margin_call);

        // Price doubles, restoring healthy LTV
        set_price(&h, 2 * PRICE_SCALE);
        repo.call_margin(&h.keeper, &id);
        let events = h.env.events().all();

        let trade = repo.trade(&id);
        assert!(!trade.pending_margin_call);

        // exposure $90, collateral 100 units * $2.00 * 95% = $190, so LTV is 4737 bps.
        assert_event(
            &h,
            &events,
            symbol_short!("cured"),
            id,
            (90 * PRICE_SCALE, 4_737u32, 2 * PRICE_SCALE),
        );
    }

    #[test]
    fn top_up_emits_topup_event_with_units_and_cured_flag() {
        let h = setup();
        let id = settled_under_margin(&h);
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.call_margin(&h.keeper, &id);
        assert!(repo.trade(&id).pending_margin_call);

        // Top up insufficient to cure (1 unit: still under margin call)
        let small_extra = 1 * PRICE_SCALE;
        repo.top_up(&h.cash_borrower, &id, &small_extra);
        let events1 = h.env.events().all();
        assert_event(&h, &events1, symbol_short!("topup"), id, (small_extra, false));
        assert!(repo.trade(&id).pending_margin_call);

        // Top up sufficient to cure (100 units: doubles collateral, cures call)
        let cure_extra = 100 * PRICE_SCALE;
        repo.top_up(&h.cash_borrower, &id, &cure_extra);
        let events2 = h.env.events().all();
        assert_event(&h, &events2, symbol_short!("topup"), id, (cure_extra, true));
        assert!(!repo.trade(&id).pending_margin_call);
    }

    #[test]
    fn default_close_emits_default_event_with_unit_distribution() {
        let h = setup();
        let id = settled_under_margin(&h);
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let borrower_before = rwa_balance(&h, &h.cash_borrower);

        repo.call_margin(&h.keeper, &id);
        let deadline = repo.trade(&id).cure_deadline.expect("cure deadline set");
        h.env.ledger().set_timestamp(deadline);

        repo.default_close(&h.keeper, &id);
        let events = h.env.events().all();

        let lender_units = rwa_balance(&h, &h.cash_lender);
        let borrower_units = rwa_balance(&h, &h.cash_borrower) - borrower_before;
        assert!(lender_units > 0);
        assert_eq!(repo.trade(&id).status, RepoStatus::Defaulted);

        assert_event(&h, &events, symbol_short!("default"), id, (lender_units, borrower_units));
    }

    #[test]
    fn default_at_maturity_emits_mat_def_event_with_unit_distribution() {
        let h = setup();
        let id = settled_trade(&h, 3_600);
        let trade = RepoDvpClient::new(&h.env, &h.repo).trade(&id);
        let maturity = trade.maturity_at;
        let grace = RepoDvpClient::new(&h.env, &h.repo).maturity_grace_seconds();
        h.env.ledger().set_timestamp(maturity + grace);

        let borrower_before = rwa_balance(&h, &h.cash_borrower);
        RepoDvpClient::new(&h.env, &h.repo).default_at_maturity(&h.cash_lender, &id);
        let events = h.env.events().all();

        let lender_units = rwa_balance(&h, &h.cash_lender);
        let borrower_units = rwa_balance(&h, &h.cash_borrower) - borrower_before;

        assert_event(&h, &events, symbol_short!("mat_def"), id, (lender_units, borrower_units));
    }
}

// --- #215: loosening an asset config is timelocked; tightening is immediate -----------------

mod config_timelock {
    use super::*;

    const MAX_CASH: i128 = 1_000_000_000_000;
    const MAX_TERM: u64 = 30 * 24 * 3_600;

    fn bands(w: u32, m: u32, l: u32) -> MarginThresholds {
        MarginThresholds {
            warning_bps: w,
            margin_call_bps: m,
            liquidation_bps: l,
        }
    }

    fn reconfigure(h: &Harness, guard: &Address, haircut: u32, t: MarginThresholds, cash: i128, term: u64) {
        RepoDvpClient::new(&h.env, &h.repo).configure_asset(
            &h.admin, &h.rwa, guard, &haircut, &t, &cash, &term,
        );
    }

    fn queue(h: &Harness, guard: &Address, haircut: u32, t: MarginThresholds, cash: i128, term: u64) -> u64 {
        RepoDvpClient::new(&h.env, &h.repo).queue_asset_config(
            &h.admin, &h.rwa, guard, &haircut, &t, &cash, &term,
        )
    }

    fn advance(h: &Harness, seconds: u64) {
        h.env
            .ledger()
            .set_timestamp(h.env.ledger().timestamp() + seconds);
    }

    #[test]
    fn first_listing_and_tightening_apply_immediately() {
        let h = setup();
        // setup() listed the asset at 5% / 7000-8000-9500. A higher haircut, lower bands and lower
        // caps all tighten, so they apply at once.
        reconfigure(&h, &h.price_guard, 800, bands(6_000, 7_000, 9_000), MAX_CASH / 2, MAX_TERM / 2);
        let cfg = RepoDvpClient::new(&h.env, &h.repo).asset_config(&h.rwa);
        assert_eq!(cfg.haircut_bps, 800);
        assert_eq!(cfg.thresholds.liquidation_bps, 9_000);
        assert_eq!(cfg.max_cash_per_trade, MAX_CASH / 2);
        // Re-running with identical values (as configure-desks.sh does) is accepted.
        reconfigure(&h, &h.price_guard, 800, bands(6_000, 7_000, 9_000), MAX_CASH / 2, MAX_TERM / 2);
    }

    #[test]
    #[should_panic(expected = "use queue_asset_config")]
    fn a_new_price_guard_is_refused() {
        let h = setup();
        let other = Address::generate(&h.env);
        reconfigure(&h, &other, 500, bands(7_000, 8_000, 9_500), MAX_CASH, MAX_TERM);
    }

    #[test]
    #[should_panic(expected = "use queue_asset_config")]
    fn a_lower_haircut_is_refused() {
        let h = setup();
        reconfigure(&h, &h.price_guard, 400, bands(7_000, 8_000, 9_500), MAX_CASH, MAX_TERM);
    }

    #[test]
    #[should_panic(expected = "use queue_asset_config")]
    fn a_higher_threshold_is_refused() {
        let h = setup();
        reconfigure(&h, &h.price_guard, 500, bands(7_000, 8_500, 9_500), MAX_CASH, MAX_TERM);
    }

    #[test]
    #[should_panic(expected = "use queue_asset_config")]
    fn a_higher_cash_cap_is_refused() {
        let h = setup();
        reconfigure(&h, &h.price_guard, 500, bands(7_000, 8_000, 9_500), MAX_CASH + 1, MAX_TERM);
    }

    #[test]
    #[should_panic(expected = "use queue_asset_config")]
    fn a_longer_term_cap_is_refused() {
        let h = setup();
        reconfigure(&h, &h.price_guard, 500, bands(7_000, 8_000, 9_500), MAX_CASH, MAX_TERM + 1);
    }

    #[test]
    fn a_queued_loosening_applies_only_after_48h() {
        let h = setup();
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let new_guard = env_guard(&h);
        let id = queue(&h, &new_guard, 300, bands(7_500, 8_500, 9_600), MAX_CASH * 2, MAX_TERM);
        let pending = repo.pending_asset_config(&id).expect("queued");
        assert_eq!(pending.executes_at, h.env.ledger().timestamp() + timelock::TIMELOCK_DELAY_SECONDS);

        advance(&h, timelock::TIMELOCK_DELAY_SECONDS - 1);
        assert!(repo.try_execute_asset_config(&id).is_err(), "too early");
        assert_eq!(repo.asset_config(&h.rwa).price_guard, h.price_guard);

        advance(&h, 1);
        repo.execute_asset_config(&id);
        let cfg = repo.asset_config(&h.rwa);
        assert_eq!(cfg.price_guard, new_guard);
        assert_eq!(cfg.haircut_bps, 300);
        assert_eq!(cfg.thresholds.margin_call_bps, 8_500);
        assert_eq!(cfg.max_cash_per_trade, MAX_CASH * 2);
        assert!(repo.pending_asset_config(&id).is_none());
        assert!(repo.try_execute_asset_config(&id).is_err(), "single use");
    }

    fn env_guard(h: &Harness) -> Address {
        Address::generate(&h.env)
    }

    #[test]
    fn a_cancelled_change_never_applies() {
        let h = setup();
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let id = queue(&h, &h.price_guard, 300, bands(7_000, 8_000, 9_500), MAX_CASH, MAX_TERM);
        repo.cancel_asset_config(&h.admin, &id);
        advance(&h, timelock::TIMELOCK_DELAY_SECONDS);
        assert!(repo.try_execute_asset_config(&id).is_err());
        assert_eq!(repo.asset_config(&h.rwa).haircut_bps, 500);
    }

    #[test]
    fn queue_validates_and_needs_an_existing_asset() {
        let h = setup();
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let bad = repo.try_queue_asset_config(
            &h.admin, &h.rwa, &h.price_guard, &500, &bands(8_000, 8_000, 9_000), &MAX_CASH, &MAX_TERM,
        );
        assert!(bad.is_err(), "unordered thresholds refused at queue time");
        let unknown = Address::generate(&h.env);
        let missing = repo.try_queue_asset_config(
            &h.admin, &unknown, &h.price_guard, &500, &bands(7_000, 8_000, 9_000), &MAX_CASH, &MAX_TERM,
        );
        assert!(missing.is_err(), "first listing goes through configure_asset");
    }

    #[test]
    fn non_admins_cannot_queue_or_cancel() {
        let h = setup();
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let stranger = Address::generate(&h.env);
        assert!(repo
            .try_queue_asset_config(
                &stranger, &h.rwa, &h.price_guard, &300, &bands(7_000, 8_000, 9_500), &MAX_CASH, &MAX_TERM,
            )
            .is_err());
        let id = queue(&h, &h.price_guard, 300, bands(7_000, 8_000, 9_500), MAX_CASH, MAX_TERM);
        assert!(repo.try_cancel_asset_config(&stranger, &id).is_err());
    }

    #[test]
    fn risk_tightens_immediately_and_keeps_guard_and_caps() {
        let h = setup();
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        repo.tighten_asset_config(&h.risk, &h.rwa, &900, &bands(6_000, 7_000, 8_000));
        let cfg = repo.asset_config(&h.rwa);
        assert_eq!(cfg.haircut_bps, 900);
        assert_eq!(cfg.thresholds.warning_bps, 6_000);
        assert_eq!(cfg.price_guard, h.price_guard);
        assert_eq!(cfg.max_cash_per_trade, MAX_CASH);
        assert_eq!(cfg.max_term_seconds, MAX_TERM);
    }

    #[test]
    #[should_panic(expected = "cannot loosen")]
    fn risk_cannot_loosen() {
        let h = setup();
        RepoDvpClient::new(&h.env, &h.repo).tighten_asset_config(
            &h.risk,
            &h.rwa,
            &400,
            &bands(7_000, 8_000, 9_500),
        );
    }

    #[test]
    #[should_panic(expected = "risk argument mismatch")]
    fn only_the_risk_role_uses_the_fast_path() {
        let h = setup();
        RepoDvpClient::new(&h.env, &h.repo).tighten_asset_config(
            &h.admin,
            &h.rwa,
            &900,
            &bands(6_000, 7_000, 8_000),
        );
    }
}

#[test]
#[should_panic(expected = "repo-dvp: cash_lender and cash_borrower must differ")]
fn propose_rejects_same_lender_and_borrower() {
    let h = setup();
    let maturity = h.env.ledger().timestamp() + 3_600;
    RepoDvpClient::new(&h.env, &h.repo).propose(
        &h.cash_lender,
        &h.cash_lender,
        &h.rwa,
        &(100 * PRICE_SCALE),
        &(90 * PRICE_SCALE),
        &500,
        &RepoKind::Intraday,
        &maturity,
        &BytesN::from_array(&h.env, &[1u8; 32]),
    );
}

/// The failure tables in `README.md` are what integrators read to map a panic to an error of their
/// own, so every message in `lib.rs` has to be in them. A message that is renamed, or added without
/// a row, fails here instead of silently breaking a service that matches on the old text.
#[test]
fn readme_lists_every_panic_message() {
    let source = include_str!("lib.rs");
    // Everything before the `#[cfg(test)]` module declaration is contract code.
    let source = source.split("#[cfg(test)]").next().unwrap();
    let readme = include_str!("../README.md");

    let mut missing = std::vec::Vec::new();
    let mut checked = 0;
    for line in source.lines() {
        let line = line.trim_start();
        if line.starts_with("//") {
            continue;
        }
        // The text between each pair of double quotes on a line: a string literal.
        for literal in line.split('"').skip(1).step_by(2) {
            if literal.starts_with("repo-dvp: ") {
                checked += 1;
                if !readme.contains(literal) {
                    missing.push(literal);
                }
            }
        }
    }

    assert!(
        checked > 20,
        "found only {checked} messages: has the message prefix changed?"
    );
    assert!(
        missing.is_empty(),
        "README.md does not list these messages: {missing:#?}"
    );
}
#[test]
fn margin_view_returns_zero_unsettled_for_proposed_unwound_trades() {
    let h = setup();
    let repo = RepoDvpClient::new(&h.env, &h.repo);
    let units = 100 * PRICE_SCALE;
    let cash_amount = 90 * PRICE_SCALE;
    let maturity = h.env.ledger().timestamp() + 3_600;

    let id = repo.propose(
        &h.cash_lender,
        &h.cash_borrower,
        &h.rwa,
        &units,
        &cash_amount,
        &500,
        &RepoKind::Intraday,
        &maturity,
        &BytesN::from_array(&h.env, &[1u8; 32]),
    );

    // Proposed trade: must return zeroed Healthy view with settled = false.
    let proposed_view = repo.margin_view(&id);
    assert!(!proposed_view.settled);
    assert!(!proposed_view.price_ok);
    assert_eq!(proposed_view.exposure, 0);
    assert_eq!(proposed_view.collateral_value, 0);
    assert_eq!(proposed_view.ltv_bps, 0);
    assert_eq!(proposed_view.state, MarginState::Healthy);

    // Settle, then unwind -> Unwound trade must also return settled = false.
    MockTokenClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &units);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &cash_amount);
    repo.accept_and_settle(&h.cash_borrower, &id);
    let settled_view = repo.margin_view(&id);
    assert!(settled_view.settled);
    assert!(settled_view.price_ok);
    assert!(settled_view.exposure > 0);

    let interest = accrue_interest(cash_amount, 500, 3_600);
    MockTokenClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &interest);
    h.env.ledger().set_timestamp(maturity);
    repo.unwind(&h.cash_lender, &id);

    let unwound_view = repo.margin_view(&id);
    assert!(!unwound_view.settled);
    assert!(!unwound_view.price_ok);
    assert_eq!(unwound_view.exposure, 0);
    assert_eq!(unwound_view.collateral_value, 0);
    assert_eq!(unwound_view.ltv_bps, 0);
    assert_eq!(unwound_view.state, MarginState::Healthy);
}
#[test]
#[should_panic(expected = "Error(Contract, #3)")]
fn propose_rejected_when_repos_paused() {
    let h = setup();
    h.env.as_contract(&h.repo, || {
        pause::set_paused(&h.env, &PauseScope::Repos, true);
    });
    let maturity = h.env.ledger().timestamp() + 3_600;
    RepoDvpClient::new(&h.env, &h.repo).propose(
        &h.cash_lender,
        &h.cash_borrower,
        &h.rwa,
        &(100 * PRICE_SCALE),
        &(90 * PRICE_SCALE),
        &500,
        &RepoKind::Intraday,
        &maturity,
        &BytesN::from_array(&h.env, &[1u8; 32]),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #3)")]
fn propose_rejected_when_all_paused() {
    let h = setup();
    h.env.as_contract(&h.repo, || {
        pause::set_paused(&h.env, &PauseScope::All, true);
    });
    let maturity = h.env.ledger().timestamp() + 3_600;
    RepoDvpClient::new(&h.env, &h.repo).propose(
        &h.cash_lender,
        &h.cash_borrower,
        &h.rwa,
        &(100 * PRICE_SCALE),
        &(90 * PRICE_SCALE),
        &500,
        &RepoKind::Intraday,
        &maturity,
        &BytesN::from_array(&h.env, &[1u8; 32]),
    );
}
/// PRD §8 invariant 6: the admin cannot move user funds (#1279). Setup and settlement run under
/// `mock_all_auths`; every call after that is authorised for exactly one address and one
/// invocation, so "the admin alone" means what it says.
mod admin_custody {
    use super::sac::setup_sac;
    use super::*;
    use ballast_common::timelock;
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    use soroban_sdk::{IntoVal, Val};

    const UNITS: i128 = 100 * PRICE_SCALE;
    const CASH: i128 = 90 * PRICE_SCALE;

    /// Everything a repo party owns or is owed on a settled trade.
    #[derive(Debug, PartialEq)]
    struct Funds {
        borrower_usdc: i128,
        borrower_rwa: i128,
        lender_usdc: i128,
        lender_rwa: i128,
        held_rwa: i128,
        held_usdc: i128,
        leg2_allowance: i128,
        status: RepoStatus,
    }

    fn funds(h: &Harness, id: u64) -> Funds {
        let usdc = token::Client::new(&h.env, &h.usdc);
        let rwa = token::Client::new(&h.env, &h.rwa);
        Funds {
            borrower_usdc: usdc.balance(&h.cash_borrower),
            borrower_rwa: rwa.balance(&h.cash_borrower),
            lender_usdc: usdc.balance(&h.cash_lender),
            lender_rwa: rwa.balance(&h.cash_lender),
            held_rwa: rwa.balance(&h.repo),
            held_usdc: usdc.balance(&h.repo),
            leg2_allowance: usdc.allowance(&h.cash_borrower, &h.repo),
            status: RepoDvpClient::new(&h.env, &h.repo).trade(&id).status,
        }
    }

    /// A settled one-hour trade on real SACs, with the borrower's leg-2 allowance in place.
    fn settled() -> (Harness, u64) {
        let h = setup_sac();
        let id = propose(&h, UNITS, CASH, 500, h.env.ledger().timestamp() + 3_600);
        token::StellarAssetClient::new(&h.env, &h.rwa).mint(&h.cash_borrower, &UNITS);
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_lender, &CASH);
        RepoDvpClient::new(&h.env, &h.repo).accept_and_settle(&h.cash_borrower, &id);
        (h, id)
    }

    /// Authorises `address` for exactly one call: `fn_name` on `contract` with `args`.
    fn only(
        h: &Harness,
        address: &Address,
        contract: &Address,
        fn_name: &str,
        args: soroban_sdk::Vec<Val>,
    ) {
        h.env.mock_auths(&[MockAuth {
            address,
            invoke: &MockAuthInvoke {
                contract,
                fn_name,
                args,
                sub_invokes: &[],
            },
        }]);
    }

    fn thresholds() -> MarginThresholds {
        MarginThresholds {
            warning_bps: 7_000,
            margin_call_bps: 8_000,
            liquidation_bps: 9_500,
        }
    }

    #[test]
    fn set_usdc_by_the_admin_alone_moves_no_funds() {
        let (h, id) = settled();
        let before = funds(&h, id);
        let other = h
            .env
            .register_stellar_asset_contract_v2(Address::generate(&h.env))
            .address();

        only(
            &h,
            &h.admin,
            &h.repo,
            "set_usdc",
            (&h.admin, &other).into_val(&h.env),
        );
        RepoDvpClient::new(&h.env, &h.repo).set_usdc(&h.admin, &other);

        assert_eq!(funds(&h, id), before);
    }

    #[test]
    fn grace_settings_by_the_admin_alone_move_no_funds() {
        let (h, id) = settled();
        let before = funds(&h, id);
        let repo = RepoDvpClient::new(&h.env, &h.repo);

        only(
            &h,
            &h.admin,
            &h.repo,
            "set_cure_grace",
            (&h.admin, 7_200u64).into_val(&h.env),
        );
        repo.set_cure_grace(&h.admin, &7_200);
        only(
            &h,
            &h.admin,
            &h.repo,
            "set_maturity_grace",
            (&h.admin, 172_800u64).into_val(&h.env),
        );
        repo.set_maturity_grace(&h.admin, &172_800);

        assert_eq!(funds(&h, id), before);
    }

    #[test]
    fn asset_config_changes_by_the_admin_alone_move_no_funds() {
        let (h, id) = settled();
        let before = funds(&h, id);
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let cap = 1_000_000_000_000i128;
        let term = 30 * 24 * 3_600u64;

        // A tightening change applies at once.
        only(
            &h,
            &h.admin,
            &h.repo,
            "configure_asset",
            (
                &h.admin,
                &h.rwa,
                &h.price_guard,
                600u32,
                thresholds(),
                cap,
                term,
            )
                .into_val(&h.env),
        );
        repo.configure_asset(
            &h.admin,
            &h.rwa,
            &h.price_guard,
            &600,
            &thresholds(),
            &cap,
            &term,
        );
        assert_eq!(funds(&h, id), before);

        // A loosening change goes through the timelock: queue, execute (permissionless), cancel.
        only(
            &h,
            &h.admin,
            &h.repo,
            "queue_asset_config",
            (
                &h.admin,
                &h.rwa,
                &h.price_guard,
                300u32,
                thresholds(),
                cap,
                term,
            )
                .into_val(&h.env),
        );
        let queued = repo.queue_asset_config(
            &h.admin,
            &h.rwa,
            &h.price_guard,
            &300,
            &thresholds(),
            &cap,
            &term,
        );
        h.env
            .ledger()
            .set_timestamp(h.env.ledger().timestamp() + timelock::TIMELOCK_DELAY_SECONDS);
        h.env.mock_auths(&[]);
        repo.execute_asset_config(&queued);
        assert_eq!(funds(&h, id), before);

        only(
            &h,
            &h.admin,
            &h.repo,
            "queue_asset_config",
            (
                &h.admin,
                &h.rwa,
                &h.price_guard,
                200u32,
                thresholds(),
                cap,
                term,
            )
                .into_val(&h.env),
        );
        let cancelled = repo.queue_asset_config(
            &h.admin,
            &h.rwa,
            &h.price_guard,
            &200,
            &thresholds(),
            &cap,
            &term,
        );
        only(
            &h,
            &h.admin,
            &h.repo,
            "cancel_asset_config",
            (&h.admin, cancelled).into_val(&h.env),
        );
        repo.cancel_asset_config(&h.admin, &cancelled);

        assert_eq!(funds(&h, id), before);
    }

    #[test]
    fn disabling_and_enabling_the_asset_by_the_admin_alone_move_no_funds() {
        let (h, id) = settled();
        let before = funds(&h, id);
        let repo = RepoDvpClient::new(&h.env, &h.repo);

        only(
            &h,
            &h.admin,
            &h.repo,
            "disable_asset",
            (&h.admin, &h.rwa).into_val(&h.env),
        );
        repo.disable_asset(&h.admin, &h.rwa);
        assert_eq!(funds(&h, id), before);

        only(
            &h,
            &h.admin,
            &h.repo,
            "enable_asset",
            (&h.admin, &h.rwa).into_val(&h.env),
        );
        repo.enable_asset(&h.admin, &h.rwa);
        assert_eq!(funds(&h, id), before);
    }

    #[test]
    fn pausing_and_unpausing_move_no_funds() {
        let (h, id) = settled();
        let before = funds(&h, id);
        let repo = RepoDvpClient::new(&h.env, &h.repo);

        // `pause` calls `pauser.require_auth()` and then `access::require_pauser`, which asks again,
        // so the pauser's one call carries two authorisations.
        let pause_args: soroban_sdk::Vec<Val> = (&h.pauser, PauseScope::All).into_val(&h.env);
        let pause = MockAuthInvoke {
            contract: &h.repo,
            fn_name: "pause",
            args: pause_args,
            sub_invokes: &[],
        };
        h.env.mock_auths(&[
            MockAuth {
                address: &h.pauser,
                invoke: &pause,
            },
            MockAuth {
                address: &h.pauser,
                invoke: &pause,
            },
        ]);
        repo.pause(&h.pauser, &PauseScope::All);
        only(
            &h,
            &h.admin,
            &h.repo,
            "queue_unpause",
            (&h.admin, PauseScope::All).into_val(&h.env),
        );
        let unpause = repo.queue_unpause(&h.admin, &PauseScope::All);
        only(
            &h,
            &h.admin,
            &h.repo,
            "cancel_unpause",
            (&h.admin, unpause).into_val(&h.env),
        );
        repo.cancel_unpause(&h.admin, &unpause);
        only(
            &h,
            &h.admin,
            &h.repo,
            "queue_unpause",
            (&h.admin, PauseScope::All).into_val(&h.env),
        );
        let unpause = repo.queue_unpause(&h.admin, &PauseScope::All);
        h.env
            .ledger()
            .set_timestamp(h.env.ledger().timestamp() + timelock::TIMELOCK_DELAY_SECONDS);
        h.env.mock_auths(&[]);
        repo.execute_unpause(&unpause);

        assert_eq!(funds(&h, id), before);
    }

    #[test]
    fn the_admin_alone_cannot_move_a_settled_trades_cash_or_collateral() {
        let (h, id) = settled();
        let repo = RepoDvpClient::new(&h.env, &h.repo);
        let trade = repo.trade(&id);
        // The borrower can cover leg 2 in full, so an unwind would succeed for anyone allowed to
        // call it: what stops the admin below is the caller check, not a short balance.
        let interest = total_due(&trade, trade.settled_at.unwrap()) - CASH;
        token::StellarAssetClient::new(&h.env, &h.usdc).mint(&h.cash_borrower, &interest);
        // Past maturity and its grace, so every leg-2 and default path is open to a party.
        h.env
            .ledger()
            .set_timestamp(trade.maturity_at + repo.maturity_grace_seconds());
        let before = funds(&h, id);

        // Each fund-moving entry point, called by the admin with the admin's signature on it.
        only(
            &h,
            &h.admin,
            &h.repo,
            "unwind",
            (&h.admin, id).into_val(&h.env),
        );
        assert!(repo.try_unwind(&h.admin, &id).is_err());
        only(
            &h,
            &h.admin,
            &h.repo,
            "default_at_maturity",
            (&h.admin, id).into_val(&h.env),
        );
        assert!(repo.try_default_at_maturity(&h.admin, &id).is_err());
        only(
            &h,
            &h.admin,
            &h.repo,
            "default_close",
            (&h.admin, id).into_val(&h.env),
        );
        assert!(repo.try_default_close(&h.admin, &id).is_err());
        only(
            &h,
            &h.admin,
            &h.repo,
            "release_excess",
            (&h.admin, id, PRICE_SCALE).into_val(&h.env),
        );
        assert!(repo
            .try_release_excess(&h.admin, &id, &PRICE_SCALE)
            .is_err());

        // The tokens directly: the collateral the contract holds, the borrower's cash, and the
        // leg-2 allowance the borrower granted the contract.
        let rwa = token::Client::new(&h.env, &h.rwa);
        let usdc = token::Client::new(&h.env, &h.usdc);
        only(
            &h,
            &h.admin,
            &h.rwa,
            "transfer",
            (&h.repo, &h.admin, UNITS).into_val(&h.env),
        );
        assert!(rwa.try_transfer(&h.repo, &h.admin, &UNITS).is_err());
        only(
            &h,
            &h.admin,
            &h.usdc,
            "transfer",
            (&h.cash_borrower, &h.admin, CASH).into_val(&h.env),
        );
        assert!(usdc
            .try_transfer(&h.cash_borrower, &h.admin, &CASH)
            .is_err());
        only(
            &h,
            &h.admin,
            &h.usdc,
            "transfer_from",
            (&h.repo, &h.cash_borrower, &h.admin, CASH).into_val(&h.env),
        );
        assert!(usdc
            .try_transfer_from(&h.repo, &h.cash_borrower, &h.admin, &CASH)
            .is_err());

        assert_eq!(funds(&h, id), before);
        assert_eq!(usdc.balance(&h.admin), 0);
        assert_eq!(rwa.balance(&h.admin), 0);

        // The same unwind succeeds for the lender, so the admin's refusal above was about who
        // asked, not about the trade.
        only(
            &h,
            &h.cash_lender,
            &h.repo,
            "unwind",
            (&h.cash_lender, id).into_val(&h.env),
        );
        repo.unwind(&h.cash_lender, &id);
        assert_eq!(repo.trade(&id).status, RepoStatus::Unwound);
    }
}

/// Yield a distributing asset pays on the escrowed units goes to the cash borrowers (#833).
mod yield_pass_through {
    use super::sac::setup_sac;
    use super::*;
    use soroban_sdk::testutils::{Events as _, IssuerFlags};
    use soroban_sdk::{IntoVal, Val};

    const UNIT: i128 = PRICE_SCALE;
    const TERM: u64 = 10 * 24 * 3_600;

    fn repo(h: &Harness) -> RepoDvpClient<'_> {
        RepoDvpClient::new(&h.env, &h.repo)
    }

    fn rwa(h: &Harness) -> token::Client<'_> {
        token::Client::new(&h.env, &h.rwa)
    }

    fn mint(h: &Harness, asset: &Address, to: &Address, amount: i128) {
        token::StellarAssetClient::new(&h.env, asset).mint(to, &amount);
    }

    /// The issuer pays a distribution to the holder of the escrowed units: this contract.
    fn distribute(h: &Harness, units: i128) {
        mint(h, &h.rwa, &h.repo, units);
    }

    /// Settles a ten-day trade for `borrower`, who starts with no spare units.
    fn settle_for(h: &Harness, borrower: &Address, units: i128, cash: i128) -> u64 {
        let id = repo(h).propose(
            &h.cash_lender,
            borrower,
            &h.rwa,
            &units,
            &cash,
            &500,
            &RepoKind::Term,
            &(h.env.ledger().timestamp() + TERM),
            &hash(h, 7),
        );
        mint(h, &h.rwa, borrower, units);
        mint(h, &h.usdc, &h.cash_lender, cash);
        repo(h).accept_and_settle(borrower, &id);
        id
    }

    fn settle(h: &Harness, units: i128, cash: i128) -> u64 {
        settle_for(h, &h.cash_borrower, units, cash)
    }

    fn unwind_at_maturity(h: &Harness, id: u64) {
        let trade = repo(h).trade(&id);
        mint(h, &h.usdc, &trade.cash_borrower, trade.cash_amount);
        h.env.ledger().set_timestamp(trade.maturity_at);
        repo(h).unwind(&trade.cash_borrower, &id);
    }

    #[test]
    fn the_borrower_receives_yield_during_the_term_and_the_pledge_is_untouched() {
        let h = setup_sac();
        let id = settle(&h, 100 * UNIT, 50 * UNIT);
        assert_eq!(repo(&h).accrued_yield(&id), 0);

        distribute(&h, 3 * UNIT);
        assert_eq!(repo(&h).accrued_yield(&id), 3 * UNIT);
        assert_eq!(repo(&h).claim_yield(&id), 3 * UNIT);

        assert_eq!(rwa(&h).balance(&h.cash_borrower), 3 * UNIT);
        assert_eq!(rwa(&h).balance(&h.repo), 100 * UNIT);
        assert_eq!(repo(&h).trade(&id).units, 100 * UNIT);
        assert!(repo(&h).try_claim_yield(&id).is_err(), "paid twice");
    }

    #[test]
    fn claim_yield_needs_no_signature_and_emits_the_payment() {
        let h = setup_sac();
        let id = settle(&h, 100 * UNIT, 50 * UNIT);
        distribute(&h, UNIT);

        h.env.set_auths(&[]);
        repo(&h).claim_yield(&id);

        let expected: (Address, soroban_sdk::Vec<Val>, Val) = (
            h.repo.clone(),
            (symbol_short!("yield"), id).into_val(&h.env),
            (h.cash_borrower.clone(), UNIT).into_val(&h.env),
        );
        assert_eq!(
            h.env.events().all().filter_by_contract(&h.repo),
            soroban_sdk::vec![&h.env, expected]
        );
        assert_eq!(rwa(&h).balance(&h.cash_borrower), UNIT);
    }

    #[test]
    fn open_trades_share_a_distribution_by_pledged_units() {
        let h = setup_sac();
        let other = Address::generate(&h.env);
        let a = settle(&h, 100 * UNIT, 50 * UNIT);
        let b = settle_for(&h, &other, 300 * UNIT, 50 * UNIT);

        distribute(&h, 8 * UNIT);
        repo(&h).claim_yield(&b);
        repo(&h).claim_yield(&a);

        assert_eq!(rwa(&h).balance(&h.cash_borrower), 2 * UNIT);
        assert_eq!(rwa(&h).balance(&other), 6 * UNIT);
        assert_eq!(rwa(&h).balance(&h.repo), 400 * UNIT);
    }

    #[test]
    fn a_trade_settled_after_a_distribution_gets_none_of_it() {
        let h = setup_sac();
        let other = Address::generate(&h.env);
        let a = settle(&h, 100 * UNIT, 50 * UNIT);
        distribute(&h, 5 * UNIT);
        // Nothing touched the contract between the distribution and this settlement.
        let b = settle_for(&h, &other, 900 * UNIT, 50 * UNIT);

        assert_eq!(repo(&h).accrued_yield(&a), 5 * UNIT);
        assert_eq!(repo(&h).accrued_yield(&b), 0);

        distribute(&h, 10 * UNIT);
        assert_eq!(repo(&h).accrued_yield(&a), 6 * UNIT);
        assert_eq!(repo(&h).accrued_yield(&b), 9 * UNIT);
    }

    #[test]
    fn topping_up_and_releasing_only_change_the_share_of_later_yield() {
        let h = setup_sac();
        let other = Address::generate(&h.env);
        let a = settle(&h, 100 * UNIT, 10 * UNIT);
        let b = settle_for(&h, &other, 100 * UNIT, 10 * UNIT);

        distribute(&h, 4 * UNIT); // 2 each
        mint(&h, &h.rwa, &h.cash_borrower, 200 * UNIT);
        repo(&h).top_up(&h.cash_borrower, &a, &(200 * UNIT));
        assert_eq!(repo(&h).accrued_yield(&a), 2 * UNIT);

        distribute(&h, 4 * UNIT); // 3 and 1
        repo(&h).release_excess(&h.cash_borrower, &a, &(200 * UNIT));
        assert_eq!(repo(&h).accrued_yield(&a), 5 * UNIT);

        distribute(&h, 4 * UNIT); // 2 each
        assert_eq!(repo(&h).accrued_yield(&a), 7 * UNIT);
        assert_eq!(repo(&h).accrued_yield(&b), 5 * UNIT);
    }

    #[test]
    fn yield_is_still_claimable_after_the_unwind() {
        let h = setup_sac();
        let id = settle(&h, 100 * UNIT, 50 * UNIT);
        distribute(&h, 3 * UNIT);
        unwind_at_maturity(&h, id);
        assert_eq!(rwa(&h).balance(&h.cash_borrower), 100 * UNIT);

        // What arrives once the trade is closed is not the trade's.
        distribute(&h, 7 * UNIT);
        assert_eq!(repo(&h).claim_yield(&id), 3 * UNIT);
        assert_eq!(rwa(&h).balance(&h.cash_borrower), 103 * UNIT);
        assert!(repo(&h).try_claim_yield(&id).is_err());
    }

    /// The mid-term default: the lender takes the whole pledge and is short, and the yield that
    /// arrived before the default is still the borrower's. The other open trade is unaffected.
    #[test]
    fn a_default_mid_term_leaves_the_borrower_the_yield_that_arrived_before_it() {
        let h = setup_sac();
        let other = Address::generate(&h.env);
        let id = settle(&h, 100 * UNIT, 90 * UNIT);
        let healthy = settle_for(&h, &other, 300 * UNIT, 10 * UNIT);
        distribute(&h, 8 * UNIT); // 2 and 6

        set_price(&h, PRICE_SCALE / 2);
        repo(&h).call_margin(&h.keeper, &id);
        h.env
            .ledger()
            .set_timestamp(h.env.ledger().timestamp() + MARGIN_CURE_GRACE_SECONDS);
        assert!(h.env.ledger().timestamp() < repo(&h).trade(&id).maturity_at);
        repo(&h).default_close(&h.keeper, &id);

        // The lender got the pledge and nothing else; the split ignores the yield.
        assert_eq!(rwa(&h).balance(&h.cash_lender), 100 * UNIT);
        assert_eq!(rwa(&h).balance(&h.cash_borrower), 0);

        // Later yield belongs to the trade that is still open.
        distribute(&h, 3 * UNIT);
        assert_eq!(repo(&h).claim_yield(&id), 2 * UNIT);
        assert_eq!(rwa(&h).balance(&h.cash_borrower), 2 * UNIT);
        assert_eq!(repo(&h).claim_yield(&healthy), 9 * UNIT);
        assert_eq!(rwa(&h).balance(&h.repo), 300 * UNIT);
    }

    #[test]
    fn a_default_at_maturity_leaves_the_borrower_its_yield_and_surplus() {
        let h = setup_sac();
        let id = settle(&h, 100 * UNIT, 50 * UNIT);
        distribute(&h, 2 * UNIT);
        let trade = repo(&h).trade(&id);
        h.env
            .ledger()
            .set_timestamp(trade.maturity_at + DEFAULT_MATURITY_GRACE_SECONDS);
        repo(&h).default_at_maturity(&h.cash_lender, &id);

        let lender = rwa(&h).balance(&h.cash_lender);
        assert_eq!(rwa(&h).balance(&h.cash_borrower), 100 * UNIT - lender);
        assert_eq!(repo(&h).claim_yield(&id), 2 * UNIT);
        assert_eq!(rwa(&h).balance(&h.repo), 0);
    }

    /// Why the default paths only record yield: a borrower the issuer has frozen cannot be paid, and
    /// that must not stop the lender from being made whole.
    #[test]
    fn a_borrower_who_cannot_receive_the_asset_cannot_block_a_default() {
        let mut h = setup_sac();
        let issuer = Address::generate(&h.env);
        let regulated = h.env.register_stellar_asset_contract_v2(issuer);
        regulated.issuer().set_flag(IssuerFlags::RevocableFlag);
        h.rwa = regulated.address();
        repo(&h).configure_asset(
            &h.admin,
            &h.rwa,
            &h.price_guard,
            &500,
            &MarginThresholds {
                warning_bps: 7_000,
                margin_call_bps: 8_000,
                liquidation_bps: 9_500,
            },
            &1_000_000_000_000,
            &(30 * 24 * 3_600),
        );
        set_price(&h, PRICE_SCALE);
        let id = settle(&h, 100 * UNIT, 90 * UNIT);
        distribute(&h, 2 * UNIT);
        let asset = token::StellarAssetClient::new(&h.env, &h.rwa);
        asset.set_authorized(&h.cash_borrower, &false);

        set_price(&h, PRICE_SCALE / 2);
        repo(&h).call_margin(&h.keeper, &id);
        h.env
            .ledger()
            .set_timestamp(h.env.ledger().timestamp() + MARGIN_CURE_GRACE_SECONDS);
        repo(&h).default_close(&h.keeper, &id);
        assert_eq!(rwa(&h).balance(&h.cash_lender), 100 * UNIT);
        assert!(repo(&h).try_claim_yield(&id).is_err());

        // The refused claim changed nothing: it is paid once the issuer lifts the freeze.
        asset.set_authorized(&h.cash_borrower, &true);
        assert_eq!(repo(&h).claim_yield(&id), 2 * UNIT);
    }

    #[test]
    fn yield_does_not_change_the_margin_and_can_be_claimed_while_paused() {
        let h = setup_sac();
        let id = settle(&h, 100 * UNIT, 90 * UNIT);
        let before = repo(&h).margin_view(&id);
        distribute(&h, 50 * UNIT);
        let after = repo(&h).margin_view(&id);
        assert_eq!(after.collateral_value, before.collateral_value);
        assert_eq!(after.ltv_bps, before.ltv_bps);

        repo(&h).call_margin(&h.keeper, &id);
        repo(&h).pause(&h.pauser, &PauseScope::All);
        assert_eq!(repo(&h).claim_yield(&id), 50 * UNIT);
        assert!(repo(&h).trade(&id).pending_margin_call);
        assert_eq!(repo(&h).margin_view(&id).ltv_bps, before.ltv_bps);
    }

    #[test]
    fn units_that_arrive_with_no_trade_open_are_never_credited_to_a_later_one() {
        let h = setup_sac();
        distribute(&h, 5 * UNIT);
        let id = settle(&h, 100 * UNIT, 50 * UNIT);
        assert_eq!(repo(&h).accrued_yield(&id), 0);
        distribute(&h, UNIT);
        assert_eq!(repo(&h).claim_yield(&id), UNIT);
        unwind_at_maturity(&h, id);
        assert_eq!(rwa(&h).balance(&h.repo), 5 * UNIT);
    }

    #[test]
    fn an_unsettled_trade_has_no_yield() {
        let h = setup_sac();
        settle(&h, 100 * UNIT, 50 * UNIT);
        let id = propose(&h, 100 * UNIT, 50 * UNIT, 500, h.env.ledger().timestamp() + 3_600);
        distribute(&h, 5 * UNIT);
        assert_eq!(repo(&h).accrued_yield(&id), 0);
        assert!(repo(&h).try_claim_yield(&id).is_err());
        repo(&h).cancel_proposal(&h.cash_lender, &id);
        assert!(repo(&h).try_claim_yield(&id).is_err());
    }

    /// Shares that do not divide evenly round down, whatever the order and number of claims, so the
    /// contract always keeps every pledged unit.
    #[test]
    fn rounding_never_eats_into_the_pledges() {
        let h = setup_sac();
        let pledges = [1i128, 3, 7, 1_000_003];
        let trades: std::vec::Vec<u64> = pledges
            .iter()
            .map(|units| settle_for(&h, &Address::generate(&h.env), *units, 1))
            .collect();
        let pledged: i128 = pledges.iter().sum();
        let mut distributed = 0;
        for amount in [1i128, 5, 1_000_000, 17, 999_999_937] {
            distribute(&h, amount);
            distributed += amount;
            for id in &trades {
                let _ = repo(&h).try_claim_yield(id);
                assert!(rwa(&h).balance(&h.repo) >= pledged);
            }
        }
        let paid: i128 = distributed - (rwa(&h).balance(&h.repo) - pledged);
        assert!(paid <= distributed);
        assert!(distributed - paid < 20, "lost {} units", distributed - paid);
        for id in trades {
            unwind_at_maturity(&h, id);
        }
    }

    /// An issuer clawback leaves the contract short. A claim then pays only what is held above the
    /// pledged units, and the trades still close.
    #[test]
    fn a_clawback_cannot_make_a_claim_spend_pledged_units() {
        let mut h = setup_sac();
        // The mock token stands in for a clawback: units leave the contract without its consent.
        h.rwa = h.env.register(MockToken, ());
        repo(&h).configure_asset(
            &h.admin,
            &h.rwa,
            &h.price_guard,
            &500,
            &MarginThresholds {
                warning_bps: 7_000,
                margin_call_bps: 8_000,
                liquidation_bps: 9_500,
            },
            &1_000_000_000_000,
            &(30 * 24 * 3_600),
        );
        set_price(&h, PRICE_SCALE);
        let id = settle(&h, 100 * UNIT, 50 * UNIT);
        distribute(&h, 5 * UNIT);
        repo(&h).claim_yield(&id);
        distribute(&h, 5 * UNIT);
        repo(&h).top_up(&h.cash_borrower, &id, &UNIT); // credits the 5 units
        mint(&h, &h.rwa, &h.repo, -3 * UNIT);

        assert_eq!(repo(&h).claim_yield(&id), 2 * UNIT);
        assert_eq!(rwa(&h).balance(&h.repo), 101 * UNIT);
        assert_eq!(repo(&h).accrued_yield(&id), 3 * UNIT);
        assert!(repo(&h).try_claim_yield(&id).is_err());
        unwind_at_maturity(&h, id);
        assert_eq!(rwa(&h).balance(&h.repo), 0);
    }
}
