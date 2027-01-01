#![cfg_attr(not(test), no_std)]

//! `ReplayNaivePool`: a lender that trusts one market price, used only by the price attack replay
//! (`scripts/attack-replay.mjs`). **Not part of Ballast's product and never deployed with it.**
//!
//! This is the control in the experiment. It checks everything a careful lender checks (the
//! borrower signs, the shares are locked first, debt stays under a loan-to-value cap) and makes one
//! mistake: the value of the shares comes from a single market's spot price. It is a stand-in
//! written for this replay. It is not YieldBlox's or Blend's code and does not claim to be.

use ballast_common::{risk, ttl};
use soroban_sdk::{
    contract, contractclient, contractimpl, contracttype, token, Address, Env, MuxedAddress,
    Symbol,
};

/// The one call this pool makes to price collateral.
#[contractclient(name = "MarketClient")]
pub trait MarketInterface {
    fn price(env: Env) -> i128;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Loan {
    pub shares: i128,
    pub debt: i128,
}

#[contracttype]
#[derive(Clone)]
struct Config {
    market: Address,
    share_token: Address,
    usdc: Address,
    max_ltv_bps: u32,
}

#[contracttype]
enum DataKey {
    Config,
    Loan(Address),
}

fn muxed(address: &Address) -> MuxedAddress {
    MuxedAddress::from(address.clone())
}

fn read_config(env: &Env) -> Config {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .expect("replay-naive-pool: not configured")
}

fn read_loan(env: &Env, borrower: &Address) -> Loan {
    env.storage()
        .persistent()
        .get(&DataKey::Loan(borrower.clone()))
        .unwrap_or(Loan { shares: 0, debt: 0 })
}

fn write_loan(env: &Env, borrower: &Address, loan: &Loan) {
    let key = DataKey::Loan(borrower.clone());
    env.storage().persistent().set(&key, loan);
    ttl::extend_persistent(env, &key);
}

#[contract]
pub struct ReplayNaivePool;

#[contractimpl]
impl ReplayNaivePool {
    pub fn __constructor(
        env: Env,
        market: Address,
        share_token: Address,
        usdc: Address,
        max_ltv_bps: u32,
    ) {
        assert!(
            max_ltv_bps > 0 && max_ltv_bps < 10_000,
            "replay-naive-pool: max_ltv_bps must be between 1 and 9999"
        );
        env.storage().instance().set(
            &DataKey::Config,
            &Config {
                market,
                share_token,
                usdc,
                max_ltv_bps,
            },
        );
        ttl::extend_instance(&env);
    }

    /// Adds USDC to lend.
    pub fn fund(env: Env, from: Address, amount: i128) {
        from.require_auth();
        ttl::extend_instance(&env);
        assert!(amount > 0, "replay-naive-pool: amount must be positive");
        token::Client::new(&env, &read_config(&env).usdc).transfer(
            &from,
            muxed(&env.current_contract_address()),
            &amount,
        );
    }

    /// Locks `shares` and lends `amount` against everything the borrower has locked, valued at the
    /// market's spot price.
    pub fn borrow(env: Env, borrower: Address, shares: i128, amount: i128) {
        borrower.require_auth();
        ttl::extend_instance(&env);
        assert!(
            shares >= 0 && amount > 0,
            "replay-naive-pool: amount must be positive"
        );
        let config = read_config(&env);
        let here = env.current_contract_address();
        let mut loan = read_loan(&env, &borrower);
        loan.shares += shares;
        loan.debt += amount;

        // The mistake: one source, no second opinion, no question about a hundredfold move.
        let price = MarketClient::new(&env, &config.market).price();
        let value = risk::collateral_value(loan.shares, price, 0);
        assert!(
            risk::ltv_bps(loan.debt, value) <= config.max_ltv_bps,
            "replay-naive-pool: not enough collateral"
        );

        if shares > 0 {
            token::Client::new(&env, &config.share_token).transfer(
                &borrower,
                muxed(&here),
                &shares,
            );
        }
        token::Client::new(&env, &config.usdc).transfer(&here, muxed(&borrower), &amount);
        write_loan(&env, &borrower, &loan);
        env.events().publish(
            (Symbol::new(&env, "borrowed"), borrower),
            (shares, amount, price),
        );
    }

