//! Shared test-only mocks for Ballast Soroban contract unit tests.
//!
//! Not included in any deployable contract binary; add `ballast-test-utils = { path = "../test-utils" }`
//! under `[dev-dependencies]`.

pub mod mock_price_guard {
    use ballast_common::price::{GuardedPrice, PriceStatus};
    use soroban_sdk::{contract, contractimpl, contracttype, Address, Env};

    #[contracttype]
    #[derive(Clone)]
    struct StoredPrice {
        value: i128,
        status: PriceStatus,
        ts: u64,
    }

    #[contracttype]
    enum DataKey {
        Price(Address),
    }

    #[contract]
    pub struct MockPriceGuard;

    #[contractimpl]
    impl MockPriceGuard {
        pub fn set_price(env: Env, asset: Address, value: i128, status: PriceStatus, ts: u64) {
            env.storage()
                .instance()
                .set(&DataKey::Price(asset), &StoredPrice { value, status, ts });
        }

        pub fn guarded_price(env: Env, asset: Address) -> GuardedPrice {
            let stored: StoredPrice = env
                .storage()
                .instance()
                .get(&DataKey::Price(asset.clone()))
                .expect("mock-price-guard: price not set");
            GuardedPrice {
                asset,
                value: stored.value,
                status: stored.status,
                ts: stored.ts,
                sources: soroban_sdk::vec![&env],
            }
        }
    }
}

pub mod mock_token {
    use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, MuxedAddress};

    #[contracttype]
    #[derive(Clone)]
    struct StoredAllowance {
        amount: i128,
        expiration_ledger: u32,
    }

    #[contracttype]
    enum DataKey {
        Balance(Address),
        Allowance(Address, Address),
    }

    #[contract]
    pub struct MockToken;

    #[contractimpl]
    impl MockToken {
        pub fn mint(env: Env, to: Address, amount: i128) {
            let balance = Self::balance(env.clone(), to.clone());
            env.storage()
                .persistent()
                .set(&DataKey::Balance(to), &(balance + amount));
        }

        pub fn balance(env: Env, id: Address) -> i128 {
            env.storage()
                .persistent()
                .get(&DataKey::Balance(id))
                .unwrap_or(0)
        }

        pub fn approve(
            env: Env,
            from: Address,
            spender: Address,
            amount: i128,
            expiration_ledger: u32,
        ) {
            from.require_auth();
            env.storage().persistent().set(
                &DataKey::Allowance(from, spender),
                &StoredAllowance {
                    amount,
                    expiration_ledger,
                },
            );
        }

        pub fn allowance(env: Env, from: Address, spender: Address) -> i128 {
            let Some(stored): Option<StoredAllowance> = env
                .storage()
                .persistent()
                .get(&DataKey::Allowance(from, spender))
            else {
                return 0;
            };
            if stored.expiration_ledger < env.ledger().sequence() {
                return 0;
            }
            stored.amount
        }

        pub fn transfer_from(env: Env, spender: Address, from: Address, to: Address, amount: i128) {
            spender.require_auth();
            let stored: StoredAllowance = env
                .storage()
                .persistent()
                .get(&DataKey::Allowance(from.clone(), spender.clone()))
                .unwrap_or(StoredAllowance {
                    amount: 0,
                    expiration_ledger: 0,
                });
            if stored.expiration_ledger < env.ledger().sequence() {
                panic!("mock-token: allowance expired");
            }
            if stored.amount < amount {
                panic!("mock-token: insufficient allowance");
            }
            let from_balance = Self::balance(env.clone(), from.clone());
            if from_balance < amount {
                panic!("mock-token: insufficient balance");
            }
            let to_balance = Self::balance(env.clone(), to.clone());
            env.storage().persistent().set(
                &DataKey::Allowance(from.clone(), spender),
                &StoredAllowance {
                    amount: stored.amount - amount,
                    expiration_ledger: stored.expiration_ledger,
                },
            );
            env.storage()
                .persistent()
                .set(&DataKey::Balance(from), &(from_balance - amount));
            env.storage()
                .persistent()
                .set(&DataKey::Balance(to), &(to_balance + amount));
        }

        pub fn transfer(env: Env, from: Address, to: MuxedAddress, amount: i128) {
            from.require_auth();
            let to_addr = to.address();
            let from_balance = Self::balance(env.clone(), from.clone());
            if from_balance < amount {
                panic!("mock-token: insufficient balance");
            }
            let to_balance = Self::balance(env.clone(), to_addr.clone());
            env.storage()
                .persistent()
                .set(&DataKey::Balance(from), &(from_balance - amount));
            env.storage()
                .persistent()
                .set(&DataKey::Balance(to_addr), &(to_balance + amount));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::mock_token::{MockToken, MockTokenClient};
    use soroban_sdk::testutils::{Address as _, Ledger as _};
    use soroban_sdk::{Address, Env};

    #[test]
    #[should_panic(expected = "mock-token: allowance expired")]
    fn transfer_from_enforces_expiration_ledger() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(10);

        let token_id = env.register(MockToken, ());
        let token = MockTokenClient::new(&env, &token_id);
        let owner = Address::generate(&env);
        let spender = Address::generate(&env);
        let recipient = Address::generate(&env);

        token.mint(&owner, &100);
        token.approve(&owner, &spender, &50, &15);
        assert_eq!(token.allowance(&owner, &spender), 50);

        env.ledger().set_sequence_number(16);
        assert_eq!(token.allowance(&owner, &spender), 0);
        token.transfer_from(&spender, &owner, &recipient, &10);
    }
}
