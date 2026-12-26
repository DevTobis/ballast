#![cfg(test)]

use ballast_common::{
    asset::CustodyMode,
    margin::{LiquidationRoute, MarginState, MarginThresholds},
    price::{PriceStatus, PRICE_SCALE},
};
use ballast_credit_line::{CreditLine, CreditLineClient, LineStatus};
use ballast_pledge_vault::{PledgeVault, PledgeVaultClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    Address, BytesN, Env,
};

mod mock_token {
    use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, MuxedAddress};

    #[contract]
    pub struct MockToken;

    #[contracttype]
    enum DataKey {
        Balance(Address),
        Allowance(Address, Address),
    }

    #[contractimpl]
    impl MockToken {
        pub fn mint(env: Env, to: Address, amount: i128) {
            let key = DataKey::Balance(to);
            let bal: i128 = env.storage().instance().get(&key).unwrap_or(0);
            env.storage().instance().set(&key, &(bal + amount));
        }

        pub fn balance(env: Env, id: Address) -> i128 {
            env.storage()
                .instance()
                .get(&DataKey::Balance(id))
                .unwrap_or(0)
        }

        pub fn transfer(env: Env, from: Address, to: MuxedAddress, amount: i128) {
            from.require_auth();
            move_balance(&env, &from, &to.address(), amount);
        }

        pub fn approve(env: Env, from: Address, spender: Address, amount: i128) {
            from.require_auth();
            env.storage()
                .instance()
                .set(&DataKey::Allowance(from, spender), &amount);
        }

        pub fn transfer_from(
            env: Env,
            spender: Address,
            from: Address,
            to: Address,
            amount: i128,
        ) {
            spender.require_auth();
            let key = DataKey::Allowance(from.clone(), spender);
            let allowance: i128 = env.storage().instance().get(&key).unwrap_or(0);
            assert!(allowance >= amount, "mock-token: insufficient allowance");
            env.storage().instance().set(&key, &(allowance - amount));
            move_balance(&env, &from, &to, amount);
        }
    }

    fn move_balance(env: &Env, from: &Address, to: &Address, amount: i128) {
        let from_key = DataKey::Balance(from.clone());
        let from_bal: i128 = env.storage().instance().get(&from_key).unwrap_or(0);
        assert!(from_bal >= amount, "mock-token: insufficient balance");
        let to_key = DataKey::Balance(to.clone());
        let to_bal: i128 = env.storage().instance().get(&to_key).unwrap_or(0);
        env.storage()
            .instance()
            .set(&from_key, &(from_bal - amount));
        env.storage().instance().set(&to_key, &(to_bal + amount));
    }
}

mod mock_price_guard {
    use ballast_common::price::{GuardedPrice, PriceStatus};
    use soroban_sdk::{contract, contractimpl, contracttype, vec, Address, Env};

    #[contract]
    pub struct MockPriceGuard;

    #[contracttype]
    enum DataKey {
        Value,
        Status,
    }

    #[contractimpl]
    impl MockPriceGuard {
        pub fn set_price(env: Env, value: i128, status: PriceStatus) {
            env.storage().instance().set(&DataKey::Value, &value);
            env.storage().instance().set(&DataKey::Status, &status);
        }

        pub fn guarded_price(env: Env, asset: Address) -> GuardedPrice {
            let value: i128 = env.storage().instance().get(&DataKey::Value).unwrap();
            let status: PriceStatus = env.storage().instance().get(&DataKey::Status).unwrap();
            GuardedPrice {
                asset,
                value,
                status,
                ts: env.ledger().timestamp(),
                sources: vec![&env],
            }
        }
    }
}

struct TestHarness {
    env: Env,
    credit_line: CreditLineClient<'static>,
    pledge_vault: PledgeVaultClient<'static>,
    usdc: mock_token::MockTokenClient<'static>,
    rwa: mock_token::MockTokenClient<'static>,
    price_guard: mock_price_guard::MockPriceGuardClient<'static>,
    #[allow(dead_code)]
    admin: Address,
    keeper: Address,
    lender: Address,
    borrower: Address,
    #[allow(dead_code)]
    usdc_id: Address,
    rwa_id: Address,
}

