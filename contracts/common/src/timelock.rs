//! The 48-hour parameter timelock shared by every contract (PRD §6.2). Each contract keeps its
//! own typed queue of pending changes (the payload shape differs per contract); this module only
//! owns the clock math and the monotonic id counter so "48 hours" and "how ids are minted" can't
//! drift between contracts.

use soroban_sdk::{contracttype, Env};

pub const TIMELOCK_DELAY_SECONDS: u64 = 48 * 60 * 60;

/// Average ledger close time on Stellar is ~5 seconds.
pub const LEDGER_CLOSE_TIME_SECONDS: u64 = 5;

/// The minimum timelock delay in ledgers (~34,560 ledgers for 48 hours).
pub const TIMELOCK_DELAY_LEDGERS: u32 = (TIMELOCK_DELAY_SECONDS / LEDGER_CLOSE_TIME_SECONDS) as u32;

/// A 7-day execution grace window after the 48h timelock elapses before persistent storage TTL expires.
pub const GRACE_PERIOD_SECONDS: u64 = 7 * 24 * 60 * 60;

/// Grace window in ledgers (~120,960 ledgers for 7 days).
pub const GRACE_PERIOD_LEDGERS: u32 = (GRACE_PERIOD_SECONDS / LEDGER_CLOSE_TIME_SECONDS) as u32;

/// Storage TTL extension target: 48h timelock + 7-day grace window (~155,520 ledgers).
pub const TIMELOCK_EXTEND_TTL_LEDGERS: u32 = TIMELOCK_DELAY_LEDGERS + GRACE_PERIOD_LEDGERS;

/// Storage TTL threshold: ensure TTL never falls below the 48h delay requirement.
pub const TIMELOCK_THRESHOLD_TTL_LEDGERS: u32 = TIMELOCK_DELAY_LEDGERS;

#[contracttype]
enum TimelockDataKey {
    NextId,
}

/// Mints the next monotonic id for a queued change, scoped to whichever contract calls it.
pub fn next_id(env: &Env) -> u64 {
    let key = TimelockDataKey::NextId;
    let id: u64 = env.storage().instance().get(&key).unwrap_or(0);
    env.storage().instance().set(&key, &(id + 1));
    id
}

/// The ledger timestamp at which a change queued right now becomes executable.
pub fn executes_at(env: &Env) -> u64 {
    env.ledger().timestamp() + TIMELOCK_DELAY_SECONDS
}

/// Whether a change queued for `executes_at` may run yet.
pub fn is_ready(env: &Env, executes_at: u64) -> bool {
    env.ledger().timestamp() >= executes_at
}

/// Extends the persistent storage TTL of a queued timelock entry so it survives
/// at least 48h plus the 7-day grace period on the network.
pub fn extend_entry_ttl<K>(env: &Env, key: &K)
where
    K: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
{
    env.storage().persistent().extend_ttl(
        key,
        TIMELOCK_THRESHOLD_TTL_LEDGERS,
        TIMELOCK_EXTEND_TTL_LEDGERS,
    );
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Ledger as _, Env};

    /// Both helpers only read the ledger clock, so they run on a bare `Env` with no contract
    /// registered; no storage is touched.
    fn env_at(timestamp: u64) -> Env {
        let env = Env::default();
        env.ledger().set_timestamp(timestamp);
        env
    }

    #[test]
    fn delay_is_forty_eight_hours_in_seconds() {
        assert_eq!(TIMELOCK_DELAY_SECONDS, 172_800);
        assert_eq!(TIMELOCK_DELAY_SECONDS, 2 * 24 * 60 * 60);
    }

    #[test]
    fn executes_at_is_now_plus_the_delay() {
        for now in [0, 1, 1_000, 1_700_000_000] {
            let env = env_at(now);
            assert_eq!(executes_at(&env), now + 172_800);
        }
    }

    #[test]
    fn executes_at_follows_the_clock_between_calls() {
        let env = env_at(1_000);
        assert_eq!(executes_at(&env), 173_800);
        env.ledger().set_timestamp(5_000);
        assert_eq!(executes_at(&env), 177_800);
    }

    #[test]
    fn is_ready_flips_exactly_at_executes_at() {
        let env = env_at(1_000);
        let due = executes_at(&env);
        assert_eq!(due, 173_800);

        // Just queued: nowhere near ready.
        assert!(!is_ready(&env, due));

        // One second early: still locked.
        env.ledger().set_timestamp(due - 1);
        assert!(!is_ready(&env, due));

        // The exact second: ready (`>=`, not `>`).
        env.ledger().set_timestamp(due);
        assert!(is_ready(&env, due));

        // After it: stays ready.
        env.ledger().set_timestamp(due + 1);
        assert!(is_ready(&env, due));
        env.ledger().set_timestamp(due + TIMELOCK_DELAY_SECONDS);
        assert!(is_ready(&env, due));
    }

    #[test]
    fn a_change_is_not_ready_a_second_before_the_full_delay_has_passed() {
        // The whole path a caller takes: queue now, then ask again later.
        let env = env_at(50_000);
        let due = executes_at(&env);

        env.ledger()
            .set_timestamp(50_000 + TIMELOCK_DELAY_SECONDS - 1);
        assert!(!is_ready(&env, due));

        env.ledger().set_timestamp(50_000 + TIMELOCK_DELAY_SECONDS);
        assert!(is_ready(&env, due));
    }

    #[test]
    fn is_ready_does_not_depend_on_when_it_was_queued() {
        // It compares the clock with the stored `executes_at` and nothing else.
        let env = env_at(500);
        assert!(is_ready(&env, 0));
        assert!(is_ready(&env, 500));
        assert!(!is_ready(&env, 501));
    }

    #[test]
    fn a_zero_executes_at_is_always_ready() {
        assert!(is_ready(&env_at(0), 0));
        assert!(is_ready(&env_at(u64::MAX), 0));
    }

    #[test]
    fn is_ready_at_the_top_of_the_range() {
        let env = env_at(u64::MAX);
        assert!(is_ready(&env, u64::MAX));
        assert!(is_ready(&env, u64::MAX - 1));

        let env = env_at(u64::MAX - 1);
        assert!(!is_ready(&env, u64::MAX));
    }

    /// Overflow near `u64::MAX`: `executes_at` is a plain `+`, not `checked_add` or
    /// `saturating_add`. The workspace sets `overflow-checks = true` for release builds, so the
    /// result is a panic in tests and on the network alike, never a silent wrap to a small number
    /// (a wrapped value would make a fresh change look ready at once). Panicking is the right
    /// behaviour here: a clock this far out is not a real ledger, and saturating would instead
    /// queue a change that can never run. These tests pin both sides of the edge so a switch to
    /// wrapping or saturating arithmetic has to be a deliberate change.
    #[test]
    fn executes_at_reaches_u64_max_without_overflowing() {
        let env = env_at(u64::MAX - TIMELOCK_DELAY_SECONDS);
        assert_eq!(executes_at(&env), u64::MAX);
    }

    #[test]
    #[should_panic(expected = "overflow")]
    fn executes_at_panics_one_second_past_the_edge() {
        let env = env_at(u64::MAX - TIMELOCK_DELAY_SECONDS + 1);
        let _ = executes_at(&env);
    }

    #[test]
    #[should_panic(expected = "overflow")]
    fn executes_at_panics_at_u64_max() {
        let env = env_at(u64::MAX);
        let _ = executes_at(&env);
    }
}
