# End-to-end scripts

Proves the wiring for real, against a live Stellar network (local or testnet), rather than
unit-test mocks.

## Script index

Every file in this directory, what it needs and what it changes. Read the **Money** column before
running anything: only `deploy-mainnet-prices.sh` touches mainnet with real XLM, and it will not do
so without `CONFIRM_MAINNET=deploy-prices`. Everything else works on `local` or `testnet`, where the
CLI's `--fund` flag uses friendbot test funds, or only reads from mainnet. Reading prices
(`dev-setup.sh`, `e2e-smoke.sh`, the services, `shadow-run.sh`) means querying RedStone's feeds on
mainnet through a mainnet RPC: read-only, no key, no funds.

"Default network" is what the script uses when you pass no argument. They are **not** all the same:
the deploy half (`deploy.sh`, `configure-desks.sh`, `e2e-smoke.sh`) defaults to `local`, the half
that runs against a deployment and the services (`dev-setup.sh`, `configure-nav-key.sh`,
`redeploy-price-guard.sh`, `e2e-services.sh`, `e2e-liquidation.sh`, `e2e-repo-margin.sh`) defaults to
`testnet`. After `deploy.sh local`, pass `local` to the second group too.

### What each file is for

| File | What it does | Run as | Default network | Money |
|---|---|---|---|---|
| `deploy.sh` | Builds and deploys the six contracts, creates the role identities and a test RWA and USDC, wires everything, then runs `configure-nav-key.sh` and `configure-desks.sh` | `scripts/deploy.sh [network]` | `local` | Test funds only |
| `configure-desks.sh` | Configures `ExitDesk` and `RepoDvp` (asset, USDC, float) and sets up the trustlines and test cash the exit, repo and liquidation flows need. A change that loosens an existing config is queued behind the 48h timelock instead | `scripts/configure-desks.sh [network]` | `local` | Test funds only |
| `configure-nav-key.sh` | Registers the price publisher's Ed25519 key as the NAV attestor for the test asset and turns signature checking on in `PriceGuard` | `scripts/configure-nav-key.sh [network]` | `testnet` | Test funds only |
| `redeploy-price-guard.sh` | Deploys a new `PriceGuard` and points everything that reads prices at it (`PledgeVault`, `CreditLine`, `ExitDesk`, `RepoDvp`, `.env`) | `scripts/redeploy-price-guard.sh [network]` | `testnet` | Test funds only |
| `dev-setup.sh` | Turns a deployment into a runnable stack: starts Postgres in a container, writes `.env` and `apps/console/.env`, migrates and seeds | `scripts/dev-setup.sh [network]` (only `testnet` or `local`) | `testnet` | Test funds only |
| `e2e-smoke.sh` | Contract-level happy path with real signed transactions: open, fund, pledge, price, draw, repay, release, plus a check that a stranger cannot release | `scripts/e2e-smoke.sh [network]` | `local` | Test funds only |
| `e2e-services.sh` | The same flows through the running services (API, price-guard, keeper), plus exit desk and repo | `scripts/e2e-services.sh [network]` | `testnet` | Test funds only |
| `e2e-liquidation.sh` | Liquidation drill: tightens the margin thresholds under the line's real LTV so the services liquidate it, then puts them back on exit | `scripts/e2e-liquidation.sh [network]` | `testnet` | Test funds only |
| `e2e-repo-margin.sh` | Repo margin drill: margin call, cure, second call, default. Queues the restore of the thresholds behind the 48h timelock | `scripts/e2e-repo-margin.sh [network]` | `testnet` | Test funds only |
| `deploy-mainnet-prices.sh` | Deploys only `registry` and `price-guard` to Stellar **mainnet** and registers the assets in `shadow-assets.json` | `CONFIRM_MAINNET=deploy-prices scripts/deploy-mainnet-prices.sh`, or `--dry-run`, or `--help` | `mainnet` (fixed, no argument) | **Spends real XLM** |
| `shadow-run.sh` | Watches the real mainnet assets with the real price sources and publishes nothing; records readings in Postgres | `DATABASE_URL=... scripts/shadow-run.sh` | `mainnet` (fixed, read-only) | None, no keys |
| `attack-replay.mjs` | Fakes a price on testnet and asks Ballast and two Blend pools for the same loan. `verify` checks the recorded run against the ledger; `run` does it again and rewrites `proofs/attack-replay.json` | `node scripts/attack-replay.mjs [verify\|run]` | `testnet` (fixed) | Test funds only |
| `fetch-ustry-trades.mjs` | Downloads the real USTRY/USDC trades of 23 January to 22 February 2026 that `real_trades.rs` replays | `node scripts/fetch-ustry-trades.mjs [FILE]` | `mainnet` (read only) | None |
| `sign-nav.mjs` | Signs one `PriceGuard` NAV reading with the publisher's secret key and prints the signature as hex. Used by `e2e-smoke.sh` | `node scripts/sign-nav.mjs <secret> <contract> <asset code> <ts> <scaled value>` | none (offline) | None |
| `real-sources.env` | Not run: sourced by `dev-setup.sh` and `e2e-smoke.sh`. Prices the test asset `RWA1` as Etherfuse's real USTRY bond: NAV from Etherfuse's public price API, oracle from RedStone's USTRY feed on **mainnet** (RedStone has no RWA feeds on testnet) | `source scripts/real-sources.env` | none | None, read-only |
| `shadow-assets.json` | Not run: the list of real mainnet assets (`CETES`, `USTRY`, `TESOURO`: code, issuer, currency, RedStone feed). Read by `shadow-run.sh`, `deploy-mainnet-prices.sh` and the price-guard's `shadow:seed` | none | none | None |
| `check-contract-wasm-size.sh` | Builds the six contracts and fails if any WASM is over the size budget. Run by CI | `scripts/check-contract-wasm-size.sh` | none | None |
| `check-docker-context.sh` | Builds a throwaway image to prove `.dockerignore` keeps `.env` files out of the build context. Run by CI | `scripts/check-docker-context.sh` | none | None |
| `check-deploy-guard.sh` | Checks that `deploy.sh` refuses to replace an existing deployment without `--force` | `scripts/check-deploy-guard.sh` | none | None |
| `check-no-mocks.sh` | Fails if mock data or a mock mode is back in code that ships. Run by CI | `scripts/check-no-mocks.sh` | none | None |
| `README.md` | This file | | | |