fn setup_harness() -> TestHarness {
    let env = Env::default();
    env.mock_all_auths();

    let cl_id = env.register(CreditLine, ());
    let credit_line = CreditLineClient::new(&env, &cl_id);

    let pv_id = env.register(PledgeVault, ());
    let pledge_vault = PledgeVaultClient::new(&env, &pv_id);

    let usdc_id = env.register(mock_token::MockToken, ());
    let usdc = mock_token::MockTokenClient::new(&env, &usdc_id);

    let rwa_id = env.register(mock_token::MockToken, ());
    let rwa = mock_token::MockTokenClient::new(&env, &rwa_id);

    let pg_id = env.register(mock_price_guard::MockPriceGuard, ());
    let price_guard = mock_price_guard::MockPriceGuardClient::new(&env, &pg_id);
    price_guard.set_price(&(2 * PRICE_SCALE), &PriceStatus::Ok);

    let admin = Address::generate(&env);
    let pauser = Address::generate(&env);
    let keeper = Address::generate(&env);
    let price_publisher = Address::generate(&env);
    let risk = Address::generate(&env);
    let lender = Address::generate(&env);
    let borrower = Address::generate(&env);

    // Initialize roles on both real contracts
    credit_line.initialize(&admin, &pauser, &keeper, &price_publisher, &risk);
    pledge_vault.initialize(&admin, &pauser, &keeper, &price_publisher, &risk);

    let thresholds = MarginThresholds {
        warning_bps: 7_000,
        margin_call_bps: 8_000,
        liquidation_bps: 9_000,
    };

    // Configure per-asset parameters on both real contracts
    credit_line.configure_asset(&admin, &rwa_id, &pg_id, &usdc_id, &1_000, &thresholds);
    pledge_vault.configure_asset(
        &admin,
        &rwa_id,
        &cl_id,
        &CustodyMode::Escrow,
    );

    // Wire CreditLine to accept calls from the real PledgeVault
    credit_line.set_vault(&admin, &pv_id);

    TestHarness {
        env,
        credit_line,
        pledge_vault,
        usdc,
        rwa,
        price_guard,
        admin,
        keeper,
        lender,
        borrower,
        usdc_id,
        rwa_id,
    }
}

