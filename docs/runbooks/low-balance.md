# Runbook: operator balance low

Alert: `operator_balance_low`, from `keeper` or `price-guard`. The message names the account, its
balance and the threshold. Run the [shell setup](README.md#shell-setup) first.

## Symptom

An operator account holds less XLM than `OPERATOR_MIN_XLM` (default 20). `price-guard` checks at startup
and every 30 minutes; `keeper` checks hourly (`KEEPER_BALANCE_CRON`, default minute 7).

A balance of `0` can also mean the account does not exist on this network. If Horizon is unreachable no
alert fires: the log says `[balance] could not read <label> balance`.

`payout-hop` signs too but does **not** run this check. Look at its account by hand.

## Impact

Nothing is broken yet. When the account can no longer pay fees:

- `price-publisher`: prices stop. Each asset turns `Degraded` once its readings pass `max_staleness_s`, and
  draws are refused.
- `keeper`: margin calls, liquidations, repo unwinds and interest accrual stop. **Treat this as urgent if any
  line is in margin call.**

## Immediate checks

```bash
HORIZON=https://horizon-testnet.stellar.org      # mainnet: https://horizon.stellar.org
ACCOUNT=$PRICE_PUBLISHER                         # or $KEEPER: the account named in the alert

# 1. The balance. An HTTP 404 means the account does not exist.
curl -fsS "$HORIZON/accounts/$ACCOUNT" | jq -r '.balances[] | select(.asset_type=="native") | .balance'

# 2. Where it went: recent transactions and the fee each paid, in stroops (1 XLM = 10,000,000).
curl -fsS "$HORIZON/accounts/$ACCOUNT/transactions?order=desc&limit=20&include_failed=true" |
  jq -r '._embedded.records[] | [.created_at, .successful, .fee_charged, .source_account] | @tsv'

# 3. Payments out. An operator account should have none, except payout-hop's USDC.
curl -fsS "$HORIZON/accounts/$ACCOUNT/payments?order=desc&limit=20" |
  jq -r '._embedded.records[] | [.created_at, .type, .from, .to, .amount, .asset_type] | @tsv'
```

Before sending money, check that the address in the alert matches the role on-chain:

```bash
view "$PRICE_GUARD_CID" roles
```

## Fix

Top up from the treasury identity. `--amount` is in **stroops**: this sends 100 XLM.

```bash
stellar tx new payment --network "$NETWORK" --source treasury \
  --destination "$ACCOUNT" --asset native --amount 1000000000
```

If the account does not exist yet, create it instead:

```bash
stellar tx new create-account --network "$NETWORK" --source treasury \
  --destination "$ACCOUNT" --starting-balance 1000000000
```

On testnet, friendbot creates an account for free: `curl "https://friendbot.stellar.org/?addr=$ACCOUNT"`.

Do not lower `OPERATOR_MIN_XLM` to silence the alert.

## Verify

```bash
# Keeper: runs the check now. There must be no `[alert] keeper operator_balance_low` line.
dc exec keeper node dist/cli.js run balance

# Publisher: the next cycles must complete without errors (one a minute by default).
dc logs --since 5m price-guard | grep -E 'cycle complete|cycle failed|operator_balance_low'
```

## When to escalate

**Escalate to the treasury and security owners when** the payments list shows a transfer nobody recognises
(assume the key is compromised and go to [key-rotation.md](key-rotation.md)), when the account in the alert
is not the one in `roles`, when the treasury cannot fund it within the hour, or when the keeper is out of XLM
while a line is in margin call.

## Post-incident notes

Record the account, the balance before and after, the top-up transaction hash, and XLM spent per day. If the
balance fell faster than usual, say why (failed transactions, a fee surge, a shorter cron).

## Verification status

Checked on 2026-12-24 against the testnet deployment in
[`TESTNET_DEPLOYMENT.md`](../../TESTNET_DEPLOYMENT.md), with `stellar` 30.1.0.

- **Run:** `roles`, and the three Horizon queries' endpoints and fields, against the publisher account.
- **Built and decoded, not sent:** both `stellar tx new` commands (`--build-only`). The amounts came out as 100 XLM.
- **Not run:** a real top-up (it needs a funded treasury key), friendbot, and the `dc` commands (no Docker host
  was available). The `balance` job is documented in [`services/keeper/README.md`](../../services/keeper/README.md).