### What each one reads, writes and needs

"Identities" are `stellar keys` identities in the CLI's own store, which is shared by every network:
the name alone picks the key, not the name plus the network.

| File | Reads | Writes | Identities | Environment | Safe to re-run |
|---|---|---|---|---|---|
| `deploy.sh` | `contracts/` | `.env.<network>-deploy`; new contracts on the network; the CLI identities | creates and **overwrites** `admin`, `pauser`, `keeper`, `price_publisher`, `risk`, `borrower`, `lender`, `rwa_issuer`, `usdc_issuer` | `PRICE_MAX_STALENESS_S` (default `46800`) | No: deploys everything again and replaces those nine identities, on every network |
| `configure-desks.sh` | `.env.<network>-deploy` (must exist) | on-chain config only | `admin`, `lender`, `usdc_issuer`; needs `jq` | none | Yes, it is meant to be |
| `configure-nav-key.sh` | `.env.<network>-deploy` (must exist) | on-chain config only | `admin`; needs `python3` | `RWA_ASSET_CODE` (default `RWA1`) | Yes |
| `redeploy-price-guard.sh` | `.env.<network>-deploy` (must exist) | rewrites `PRICE_GUARD_CID` in `.env.<network>-deploy` and `PRICE_GUARD_CONTRACT_ID` in `.env`; a new `PriceGuard` on the network | `admin` | `PRICE_MAX_STALENESS_S` (default `46800`) | Yes, but each run deploys another `PriceGuard` and leaves the old one behind. Restart the services afterwards |
| `dev-setup.sh` | `.env.<network>-deploy` (must exist), `.env`, `real-sources.env` | `.env`, `apps/console/.env`, a Postgres container `ballast-pg`, the database | needs `keeper` and `price_publisher` (made by `deploy.sh`); creates `payout_hop` (funded) and `ballast_sep10` if missing; needs `docker` or `podman`, `openssl`, `pnpm` | `BALLAST_PG_PORT` and `PG_DB`, below | Yes: secrets and ports already in `.env` are kept, the seed is idempotent, the container is reused |
| `attack-replay.mjs` | `proofs/attack-replay.json`; with `--upload`, `contracts/target` | `run` writes `proofs/attack-replay.json` (or `--out FILE`) and deploys new contracts, Blend included | none: keys are made in memory and thrown away | `REPLAY_RPC_URL` (default: SDF's testnet RPC), `MAINNET_RPC_URL` (read only, for `verify`) | Yes, it touches no existing deployment |
| `fetch-ustry-trades.mjs` | Nothing | The fixture in `contracts/integration-tests/fixtures/`, or `FILE` | none | none | Yes |
| `e2e-smoke.sh` | `.env.<network>-deploy` (must exist), `real-sources.env`; the Etherfuse API and the RedStone mainnet feed | on-chain state | `admin`, `lender`, `borrower`, `keeper`, `price_publisher`; creates and overwrites `attacker` | none | Yes: each run opens a new credit line |
| `e2e-services.sh` | `.env.<network>-deploy`, `.env`; needs `pnpm dev` running | on-chain state, the database | `lender`, `borrower` (only their keys are handed to the test processes) | `API_PORT` (from `.env`, default `3000`) | Yes |
| `e2e-liquidation.sh` | `.env.<network>-deploy`, `.env`; needs `pnpm dev` running | on-chain state, the database | `admin`, `lender`, `borrower` | `API_PORT` | Yes. The thresholds are shared by every line on the asset, so other open lines see the tightened ones while it runs |
| `e2e-repo-margin.sh` | `.env.<network>-deploy`, `.env`; needs `pnpm dev` running | on-chain state, the database, `.e2e-repo-margin-restore.<network>` (git-ignored) | `admin`, `lender`, `borrower` | `API_PORT`; `KEEPER_REPO_MARGIN_CRON` (it warns if it is not every minute; `dev-setup.sh` sets it) | Only 48h after the last run: the threshold restore it queues must have come out of its timelock first, and the script refuses to start before that |
| `deploy-mainnet-prices.sh` | `shadow-assets.json`; the `registry` and `price-guard` WASM, which it does **not** build: run `stellar contract build` in `contracts/` first | `.env.mainnet-deploy` (no secrets), `.env.mainnet-deploy.partial` while it runs; real contracts on mainnet | `mainnet_admin`, `mainnet_pauser`, `mainnet_keeper`, `mainnet_price_publisher`, `mainnet_risk`: must already exist and hold real XLM, the script never creates keys on mainnet (with `--dry-run` a missing one is shown as `G<name>`); needs `python3` | `CONFIRM_MAINNET=deploy-prices` (required for a live run), `RESUME_PARTIAL=1`, `ASSETS_FILE`, `PRICE_BAND_BPS` (`50`), `DAILY_MOVE_BAND_BPS` (`100`), `WINDOW_SECONDS` (`86400`), `WINDOW_MOVE_BAND_BPS` (`100`), `MAX_STALENESS_S` (`46800`), `HAIRCUT_BASE_BPS` (`500`) | No: it refuses to run while `.env.mainnet-deploy` exists. After an interrupted run it refuses until you resume with `RESUME_PARTIAL=1` or delete `.env.mainnet-deploy.partial`. `--dry-run` is always safe |
| `shadow-run.sh` | `shadow-assets.json`, the Etherfuse API, RedStone's mainnet feeds | the database named by `DATABASE_URL` (migrations, seed, one row per reading); runs the price-guard in the foreground | none; no key is used | `DATABASE_URL` (required), `STELLAR_RPC_URL` (`https://mainnet.sorobanrpc.com`), `STELLAR_HORIZON_URL` (`https://horizon.stellar.org`), `STELLAR_SIMULATION_SOURCE` (any valid `G` address), `NODE_OPTIONS` | Yes |
| `sign-nav.mjs` | nothing but its arguments | nothing; prints to stdout | none: the secret key is an argument, so it ends up in your shell history and the process list | none | Yes |
| `real-sources.env` | | | | defines `REDSTONE_RPC_URL`, `REDSTONE_NETWORK_PASSPHRASE`, `REDSTONE_FEED_CONTRACT_IDS`, `ISSUER_NAV_SYMBOLS` | n/a |
| `shadow-assets.json` | | | | | n/a |
| `check-contract-wasm-size.sh` | `contracts/` | `contracts/target/` (the build), and `$GITHUB_STEP_SUMMARY` in CI | none | `WASM_SIZE_BUDGET_BYTES` (a positive integer, default `102400`); needs the `stellar` CLI and the `wasm32v1-none` Rust target | Yes |
| `check-docker-context.sh` | the repo as a Docker build context | a throwaway image `ballast-test-ctx` and `Dockerfile.test-ctx`, both removed afterwards | none; calls `docker` directly | none | Yes, **but not in a working copy that holds real secrets**: it touches `.env`, `.env.testnet-deploy`, `deploy/.env.prod` and `apps/console/.env` and then runs `rm -f` on all four when it finishes, so any that already held real values are deleted. Run it in a fresh clone, as CI does |
| `check-deploy-guard.sh` | a copy of `deploy.sh` in a temp directory, with a stand-in `stellar` | temp files only, removed afterwards | none | none | Yes |
| `check-no-mocks.sh` | `apps/*/src`, `services/*/src`, `packages/*/src`, `scripts`, `deploy`, `.env.example`, `docker-compose.yml` | nothing | none | none | Yes |

### The two environment variables of `dev-setup.sh`

- **`BALLAST_PG_PORT`** (default `5432`): the host port the Postgres container `ballast-pg` is published
  on. It matters when the container is created, and the script writes it into `DATABASE_URL` in `.env`
  every time. If `ballast-pg` already exists on another port, the new value is written but the
  container is not changed. Removing the container (`docker rm -f ballast-pg`, or `podman`) and running
  the script again fixes that, but the container has no volume, so **that deletes every database in
  it**.
- **`PG_DB`** (default `ballast`): the database inside that container. A fresh testnet deployment has new
  contract ids, so give it a new database rather than reusing one that holds the old ids:
  `PG_DB=ballast_2 scripts/dev-setup.sh testnet`. The old database is left as it was, and the new
  one is created if it is missing.

### CLI identities, in one place

| Identity | Made by | Used by |
|---|---|---|
| `admin` | `deploy.sh` | `configure-desks.sh`, `configure-nav-key.sh`, `redeploy-price-guard.sh`, `e2e-smoke.sh`, `e2e-liquidation.sh`, `e2e-repo-margin.sh` |
| `pauser`, `risk` | `deploy.sh` | their addresses are written to `.env.<network>-deploy` and given their roles; no other script signs with them |
| `keeper` | `deploy.sh` | `e2e-smoke.sh`; `dev-setup.sh` copies its secret into `.env` for the keeper service |
| `price_publisher` | `deploy.sh` | `e2e-smoke.sh` (signs with `sign-nav.mjs`); `dev-setup.sh` copies its secret into `.env` for the price-guard service |
| `lender`, `borrower` | `deploy.sh` | `configure-desks.sh` (lender), `e2e-smoke.sh`, `e2e-services.sh`, `e2e-liquidation.sh`, `e2e-repo-margin.sh` |
| `rwa_issuer`, `usdc_issuer` | `deploy.sh` | `deploy.sh`, `configure-desks.sh` (`usdc_issuer`) |
| `payout_hop` | `dev-setup.sh`, funded | its secret goes into `.env` for the payout-hop service |
| `ballast_sep10` | `dev-setup.sh`, not funded: it only signs SEP-10 challenges | its secret goes into `.env` |
| `attacker` | `e2e-smoke.sh`, overwritten each run | the regression check at the end of `e2e-smoke.sh` |
| `mainnet_admin`, `mainnet_pauser`, `mainnet_keeper`, `mainnet_price_publisher`, `mainnet_risk` | you, beforehand, funded with real XLM | `deploy-mainnet-prices.sh` only |

## Prerequisites

`scripts/doctor.sh` checks that the required tools are installed and new enough, and prints an install
hint for each one that is not. It exits 0 when everything passes, 1 when something is missing or too
old, and 2 on bad usage. It changes nothing.

| Command | Checks |
|---|---|
| `scripts/doctor.sh` | Everything below |
| `scripts/doctor.sh --for deploy` | bash >= 4.0, stellar >= 25.2, cargo, the `wasm32v1-none` target, python3 >= 3.9 |
| `scripts/doctor.sh --for dev` | bash >= 4.0, node >= 22.12, pnpm >= 9.0, stellar >= 25.2, openssl, docker or podman |
| `scripts/doctor.sh --for mainnet` | The `deploy` list plus curl |

`deploy.sh`, `dev-setup.sh` and `deploy-mainnet-prices.sh` run their own subset first and stop if it
fails. It only checks that a container engine is installed, not that its daemon is running.

A local Stellar network (Core + Horizon + Soroban RPC + friendbot) via `stellar container start
local` (needs Docker or a Docker-compatible socket, e.g. Podman - see `docker-compose.yml`'s
`stellar` service for the equivalent image). This pulls the multi-GB `stellar/quickstart` image
the first time, which can be slow on a constrained connection.

## Local end-to-end run

```
stellar container start local
scripts/deploy.sh local   # builds + deploys all 6 contracts, wires roles/config, writes .env.local-deploy
scripts/e2e-smoke.sh local   # real signed pledge -> draw -> repay -> release flow, plus a security regression check
```

(`local` is also the default for both scripts, so `scripts/deploy.sh` and `scripts/e2e-smoke.sh`
with no argument behave the same way.)

## Testnet end-to-end run

Unlike the local run, no Docker container is needed - `deploy.sh testnet` and `e2e-smoke.sh
testnet` talk directly to the public Stellar testnet. The `stellar` CLI does need real network
access to reach it.

```
scripts/deploy.sh testnet      # builds + deploys all 6 contracts, wires roles/config, writes .env.testnet-deploy
scripts/e2e-smoke.sh testnet   # real signed pledge -> draw -> repay -> release flow, plus a security regression check
```

`deploy.sh` generates and funds identities with `stellar keys generate --fund --network testnet`,
which uses the Stellar CLI's built-in public testnet friendbot automatically - there's no need to
run `stellar network add testnet` first, since `testnet` is one of the CLI's default network
profiles.

See the NOTE in `deploy.sh`'s header comment: CLI identity names (`admin`, `pauser`, etc.) aren't
network-namespaced, so running the testnet deploy after a local one overwrites those local
identities' keypairs.

**`deploy.sh` will not do that by accident.** Each run replaces the nine role keys, and without the old
keys the previous deployment can no longer be administered. So, before it builds or generates anything,
the script checks whether any of the nine identities (`admin`, `pauser`, `keeper`, `price_publisher`,
`risk`, `borrower`, `lender`, `rwa_issuer`, `usdc_issuer`) or `.env.<network>-deploy` already exists. If so
it lists them (identities are shared by every network, so this includes ones from another network) and
exits with status 1, having changed nothing.

To go ahead anyway, pass `--force` (or set `FORCE_REDEPLOY=1`):

```
scripts/deploy.sh testnet --force
```

First it saves what is about to be lost, in the repo root:

- `.env.<network>-deploy.<timestamp>.bak`: the old deploy file, moved aside
- `.env.<network>-deploy.<timestamp>.keys.bak`: one `name=secret` line per existing identity, mode `0600`

Both are ignored by git and by the Docker build context, and the secrets are never printed. Treat the keys
file like any other secret, and delete it once you no longer need the old deployment. To get an identity
back, add it again with `stellar keys add <name>` and the secret from that file (`stellar keys add --help`
shows the current way to enter one). `scripts/check-deploy-guard.sh` tests all of this offline, against a
stand-in `stellar`.

Both scripts wrap every `stellar` network call in a `retry()` helper (a few attempts with a short
backoff) - real testnet runs have shown intermittent transient TLS failures from some networks
unrelated to the contracts themselves. If a retried call reports failure but the underlying
transaction actually landed (the drop hit status confirmation, not submission), the next retry
will correctly hit the target contract's own idempotency guard (e.g. "already initialized") and
panic - that panic means the step already succeeded, not that something is broken; check the
contract's state before assuming otherwise.

This has been run for real against public testnet - see `TESTNET_DEPLOYMENT.md` at the repo root
for the live contract IDs, role addresses, and e2e smoke-test result.

## Running the full stack

`deploy.sh` and `e2e-smoke.sh` only touch the contracts. To run the services and the console
against a deployment:

```
scripts/dev-setup.sh testnet   # or `local`
pnpm dev
scripts/e2e-services.sh testnet
scripts/e2e-liquidation.sh testnet
scripts/e2e-repo-margin.sh testnet
```

What each drill proves, needs, takes and changes, and how to restore the margin thresholds after an
aborted run, is in [`services/api/e2e/README.md`](../services/api/e2e/README.md).

`deploy.sh` ends by calling `configure-desks.sh`, which configures `ExitDesk` (asset, spread,
caps, a USDC float) and `RepoDvp` (cash token, asset) and sets up the trustlines and test cash the
exit, repo and liquidation flows need. It can be re-run on its own against an existing deployment.

`dev-setup.sh` starts a Postgres container (`ballast-pg`, Docker or Podman), writes the repo-root
`.env` from `.env.<network>-deploy` plus the operator keys in the `stellar` CLI's identity store,
writes `apps/console/.env`, applies migrations, and seeds one lender party, one borrower party and
the test RWA (`packages/db/src/seed.ts`). It is safe to re-run, and keeps the ports and secrets
already in `.env` - so if 3000-3002 are taken on your machine, change `API_PORT` /
`ISSUER_GATEWAY_PORT` / `PAYOUT_HOP_PORT` there and re-run it. Every service loads the root `.env`
itself, so `pnpm dev` needs no exported variables.

`e2e-services.sh` plays both customers against the running stack: real SEP-10 login, every
transaction built by `services/api`, signed locally with the lender's/borrower's key, and
submitted back through `POST /v1/tx/submit`. It runs two scripts from `services/api/e2e/`:

- `collateral-rail.ts`: open, fund, two pledges, wait for `services/keeper` to sync the collateral
  and `services/price-guard` to publish an `Ok` price, draw, repay, release.
- `release-draw.ts`: the release-then-draw race. A borrower releases collateral and draws in the next
  breath; the draw is judged against what is left and refused, because the vault reports every change
  to the credit line in the same transaction.
- `exit-repo.ts`: an exit-desk quote and its execution; then a repo proposed by the lender,
  accepted by the borrower, and unwound at maturity by `services/keeper` with nobody else signing.

`e2e-liquidation.sh` runs `liquidation.ts`: the borrower draws against healthy collateral, then the
line's margin thresholds are tightened under its real LTV (real prices do not fall on demand, so the
price itself is left alone). From there only the services act: `margin-monitor` records the move into
`Liquidation`, and `keeper` arms the breach, waits out the cure window, liquidates the line and sends
the collateral to the lender. The lender then closes the line (the contract books the outcome at the
price it confirmed and pays the borrower the surplus) and withdraws the funding that was never drawn.
It is separate because the thresholds are shared by every line on the asset; the original ones are
put back on exit.