#[test]
fn test_real_credit_line_and_pledge_vault_full_lifecycle() {
    let h = setup_harness();

    // 1. Open credit line
    let agreement = BytesN::from_array(&h.env, &[1u8; 32]);
    let limit = 5_000 * PRICE_SCALE;
    let line_id = h.credit_line.open(
        &h.lender,
        &h.borrower,
        &h.rwa_id,
        &limit,
        &0,
        &0,
        &86_400,
        &agreement,
    );
    let line_state = h.credit_line.line(&line_id);
    assert_eq!(line_state.status, LineStatus::Open);
    assert_eq!(line_state.limit, limit);
    assert_eq!(line_state.funded, 0);
    assert_eq!(line_state.drawn, 0);
    assert_eq!(line_state.pledged_units, 0);

    // 2. Fund line with USDC
    let fund_amount = 5_000 * PRICE_SCALE;
    h.usdc.mint(&h.lender, &fund_amount);
    h.credit_line.fund(&h.lender, &line_id, &fund_amount);
    assert_eq!(h.credit_line.line(&line_id).funded, fund_amount);
    assert_eq!(h.usdc.balance(&h.credit_line.address), fund_amount);

    // 3. Pledge collateral into PledgeVault (Escrow mode)
    // 1,000 units of RWA at $2.00 price = $2,000 gross. 10% haircut = $1,800 collateral value.
    let pledge_units = 1_000 * PRICE_SCALE;
    h.rwa.mint(&h.borrower, &pledge_units);
    h.pledge_vault
        .pledge(&h.borrower, &line_id, &h.rwa_id, &pledge_units);

    // Verify accounting in both PledgeVault and CreditLine (synced via sync_from_vault)
    assert_eq!(
        h.pledge_vault.position_units(&line_id, &h.rwa_id),
        pledge_units
    );
    assert_eq!(
        h.credit_line.line(&line_id).pledged_units,
        pledge_units
    );
    assert_eq!(h.rwa.balance(&h.pledge_vault.address), pledge_units);
    assert_eq!(h.rwa.balance(&h.borrower), 0);

    // 4. Draw USDC
    // Draw 900 USDC against $1,800 collateral value -> 50% LTV (5,000 bps) <= 7,000 bps (Healthy)
    let draw_amount = 900 * PRICE_SCALE;
    let borrower_wallet = Address::generate(&h.env);
    h.credit_line
        .draw(&h.borrower, &line_id, &draw_amount, &borrower_wallet);
    assert_eq!(h.usdc.balance(&borrower_wallet), draw_amount);
    assert_eq!(h.credit_line.line(&line_id).drawn, draw_amount);

    // 5. Release (allowed)
    // Release 100 units of RWA:
    // Remaining units = 900. Value = 900 * $2.00 * 0.90 = $1,620.
    // LTV = 900 / 1620 = 55.55% (5,555 bps) <= 7,000 bps (Healthy).
    let allowed_release_units = 100 * PRICE_SCALE;
    h.pledge_vault
        .release(&h.borrower, &line_id, &h.rwa_id, &allowed_release_units);

    assert_eq!(
        h.pledge_vault.position_units(&line_id, &h.rwa_id),
        900 * PRICE_SCALE
    );
    assert_eq!(
        h.credit_line.line(&line_id).pledged_units,
        900 * PRICE_SCALE
    );
    assert_eq!(h.rwa.balance(&h.borrower), allowed_release_units);
    assert_eq!(h.rwa.balance(&h.pledge_vault.address), 900 * PRICE_SCALE);

    // 6. Release (refused)
    // Attempting to release 500 units of RWA:
    // Remaining units = 400. Value = 400 * $2.00 * 0.90 = $720.
    // Debt = $900 -> LTV = 125% (> 7,000 bps Warning / 8,000 bps MarginCall).
    // PledgeVault cross-calls CreditLine::ltv and reverts!
    let refused_release_units = 500 * PRICE_SCALE;
    let refused_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        h.pledge_vault
            .release(&h.borrower, &line_id, &h.rwa_id, &refused_release_units);
    }));
    assert!(
        refused_res.is_err(),
        "release pushing LTV past warning threshold must be refused"
    );

    // Confirm balances and positions are unchanged after refused release
    assert_eq!(
        h.pledge_vault.position_units(&line_id, &h.rwa_id),
        900 * PRICE_SCALE
    );
    assert_eq!(
        h.credit_line.line(&line_id).pledged_units,
        900 * PRICE_SCALE
    );

    // 7. Poke and Liquidate
    // Drop price to $1.00:
    // Collateral value = 900 * $1.00 * 0.90 = $810.
    // Debt = $900 -> LTV = 11,111 bps (> 9,000 bps Liquidation threshold).
    h.price_guard.set_price(&(1 * PRICE_SCALE), &PriceStatus::Ok);

    let state = h.credit_line.poke(&line_id);
    assert_eq!(state, MarginState::Liquidation);

    // Liquidation requires a later ledger than the flagged breach
    let early_liq = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        h.credit_line
            .liquidate(&h.keeper, &line_id, &LiquidationRoute::Transfer);
    }));
    assert!(
        early_liq.is_err(),
        "liquidation on the same ledger as breach must fail"
    );

    // Advance sequence number to satisfy two-ledger breach confirmation
    let cur_seq = h.env.ledger().sequence();
    h.env.ledger().set_sequence_number(cur_seq + 1);

    h.credit_line
        .liquidate(&h.keeper, &line_id, &LiquidationRoute::Transfer);
    let liq_line = h.credit_line.line(&line_id);
    assert_eq!(liq_line.status, LineStatus::Liquidating);

    let record = h.credit_line.liquidation_record(&line_id);
    assert_eq!(record.seized_units, 900 * PRICE_SCALE);
    assert_eq!(record.price, 1 * PRICE_SCALE);
    assert_eq!(record.debt, 900 * PRICE_SCALE);
    assert!(!record.closed);

    // 8. PledgeVault::liquidate
    // Keeper moves all 900 units of collateral to lender in kind
    h.pledge_vault.liquidate(
        &h.keeper,
        &line_id,
        &h.rwa_id,
        &(900 * PRICE_SCALE),
        &h.lender,
    );
    assert_eq!(h.rwa.balance(&h.lender), 900 * PRICE_SCALE);
    assert_eq!(h.rwa.balance(&h.pledge_vault.address), 0);
    assert_eq!(h.pledge_vault.position_units(&line_id, &h.rwa_id), 0);
    assert_eq!(h.credit_line.line(&line_id).pledged_units, 0);

    // 9. Close liquidated line
    // Recovered = 900 units * $1.00 = $900. Debt = $900. Surplus = 0, Shortfall = 0.
    h.credit_line.close_liquidated(&h.lender, &line_id);

    let closed_line = h.credit_line.line(&line_id);
    assert_eq!(closed_line.status, LineStatus::Closed);
    assert_eq!(closed_line.drawn, 0);

    let final_record = h.credit_line.liquidation_record(&line_id);
    assert!(final_record.closed);
    assert_eq!(final_record.recovered, 900 * PRICE_SCALE);
    assert_eq!(final_record.surplus, 0);
    assert_eq!(final_record.shortfall, 0);
}

