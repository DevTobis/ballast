# Runbook: reconciliation break

Alert: `reconciliation_break`, from `ledger`. PRD §8 invariant 9 makes a real mismatch a **P1**. Run the
[shell setup](README.md#shell-setup) first.

## Symptom

The nightly run (02:00 server time, `LEDGER_RECONCILIATION_CRON`) found an asset where the active pledges in
Postgres differ from the pledges implied by `chain_event` by more than 100 raw units (0.00001 of a unit).

It compares two of **our own** tables. It does not read the contract, so the first job is to find out which
side is wrong.

## Impact

Nothing is blocked and no data was changed. Until it is explained, the books may show collateral that is not
there, or miss collateral that is.

## Immediate checks

Open a prompt with `dc exec postgres psql -U ballast -d ballast`.

**1. Which asset, and which way?** Values are raw units (10,000,000 = 1 unit). `diff` is Postgres minus chain.

```sql
SELECT r.started_at, m->>'code' AS code, m->>'pgUnits' AS pg,
       m->>'chainUnitsImplied' AS chain, m->>'diffUnits' AS diff
FROM (SELECT * FROM reconciliation_run ORDER BY started_at DESC LIMIT 1) r,
     jsonb_array_elements(r.report->'mismatches') m;
```

**2. Which line?** Set the asset code from step 1. Every row returned is a diverging line.

```sql
\set code 'RWA1'
WITH a AS (SELECT id, contract_c FROM asset WHERE code = :'code'),
pg AS (
  SELECT cl.contract_line_id AS line, sum(p.units) AS units
  FROM pledge p JOIN a ON a.id = p.asset_id JOIN credit_line cl ON cl.id = p.credit_line_id
  WHERE p.status = 'active' GROUP BY 1),
ch AS (
  SELECT e.data->'topics'->>0 AS line,
         sum(CASE e.topic WHEN 'pledged' THEN 1 ELSE -1 END * (e.data->'value'->>1)::numeric) / 10000000 AS units
  FROM chain_event e JOIN a ON e.data->'value'->>0 = a.contract_c
  WHERE e.topic IN ('pledged', 'released', 'liquidated') GROUP BY 1)
SELECT line, coalesce(pg.units, 0) AS pg_units, coalesce(ch.units, 0) AS chain_units,
       coalesce(pg.units, 0) - coalesce(ch.units, 0) AS diff
FROM pg FULL JOIN ch USING (line)
WHERE coalesce(pg.units, 0) <> coalesce(ch.units, 0);
```

A row with an empty `line` is an active pledge on a credit line that has no `contract_line_id`.

**3. Which pledge or event?** Compare the two lists for one line from step 2.

```sql
\set line '1'
SELECT p.id, p.units, p.status, p.created_at, t.kind, t.status AS intent, t.tx_hash, t.error
FROM pledge p JOIN credit_line cl ON cl.id = p.credit_line_id
LEFT JOIN tx_intent t ON t.ref_id = p.id
WHERE cl.contract_line_id = :'line' ORDER BY p.created_at;

SELECT ledger, topic, (data->'value'->>1)::numeric / 10000000 AS units, tx_hash, event_id
FROM chain_event
WHERE data->'topics'->>0 = :'line'
  AND topic IN ('pledged', 'released', 'liquidated', 'pending_cancelled', 'lien_rejected')
ORDER BY ledger;
```

**4. Is the event log itself complete?**

```sql
SELECT from_ledger, to_ledger, detected_at FROM chain_event_gap WHERE status = 'open';
SELECT ledger, tx_hash, data->>'error' AS error FROM chain_event WHERE topic = 'undecodable';
SELECT tx_hash, topic, data, count(*) FROM chain_event GROUP BY 1, 2, 3 HAVING count(*) > 1;
```

**5. What does the contract say?** This is the truth both sides must match.

```bash
# PLEDGE_VAULT_CID is in .env.testnet-deploy; ASSET is the asset's contract_c.
view "$PLEDGE_VAULT_CID" position_units --line 1 --asset "$ASSET"      # raw units
```

## Fix

| What you see | Cause | Do this |
|---|---|---|
| A pledge `pending` or `pending_release`, intent `pending` | The transaction landed but is not settled in the books yet | The API settles these every 15 s. If it persists, see `dc logs api \| grep 'intent sweep'` and restart `api` |
| `position_units` equals Postgres; events missing for that line | The indexer missed events | [Re-read the ledgers](indexer-lag.md#re-read-a-ledger-range) if the RPC still has them; otherwise escalate |
| The same event twice in step 4 | Old rows with no `event_id` were read again | Escalate: do not delete rows on your own |
| `pending_cancelled` or `lien_rejected` on the line | A known limit: `ledger` counts the `pledged` event of a lien but not its cancellation | Confirm with step 5, record it as a false break, open an issue |
| `position_units` equals the events; Postgres differs | A pledge moved on-chain without the API, or the books are wrong | Escalate |
| `position_units` matches neither side | Unknown | Escalate as P1 |

Never edit `pledge` or `chain_event` to make the numbers agree, and never widen `TOLERANCE_UNITS`.

## Verify

```bash
dc exec ledger node dist/cli.js; echo "exit $?"       # 0 = balanced, 1 = still broken
```

This is a real run: it adds a `reconciliation_run` row and alerts again if there is still a break.

## When to escalate

**Escalate as P1 to the engineering and risk leads when** `position_units` disagrees with Postgres, when the
cause is not in the table, or when a break is unexplained after 30 minutes. If collateral is really missing,
say which lines are affected.

Do not count on a pause to contain it: `Registry::pause` writes only the Registry's own flags, and
`pledge-vault` and `credit-line` have no `pause` entry point, so it does not stop draws or pledges
(see [`pause.rs`](../../contracts/common/src/pause.rs)).

## Post-incident notes

Record the `reconciliation_run` id, asset, lines, all three figures (Postgres, events, `position_units`), the
cause, any row changed with who approved it, and the clean run that closed it.

## Verification status

Checked on 2026-12-24.

- **Run:** every SQL block, on Postgres (PGlite) with all of this repository's migrations and made-up rows that
  include a diverging line, an unsettled release, a duplicated event and an undecodable event.
- **Run on testnet:** `position_units` for line 1 of the deployment in
  [`TESTNET_DEPLOYMENT.md`](../../TESTNET_DEPLOYMENT.md), with `stellar` 30.1.0. It returned `"600000000"` (60 units).
- **Not run:** the `dc` commands (no Docker host was available), or any of this against a real break.
