# Runbook: indexer lag

Alerts: `rpc_lag_high` and `event_gap_skipped`, from `indexer`. Run the [shell setup](README.md#shell-setup)
first.

## Symptom

- `rpc_lag_high`: the chain tip is more than `INDEXER_LAG_ALERT_SECONDS` (default 60, about 12 ledgers) ahead
  of the last ledger the indexer scanned.
- `event_gap_skipped`: the indexer was down for longer than the RPC keeps events (about 7 days). It skipped
  `fromLedger` to `toLedger`, and those events are **lost** from `chain_event`.

A stopped indexer, or an RPC that does not answer at all, fires **no** alert. Check 1 catches both.

## Impact

`chain_event` is behind. Reconciliation reads it, so expect a false
[`reconciliation_break`](reconciliation-break.md) if the lag lasts until the nightly run. Prices, margin
checks and liquidations do not read it.

## Immediate checks

**1. How far behind?** In `psql` (`dc exec postgres psql -U ballast -d ballast`):

```sql
SELECT last_ledger, now() - updated_at AS since_last_scan FROM indexer_cursor;
```

`since_last_scan` should be a few seconds. Compare `last_ledger` with the RPC's tip:

```bash
RPC=https://soroban-testnet.stellar.org       # the STELLAR_RPC_URL in deploy/.env.prod
curl -fsS "$RPC" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | jq .result
```

Keep `oldestLedger` from that output: if `last_ledger` is close to it, events are about to be lost.

**2. What is the indexer doing?**

```bash
dc ps indexer
dc logs --since 15m indexer | grep -E 'poll failed|rpc_lag_high|skipped|undecodable' | tail -20
```

## Fix

| What you see | Do this |
|---|---|
| Container not running | `dc up -d --no-deps indexer`, then read why it stopped in `dc logs indexer` |
| `poll failed` with timeouts, 429 or 5xx, or `getHealth` fails | The RPC is the problem. Set another `STELLAR_RPC_URL` in `deploy/.env.prod`, then `dc up -d --no-deps --force-recreate indexer` |
| `poll failed` with a database error | Check `dc ps postgres` and the disk (`df -h`); the indexer retries by itself |
| `last_ledger` is rising and the lag shrinking | It is catching up. Wait |
| Running, but `last_ledger` is stuck and there are no errors | `dc restart indexer`: it resumes from the stored cursor |

Changing `STELLAR_RPC_URL` affects every service that is recreated. Raising `INDEXER_LAG_ALERT_SECONDS` hides
the problem; it does not fix it.

### Re-read a ledger range

Use this when events are missing but the RPC still has them, meaning the start is above `oldestLedger`. Rows
are unique by `event_id`, so events already stored are skipped. Stop the indexer first: it keeps its cursor in
memory.

```bash
dc stop indexer
```

```sql
\set from_ledger 6300000
SELECT count(*) FROM chain_event WHERE event_id IS NULL AND ledger >= :from_ledger;
```

The count must be 0. Rows with no `event_id` would be stored twice, so if there are any, start the indexer again and
escalate. Otherwise, in the same prompt, move the cursor back:

```sql
\set from_ledger 6300000
UPDATE indexer_cursor SET last_ledger = :from_ledger - 1 WHERE id = 'default';
```

```bash
dc start indexer
```

If the start is below `oldestLedger` nothing in this repository can recover it: the data-lake backfill is not
implemented. The range stays in `chain_event_gap`:

```sql
SELECT from_ledger, to_ledger, detected_at, status FROM chain_event_gap ORDER BY detected_at DESC;
```

## Verify

Run check 1 twice, a minute apart. `last_ledger` must rise and stay within about 12 ledgers of the tip. After a
re-read or a gap, also run the reconciliation: `dc exec ledger node dist/cli.js`.

## When to escalate

**Escalate to the engineering lead when** `event_gap_skipped` fired, when `last_ledger` is within 17,280
ledgers (about a day) of `oldestLedger`, or when the indexer is still behind after 30 minutes and a change of
RPC.

## Post-incident notes

Record when it started and ended, the largest `lagLedgers`, the RPC provider and its error, any gap range, and
whether the next reconciliation was clean.

## Verification status

Checked on 2026-12-24.

- **Run:** every SQL block, on Postgres (PGlite) with all of this repository's migrations, including the cursor
  update.
- **Run on testnet:** `getHealth`. It returned a `ledgerRetentionWindow` of 120960 ledgers, about 7 days.
- **Not run:** the `dc` commands (no Docker host was available), and a full re-read with a live indexer.