`e2e-repo-margin.sh` runs `repo-margin.ts` the same way for a repo: the keeper opens a margin call
under tightened thresholds, the borrower cures it by adding collateral through the API, a second call is
left uncured, and after the (shortened) cure window the keeper defaults the trade, giving the lender
only the units that cover what is owed. It needs `KEEPER_REPO_MARGIN_CRON` set to every minute, which
`dev-setup.sh` does.

To use the console, import the deploy's `lender` or `borrower` key into Freighter
(`stellar keys secret lender`), switch Freighter to the same network, and open
http://localhost:5173.

## What this does and doesn't prove

`deploy.sh` and `e2e-smoke.sh` drive the contracts directly via `stellar contract invoke` - they
prove the Rust contracts work together on a live network, including the cross-contract calls.
`e2e-services.sh` and `e2e-liquidation.sh` prove the layer above: `services/api`, the keeper's
jobs, `services/price-guard`'s publish cycle, `services/margin-monitor` and Postgres, against that
same deployment.

Not covered:

- **The console in a browser.** It builds and type-checks, and uses the same API calls the e2e
  scripts do, but signing goes through the Freighter extension, which the scripts can't drive.
- **Real RWAs and real USDC.** RWA1 and TUSD are tokens this repo issues itself. Prices for RWA1
  are real: it is priced as Etherfuse's USTRY bond (Etherfuse's price API plus RedStone's USTRY
  feed read from mainnet, see `scripts/real-sources.env`). But no issuer has authorised Ballast to
  hold the real bonds, so nothing here custodies a real RWA.
