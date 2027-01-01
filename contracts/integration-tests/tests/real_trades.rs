//! The month before the February 2026 YieldBlox attack, and the attack itself, as PriceGuard would
//! have seen it: every USTRY/USDC trade on the Stellar DEX from 23 January to 22 February 2026 is
//! published to the real contract as its market source, in order.
//!
//! `fixtures/ustry-usdc-trades-2026-02.csv` is what `node scripts/fetch-ustry-trades.mjs` downloads
//! from Stellar's public records. The second source, what a USTRY was worth to its issuer, is an
//! **estimate**: Etherfuse publishes only today's value, so it is worked back from the value and the
//! yearly rate its API gave on 1 January 2027.

use ballast_common::price::{PriceStatus, PRICE_SCALE};
use ballast_price_guard::{PriceGuard, PriceGuardClient};
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    Address, Bytes, BytesN, Env, Symbol,
};

const TRADES: &str = include_str!("../fixtures/ustry-usdc-trades-2026-02.csv");
/// 2026-02-22T00:10:21Z: about 0.05 USTRY changed hands for $5.35.
const ATTACK_TIME: u64 = 1_771_719_021;
const NAV_TODAY: f64 = 1.085453;
const NAV_TODAY_TIME: f64 = 1_798_768_642.0;
const NAV_YEARLY_RATE: f64 = 0.0373;
const NAV_EVERY: u64 = 6 * 3_600;
/// The test host keeps everything that ever happened in it, so each trade is slower than the last.
/// Moving the ledger into a fresh host this often keeps the whole month to seconds.
const TRADES_PER_HOST: u32 = 50;
const NO_SNAPSHOT_FILES: EnvTestConfig = EnvTestConfig {
    capture_snapshot_at_drop: false,
};
/// Signs for every role. An account, because the stand-in contract that mocked signatures give a
/// contract address does not come along to a fresh host.
const OPERATOR: &str = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

fn estimated_nav(at: u64) -> i128 {
    let years = (NAV_TODAY_TIME - at as f64) / (365.25 * 86_400.0);
    (NAV_TODAY / (1.0 + NAV_YEARLY_RATE).powf(years) * PRICE_SCALE as f64) as i128
}

fn trades() -> Vec<(u64, i128)> {
    TRADES
        .lines()
        .skip(1)
        .map(|line| {
            let (time, price) = line.split_once(',').unwrap();
            (time.parse().unwrap(), price.parse().unwrap())
        })
        .collect()
}

struct Guard {
    env: Env,
    client: PriceGuardClient<'static>,
    asset: Address,
    publisher: Address,
    nav_key: SigningKey,
    nav_at: u64,
    trades: u32,
}

impl Guard {
    fn new(band_bps: u32) -> Self {
        let env = Env::new_with_config(NO_SNAPSHOT_FILES);
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(trades()[0].0);
        let client = PriceGuardClient::new(&env, &env.register(PriceGuard, ()));
        let asset = Address::generate(&env);
        let publisher = Address::from_str(&env, OPERATOR);
        let admin = publisher.clone();
        client.initialize(&admin, &admin, &admin, &publisher, &admin);
        client.configure_asset(&admin, &asset, &band_bps, &100, &86_400, &100, &46_800);
        client.configure_source(&admin, &asset, &Symbol::new(&env, "market"), &true);
        let nav_key = SigningKey::from_bytes(&[7u8; 32]);
        client.configure_issuer_key(
            &admin,
            &asset,
            &Bytes::from_slice(&env, b"USTRY"),
            &BytesN::from_array(&env, &nav_key.verifying_key().to_bytes()),
        );
        Guard {
            env,
            client,
            asset,
            publisher,
            nav_key,
            nav_at: 0,
            trades: 0,
        }
    }

    fn publish_nav(&mut self, value: i128) {
        self.nav_at = self.env.ledger().timestamp();
        let mut contract = [0u8; 56];
        self.client
            .address
            .to_string()
            .copy_into_slice(&mut contract);
        let message = format!(
            "ballast-nav-v1:{}:USTRY:{}:{}",
            core::str::from_utf8(&contract).unwrap(),
            self.nav_at,
            value
        );
        self.client.publish_nav(
            &self.publisher,
            &self.asset,
            &value,
            &self.nav_at,
            &BytesN::from_array(&self.env, &self.nav_key.sign(message.as_bytes()).to_bytes()),
        );
    }

