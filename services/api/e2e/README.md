# End-to-end drills

Five scripts that play both customers (a lender and a borrower) against a **running stack**: real
SEP-10 login, every transaction built by `services/api`, signed here with the customer's own key, and
sent back through `POST /v1/tx/submit`. They prove the layer above the contracts: `services/api`, the
keeper's jobs, `services/price-guard`, `services/margin-monitor` and Postgres, on a live network.

They are not unit tests, and CI does not run them. They need a funded deployment, change real state on
it, and can only be run through the wrappers in [`scripts/`](../../../scripts). For the contracts on
their own, see `scripts/e2e-smoke.sh` and [`scripts/README.md`](../../../scripts/README.md).

## The five drills

| Drill | Wrapper | What it proves |
|---|---|---|
| `collateral-rail.ts` | `scripts/e2e-services.sh` | Open a line, fund it, pledge twice, wait for the keeper to sync the collateral and for an `Ok` price, draw, repay, release one pledge, then the lender takes back the interest and the undrawn funding. Checks the books (positions, daily report) at each step. |
| `exit-repo.ts` | `scripts/e2e-services.sh` | The exit desk: quote 10 RWA1, execute it, and receive TUSD in one transaction. Then a repo: the lender proposes, the borrower accepts, and the keeper unwinds it at maturity with nobody else signing. |
| `release-draw.ts` | `scripts/e2e-services.sh` | The release-then-draw race. After releasing 40 of 100 RWA1, a draw that only the full collateral could support is refused, and a smaller one is allowed. The credit line sees the release at once, not when the keeper's sync next runs. |
| `liquidation.ts` | `scripts/e2e-liquidation.sh` | A line goes all the way to liquidation with only the services acting: `margin-monitor` records the move, the keeper arms the breach, waits out the cure window and liquidates, then the lender closes the line and withdraws what was never drawn. |
| `repo-margin.ts` | `scripts/e2e-repo-margin.sh` | A repo is margin-called by the keeper, the borrower cures it by adding collateral through the API, a second call is left uncured, and the keeper defaults the trade, giving the lender only the units that cover the debt. |

`e2e-services.sh` runs the first three, in that order, and stops at the first failure.

Real prices do not fall on demand, so the liquidation and repo-margin drills do not move the price.
They **tighten the margin thresholds** under the position's real LTV instead. Those thresholds are
shared by every line (or repo) on the asset, so anyone else using the deployment sees them while the
drill runs. See [Restoring thresholds](#restoring-thresholds-after-an-aborted-run).

## Two more drills

| Drill | Wrapper | What it proves |
|---|---|---|
| `compliance.ts` | `scripts/e2e-compliance.sh` | A borrower on KYB hold cannot pledge, but can still repay and release, and a held lender can withdraw. Needs the API started with `COMPLIANCE_ENFORCED=true`. |
| `webhooks.ts` | `scripts/e2e-webhooks.sh` | A signed delivery arrives, and a receiver answering 500 gets a retry. Needs `WEBHOOK_RECEIVER_URL`, a public tunnel to local port `WEBHOOK_RECEIVER_PORT` (default 4599): the API does not deliver to loopback. Run `e2e-services.sh` first, and set `API_WEBHOOK_INTERVAL_MS=1000` for quick retries. |

## Which drill after which change

| You changed | Run |
|---|---|
| `services/api` routes for credit lines, pledges, draws, repayments, withdrawals; `services/price-guard`; the keeper's collateral sync | `e2e-services.sh` (all three) |
| The exit desk routes or `ExitDesk` | `e2e-services.sh` (`exit-repo`) |
| `PledgeVault` or `CreditLine` reporting of collateral to the credit line, or the draw checks | `e2e-services.sh` (`release-draw`) |
| The keeper's cure-expiry or liquidation jobs, `services/margin-monitor`, liquidation in `CreditLine` or `PledgeVault` | `e2e-liquidation.sh` |
| `RepoDvp`, or the keeper's repo-unwind or repo-margin jobs | `e2e-repo-margin.sh`, and `e2e-services.sh` for the unwind |

## What you need

- A deployment on the network you run against: `scripts/deploy.sh <network>`, which also runs
  `scripts/configure-desks.sh`. It writes `.env.<network>-deploy`. The `stellar` CLI must hold the
  deployment's `admin`, `lender` and `borrower` identities (the wrappers read the customers' secrets
  with `stellar keys secret`).
- `scripts/dev-setup.sh <network>`, which writes the repo-root `.env`, applies migrations and seeds the
  lender, the borrower and the test asset.
- `pnpm dev`, which starts every service. The drills depend on `services/api`, `services/keeper` and
  `services/price-guard`, and the liquidation drill also on `services/margin-monitor`, whose recorded
  margin events it asserts. Wait until the guard has published a price (the drills wait for an `Ok` price
  themselves, but only for five minutes).
- `jq` for `e2e-repo-margin.sh`, and the `stellar` CLI on the path for the liquidation and repo-margin
  drills, which call the contracts directly to tighten thresholds.