- **A price move.** Real prices do not fall on demand, so the liquidation drill tightens the
  line's margin thresholds under its real LTV instead of dropping the price.
- **Lien custody modes, repo margin calls and default-close, the payout hop, webhooks.** The code
  is there and unit-tested; none of it is exercised against a live network.
- **A margin call that is cured.** The liquidation drill goes straight through to liquidation.
- **Issuer back-office calls.** `services/issuer-gateway` is not called by anything yet, and its
  lien/redemption endpoints are not verified against any real issuer API.

## Price sources

NAV is not signed by issuers, so `services/price-guard` signs each NAV it fetched with the
price-publisher key and `PriceGuard.publish_nav` verifies that signature on-chain. The guarantee
is "Ballast's publisher saw this value from the issuer's API", not issuer attestation.
`scripts/configure-nav-key.sh [network]` registers the publisher key and turns the requirement on;
`deploy.sh` runs it, and it is the way to bring an older deployment in line.

Rotating the publisher no longer needs `scripts/redeploy-price-guard.sh`: queue
`queue_role_change --role '"PricePublisher"' --new_address ...`, execute it after the 48h timelock,
then update `PRICE_PUBLISHER` in `.env.<network>-deploy` and re-run `scripts/configure-nav-key.sh`
so the new key is the registered NAV attestor. See `contracts/README.md` for the full sequence and
why the issuer-key step is required.

