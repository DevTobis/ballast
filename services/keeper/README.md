# services/keeper

Scheduled worker that submits the transactions nobody else is going to send: collateral reconciliation,
interest accrual, cure-window liquidation, and repo margin and unwind. It has no HTTP surface. Every
transaction is signed by one operator account (the `keeper` role of `@ballast/operator-signing`).

It talks to three contracts through `@ballast/contract-clients` (`CreditLine`, `PledgeVault`, `RepoDvp`)
and to Postgres through `@ballast/db`. It reads `margin_event` rows written by `services/margin-monitor`
but does not call that service.

## Jobs

| job | default schedule | what it does |
|---|---|---|
| `sync-collateral` | every minute | For each open line, compares `CreditLine`'s pledged units with what `PledgeVault` holds and pushes the vault's figure if they differ. Never derives it from Postgres. Submits nothing for a line already in step. |
| `cure-expiry` | `*/5 * * * *` | For open lines whose latest `margin_event` is `MarginCall` or `Liquidation`: re-reads LTV from the contract, `poke`s to arm the breach flag, and once the cure window has run out calls `CreditLine.liquidate` then `PledgeVault.liquidate` (collateral goes to the lender). The cure clock is measured from `margin_event.created_at` (see `services/margin-monitor/README.md` for detection timing and cure window interactions). Books `pledge`, `liquidation` and `credit_line` rows. A line only in `MarginCall` is never liquidated. |
| `interest-accrual` | hourly (`0 * * * *`) | `poke`s every open line that has an on-chain id. |
| `repo-margin` | `*/5 * * * *` | For settled repo trades: `call_margin` when collateral stops covering exposure, `call_margin` again to clear a cured call, `default_close` after the cure deadline. Records `repo_margin_call` rows with USDC margin currency (RepoDvP cash legs and margin calls are strictly denominated in USDC per PRD §5 and §8). Skips a trade whose guarded price is not usable. |
| `repo-unwind` | `*/5 * * * *` | `RepoDvp.unwind` for settled trades past maturity; records status and `leg2_tx` on `repo_trade`. |
| balance check | `7 * * * *` | Alerts when the keeper account's XLM balance is low. |