    /// Pays the whole debt and returns the shares.
    pub fn repay(env: Env, borrower: Address) {
        borrower.require_auth();
        ttl::extend_instance(&env);
        let config = read_config(&env);
        let here = env.current_contract_address();
        let loan = read_loan(&env, &borrower);
        assert!(loan.debt > 0, "replay-naive-pool: nothing owed");
        token::Client::new(&env, &config.usdc).transfer(&borrower, muxed(&here), &loan.debt);
        token::Client::new(&env, &config.share_token).transfer(
            &here,
            muxed(&borrower),
            &loan.shares,
        );
        write_loan(&env, &borrower, &Loan { shares: 0, debt: 0 });
    }

    pub fn loan(env: Env, borrower: Address) -> Loan {
        read_loan(&env, &borrower)
    }

    /// USDC still in the pool.
    pub fn available(env: Env) -> i128 {
        token::Client::new(&env, &read_config(&env).usdc).balance(&env.current_contract_address())
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use ballast_common::price::PRICE_SCALE;
    use ballast_replay_market::{ReplayMarket, ReplayMarketClient};
    use ballast_test_utils::mock_token::{MockToken, MockTokenClient};
    use soroban_sdk::testutils::Address as _;

    struct Setup {
        pool: ReplayNaivePoolClient<'static>,
        market: ReplayMarketClient<'static>,
        shares: MockTokenClient<'static>,
        usdc: MockTokenClient<'static>,
        user: Address,
    }

    fn setup() -> Setup {
        let env = Env::default();
        env.mock_all_auths();
        let shares = MockTokenClient::new(&env, &env.register(MockToken, ()));
        let usdc = MockTokenClient::new(&env, &env.register(MockToken, ()));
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
        let maker = Address::generate(&env);
        let user = Address::generate(&env);
        shares.mint(&maker, &(1_000 * PRICE_SCALE));
        usdc.mint(&maker, &(101_060 * PRICE_SCALE));
        shares.mint(&user, &(1_500 * PRICE_SCALE));
        usdc.mint(&user, &(9_540 * PRICE_SCALE));
        market.seed(&maker, &(1_000 * PRICE_SCALE), &(1_060 * PRICE_SCALE));
        pool.fund(&maker, &(100_000 * PRICE_SCALE));
        Setup {
            pool,
            market,
            shares,
            usdc,
            user,
        }
    }

    /// The control has to be a working lender, or the replay proves nothing.
    #[test]
    fn lends_sensibly_at_an_honest_price() {
        let s = setup();
        // 1,000 shares at $1.06 with a 75% cap: 795 USDC.
        s.pool
            .borrow(&s.user, &(1_000 * PRICE_SCALE), &(795 * PRICE_SCALE));
        assert_eq!(s.pool.available(), 99_205 * PRICE_SCALE);
        s.pool.repay(&s.user);
        assert_eq!(s.pool.available(), 100_000 * PRICE_SCALE);
        assert_eq!(s.shares.balance(&s.user), 1_500 * PRICE_SCALE);
        assert_eq!(s.pool.loan(&s.user), Loan { shares: 0, debt: 0 });
    }

    #[test]
    #[should_panic(expected = "replay-naive-pool: not enough collateral")]
    fn refuses_one_stroop_too_much_at_an_honest_price() {
        let s = setup();
        s.pool
            .borrow(&s.user, &(1_000 * PRICE_SCALE), &(795 * PRICE_SCALE + 1));
    }

    #[test]
    #[should_panic(expected = "replay-naive-pool: not enough collateral")]
    fn refuses_the_attack_before_the_price_is_moved() {
        let s = setup();
        s.pool
            .borrow(&s.user, &(1_500 * PRICE_SCALE), &(100_000 * PRICE_SCALE));
    }

    #[test]
    fn is_emptied_once_the_price_is_moved() {
        let s = setup();
        s.market.buy(&s.user, &(9_540 * PRICE_SCALE));
        s.pool
            .borrow(&s.user, &(1_500 * PRICE_SCALE), &(100_000 * PRICE_SCALE));
        assert_eq!(s.pool.available(), 0);
        assert_eq!(s.usdc.balance(&s.user), 100_000 * PRICE_SCALE);
    }

    #[test]
    #[should_panic(expected = "replay-naive-pool: nothing owed")]
    fn repay_without_a_loan_is_refused() {
        let s = setup();
        s.pool.repay(&s.user);
    }
}