`Registry` exposes the same role-rotation entry points (`propose_admin`, `accept_admin`,
`queue_role_change`, `execute_role_change`, `roles`). To rotate the pauser on `Registry` without
redeploying:

```bash
stellar contract invoke --id "$REGISTRY_CID" --network testnet --source admin -- \
  queue_role_change --role '"Pauser"' --new_address "$NEW_PAUSER"
# After the 48h timelock:
stellar contract invoke --id "$REGISTRY_CID" --network testnet --source admin -- \
  execute_role_change --id "$CHANGE_ID"
stellar contract invoke --id "$REGISTRY_CID" --network testnet --source admin -- roles
```

To see the real sources without any contract or database (safe against mainnet):

```
STELLAR_RPC_URL=https://mainnet.sorobanrpc.com STELLAR_HORIZON_URL=https://horizon.stellar.org \
STELLAR_NETWORK_PASSPHRASE="Public Global Stellar Network ; September 2015" \
STELLAR_SIMULATION_SOURCE=<any valid G address> \
REDSTONE_FEED_CONTRACT_IDS='{"CETES":"CCYGBQZ5JKE2TGK2XNNVIZRKFEIT27NZADS3XJFSO4CCIH3LHIUP34LG"}' \
pnpm --filter @ballast/service-price-guard smoke CETES:etherfuse USTBL:spiko
```

