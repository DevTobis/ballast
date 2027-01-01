# Changelog

All notable changes to Ballast. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Ballast is pre-audit, testnet-only software and has no tagged releases yet; entries are grouped by date.

## [Unreleased]

### Added
- Price attack replay: `scripts/attack-replay.mjs` fakes a price on testnet and asks Ballast and two Blend pools for the
  same loan, one pool reading a thin market and the other reading `price-guard`. `apps/attack-replay` shows the recorded
  run, `contracts/integration-tests/tests/attack_replay.rs` tells the same story against the real contracts, and
  `real_trades.rs` gives `price-guard` every real USTRY trade of the month before the February 2026 attack. One test-prop
  contract, `replay-market`, exists only for this. See `FULL_ORBIT.md`.
- Webhook deliveries can carry one `v1` signature per secret, so a signing secret can be rotated without dropping any:
  `signWebhook` takes a list of secrets and `verifyWebhook` accepts any matching `v1` (#876). The route that starts a
  rotation is not included. Needs database migration `0018`.
- Operator runbooks in `docs/runbooks/` for low operator balance, reconciliation break, indexer lag and key
  rotation, a `price_degraded` section in the halt runbook, and an index by alert name (#774). `contracts/README.md`
  now queues the NAV key change when rotating the publisher; the step it gave before is rejected by the contract.
- `PRD.md` section 9 lists every route `services/api` registers (41, up from 17), with how each is authenticated, where
  behaviour differs from the original design, which webhook events are deliverable and which are reserved, and a
  "Not yet" list. `services/api/src/__tests__/prd-routes.test.ts` fails when the list and the code disagree (#923).
- Optional expiry for institution API keys (`expiresInDays` on creation, `expiresAt` in the list,
  an `x-api-key-expires-at` warning header in the last 7 days). Needs database migration `0015`.
  The `api_key.create` audit entry records the key's `expiresAt`, or `null` when it has none.
- `PriceGuard` implements the SEP-40 Oracle Consumer Interface, version 0.1.0 (#795): `base`, `assets`,
  `decimals` (7), `resolution` (60 s), `price`, `prices` and `lastprice`, so protocols such as Blend can read it.
  The view returns `None` unless the guard's status is `Ok`; Ballast's own contracts still use
  `guarded_price`. **Breaking:** `lastprice(asset: Address) -> GuardedPrice`, an alias of `guarded_price`
  that nothing in this repository called, is replaced by the SEP's `lastprice(asset: Asset) -> Option<PriceData>`.
  The new `Assets` list fills as assets are configured; an asset configured before this change is listed
  once `configure_asset` is called for it again.
- `scripts/verify-deployment.sh [network]`: a read-only (simulation only, no funded account) check that a deployment's
  contracts, roles, asset config, price guard, exit-desk float and repo cure window match what the deploy scripts set
  (#751).
- `PRD.md` has an "Implementation status" section: every Phase 1-3 feature and every §6.2-6.5 item marked
  Built, Partial, Diverged or Not started, with a note and a link to the code. Version bumped to 1.1 (#748).
- Contributor documentation: `ARCHITECTURE.md`, `TROUBLESHOOTING.md`, issue and PR templates,
  `CODEOWNERS`, a label set, per-service and per-package READMEs.
- A bats-core harness for the shell scripts (`pnpm test:scripts`, `scripts/test/`, a new CI job),
  with tests for the `retry()` helper: attempt count, exit status, the failure line and the stdout
  of the final attempt. They run against stubs, so they need no Stellar CLI, network or sleeping.
- `scripts/doctor.sh [--for deploy|dev|mainnet]` checks required tools and versions; `deploy.sh`,
  `dev-setup.sh` and `deploy-mainnet-prices.sh` run it first (#750).
- `scripts/check-deploy-config.sh`, run in CI: `docker compose config` on both compose files, the expected
  service list with and without the `lending` and `seed` profiles, every variable the prod compose reads
  being in `deploy/.env.prod.example`, and `caddy validate` on `deploy/Caddyfile`. Dummy values only (#772).

### Changed
- `PledgeVault::pledge` now refuses a line that is `Liquidating` or `Closed` (#823). It calls
  `CreditLine::status_of`, so the vault needs a CreditLine deployment that has that getter. `release` is unchanged.
- `PriceGuard::configure_asset` and `queue_config` now refuse `band_bps` or `daily_move_band_bps` outside
  1 to 10,000 and `max_staleness_s` outside 60 seconds to 7 days (#797). The deploy scripts' defaults are in range.
- **Production images (#767):** the service image holds one service's compiled output and production
  dependencies, and runs `node` under `tini` with a `HEALTHCHECK` on the HTTP services. `SERVICE` is now a
  build argument (`--build-arg SERVICE=keeper`), not a runtime variable. Migrations, seeds and operator
  CLIs run from the new `tools` image. The indexer stops without waiting out its poll interval.
- `services/api` now expires an unseen transaction intent 60 seconds after its envelope's `timeBounds.maxTime`
  instead of after a fixed age; envelopes without one keep the old rule. Needs database migration `0016`.
- `price-guard`: the module comment now describes current behaviour only, and `contracts/price-guard/README.md`
  gained a function table, the status decision flow and a table of constants (#125). History dropped from the comment:
  the 2026-02-22 YieldBlox exploit that motivated the contract, `publish_nav` signatures becoming verified on-chain,
  and the move of per-asset keys out of instance storage, which needs a redeploy rather than an upgrade.
- Console accessibility: every input and select in the borrower, lender, repo and exit views has an
  accessible name (the per-line fund and withdraw fields name their line), errors are announced as
  alerts and loading as status, the selected credit line is marked with `aria-pressed`, and inputs
  show a focus outline. `vitest-axe` checks these views.
- The license is now MIT everywhere it is declared: `contracts/Cargo.toml` said `UNLICENSED` (inherited by all nine
  crates) and no `package.json` had a `license` field, while `LICENSE` and the README say MIT (#760).
- `services/api`'s `typecheck` now also checks the e2e drills (`e2e/*.ts`) through `tsconfig.e2e.json`, so a drill
  that no longer compiles fails CI instead of the next testnet run (#737).
- `scripts/deploy.sh` refuses to start if any of the nine role identities or `.env.<network>-deploy` already
  exists, and says which, instead of silently regenerating the keys of the live deployment. `--force` (or
  `FORCE_REDEPLOY=1`) goes ahead after moving the old deploy file to `.env.<network>-deploy.<timestamp>.bak`
  and writing the old secret keys to a `0600` `.keys.bak` file. New `scripts/check-deploy-guard.sh` tests it
  offline (#761).
- **Breaking (`pledge-vault` ABI, #180):** `PledgeVault::configure_asset` now takes only
  `admin, asset, credit_line, custody_mode`; its `price_guard`, `haircut_bps` and `thresholds`
  arguments are gone, and `asset_configured` carries `(credit_line, custody_mode)`. `release`
  checks post-release health with the new `CreditLine::ltv_after(line, new_units)`, so CreditLine's
  risk config is the only one. `scripts/deploy.sh` and `scripts/redeploy-price-guard.sh` are
  updated; an existing deployment needs PledgeVault redeployed (stored `AssetConfig` changed shape).

### Security
- `POST /v1/tx/submit` no longer echoes the raw send error, which could name the RPC host and any key in
  its URL (#919). A failed send answers `{ error: "submission failed", reason? }`, where `reason` is the
  network's result code; the full error is logged (it was not before: Fastify's logger is off, so
  `request.log` wrote nothing). `GET /v1/tx/:hash` now reports a fixed message for a failed settle
  attempt instead of the stored exception.
- The sanctions screen no longer drops listed names shorter than five characters (#870). Short aliases
  such as `ETA` and `BNC`, and listings whose only name is short (`KOTI CORP`), are now matched;
  matching is still on the whole name, so `ETA Holdings` does not match `ETA`. Only names with nothing
  to match on (digits alone, one or two characters, a single generic word such as `BANK` or `ABU`) are
  left out, and the count and reasons are logged at every load. On the OFAC files of 2026-12-17 this
  recovers 881 of 943 dropped names and cuts the listings with no screened name from 119 to 3.
### Fixed
- `decimalStringToScaled` throws on malformed input instead of guessing, so a broken issuer response such as `"1.2.3"`
  or `"."` is no longer recorded as a price of 1.2 or 0 (#417).
- `RepoDvP::call_margin` and `default_close` now check that the `keeper` argument is the stored keeper
  (#844); before, any address that also signed was accepted. A mismatch panics with
  `repo-dvp: keeper argument mismatch`. The keeper's own flow is unchanged.
- `issuer-gateway`: a `POST` with no body, a `null` body or a body that is not a JSON object now returns
  `400 request body must be a JSON object` on all five routes, instead of a 500 from destructuring
  `req.body` (#925).
- `RepoDvP::unwind` signed by the cash borrower now cuts the borrower's leg-2 USDC allowance to the
  sum still owed on their other settled trades (zero when none) instead of leaving the full ceiling
  spendable for up to a week (#843). The borrower's transaction now authorizes one more nested call, an
  `approve` on USDC, which a fresh simulation includes; a client that built the authorization by hand
  must add it. A lender's or keeper's `unwind` and both default paths are unchanged, because the
  borrower does not sign them; the leftover is documented.
### Security
- The webhook SSRF guard refuses every block of the IANA special-purpose IPv4 registry (it missed the
  TEST-NET ranges, 192.88.99.0/24 and others) and the IPv6 form of a private IPv4 address:
  `https://[::ffff:127.0.0.1]/` is written `[::ffff:7f00:1]` by the URL parser, which the old check did
  not recognise (#858). New `WEBHOOK_ALLOWED_PORTS`: a webhook URL's port must be on the list, which
  defaults to 443 only in production and to any port elsewhere.
### Fixed
- `PriceGuard` no longer lets one huge reading block later publishes (#783). `publish_nav` and
  `publish_source` reject a price above `MAX_PRICE` (10^9 in 7-decimal fixed point), and the band,
  daily-move and window checks use `checked_mul`, treating an unrepresentable deviation as outside
  the band (`Degraded` or `Halted`) instead of reverting. This is an upgrade-only change to
  `price-guard`; a deployed contract keeps the old behaviour until it is upgraded.

## 2026-10-09

### Fixed
- `services/api` honours `X-Forwarded-For` behind a trusted proxy (`TRUST_PROXY`).
- Deploy env template header.

## 2026-10-08

Full testnet redeployment of all six contracts; all four e2e drills pass against it
(see `TESTNET_DEPLOYMENT.md`).

### Added
- `repo-dvp`: borrower cure path, fair default netting, admin-set cure window, keeper margin job.
- `credit-line`: lender withdrawals and a closing step for liquidated lines.
- `services/api`: database-backed institution API keys with signed, single-use requests; webhook
  subscriptions with a retrying outbox and dead-letter queue; webhook events for exit fills, closed
  liquidations and repo leg 1; KYB and OFAC sanctions gate; secrets readable from `NAME_FILE`.
- `services/indexer`: idempotent event ingestion and RPC retries.
- `services/price-guard`: real sources only (Etherfuse and Spiko NAV, RedStone feeds); public
  `GET /v1/public/markets` page in the console.
- `packages/operator-signing`: Vault AppRole with token renewal, timeouts, retries and a signature
  self-check; `signMessage` for raw Ed25519 signatures.
- `packages/observability`: webhook alerts with cooldown and operator-balance watch.
- `scripts/deploy-mainnet-prices.sh`: mainnet price layer only (`registry` + `price-guard`).
- Retry of transient Soroban RPC failures; shared internal-service auth helpers.
- CI: typecheck, tests, `cargo test` and a no-mock gate. Console tests (vitest + testing-library).
- E2E drills: liquidation, repo margin, release-then-draw regression.

### Changed
- `price-guard` evaluates on every publish and refuses future-dated and non-positive readings.
- `pledge-vault` / `credit-line`: collateral is reported to the credit line in the same transaction.
- `network-config` refuses a network name that disagrees with its passphrase.
- Mock adapters removed from `issuer-gateway`; there is no mock mode anywhere in shipped code.
- Session JWT algorithm pinned; `iss`/`aud`/`jti` added; dev-login refused in production.

### Fixed
- `services/api` scopes reads and writes to the parties they belong to.
- `payout-hop` and `issuer-gateway` authenticate, bind to loopback, and `payout-hop` bounds what it can pay.
- One `price_observation` row per distinct reading.

## 2026-09-17

### Added
- Real SEP-10 authentication, KMS signing and a verified testnet deployment, replacing mocked adapters.
- Standard OSS files (`LICENSE`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `SECURITY.md`).

## 2026-09-16

### Added
- Initial scaffold: Soroban contracts, TypeScript services, Postgres schema, borrower/lender console,
  local deploy and smoke-test scripts, and fixes from a full-repo audit.