#[test]
fn test_real_credit_line_and_pledge_vault_liquidation_with_surplus() {
    let h = setup_harness();

    let agreement = BytesN::from_array(&h.env, &[2u8; 32]);
    let limit = 5_000 * PRICE_SCALE;
    let line_id = h.credit_line.open(
        &h.lender,
        &h.borrower,
        &h.rwa_id,
        &limit,
        &0,
        &0,
        &86_400,
        &agreement,
    );

    let fund_amount = 5_000 * PRICE_SCALE;
    h.usdc.mint(&h.lender, &fund_amount);
    h.credit_line.fund(&h.lender, &line_id, &fund_amount);

    let pledge_units = 1_000 * PRICE_SCALE;
    h.rwa.mint(&h.borrower, &pledge_units);
    h.pledge_vault
        .pledge(&h.borrower, &line_id, &h.rwa_id, &pledge_units);

    // Draw 900 USDC
    let borrower_wallet = Address::generate(&h.env);
    h.credit_line
        .draw(&h.borrower, &line_id, &(900 * PRICE_SCALE), &borrower_wallet);

    // Price drops to $0.95:
    // Collateral value = 1,000 * $0.95 * 0.90 = $855.
    // Debt = $900 -> LTV = 900 / 855 = 105% (> 9,000 bps Liquidation threshold).
    let breach_price = (95 * PRICE_SCALE) / 100;
    h.price_guard.set_price(&breach_price, &PriceStatus::Ok);

    h.credit_line.poke(&line_id);
    let cur_seq = h.env.ledger().sequence();
    h.env.ledger().set_sequence_number(cur_seq + 1);

    h.credit_line
        .liquidate(&h.keeper, &line_id, &LiquidationRoute::Transfer);

    // Deliver all collateral to lender
    h.pledge_vault.liquidate(
        &h.keeper,
        &line_id,
        &h.rwa_id,
        &pledge_units,
        &h.lender,
    );

    // Close liquidated:
    // Recovered = 1,000 units * $0.95 = $950.
    // Debt = $900.
    // Surplus = $50 ($950 - $900). It is booked, not paid, so the lender needs no balance to
    // close; the borrower pulls it with claim_surplus against the lender's allowance.
    let borrower_usdc_before = h.usdc.balance(&h.borrower);
    h.credit_line.close_liquidated(&h.lender, &line_id);
    assert_eq!(h.credit_line.surplus_owed(&line_id), 50 * PRICE_SCALE);
    assert_eq!(h.usdc.balance(&h.borrower), borrower_usdc_before);

    h.usdc.mint(&h.lender, &(50 * PRICE_SCALE));
    h.usdc
        .approve(&h.lender, &h.credit_line.address, &(50 * PRICE_SCALE));
    h.credit_line.claim_surplus(&h.borrower, &line_id);

    let borrower_usdc_after = h.usdc.balance(&h.borrower);
    assert_eq!(
        borrower_usdc_after - borrower_usdc_before,
        50 * PRICE_SCALE,
        "the borrower must be able to pull the surplus after close_liquidated"
    );
    assert_eq!(h.credit_line.surplus_owed(&line_id), 0);

    let record = h.credit_line.liquidation_record(&line_id);
    assert!(record.closed);
    assert_eq!(record.surplus, 50 * PRICE_SCALE);
    assert_eq!(record.shortfall, 0);
}