For a long-running shadow run set `PRICE_GUARD_PUBLISH=false` on `services/price-guard`: it records
the real readings and alerts when issuer NAV and oracle disagree by more than the asset's band,
and sends nothing on-chain.

## Mainnet price layer

`scripts/deploy-mainnet-prices.sh` deploys only `registry` and `price-guard` to mainnet (no funds
are held by either) and registers the assets in `scripts/shadow-assets.json`, so the public
live-price page has an on-chain guarded price to show. It does nothing without
`CONFIRM_MAINNET=deploy-prices`, `--dry-run` prints every command without sending any, and
`--help` displays usage. Unknown options are rejected with exit code 2 to prevent accidental live runs.

Run `scripts/shadow-run.sh` for a week or two first and look at source divergence and staleness
before sending the first mainnet transaction. The role accounts (`mainnet_admin`, `mainnet_pauser`,
`mainnet_keeper`, `mainnet_price_publisher`, `mainnet_risk`) must already exist and be funded; the
script never generates keys on mainnet.

**If the run is interrupted.** Each contract id is appended to `.env.mainnet-deploy.partial`
(git-ignored) as soon as it is deployed, with a `STEP_` marker after every completed on-chain step,
and the script prints that file when it stops. A re-run refuses to start while it exists. Read it,
fix the cause, then continue with `RESUME_PARTIAL=1 CONFIRM_MAINNET=deploy-prices
scripts/deploy-mainnet-prices.sh`: it reuses the recorded ids, skips the marked steps, and refuses
if a role identity no longer matches the one recorded. Deleting the file instead starts a new
deployment and leaves the listed contracts orphaned. `deploy` and `initialize` are sent once and
never retried: a failed `deploy` stops the script with instructions to check the admin account's
recent transactions, and `initialize` is checked against the contract's `roles` on chain, so one
that landed before its marker was written is recognised, and a contract someone else initialized
first is refused. The remaining steps run again on resume if they were killed before their marker
was written. The publisher's NAV attestor key is decoded (version and checksum checked) before
anything is deployed, and the run stops if that fails. On success the partial file is removed and `.env.mainnet-deploy` is written with contract IDs, role
addresses, and build provenance (`GIT_COMMIT`, `GIT_DIRTY`, `STELLAR_CLI_VERSION`, and
`WASM_SHA256_<CONTRACT>`). Mainnet deployments abort if `git status --porcelain` is non-empty unless
`ALLOW_DIRTY=1` is explicitly set; wasm hashes are printed before the first transaction is sent so
they can be compared against a CI build artifact.

