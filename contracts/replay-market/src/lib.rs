#![cfg_attr(not(test), no_std)]

//! `ReplayMarket`: a deliberately thin market for a tokenized fund share, used only by the price
//! attack replay (`scripts/attack-replay.mjs`). **Not part of Ballast's product and never deployed
//! with it.**
//!
//! It is a constant-product pool with no fee. Its spot price is real in the only sense that matters
//! here: it moves because somebody traded, and it moves a lot because there is little to trade
//! against. That is the weakness behind the February 2026 YieldBlox loss, where trades in a thin
//! USTRY/USDC market carried the price a lender was reading from about $1.06 to about $107.
//!
//! Liquidity put in with `seed` stays in: there are no pool shares and no way to withdraw, because
//! the replay never needs one.

use ballast_common::{price::PRICE_SCALE, ttl};
use soroban_sdk::{
    contract, contractimpl, contracttype, token, Address, Env, MuxedAddress, Symbol,
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserves {
    pub shares: i128,
    pub usdc: i128,
}

/// The SEP-40 types, in the shape a lending pool such as Blend's asks for a price.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
enum DataKey {
    ShareToken,
    Usdc,
    Reserves,
}

fn muxed(address: &Address) -> MuxedAddress {
    MuxedAddress::from(address.clone())
}

fn address(env: &Env, key: &DataKey) -> Address {
    env.storage()
        .instance()
        .get(key)
        .expect("replay-market: not configured")
}

fn read_reserves(env: &Env) -> Reserves {
    env.storage()
        .instance()
        .get(&DataKey::Reserves)
        .unwrap_or(Reserves { shares: 0, usdc: 0 })
}

/// Output of a constant-product trade, rounded down so rounding never favours the trader.
fn amount_out(amount_in: i128, reserve_in: i128, reserve_out: i128) -> i128 {
    assert!(amount_in > 0, "replay-market: amount must be positive");
    assert!(
        reserve_in > 0 && reserve_out > 0,
        "replay-market: no liquidity"
    );
    amount_in
        .checked_mul(reserve_out)
        .expect("replay-market: overflow")
        / (reserve_in + amount_in)
}

fn spot(reserves: &Reserves) -> i128 {
    assert!(reserves.shares > 0, "replay-market: no liquidity");
    reserves
        .usdc
        .checked_mul(PRICE_SCALE)
        .expect("replay-market: overflow")
        / reserves.shares
}

#[contract]
pub struct ReplayMarket;

#[contractimpl]
impl ReplayMarket {
    pub fn __constructor(env: Env, share_token: Address, usdc: Address) {
        assert!(
            share_token != usdc,
            "replay-market: the two tokens must differ"
        );
        env.storage()
            .instance()
            .set(&DataKey::ShareToken, &share_token);
        env.storage().instance().set(&DataKey::Usdc, &usdc);
        ttl::extend_instance(&env);
    }

    /// Puts liquidity in for good. The ratio of the first call sets the opening price.
    pub fn seed(env: Env, from: Address, shares: i128, usdc: i128) {
        from.require_auth();
        ttl::extend_instance(&env);
        assert!(
            shares > 0 && usdc > 0,
            "replay-market: amount must be positive"
        );
        let here = env.current_contract_address();
        token::Client::new(&env, &address(&env, &DataKey::ShareToken)).transfer(
            &from,
            muxed(&here),
            &shares,
        );
        token::Client::new(&env, &address(&env, &DataKey::Usdc)).transfer(
            &from,
            muxed(&here),
            &usdc,
        );
        let mut reserves = read_reserves(&env);
        reserves.shares += shares;
        reserves.usdc += usdc;
        env.storage().instance().set(&DataKey::Reserves, &reserves);
    }

    /// Buys shares with `usdc_in` USDC and returns the shares paid out.
    pub fn buy(env: Env, trader: Address, usdc_in: i128) -> i128 {
        trader.require_auth();
        ttl::extend_instance(&env);
        let mut reserves = read_reserves(&env);
        let shares_out = amount_out(usdc_in, reserves.usdc, reserves.shares);
        assert!(shares_out > 0, "replay-market: trade too small");
        let here = env.current_contract_address();
        token::Client::new(&env, &address(&env, &DataKey::Usdc)).transfer(
            &trader,
            muxed(&here),
            &usdc_in,
        );
        token::Client::new(&env, &address(&env, &DataKey::ShareToken)).transfer(
            &here,
            muxed(&trader),
            &shares_out,
        );
        reserves.usdc += usdc_in;
        reserves.shares -= shares_out;
        env.storage().instance().set(&DataKey::Reserves, &reserves);
        env.events().publish(
            (Symbol::new(&env, "bought"), trader),
            (usdc_in, shares_out, spot(&reserves)),
        );
        shares_out
    }

    /// Sells `shares_in` shares and returns the USDC paid out.
    pub fn sell(env: Env, trader: Address, shares_in: i128) -> i128 {
        trader.require_auth();
        ttl::extend_instance(&env);
        let mut reserves = read_reserves(&env);
        let usdc_out = amount_out(shares_in, reserves.shares, reserves.usdc);
        assert!(usdc_out > 0, "replay-market: trade too small");
        let here = env.current_contract_address();
        token::Client::new(&env, &address(&env, &DataKey::ShareToken)).transfer(
            &trader,
            muxed(&here),
            &shares_in,
        );
        token::Client::new(&env, &address(&env, &DataKey::Usdc)).transfer(
            &here,
            muxed(&trader),
            &usdc_out,
        );
        reserves.shares += shares_in;
        reserves.usdc -= usdc_out;
        env.storage().instance().set(&DataKey::Reserves, &reserves);
        env.events().publish(
            (Symbol::new(&env, "sold"), trader),
            (shares_in, usdc_out, spot(&reserves)),
        );
        usdc_out
    }

    /// USDC per share at the current reserves, 7 decimals: the number a careless lender reads.
    pub fn price(env: Env) -> i128 {
        ttl::extend_instance(&env);
        spot(&read_reserves(&env))
    }

    pub fn reserves(env: Env) -> Reserves {
        read_reserves(&env)
    }

    /// SEP-40 `decimals`.
    pub fn decimals(_env: Env) -> u32 {
        7
    }

    /// SEP-40 `lastprice`: the spot price as it stands, which is the mistake the replay is about.
    /// USDC is always one dollar.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Stellar(token) = asset else {
            return None;
        };
        let price = if token == address(&env, &DataKey::ShareToken) {
            spot(&read_reserves(&env))
        } else if token == address(&env, &DataKey::Usdc) {
            PRICE_SCALE
        } else {
            return None;
        };
        Some(PriceData {
            price,
            timestamp: env.ledger().timestamp(),
        })
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use ballast_test_utils::mock_token::{MockToken, MockTokenClient};
    use soroban_sdk::testutils::Address as _;

    struct Setup {
        market: ReplayMarketClient<'static>,
        shares: MockTokenClient<'static>,
        usdc: MockTokenClient<'static>,
        trader: Address,
    }

    /// 1,000 shares against 1,060 USDC: $1.06 a share, with almost nothing behind it.
    fn setup() -> Setup {
        let env = Env::default();
        env.mock_all_auths();
        let shares = MockTokenClient::new(&env, &env.register(MockToken, ()));
        let usdc = MockTokenClient::new(&env, &env.register(MockToken, ()));
        let market = ReplayMarketClient::new(
            &env,
            &env.register(ReplayMarket, (&shares.address, &usdc.address)),
        );
        let maker = Address::generate(&env);
        let trader = Address::generate(&env);
        shares.mint(&maker, &(1_000 * PRICE_SCALE));
        usdc.mint(&maker, &(1_060 * PRICE_SCALE));
        usdc.mint(&trader, &(9_540 * PRICE_SCALE));
        market.seed(&maker, &(1_000 * PRICE_SCALE), &(1_060 * PRICE_SCALE));
        Setup {
            market,
            shares,
            usdc,
            trader,
        }
    }

    #[test]
    fn opens_at_the_seeded_ratio() {
        assert_eq!(setup().market.price(), 10_600_000);
    }

    #[test]
    fn a_9540_usdc_buy_moves_the_price_a_hundredfold() {
        let s = setup();
        assert_eq!(
            s.market.buy(&s.trader, &(9_540 * PRICE_SCALE)),
            900 * PRICE_SCALE
        );
        assert_eq!(s.market.price(), 106 * PRICE_SCALE);
        assert_eq!(s.usdc.balance(&s.trader), 0);
        assert_eq!(s.shares.balance(&s.trader), 900 * PRICE_SCALE);
    }

    #[test]
    fn selling_back_returns_the_money_and_the_price() {
        let s = setup();
        let bought = s.market.buy(&s.trader, &(9_540 * PRICE_SCALE));
        assert_eq!(s.market.sell(&s.trader, &bought), 9_540 * PRICE_SCALE);
        assert_eq!(s.market.price(), 10_600_000);
    }

    #[test]
    fn reserves_always_match_the_tokens_held() {
        let s = setup();
        s.market.buy(&s.trader, &(33 * PRICE_SCALE + 7));
        s.market.sell(&s.trader, &(5 * PRICE_SCALE + 3));
        let reserves = s.market.reserves();
        assert_eq!(reserves.shares, s.shares.balance(&s.market.address));
        assert_eq!(reserves.usdc, s.usdc.balance(&s.market.address));
    }

    #[test]
    fn rounding_never_pays_the_trader() {
        let s = setup();
        let before = s.market.reserves();
        let bought = s.market.buy(&s.trader, &(PRICE_SCALE / 3));
        s.market.sell(&s.trader, &bought);
        let after = s.market.reserves();
        assert!(after.shares * after.usdc >= before.shares * before.usdc);
        assert!(s.usdc.balance(&s.trader) <= 9_540 * PRICE_SCALE);
    }

    #[test]
    fn lastprice_repeats_whatever_the_market_says() {
        let s = setup();
        let last = |token: &Address| {
            s.market
                .lastprice(&Asset::Stellar(token.clone()))
                .map(|data| data.price)
        };
        assert_eq!(last(&s.shares.address), Some(10_600_000));
        s.market.buy(&s.trader, &(9_540 * PRICE_SCALE));
        assert_eq!(last(&s.shares.address), Some(106 * PRICE_SCALE));
        assert_eq!(last(&s.usdc.address), Some(PRICE_SCALE));
        assert_eq!(last(&s.trader), None);
    }

    #[test]
    #[should_panic(expected = "replay-market: amount must be positive")]
    fn a_zero_trade_is_refused() {
        let s = setup();
        s.market.buy(&s.trader, &0);
    }

    #[test]
    #[should_panic(expected = "replay-market: no liquidity")]
    fn an_empty_market_has_no_price() {
        let env = Env::default();
        let a = Address::generate(&env);
        let b = Address::generate(&env);
        ReplayMarketClient::new(&env, &env.register(ReplayMarket, (a, b))).price();
    }
}