/// #180: `PledgeVault::release` judges a release with `CreditLine::ltv_after`, so it agrees with
/// the `ltv` CreditLine reports afterwards, and it follows a change to CreditLine's haircut with
/// no matching change on the vault (the vault no longer holds a haircut at all).
#[test]
fn test_release_check_uses_credit_line_risk_config() {
    let h = setup_harness();
    let line_id = h.credit_line.open(
        &h.lender,
        &h.borrower,
        &h.rwa_id,
        &(5_000 * PRICE_SCALE),
        &0,
        &0,
        &86_400,
        &BytesN::from_array(&h.env, &[2u8; 32]),
    );
    h.usdc.mint(&h.lender, &(5_000 * PRICE_SCALE));
    h.credit_line
        .fund(&h.lender, &line_id, &(5_000 * PRICE_SCALE));
    h.rwa.mint(&h.borrower, &(1_000 * PRICE_SCALE));
    h.pledge_vault
        .pledge(&h.borrower, &line_id, &h.rwa_id, &(1_000 * PRICE_SCALE));
    h.credit_line.draw(
        &h.borrower,
        &line_id,
        &(900 * PRICE_SCALE),
        &Address::generate(&h.env),
    );

    // What CreditLine says the line would look like with 900 units: $900 debt against
    // 900 * $2.00 * 0.90 = $1,620, ~5,555 bps, Healthy.
    let preview = h.credit_line.ltv_after(&line_id, &(900 * PRICE_SCALE));
    assert_eq!(preview.debt, 900 * PRICE_SCALE);
    assert_eq!(preview.collateral_value, 1_620 * PRICE_SCALE);
    assert_eq!(preview.state, MarginState::Healthy);

    // The vault approves that release, and CreditLine's own view afterwards is the preview.
    h.pledge_vault
        .release(&h.borrower, &line_id, &h.rwa_id, &(100 * PRICE_SCALE));
    let after = h.credit_line.ltv(&line_id);
    assert_eq!(after.debt, preview.debt);
    assert_eq!(after.collateral_value, preview.collateral_value);
    assert_eq!(after.ltv_bps, preview.ltv_bps);
    assert_eq!(after.state, preview.state);

    // CreditLine alone moves to a 50% haircut: 899 units are then worth $899 against $900 debt.
    // The vault, which has no haircut of its own, refuses even a one-unit release.
    let thresholds = MarginThresholds {
        warning_bps: 7_000,
        margin_call_bps: 8_000,
        liquidation_bps: 9_000,
    };
    h.credit_line.configure_asset(
        &h.admin,
        &h.rwa_id,
        &h.price_guard.address,
        &h.usdc_id,
        &5_000,
        &thresholds,
    );
    let refused = h
        .pledge_vault
        .try_release(&h.borrower, &line_id, &h.rwa_id, &PRICE_SCALE);
    assert!(refused.is_err(), "release must follow CreditLine's haircut");
    assert_eq!(
        h.pledge_vault.position_units(&line_id, &h.rwa_id),
        900 * PRICE_SCALE
    );
}