### Verifying deployed contract hashes

Both `scripts/deploy.sh` and `scripts/deploy-mainnet-prices.sh` record `GIT_COMMIT`, `GIT_DIRTY`,
`STELLAR_CLI_VERSION`, and a `WASM_SHA256_<CONTRACT>` entry for every deployed contract in
`.env.<network>-deploy`. To verify that an on-chain contract matches the recorded hash:

```bash
source .env.mainnet-deploy   # or .env.testnet-deploy
stellar contract fetch --id "$PRICE_GUARD_CID" --network "$NETWORK" --out-file /tmp/price-guard.wasm
sha256sum /tmp/price-guard.wasm
echo "$WASM_SHA256_PRICE_GUARD  expected"
```

Repeat for `REGISTRY_CID` / `WASM_SHA256_REGISTRY` (and the remaining contracts for `deploy.sh`
deployments).

## If a CLI flag doesn't match

The flag names were originally derived offline from `stellar contract info interface --wasm
<path>`, then hand-verified against a real testnet deployment (see `TESTNET_DEPLOYMENT.md`) -
two real bugs surfaced that way and are now fixed: `deploy.sh` was missing a TUSD trustline for
the borrower (needed for `CreditLine.draw` to reach them), and `e2e-smoke.sh`'s `publish_nav` call
needed an `--asset_code` argument after `contracts/price-guard`'s on-chain issuer-signature
verification change. Since #90 the code is bound once by `configure_issuer_key --asset_code <hex>`
(`configure-nav-key.sh`) and `publish_nav` no longer takes it; `sign-nav.mjs` signs
`ballast-nav-v1:<contract>:<asset code>:<ts>:<value>` (see `contracts/README.md`). If a contract changes again and a flag stops
matching, `stellar contract invoke --id <CID> --source admin --network local -- <fn> --help`
against your own deployment shows the current one.