- No edits or rebuilds while a drill runs: `pnpm dev` restarts services when source or a workspace
  package's `dist` changes (see [`TROUBLESHOOTING.md`](../../../TROUBLESHOOTING.md)).

### Environment

The wrappers load `.env.<network>-deploy` and then `.env`, and hand the customers' keys to the drill
process only, never to a service. Running a drill with `tsx` directly fails with
`e2e: <NAME> is not set (run via the scripts/e2e-*.sh wrappers)`.

| Variable | From | Used by |
|---|---|---|
| `STELLAR_NETWORK_PASSPHRASE` | `.env` (`dev-setup.sh`) | all |
| `RWA_SAC` | `.env.<network>-deploy` | all |
| `LENDER_SECRET`, `BORROWER_SECRET` | the wrapper, from `stellar keys secret lender` / `borrower` | all |
| `API_URL` | the wrapper: `http://localhost:${API_PORT:-3000}` (defaults to `http://localhost:3000` in `lib.ts`) | all |
| `E2E_TIMEOUT_MS` | optional per-request timeout in ms (defaults to `30000`) | all |
| `NETWORK`, `ADMIN`, `PRICE_GUARD_CID`, `USDC_SAC` | `.env.<network>-deploy` | `liquidation` |
| `CREDIT_LINE_CID` | `.env.<network>-deploy` | `liquidation` |
| `NETWORK`, `ADMIN`, `PRICE_GUARD_CID`, `REPO_DVP_CID` | `.env.<network>-deploy` | `repo-margin` |
| `KEEPER_REPO_MARGIN_CRON` | `.env`, must be every minute | `repo-margin` |

### Keeper schedules

The keeper's defaults are slower than a drill wants. `dev-setup.sh` sets `KEEPER_CURE_EXPIRY_CRON`,
`KEEPER_REPO_UNWIND_CRON` and `KEEPER_REPO_MARGIN_CRON` to every minute in the `.env` it writes. With
the defaults (`*/5 * * * *`) each of those steps can take up to five minutes longer, and some waits
may run out. Collateral sync (`KEEPER_SYNC_COLLATERAL_CRON`) and the price guard
(`PRICE_GUARD_CRON`) run every minute by default; `margin-monitor` polls every 15 seconds. If you
wrote `.env` by hand, check these first. `e2e-repo-margin.sh` warns when its cron is not every minute.

## How long they take

I could not run these against a funded testnet stack when writing this, and no measured times are
recorded in the repository, so there are no wall-clock figures here. What the code fixes is below. If you
time a run, add it to this table.

| Drill | Fixed waits | Gives up after |
|---|---|---|
| `collateral-rail` | A keeper collateral sync after the pledges, and another after the release (every minute by default); a guard cycle for an `Ok` price. Nine transactions. | 5 minutes at each wait |
| `exit-repo` | The repo matures 2.5 minutes after it is proposed, then the keeper's next repo-unwind tick. | 5 minutes for the price; 8 minutes for the unwind |
| `release-draw` | None on the keeper (the credit line is told in the same transaction). Seven transactions and one refused draw. | 5 minutes for the price |
| `liquidation` | A 60 second cure window, plus the keeper's cure-expiry ticks to arm the breach and then liquidate. | 5 minutes for synced collateral and the margin state; 10 minutes for the liquidation |
| `repo-margin` | A 90 second cure window; two margin calls (one cured, one not), each found on the keeper's next repo-margin tick, then the default. | 6 minutes for each margin call; 10 minutes for the default |

The drills poll every five seconds. A timeout reads
`e2e: timed out waiting for <what>; last saw <state>`, which is the most useful line to start from.

## What each drill changes

None of these is a read-only check. Each opens new lines or trades on the deployment, and none of
them is rolled back except where stated.

| Drill | On-chain and in the database | Restored? |
|---|---|---|
| `collateral-rail` | Opens a 1,000 TUSD line, funds 50, pledges 150 RWA1 and releases 50, draws and repays 20, then withdraws interest and the undrawn funding. | No. The line stays open with 100 RWA1 pledged and a few stroops of interest dust owed. |
| `exit-repo` | Sells 10 RWA1 to the exit desk for TUSD. Opens a repo of 100 RWA1 against 50 TUSD at 5%, which the keeper unwinds. | The repo is unwound by the keeper. The 10 RWA1 sold stay with the desk, and the desk's TUSD float goes down by what it paid. |
| `release-draw` | Opens a line, funds 100 TUSD, pledges 100 RWA1 and releases 40, draws 20 and then 10 TUSD. | No. The line stays open with 60 RWA1 pledged, 30 TUSD drawn and 70 TUSD still undrawn. |
| `liquidation` | Opens a line, funds 80 TUSD, pledges 100 RWA1, draws 60 TUSD, tightens `CreditLine`'s thresholds for the asset, and takes the line through liquidation and close. The lender receives the 100 RWA1, and the borrower the surplus. | The thresholds only: back to 70% / 80% / 90% when the wrapper exits, pass or fail. The line and the collateral are not returned. |
| `repo-margin` | Sets `RepoDvp`'s cure window to 90 seconds, opens a repo of 100 RWA1 for 50 TUSD, tightens the repo thresholds twice, tops up the collateral once, and lets the trade default. | The cure window is restored at once. The thresholds are *queued* for restore behind a 48 hour timelock. See below. |