/// Opens a line with a 1,000-unit pledge, leaving the borrower 10 more units to pledge.
fn open_line_with_collateral(h: &TestHarness) -> u64 {
    let line_id = h.credit_line.open(
        &h.lender,
        &h.borrower,
        &h.rwa_id,
        &(5_000 * PRICE_SCALE),
        &0,
        &0,
        &86_400,
        &BytesN::from_array(&h.env, &[3u8; 32]),
    );
    h.rwa.mint(&h.borrower, &(1_010 * PRICE_SCALE));
    h.pledge_vault
        .pledge(&h.borrower, &line_id, &h.rwa_id, &(1_000 * PRICE_SCALE));
    line_id
}

/// Tries to pledge the borrower's spare 10 units and checks that nothing changed.
fn assert_pledge_refused(h: &TestHarness, line_id: u64) {
    let units_before = h.pledge_vault.position_units(&line_id, &h.rwa_id);
    assert!(h
        .pledge_vault
        .try_pledge(&h.borrower, &line_id, &h.rwa_id, &(10 * PRICE_SCALE))
        .is_err());
    assert_eq!(h.rwa.balance(&h.borrower), 10 * PRICE_SCALE);
    assert_eq!(
        h.pledge_vault.position_units(&line_id, &h.rwa_id),
        units_before
    );
    assert_eq!(h.credit_line.line(&line_id).pledged_units, units_before);
}

/// #823: against the real CreditLine, a line takes no new collateral once it is `Liquidating`, nor
/// after `close_liquidated`.
#[test]
fn test_pledge_refused_while_liquidating_and_after_close_liquidated() {
    let h = setup_harness();
    let line_id = open_line_with_collateral(&h);
    h.usdc.mint(&h.lender, &(900 * PRICE_SCALE));
    h.credit_line
        .fund(&h.lender, &line_id, &(900 * PRICE_SCALE));
    h.credit_line.draw(
        &h.borrower,
        &line_id,
        &(900 * PRICE_SCALE),
        &Address::generate(&h.env),
    );
    h.price_guard
        .set_price(&((95 * PRICE_SCALE) / 100), &PriceStatus::Ok);
    h.credit_line.poke(&line_id);
    let seq = h.env.ledger().sequence();
    h.env.ledger().set_sequence_number(seq + 1);
    h.credit_line
        .liquidate(&h.keeper, &line_id, &LiquidationRoute::Transfer);
    assert_eq!(h.credit_line.status_of(&line_id), LineStatus::Liquidating);
    assert_pledge_refused(&h, line_id);

    h.pledge_vault.liquidate(
        &h.keeper,
        &line_id,
        &h.rwa_id,
        &(1_000 * PRICE_SCALE),
        &h.lender,
    );
    h.credit_line.close_liquidated(&h.lender, &line_id);
    assert_eq!(h.credit_line.status_of(&line_id), LineStatus::Closed);
    assert_pledge_refused(&h, line_id);
}

/// #823: `CreditLine::close` does not wait for the collateral to leave, so `release` has to keep
/// working on the `Closed` line while `pledge` is refused.
#[test]
fn test_closed_line_refuses_pledge_but_releases_leftover_collateral() {
    let h = setup_harness();
    let line_id = open_line_with_collateral(&h);
    h.credit_line.close(&h.borrower, &line_id);
    assert_eq!(h.credit_line.status_of(&line_id), LineStatus::Closed);
    assert_pledge_refused(&h, line_id);

    h.pledge_vault
        .release(&h.borrower, &line_id, &h.rwa_id, &(1_000 * PRICE_SCALE));
    assert_eq!(h.rwa.balance(&h.borrower), 1_010 * PRICE_SCALE);
    assert_eq!(h.pledge_vault.position_units(&line_id, &h.rwa_id), 0);
    assert_eq!(h.credit_line.line(&line_id).pledged_units, 0);
}