## Testing the shell helpers

The scripts above move funds, so their tests never run them. `scripts/test/` holds
[bats-core](https://bats-core.readthedocs.io/) tests for the helpers inside them, starting with
`retry()`:

```
pnpm install
pnpm test:scripts      # same as: bats scripts/test
```

They need no Stellar CLI, no network and no real sleep: a test puts stub executables first in
`PATH`, one of them a `sleep` that records its arguments and returns at once.

To add a test:

1. Put a `*.bats` file in `scripts/test/` and start it with `load test_helper`.
2. In `setup()`, call `use_stubs` (stub `sleep`, stub directory first in `PATH`). To test a function that
   lives in one of the scripts, call `load_function <name> <script>.sh`. It cuts the function out of
   the script, because the scripts cannot be sourced: they run their deploy as soon as they are read.
3. Make a command to run it against with `make_flaky <name> <n>`: it fails with status 1 (writing
   `boom <call>` to stderr) until call number `n`, then writes `ok <call>` to stdout and exits 0
   (`n` of 0 means never). `calls` gives the number of times it ran and `sleeps` the number of times
   the stubbed `sleep` was called, both counted in files, so they survive `$(...)` and `run`.
4. Use `run --separate-stderr` when the test needs stdout and stderr apart (`$output`, `$stderr`
   and `${stderr_lines[@]}`).

CI runs the same command in the `script-tests` job.