Jobs run one at a time through a shared queue, because they share one account and its sequence number.
Each job returns `{ processed, skipped, errors }`; a failing row is logged and does not stop the rest.
Liquidation and margin steps are written to be safe to repeat after a crash (see [../../TROUBLESHOOTING.md](../../TROUBLESHOOTING.md#liquidation-runs-get-stuck-or-stop-half-finished) for operator recovery steps).

## Fees

Every transaction the keeper submits is paid for in XLM by the keeper account. Nothing else funds it, and
an account that cannot pay stops accrual, margin calls and liquidations without any other error.

### What submits, and how often

| job | submits | how often |
|---|---|---|
| `interest-accrual` | one `CreditLine.poke` per open line with an on-chain id | every run: hourly by default, so 24 a day per line |
| `cure-expiry` | one `poke` to arm the breach flag, later `CreditLine.liquidate` and one `PledgeVault.liquidate` per pledged asset | once per line that reaches liquidation level |
| `sync-collateral` | one `sync_collateral` | only for a line whose pledged units differ from the vault's |
| `repo-margin` | `call_margin` to open a call, `call_margin` again to clear a cured one, or `default_close` | once per event on a settled trade |
| `repo-unwind` | one `unwind` | once per trade, at maturity |
| balance check | nothing: it reads Horizon | `KEEPER_BALANCE_CRON` |

The hourly `poke` is the only spend that does not depend on something happening, and with more than a
handful of lines it is nearly all of the spend. Changing `KEEPER_INTEREST_ACCRUAL_CRON` changes it in
proportion. With `KEEPER_DRY_RUN=true` nothing is submitted and nothing is spent.

### What a transaction costs

The fee is not configured anywhere. Each envelope is built with the network base fee (100 stroops) and
then simulated, which adds the Soroban resource fee for that call. The network charges at most the fee
the envelope declares, and usually less.

Charged to the keeper account of the 2026-10-26 testnet deployment (`TESTNET_DEPLOYMENT.md`), one
transaction each, read from Horizon:

| call | fee charged | fee declared |
|---|---|---|
| `CreditLine.poke` | 0.0008186 XLM | 0.0013234 XLM |
| `CreditLine.sync_collateral` | 0.0003959 XLM | 0.0008799 XLM |
| `CreditLine.liquidate` | 0.0045752 XLM | 0.0056114 XLM |
| `PledgeVault.liquidate` (one asset) | 0.0011547 XLM | 0.0016516 XLM |
| `RepoDvp.call_margin` | 0.0008265 XLM | 0.0013223 XLM |
| `RepoDvp.default_close` | 0.0018658 XLM | 0.0023748 XLM |
| `RepoDvp.unwind` | 0.0019075 XLM | 0.0024097 XLM |

These are single samples on testnet with small lines. Resource fees depend on how much state a call reads
and writes and on network settings, so treat them as the right order of magnitude and measure your own
deployment: `fee_charged` on the keeper account's transactions in Horizon.

### Sizing the float

```
XLM per day  =  open lines x pokes per day x fee per poke
```

Liquidations, margin calls and unwinds add to this, but each costs a few thousandths of an XLM and
happens once, so they only matter when lines are few.

Worked example, 200 open lines on the default hourly schedule, at 0.00082 XLM per poke:

```
200 x 24 x 0.00082  =  3.94 XLM per day, about 118 XLM per 30 days
```

At 20 lines that is 0.39 XLM per day; at 2,000 lines, 39 XLM per day.

### Choosing `OPERATOR_MIN_XLM`

`OPERATOR_MIN_XLM` (default 20) is the balance below which the balance check fires `operator_balance_low`.
It is an alert threshold, not a reserve: the keeper keeps submitting below it until the account cannot
pay.

- Set it to at least **7 days of spend plus 1 XLM**. The 1 XLM is the account's minimum balance, which
  cannot be spent on fees. Seven days leaves room for a weekend and a slow refill.
- In the example above that is 7 x 3.94 + 1, about 29 XLM. The default of 20 covers 7 days up to about
  135 lines; beyond that, raise it.
- When the alert fires, refill to about 30 days of spend (118 XLM in the example), and fund a new keeper
  account to that level before the first run.
- The check runs on `KEEPER_BALANCE_CRON` (default `7 * * * *`, hourly at minute 7). A repeat of the
  alert is held back for `ALERT_COOLDOWN_S`. If Horizon cannot be reached the check logs the failure and
  raises no alert, so a quiet channel is not proof of a funded account.
- `OPERATOR_MIN_XLM` is shared with the price publisher's balance check (`services/price-guard`). If
  the two accounts need different thresholds, set the variable per service.

## Deployment Constraints

**Strictly only one keeper instance may run per operator account.**

Do not attempt to scale the keeper service (`--scale keeper=N`) for high availability. Every keeper job signs transactions using the same operator key, and Stellar strictly enforces sequential sequence numbers per account.

### Why only one instance
If multiple keeper instances run concurrently with the same operator account:
- **`txBadSeq` errors**: Concurrent jobs fetch the same sequence number from the RPC network, causing one or both transactions to be rejected by the Stellar network.
- **Race conditions & duplicate bookings**: Multiple instances could attempt to process the same unhealthy loan or mature repo trade simultaneously, resulting in duplicate liquidation records or conflicting contract calls.
- **Wasted fees**: Redundant transactions that race each other burn transaction fees.

### Rolling restarts
When deploying updates to the keeper:
- Always use a **stop-before-start** strategy (stop the old keeper container before starting the new one). Never use an overlapping start-before-stop rolling update.
- Ensure the old instance is given enough time to shut down gracefully (`stop_grace_period: 70s` in Docker Compose allows `KEEPER_SHUTDOWN_GRACE_MS` to finish the in-flight job).

### Advisory locking
To defend against temporary overlaps during rolling restarts or misconfigured deployments, keeper acquires session-level Postgres advisory locks (`pg_try_advisory_lock`) on each tick before running a job. While this prevents simultaneous execution, running multiple instances remains an operational anti-pattern.

## Replica Behaviour and Advisory Locking

All keeper jobs sign with a single operator account and need sequential transaction sequence numbers. To prevent duplicate submissions, race conditions, or `tx_bad_seq` errors across multiple replicas (e.g. `--scale keeper=2` or during rolling restarts):

- Each tick acquires a session-level Postgres advisory lock (`pg_try_advisory_lock`) on a dedicated connection.
- If another keeper instance holds the lock, the tick is logged and skipped.
- When the job finishes, the lock is released. If an instance crashes or disconnects, Postgres automatically releases the advisory lock.
- `KEEPER_LOCK_SCOPE`: controls locking granularity:
  - `job` (default): lock key is `hashtext('keeper:' || name)`, allowing different jobs to run while locking out duplicates of the same job.
  - `global`: lock key is `hashtext('keeper:global')`, ensuring strict single-job execution across the entire cluster.

### Storage TTL Maintenance

Soroban persistent storage entries archive if not extended. `CreditLine::extend_ttl(line)` is an unauthenticated contract entry point that extends instance and persistent entry TTLs (`Line`, `Claimable`, `Liquidation`). Keepers or periodic tasks can call this for dormant lines to ensure they remain accessible without requiring restoration.

## Run

```
pnpm dev                                    # from the repo root, with every other service
pnpm --filter @ballast/service-keeper dev   # this service only (tsx watch)
pnpm --filter @ballast/service-keeper build && pnpm --filter @ballast/service-keeper start
```

### Run-once job CLI

Run a single keeper job immediately and exit (useful for drills, testing, and incident response):

```bash
pnpm --filter @ballast/service-keeper run-once <job-name>
# or via compiled dist:
node dist/cli.js run <job-name>
```

Available jobs: `cure-expiry`, `repo-unwind`, `repo-margin`, `sync-collateral`, `interest-accrual`, `balance`.
The CLI prints the JSON `JobResult` and exits with code 1 if any row errored or the job crashed, 0 otherwise.
It takes the same Postgres advisory lock as the scheduled job (`keeper:<job>`, or `keeper:global` with
`KEEPER_LOCK_SCOPE=global`), so if the running keeper is in the middle of that job it refuses with exit
code 1 instead of racing it. Other jobs on the live keeper can still run at the same moment and share the
keeper account's sequence number, so prefer stopping the scheduler (or running during a quiet window)
for anything but a read-mostly job. There is no `--dry-run`: every job signs and submits transactions.

The repo-root `.env` is loaded automatically. `scripts/dev-setup.sh` writes one and sets the cure-expiry,
repo-unwind and repo-margin schedules to every minute for local work.

## Environment

- `DATABASE_URL`: Postgres.
- `STELLAR_NETWORK`, `STELLAR_RPC_URL`, `STELLAR_HORIZON_URL`, `STELLAR_NETWORK_PASSPHRASE`: network.
- `STELLAR_SIMULATION_SOURCE`: funded account used for read-only contract simulations (`ltv`, `margin_view`).
- `CREDIT_LINE_CONTRACT_ID`, `PLEDGE_VAULT_CONTRACT_ID`, `REPO_DVP_CONTRACT_ID`: required; startup fails without them.
- `KEEPER_SIGNER_MODE`: `local` (default), `vault` or `kms-envelope`. `local` reads `KEEPER_SECRET_KEY` and
  is refused when `NODE_ENV=production`. Vault and KMS variables (`VAULT_*`, `KEEPER_VAULT_KEY_NAME`,
  `AWS_REGION`, `KEEPER_KMS_KEY_ID`, `KEEPER_WRAPPED_SECRET`) are listed in `.env.example`.
- `KEEPER_SYNC_COLLATERAL_CRON`, `KEEPER_CURE_EXPIRY_CRON`, `KEEPER_REPO_UNWIND_CRON`,
  `KEEPER_REPO_MARGIN_CRON`, `KEEPER_INTEREST_ACCRUAL_CRON`, `KEEPER_BALANCE_CRON`: cron overrides.
- `KEEPER_READ_CONCURRENCY` (default `5`): how many rows `sync-collateral` and `repo-margin` read from the
  RPC at once. Their read-only calls are independent per row, so a few hundred lines no longer cost a few
  hundred round trips back to back. Submissions stay strictly serial, and a failed read only errors its own
  row. `sync-collateral` reads a drifted line again just before submitting, so a pledge or release during
  the read phase is not overwritten. Anything but a positive integer stops the keeper at startup.
- `ALERT_WEBHOOK_URL`, `ALERT_COOLDOWN_S`, `OPERATOR_MIN_XLM`: low-balance alert delivery and threshold.
  See [Fees](#fees) for how to choose `OPERATOR_MIN_XLM`.
- `KEEPER_JOB_TIMEOUT_MS` (default `600000`, 10 minutes): a job still running after this long is abandoned, an error is logged and a `keeper_job_timeout` alert fires, so a stalled RPC or Vault connection cannot hold up every later job (liquidation included). The abandoned promise is ignored if it settles later. A non-numeric or non-positive value falls back to the default. A tick whose previous run of the same job is still queued or running is skipped and logged (`skipped, previous run still in progress`) rather than queued again.
- `KEEPER_DRY_RUN` (default off): set to `true` to see what the jobs would do without doing it, e.g. when
  checking new thresholds or cure windows, or against a copy of production data. Every job still reads the
  chain and builds and simulates its transactions. Where it would sign and submit, it logs
  `{ job, line, call, dryRun: true }` instead and counts the row as `skipped`. Nothing is signed or sent,
  and nothing that depends on a submitted transaction is booked (no `leg2Tx`, liquidation row or margin call).
  A liquidation stops at `credit_line.liquidate`, because the vault leg is only valid after it lands.
  Reconciling a trade the chain already shows as `Unwound` or `Defaulted` still writes, since that reflects the
  chain, not a submission. Signer config is still needed: the keeper's address is the source of every envelope.
  A warning is logged at startup.
- `KEEPER_SHUTDOWN_GRACE_MS` (default `60000`): milliseconds to wait for the in-flight job to finish after SIGTERM/SIGINT before closing the DB and exiting. The `stop_grace_period` in `deploy/docker-compose.prod.yml` is set to 70 s to comfortably exceed this default.

## Source map

- `src/index.ts`: wiring, cron registration, the serial job queue, balance check, graceful shutdown.
- `src/cli.ts`: run-once CLI runner for operator drills and incident response.
- `src/jobs/syncCollateral.ts`, `cureExpiry.ts`, `interestAccrual.ts`, `repoMargin.ts`, `repoUnwind.ts`: one file per job.
- `src/jobs/submit.ts`: shared transaction signing and submission helper for keeper jobs.
- `src/jobs/types.ts`: the shared `JobResult` shape.

## Troubleshooting Job Errors

When keeper jobs or operator transactions fail, errors originate either in the specific job logic or in `submitSignedTx` (`packages/operator-signing/src/submit.ts`).

| Error Message | Meaning | Retries Next Run? | Safe to Ignore? | Action |
|---|---|---|---|---|
| `no stellar account on file for lender <id>` | The lender record exists in Postgres but has no entry in `party_account` with a Stellar public key. Collateral seizure cannot proceed without a destination address. | Yes | **No** | Register the lender's Stellar account in `party_account` or complete lender onboarding/KYB. |
| `submitSignedTx: send failed: ...` | Stellar RPC rejected transaction submission at the boundary (e.g. `tx_bad_seq`, `tx_insufficient_balance`, or network error). | Yes | **Yes**, if transient (network blip or sequence conflict); **No** if insufficient XLM balance. | Check operator XLM balance (`checkOperatorBalance`); fund account if needed. Verify RPC connectivity. |
| `submitSignedTx: transaction <hash> failed on-chain` | The transaction was included in a ledger but Soroban execution failed/trapped (e.g. contract condition violated, such as credit line already closed or health restored). | Yes | **Yes**, typically indicates state moved before submission. | Inspect transaction hash on Stellar Expert / Horizon for exact error code; check if the position cured or was resolved by a borrower. |
| `submitSignedTx: transaction <hash> did not finalize after 30 attempts` | The transaction was submitted to the network, but polling `getTransaction` timed out (~30s) without confirming SUCCESS or FAILED. | Yes | **Ambiguous** — do NOT immediately resubmit manually. | Query Horizon/RPC for `<hash>` to determine whether it eventually landed. The next scheduled keeper run will safely re-evaluate on-chain state before resubmitting. |
| `no seized units recoverable for line <id>` | `PledgeVault.liquidate` returned 0 seized units (e.g. units were already seized in a prior run or collateral balance was 0). | No (once line status is updated) | **Yes**, if a prior run already moved collateral. | Verify the credit line's on-chain vault position. |
| *Vault / credit-line disagreement* (silent skip in `cureExpiry.ts:118`) | In `cure-expiry`, if the units held by `PledgeVault` differ from `CreditLine`'s recorded `pledgedUnits`, the row is skipped silently without throwing an error. | Yes | **Yes** | No manual action required. `sync-collateral` runs every minute and automatically repairs discrepancies between `PledgeVault` and `CreditLine`. |

## Graceful shutdown

On `SIGTERM` or `SIGINT` the keeper:

1. Sets a flag so no new job is enqueued on the next cron tick.
2. Calls `.stop()` on every `ScheduledTask`, preventing further ticks.
3. Awaits the current `queue` promise (i.e. the in-flight job) for up to `KEEPER_SHUTDOWN_GRACE_MS` (default 60 s). If the job finishes within the grace period it logs success; if it times out it logs a warning and continues.
4. Calls `db.end()` to drain and close the Postgres pool.
5. Logs `"keeper: shutdown complete"` and exits with code 0.

A **second** `SIGTERM`/`SIGINT` before shutdown completes causes an immediate `process.exit(1)` (Docker or the OS is insisting — we get out of the way).

The compose file sets `stop_grace_period: 70s` on the `keeper` service so Docker waits long enough before sending `SIGKILL`.

## Tests

`pnpm --filter @ballast/service-keeper test` (vitest). Each job has a `*.test.ts` that runs it against
`vi.fn` stubs for the database query chain, contract clients and signer (`submitSignedTx` is mocked). They cover: skipping lines and trades
with no on-chain id; the arm-then-liquidate ordering and cure-window timing in `cure-expiry`; resuming
a half-finished liquidation; refusing to liquidate while the vault and credit line disagree; opening,
clearing and defaulting repo margin calls; error handling per row. Nothing touches a network.

## Does not

- Compute LTV or margin state itself: it asks the contracts, and it relies on `services/margin-monitor`
  to have recorded the unhealthy state before `cure-expiry` acts.
- Liquidate a line that has not reached the liquidation threshold, or one whose price status is not `Ok`.
- Retry a failed row within a run; the next scheduled run picks it up.
- Use mock data: test doubles live only in `*.test.ts` (`scripts/check-no-mocks.sh` is a CI tripwire for known regressions).