    /// Carries the ledger, and so the guard's whole memory, into a fresh host.
    fn change_host(&mut self) {
        let mut env = Env::from_ledger_snapshot(self.env.to_ledger_snapshot());
        env.set_config(NO_SNAPSHOT_FILES);
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.register_at(&self.moved(&env, &self.client.address), PriceGuard, ());
        self.client = PriceGuardClient::new(&env, &self.moved(&env, &self.client.address));
        self.asset = self.moved(&env, &self.asset);
        self.publisher = self.moved(&env, &self.publisher);
        self.env = env;
    }

    fn moved(&self, env: &Env, address: &Address) -> Address {
        let mut text = [0u8; 56];
        address.to_string().copy_into_slice(&mut text);
        Address::from_str(env, core::str::from_utf8(&text).unwrap())
    }

    /// Publishes one trade, and the fund's value when it is due, and returns the verdict.
    fn trade(&mut self, time: u64, price: i128) -> PriceStatus {
        self.trades += 1;
        if self.trades.is_multiple_of(TRADES_PER_HOST) {
            self.change_host();
        }
        self.env.ledger().set_timestamp(time);
        if time >= self.nav_at + NAV_EVERY {
            self.publish_nav(estimated_nav(time));
        }
        self.client.publish_source(
            &self.publisher,
            &self.asset,
            &Symbol::new(&self.env, "market"),
            &price,
            &time,
        );
        self.client.guarded_price(&self.asset).status
    }
}

#[test]
fn the_real_attack_trade_is_refused_and_the_month_before_it_is_not() {
    let mut guard = Guard::new(100);
    let (mut before, mut shut_before) = (0, 0);
    let mut attack = None;
    let mut recovered_after = None;
    for (time, price) in trades()
        .into_iter()
        .take_while(|(t, _)| *t < ATTACK_TIME + 3_600)
    {
        let status = guard.trade(time, price);
        assert_ne!(
            status,
            PriceStatus::Halted,
            "a real trade at {time} needed a person"
        );
        if price > 2 * PRICE_SCALE {
            assert_eq!(time, ATTACK_TIME);
            attack = Some(status);
            // While it stands, nobody can borrow at $106: the guard still says what it said before.
            let kept = guard.client.guarded_price(&guard.asset).value;
            assert!(kept < 11 * PRICE_SCALE / 10, "kept {kept}");
        } else if time < ATTACK_TIME {
            before += 1;
            shut_before += u32::from(status != PriceStatus::Ok);
        } else if status == PriceStatus::Ok && recovered_after.is_none() {
            recovered_after = Some(time - ATTACK_TIME);
        }
    }
    println!("before the attack: {shut_before} of {before} trades paused lending");
    println!(
        "open again {}s after the attack trade",
        recovered_after.unwrap()
    );
    assert_eq!(attack, Some(PriceStatus::Degraded));
    assert_eq!(before, 5_543);
    assert!(shut_before <= 5, "{shut_before} false alarms");
}

/// The attack trade with the issuer's key stolen as well: both sources say $106.74.
#[test]
fn the_real_attack_price_signed_by_the_issuer_too_shuts_lending() {
    let mut guard = Guard::new(100);
    let attack = trades()
        .iter()
        .position(|(t, _)| *t == ATTACK_TIME)
        .unwrap();
    for (time, price) in &trades()[attack - 50..=attack] {
        guard.trade(*time, *price);
    }
    guard.publish_nav(trades()[attack].1);
    let status = |g: &Guard| g.client.guarded_price(&g.asset).status;
    assert_eq!(status(&guard), PriceStatus::Halted);
    // The next real trades are honest again. Lending still waits for a person.
    guard.publish_nav(estimated_nav(ATTACK_TIME));
    for (time, price) in &trades()[attack + 1..attack + 20] {
        assert_eq!(guard.trade(*time, *price), PriceStatus::Halted);
    }
}

/// Why the replay lets the two sources differ by 1%. USTRY traded about 0.5% to 0.7% above its
/// estimated value that month, so a 0.5% limit would have kept lending shut almost all the time.
#[test]
fn half_a_percent_would_have_been_too_strict_for_real_ustry() {
    let mut guard = Guard::new(50);
    let sample: Vec<_> = trades()
        .into_iter()
        .filter(|(t, _)| *t < ATTACK_TIME)
        .step_by(10)
        .collect();
    let shut = sample
        .iter()
        .filter(|(time, price)| guard.trade(*time, *price) != PriceStatus::Ok)
        .count();
    println!(
        "at 0.5%: {shut} of {} sampled trades paused lending",
        sample.len()
    );
    assert!(shut * 10 > sample.len() * 9);
}