A deployment starts with 10,000 RWA1 for the borrower and 100,000 TUSD for the lender (`deploy.sh`),
5,000 TUSD in the exit desk's float, and a 100 TUSD top-up for the borrower if it holds under 10
(`configure-desks.sh`). One pass through all five drills moves a few hundred RWA1 away from the
borrower, so a deployment runs many passes.

`repo-margin` can be started again only after the 48 hour timelock has passed: the next run executes
the queued restore first, and refuses to start, printing the time it becomes executable, if it is not yet
due. Plan for one `repo-margin` run per deployment every two days.

## Restoring thresholds after an aborted run

The wrappers restore on exit through a `trap`, which covers a failed assertion, a timeout, Ctrl-C and
`kill`. It does not cover `kill -9`, a machine that goes down, or a restore call that fails six times
in a row. Check the thresholds if a run died that way, because a tightened threshold makes every
healthy line on the asset look at risk.

The commands below run from the repo root. Load the deployment first (use your network's name for
`testnet`):

```bash
set -a; source .env.testnet-deploy; set +a
```

**`CreditLine` (liquidation drill).** Loosening is immediate:

```bash
stellar contract invoke --id "$CREDIT_LINE_CID" --source admin --network "$NETWORK" -- configure_asset \
  --admin "$ADMIN" --asset "$RWA_SAC" --price_guard "$PRICE_GUARD_CID" --usdc "$USDC_SAC" \
  --haircut_bps 500 --thresholds '{"warning_bps":7000,"margin_call_bps":8000,"liquidation_bps":9000}'
```

**`RepoDvp` (repo-margin drill).** Tightening takes effect at once, but putting the originals back is a
loosening change, so `RepoDvp` only takes it through `queue_asset_config` and a 48 hour timelock.

- If the wrapper finished, it wrote the queued id to `.e2e-repo-margin-restore.<network>` in the repo
  root. After 48 hours, run the drill again (it executes the restore first), or do it yourself:

  ```bash
  stellar contract invoke --id "$REPO_DVP_CID" --source admin --network "$NETWORK" -- \
    execute_asset_config --id "$(cat .e2e-repo-margin-restore.testnet)"
  ```

- If it died before it queued the restore, there is no file. Put the cure window back, then queue the
  restore yourself, and execute it 48 hours later:

  ```bash
  stellar contract invoke --id "$REPO_DVP_CID" --source admin --network "$NETWORK" -- \
    set_cure_grace --admin "$ADMIN" --seconds 86400
  stellar contract invoke --id "$REPO_DVP_CID" --source admin --network "$NETWORK" -- queue_asset_config \
    --admin "$ADMIN" --asset "$RWA_SAC" --price_guard "$PRICE_GUARD_CID" --haircut_bps 500 \
    --thresholds '{"warning_bps":7000,"margin_call_bps":8000,"liquidation_bps":9000}' \
    --max_cash_per_trade 1000000000000 --max_term_seconds 2592000
  ```

  `queue_asset_config` prints the id to pass to `execute_asset_config`.

`.e2e-repo-margin-restore.*` is git-ignored. The values above are the ones the wrappers use. If you
changed the asset's haircut or `RepoDvp` caps, read the current ones first with
`asset_config --asset "$RWA_SAC"` on `RepoDvp`.

## Troubleshooting

- **`timed out waiting for an Ok price`.** The guard is `Degraded` or `Halted`, or `services/price-guard`
  is not running. See "The guard says `Degraded`" in [`TROUBLESHOOTING.md`](../../../TROUBLESHOOTING.md).
  The exit desk and the repo desk refuse to quote or settle on anything but `Ok`.
- **A wait that never finishes: collateral sync, margin call, liquidation, unwind.** Check the keeper is
  running and its cron for that job (see [Keeper schedules](#keeper-schedules)). At the default five
  minutes a drill can run out of time. A line stuck in `Liquidating` after the keeper died is covered in
  [`TROUBLESHOOTING.md`](../../../TROUBLESHOOTING.md), under "Liquidation runs get stuck or stop
  half-finished".
- **`fetch failed`, or `Account not found` for an account you know exists.** The testnet RPC is flaky.
  The liquidation and repo-margin wrappers retry their own `stellar` calls six times; for anything
  else, run the drill again. See [`TROUBLESHOOTING.md`](../../../TROUBLESHOOTING.md).
- **`repo-margin` refuses to start.** The previous run's threshold restore is still in its 48 hour
  timelock. The message gives the time it becomes executable.
- **`UnreachableCodeReached` after a retry.** The earlier attempt probably landed. Check the contract's
  state before assuming the step failed.
- **The drill stops partway after you edit code.** `pnpm dev` restarted a service. Stop the stack,
  make the change, start it again.
- **An assertion fails on a line or a balance.** Read the assertion text first: each one says what it
  expected and what it got.
