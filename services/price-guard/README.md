# services/price-guard

Reads real prices for every active asset, publishes them to the `PriceGuard` contract, and records what it
saw. It has no HTTP surface. Each cycle (default every minute) it fetches two independent readings per asset:

- **Issuer NAV** from the issuer's public API: Spiko (`public-api.spiko.io/v0`, USD share classes only;
  EUR and GBP classes are refused because there is no FX leg) and Etherfuse (`/lookup/tokens/cost/{symbol}`,
  already in USD, timestamp is the median of its FX providers' update times). Franklin has no public NAV
  API, so its assets get the feed alone and the contract reports them `Degraded`. An unknown issuer code
  skips that asset.
- **Independent feed** from the asset's RedStone feed contract (`read_price_data`, `decimals`), rescaled to
  the repo's 1e7 fixed point.

For each asset it inserts `price_observation` rows (`issuer_nav`, `redstone`), then, unless in shadow mode,
publishes both through `PriceGuardClient.publishNav` / `publishFeed`, reads back `guarded_price()` and
stores it in `price_snapshot`. The guarded value and status always come from the contract, never from
off-chain arithmetic. `Degraded` and `Halted` fire `price_degraded` / `price_halted` alerts. One failing
source or asset does not stop the others.

Each NAV reading is also checked against the asset's `navSchedule` (`navSchedule.ts`, UTC days, no holidays):

| `navSchedule` | A NAV is overdue from |
|---|---|
| `daily` | the end of the day after the NAV's own day |
| `weekday` | the end of the next weekday after it, so Friday's NAV is fine until the end of Monday |
| `continuous` | one hour after it |
| anything else | the `daily` rule, and the alert names the unknown value |

An overdue NAV fires `price_degraded` with `source: "issuer NAV"` and is stored with
`price_observation.stale = true`. A NAV more than a day old that the schedule explains (a weekday fund over
the weekend) is not alerted: it is logged at info as `expected stale (weekend)`.

Issuers do not sign NAV, so the price-publisher key signs each NAV reading itself over
`ballast-nav-v1:<contract>:<assetCode>:<ts>:<value>` (`navAttestor.ts`), where `<contract>` is the
PriceGuard's `C...` id, so a signature only verifies on that deployment and for that asset (#90), and checks the signature against its own public key before
sending. `PriceGuard.publish_nav` verifies it on-chain against the key set by `configure_issuer_key`. This
attests "Ballast's publisher saw this value from the issuer API", not that the issuer vouched for it.

## Run

```
pnpm dev                                          # from the repo root, with every other service
pnpm --filter @ballast/service-price-guard dev    # this service only
pnpm --filter @ballast/service-price-guard smoke CETES:etherfuse USTBL:spiko   # read each source once, print, send nothing
pnpm --filter @ballast/service-price-guard shadow:seed   # seed the mainnet assets from scripts/shadow-assets.json
```

Shadow mode (`PRICE_GUARD_PUBLISH=false`) records real readings and alerts when NAV and feed differ by more
than the asset's `price_band_bps`, but sends nothing on-chain, writes no `price_snapshot` and needs no
contract or publisher key. `scripts/shadow-run.sh` drives it. `smoke` touches neither chain nor database.

## Smoke Test (`smoke.ts`)

Live read-only test: calls each real source once and prints the returned prices. It sends nothing on-chain and touches no database, making it safe to run against mainnet.

### Usage

```bash
# Human mode (supports multiple ASSET_CODE:issuerCode targets):
pnpm --filter @ballast/service-price-guard smoke CETES:etherfuse USTBL:spiko BENJI:franklin

# JSON mode (requires exactly one ASSET_CODE:issuerCode target):
pnpm --filter @ballast/service-price-guard smoke --json CETES:etherfuse
```

### Flags & Contract

- `--json`: Formats output as a single JSON object `{ nav, feed }`. Requires exactly one target. Price values are formatted as 1e7 scaled integers represented as strings. For issuers with no public NAV API (e.g., Franklin), `nav` is `null`.
- `ASSET_CODE:issuerCode`: Target asset code and issuer adapter identifier (`etherfuse`, `spiko`, `franklin`).

### Sample Output

The CETES values below come from the recorded fixtures (`etherfuse-cetes-cost.json`,
`redstone-cetes-feed.json`). There is no recorded BENJI fixture, so its feed value is illustrative;
the shape (`nav: null`, "none (no public NAV API ...)") is exactly what `smoke.ts` prints for a
Franklin target.

**Human mode:**
```text
CETES (etherfuse)
  issuer NAV   $0.0657660  updated 2026-10-08T06:52:59.000Z (2 min ago)
  RedStone     $0.0657500  updated 2026-10-08T06:25:40.000Z (29 min ago)
  divergence   2 bps

BENJI (franklin)
  issuer NAV   none (no public NAV API for this issuer)
  RedStone     $1.0000000  updated 2026-10-08T06:25:40.000Z (29 min ago)
```

**JSON mode (`--json CETES:etherfuse`):**
```json
{"nav":{"value":"657660","ts":1791447179},"feed":{"value":"657500","ts":1791445540}}
```

**JSON mode with Franklin (`--json BENJI:franklin`, illustrative feed value):**
```json
{"nav":null,"feed":{"value":"10000000","ts":1791445540}}
```

### Exit Codes

| Exit Code | Description |
|-----------|-------------|
| `0` | Success: every queried source answered successfully (or single target evaluated in `--json` mode). |
| `1` | Failure: one or more sources failed to answer, invalid arguments, or `--json` invoked without exactly one target. |

### Environment

The smoke test requires:
- `STELLAR_RPC_URL`: Soroban RPC endpoint (e.g., `https://mainnet.sorobanrpc.com`) for simulating RedStone reads.
- `STELLAR_HORIZON_URL`: Horizon endpoint.
- `STELLAR_NETWORK_PASSPHRASE`: Network passphrase (e.g. `"Public Global Stellar Network ; September 2015"`).
- `STELLAR_SIMULATION_SOURCE`: Any valid funded Stellar account address used to simulate the contract read without submitting transactions.
- `REDSTONE_FEED_CONTRACT_IDS`: JSON mapping asset codes to RedStone feed contract addresses (e.g. `{"CETES":"CCYGBQZ5..."}`).
- `REDSTONE_RPC_URL` + `REDSTONE_NETWORK_PASSPHRASE`: RedStone publishes its RWA feeds on mainnet only, so when the rest of the environment points at testnet these must point the feed read at a mainnet RPC (`scripts/real-sources.env` sets both for `e2e-smoke.sh`).
- *Note*: No database connection or signing key is required; no on-chain transactions are sent.

## Environment

- `DATABASE_URL`, `STELLAR_NETWORK`, `STELLAR_RPC_URL`, `STELLAR_HORIZON_URL`, `STELLAR_NETWORK_PASSPHRASE`.
- `STELLAR_SIMULATION_SOURCE`: funded account for read-only simulations (the RedStone reads, `guarded_price`).
- `PRICE_GUARD_CONTRACT_ID`: required unless shadow.
- `PRICE_GUARD_PUBLISH`: `false` for a shadow run; anything else publishes.
- `PRICE_GUARD_CRON`: cycle schedule, default `*/1 * * * *`.
- `PRICE_GUARD_RUN_ON_START`: whether to execute one cycle immediately at startup (default `true`; `false` disables).
- `PRICE_PUBLISHER_SIGNER_MODE` (`local`, `vault`, `kms-envelope`) and `PRICE_PUBLISHER_SECRET_KEY` (local
  mode); Vault and KMS variables are listed in `.env.example`.
- `REDSTONE_FEED_CONTRACT_IDS`: JSON `{assetCode: feedContractId}`. Required; the cycle throws without it.
- `REDSTONE_RPC_URL`, `REDSTONE_NETWORK_PASSPHRASE`: read RedStone from mainnet while publishing elsewhere.
- `ISSUER_NAV_SYMBOLS`: JSON `{assetCode: issuerSymbol}` for tokens whose code differs from the issuer's.
- `SPIKO_NAV_API_BASE_URL`, `ETHERFUSE_NAV_API_BASE_URL`: override the public endpoints (proxy or mirror).
- `ALERT_WEBHOOK_URL`, `ALERT_COOLDOWN_S`, `OPERATOR_MIN_XLM`: alert delivery; the publisher balance is
  checked at startup and every 30 minutes (not in shadow mode).

## Source map

- `src/index.ts`: asset loading (`asset` rows with status `active`), cron, balance check.
- `src/pipeline.ts`: `runPriceUpdateCycle`, the fetch, record, publish, read-back loop.
- `src/adapters/`: `spikoNavAdapter.ts`, `etherfuseNavAdapter.ts`, `redstoneAdapter.ts`, `registry.ts`,
  `liveNavShared.ts` (10s timeout, one retry on network error, none on HTTP error).
- `src/navAttestor.ts`, `src/navSignature.ts`: NAV message format and Ed25519 check; keep it identical to the contract's.
- `src/navSchedule.ts`: when a NAV is overdue under the asset's `navSchedule`.
- `src/smoke.ts`, `src/seedShadow.ts`: the two scripts. Decimal string to and from 1e7 integers, including the
  negative-value policy, lives in [`@ballast/domain-types`](../../packages/domain-types/README.md).

## Precision and scaling

Ballast represents all prices, asset values, and margin ratios as 7-decimal fixed-point integers (`PRICE_SCALE = 10_000_000n`, `1e7`). This matches Stellar and Soroban native precision (1 stroop = 10⁻⁷ XLM) and is required across the protocol contracts (`PriceGuard`, `CreditLine`, `RepoDvP`).

### Rounding and Truncation Rule
- All fixed-point conversions truncate **toward zero**:
  - `decimalStringToScaled`: parses the whole and fractional parts as strings, pads or slices the fractional part to exactly 7 digits (`slice(0, 7)`), discarding excess digits without rounding up.
  - `rescalePrice`: integer-divides feeds with more than 7 decimals (`price / 10n ** (decimals - 7)`), which in integer arithmetic truncates toward zero.
- **Worst-case error**: truncating to 7 decimals loses less than one unit of `PRICE_SCALE`, i.e.
  under `1e-7` USD per token, whatever the source's own precision. In relative terms that is
  `1e-7 / price`:
  - RedStone CETES (8 decimals, ~$0.0657): the dropped 8th digit is worth under `1e-7 / 0.0657`
    ≈ 1.5e-6, about **0.015 bps**.
  - A $1.00 asset such as Spiko USTBL: under 0.001 bps.
  - Etherfuse CETES (6 decimals): nothing is lost converting to 7 decimals (the 7th digit is a
    padded zero). The limit there is the source itself: one 6th-decimal step is
    `1e-6 / 0.0657` ≈ **0.15 bps** of resolution.

### Worked Examples from Recorded Fixtures

1. **Etherfuse CETES** (`etherfuse-cetes-cost.json`):
   - Upstream raw JSON: `"token_cost_in_usd": "0.065766"` (6 fractional digits).
   - `decimalStringToScaled("0.065766")`: pads fractional digits with zero to 7 places (`"0657660"`).
   - Fixed-point integer: `657_660n` ($0.0657660).

2. **RedStone CETES feed** (`redstone-cetes-feed.json`):
   - Contract raw reading: `price = 6_575_000n` with `decimals = 8`.
   - Scaling shift: `8 - 7 = 1`.
   - `rescalePrice(6_575_000n, 8)`: `6_575_000n / 10n = 657_500n` ($0.0657500).

3. **Spiko USTBL** (`spiko-ustbl-latest.json`):
   - Upstream raw JSON: `"amount": { "value": "1.098479", "currency": "USD" }`.
   - `decimalStringToScaled("1.098479")`: pads to 7 decimal places (`"0984790"`).
   - Fixed-point integer: `10_984_790n` ($1.0984790).

## Tests

`pnpm --filter @ballast/service-price-guard test` (vitest). `adapters.test.ts` checks each adapter
against responses recorded from the live endpoints on 2026-10-08 (`src/__fixtures__/`), plus registry
behaviour. `pipeline.test.ts` covers recording, attested publishing, NAV-failure fallback, Franklin,
`Halted` alerts, unknown issuers, a missing feed config, and shadow mode. Test doubles live only in `*.test.ts`
and `__fixtures__`; `src` has no mock mode.

## Does not

- Price EUR or GBP share classes, or Franklin NAV.
- Fill `price_snapshot.ledger`; it always writes `0`. A code comment says the indexer fills it in, but nothing in `services/indexer/src` references `price_snapshot`.
- Compute the guarded price or decide on-chain staleness: that is the contract's. The `navSchedule` check
  only alerts and marks the observation row; it never changes what is published.

## Adding a shadow asset

Shadow runs read the asset list from `scripts/shadow-assets.json`. Each entry is a JSON object with these fields:

| Field | Required | Read by | Notes |
|---|---|---|---|
| `code` | yes | `seedShadow.ts`, `shadow-run.sh` | Classic asset code (`1–12` alphanumeric characters). |
| `issuer` | yes | `seedShadow.ts` | Valid Stellar Ed25519 public key (`G...`). |
| `issuerCode` | yes | `seedShadow.ts` | One of `etherfuse`, `spiko`, or `franklin`. |
| `ccy` | yes | `seedShadow.ts` | `3–4` letter currency code (e.g. `USD`, `MXN`, `BRL`). |
| `feed` | no (used by `shadow-run.sh`) | `shadow-run.sh` | RedStone feed contract id (`C...`). `shadow-run.sh` maps `{ [code]: feed }` into `REDSTONE_FEED_CONTRACT_IDS`; `seedShadow.ts` ignores this field. |
| `priceBandBps` | no | `seedShadow.ts` | Optional override; defaults to `50`. |
| `dailyMoveBandBps` | no | `seedShadow.ts` | Optional override; defaults to `100`. |
| `haircutBaseBps` | no | `seedShadow.ts` | Optional override; defaults to `500`. |
| `haircutFxBps` | no | `seedShadow.ts` | Optional override; defaults to `0`. |
| `redemptionLagDays` | no | `seedShadow.ts` | Optional override; defaults to `1`. |

### Seed defaults (shadow rows only)

When `seedShadow.ts` inserts a new row into `asset`, it hard-codes `standard: "classic_sac"`, `yieldType: "accumulating"`, `custodyMode: "escrow"`, and `navSchedule: "daily"`, and applies the defaults above (`priceBandBps: 50`, `dailyMoveBandBps: 100`, `haircutBaseBps: 500`, `haircutFxBps: 0`, `redemptionLagDays: 1`). These defaults are only written for shadow rows created by `shadow:seed` (the script is idempotent and skips any asset whose derived `contractC` already exists).

### Stellar Asset Contract (`contractC`) derivation

`seedShadow.ts` derives each asset's SAC id with:

```ts
new Asset(a.code, a.issuer).contractId("Public Global Stellar Network ; September 2015")
```

You can preview the derived ids without a database, or cross-check with the Stellar CLI:

```bash
pnpm --filter @ballast/service-price-guard shadow:seed --dry-run
stellar contract id asset --asset <CODE>:<ISSUER_G> --network mainnet
```

### End-to-end steps

1. Append the asset entry (including `feed`) to `scripts/shadow-assets.json`.
2. Run `pnpm --filter @ballast/service-price-guard shadow:seed --dry-run` to validate all fields and inspect the derived `contractC`.
3. Run `DATABASE_URL=postgres://... scripts/shadow-run.sh` (runs migrations, executes `shadow:seed`, builds `REDSTONE_FEED_CONTRACT_IDS` from `feed`, and starts `price-guard` with `PRICE_GUARD_PUBLISH=false`).

## Operator Note: Archived State Recovery

`PriceGuard` extends both contract instance TTL and persistent `Source` storage entries upon each publish (`ttl::extend_instance` and `ttl::extend_persistent`). However, if an asset or feed is unpopulated longer than the persistent entry TTL, or if the contract instance goes uncalled past its lifetime, Soroban moves the entry to archived storage.

If an entry is archived, subsequent calls touching that entry fail with a storage error. Operators can restore archived state via Soroban RPC or the Stellar CLI:

1. **Detect archived state**: Soroban RPC returns an error indicating archived ledger entries when simulating transactions.
2. **Restore via Stellar CLI**:
   ```bash
   # Restore contract instance and code
   stellar contract restore --id <PRICE_GUARD_CONTRACT_ID> --source <OPERATOR_IDENTITY> --network <NETWORK>
   ```
3. **Restore persistent keys**: Ensure the restore footprint includes the archived persistent entry (`DataKey::Source(asset, source_name)`) in a restore transaction before resuming publication. Once restored, regular publishing automatically re-extends TTL.
