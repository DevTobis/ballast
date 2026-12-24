# Operator runbooks

For the person on call when a message arrives on `ALERT_WEBHOOK_URL`. Messages look like
`[ballast/<service>] <kind> (<subject>) - <reason>`; find the `<kind>` here.

| Alert | Fired by | Runbook |
|---|---|---|
| `price_halted`, `price_degraded` | `price-guard` | [price-halt.md](price-halt.md) |
| `operator_balance_low` | `keeper`, `price-guard` | [low-balance.md](low-balance.md) |
| `reconciliation_break` | `ledger` | [reconciliation-break.md](reconciliation-break.md) |
| `rpc_lag_high`, `event_gap_skipped` | `indexer` | [indexer-lag.md](indexer-lag.md) |
| none: planned, or a suspected key leak | you | [key-rotation.md](key-rotation.md) |

## How alerts behave

- The same alert about the same subject is posted at most once per `ALERT_COOLDOWN_S` (default 900).
  The full record is in the service log, on lines starting `[alert]`.
- **There is no "resolved" message.** Silence means the condition cleared or the service stopped, so
  every runbook ends with a check to run.
- Restarting a service resets its cooldown, so one repeat straight after a restart is normal.

## Shell setup

The commands use these helpers. Run them from the repository root, on the deployment host for `dc`.

```bash
export NETWORK=testnet                  # or mainnet, which also needs STELLAR_RPC_URL exported
source ".env.${NETWORK}-deploy"         # PRICE_GUARD_CID, REGISTRY_CID, ADMIN, RISK, KEEPER, ...

# The production stack. Always name a service after `up`: `--profile lending` is on.
dc() { docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod --profile lending "$@"; }

# Read-only contract call: a simulation from a public address. It signs and sends nothing.
view() { stellar contract invoke --id "$1" --network "$NETWORK" --source-account "$ADMIN" --send=no -- "${@:2}"; }
```

- SQL blocks are for a `psql` prompt: `dc exec postgres psql -U ballast -d ballast`.
- After editing `deploy/.env.prod`, recreate the service with
  `dc up -d --no-deps --force-recreate <service>`. `restart` keeps the old environment.
- The signing identities differ by network: `admin` and `risk` on testnet, `mainnet_admin` and
  `mainnet_risk` on mainnet.
- `.env.testnet-deploy` names the test asset `RWA_SAC`; `.env.mainnet-deploy` has one `SAC_<CODE>` per asset.

What was actually run to check these commands is under "Verification status" on each page.
