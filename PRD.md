# PRD — Ballast

**What it is:** a collateral and liquidity network that lets Stellar anchors and fintechs use
tokenized Treasuries as working capital.
**Combines:** idea 1 (collateral rail), idea 3 (instant exit), idea 2 (intraday repo), idea 5
(LATAM treasury, as the go-to-market).
**Version:** 1.1 · 2026-12-18 (first written 2026-09-16)
**Status:** Draft for build, partly implemented on testnet. Phase 0 (discovery) gates every later phase.
See [Implementation status](#implementation-status) for what exists today.
**Evidence labels:**
- **VERIFIED:** confirmed by the three deep-research runs of 2026-09-16 or the diligence of
  2026-09-09, with sources in §18.
- **REASONED:** follows from verified facts, not checked directly.
- **ASSUMPTION:** a guess to test in Phase 0.

---

## Implementation status

As of **2026-12-18**, checked against the code in this repository. Nothing here is on mainnet: the
contracts and services run on testnet against self-issued test tokens (`RWA1`, `TUSD`), see
[`TESTNET_DEPLOYMENT.md`](TESTNET_DEPLOYMENT.md). The rest of this PRD is the original plan and is
unchanged; where the two disagree, this section and [`ARCHITECTURE.md`](ARCHITECTURE.md) describe what
the code does.

| Status | Meaning |
|---|---|
| **Built** | Implemented and tested as the PRD describes it |
| **Partial** | Part of it exists; the note says which part is missing |
| **Diverged** | Built a different way from the PRD; the note says how |
| **Not started** | No implementation, or only a type or enum variant with nothing behind it |

### Phase 1: Collateral rail (§5)

| Feature | Status | What the code does | Where |
|---|---|---|---|
| Asset onboarding | Partial | `Registry` stores the asset config (issuer, contract, standard, yield type, custody mode, redemption lag, haircut inputs) behind a 48h timelock, but no other contract reads it. Each contract takes its own `configure_asset`. Price sources are configured on `PriceGuard`, not in the registry entry | [`registry`](contracts/registry/src/lib.rs), [`common/src/asset.rs`](contracts/common/src/asset.rs) |
| Pledge | Partial | Escrow mode holds the token in `PledgeVault`. Issuer-lien and custodian-lien modes only record a lien reference (`record_lien`); the issuer calls behind them (`lien-freeze`, `lien-release`) are written against issuer back-office APIs that have not been confirmed with any issuer | [`pledge-vault`](contracts/pledge-vault/src/lib.rs), [`issuer-gateway`](services/issuer-gateway/README.md) |
| Credit line | Built | `open`, `fund`, `draw`, `repay`, `close`, `withdraw_undrawn`; a draw is limited by collateral value after the haircut | [`credit-line`](contracts/credit-line/src/lib.rs) |
| Interest | Built | A fixed `rate_bps` per line accrues over the seconds elapsed between ledger timestamps (not per ledger), and is booked at each draw and repay. Interest goes to the lender (`withdraw_interest`); a separate platform fee goes to a treasury (`claim_fee`) | [`credit-line`](contracts/credit-line/src/lib.rs) |
| Yield pass-through | Partial | Accumulating NAV works, because it only raises the guarded price. `YieldType::Distributing` is a stored value only: nothing credits distributed shares to a position | [`common/src/asset.rs`](contracts/common/src/asset.rs) |
| Margin: bands | Built | Healthy, Warning, MarginCall, Liquidation from per-line thresholds; `poke` records state changes | [`common/src/margin.rs`](contracts/common/src/margin.rs) |
| Margin: webhooks | Built | `margin.state_changed`, `margin.call_issued`, `margin.cured`, `liquidation.started`, signed and retried | [`api/src/webhooks`](services/api/src/webhooks/outbox.ts) |
| Margin: email | Not started | No email is sent anywhere in the repo | – |
| Top-up and cure | Built | The borrower pledges more or repays. The cure window is set per line at `open` (`cureWindowS`, at least one hour); there is no 24h default | [`credit-line`](contracts/credit-line/src/lib.rs) |
| Liquidation | Partial | Only the transfer route works: the keeper arms the breach, waits for a later ledger, calls `CreditLine.liquidate`, then `PledgeVault.liquidate` sends the collateral to the lender. `Redeem` and `Rfq` exist in `LiquidationRoute` and are only copied into the `liquidation_started` event. No Octarine or other RFQ code exists, and issuer redemption (`issuer-gateway` `redeem`) is not called from liquidation | [`keeper cureExpiry`](services/keeper/src/jobs/cureExpiry.ts) |
| Price Guard v1 | Diverged | Median, deviation band and staleness checks are built (see §6.4 below). The issuer's NAV is not signed by the issuer: Ballast's publisher signs what it read from the issuer's API | [`price-guard`](contracts/price-guard/src/lib.rs), [`ARCHITECTURE.md`](ARCHITECTURE.md) |
| Consoles | Built | Borrower: lines, headroom, draw, repay, pledge. Lender: exposure, margin status | [`apps/console`](apps/console/src/pages) |
| Pause | Built | A pauser can set `Draws` (and other scopes) without the timelock. Repayment is never gated, and liquidation is not behind the pause | [`common/src/pause.rs`](contracts/common/src/pause.rs) |
| "Done when": mainnet drawn and repaid 10 times, a cure drill, a liquidation drill | Not started | Testnet only; the mainnet figures are not met. See `scripts/e2e-liquidation.sh` for the testnet liquidation drill | [`scripts`](scripts) |

### Phase 2: Instant exit (§5)

| Feature | Status | What the code does | Where |
|---|---|---|---|
| Exit quote | Built | Guarded price minus `spread_bps`; a quote is good for 60 seconds | [`exit-desk`](contracts/exit-desk/src/lib.rs) |
| Funding | Partial | The desk holds a USDC float that an admin or keeper tops up with `fund`. There is no credit line from a Phase 1 lender secured by the RWA the desk takes in | [`exit-desk`](contracts/exit-desk/src/lib.rs) |
| Settlement | Built | `exit` swaps RWA for USDC atomically and pays any `to` address | [`exit-desk`](contracts/exit-desk/src/lib.rs) |
| Anchor payout hop | Partial | `services/payout-hop` sends the memo payment from the operator account, but nothing calls it: the exit flow does not use it and a real forward has not been run on a network | [`payout-hop`](services/payout-hop/README.md) |
| Desk rebalancing | Not started | There is no job that redeems accumulated RWA or repays a facility; an admin can `withdraw` by hand | – |
| Limits | Built | Per-holder daily cap, desk daily cap and desk inventory cap, per asset | [`exit-desk`](contracts/exit-desk/src/lib.rs) |
| Eligibility | Built | Enforced by the asset's own transfer authorization: an unauthorised holder's transfer reverts | [`exit-desk`](contracts/exit-desk/src/lib.rs) |
| "Done when": $1M cumulative, median under 10 seconds | Not started | Not measured; testnet only | – |

### Phase 3: Intraday and term repo (§5)

| Feature | Status | What the code does | Where |
|---|---|---|---|
| Trade types | Partial | `Intraday`, `Overnight`, `Open` and `Term` (up to 30 days) are accepted, each with a maximum term. An open repo has a fixed unwind date: calling one early is not implemented | [`repo-dvp`](contracts/repo-dvp/src/lib.rs) |
| Leg 1 | Built | `accept_and_settle` moves the RWA and the USDC in one transaction | [`repo-dvp`](contracts/repo-dvp/src/lib.rs) |
| Leg 2 | Built | `unwind` can be called by either party or the keeper at maturity; the keeper has a job for it | [`repoUnwind`](services/keeper/src/jobs/repoUnwind.ts) |
| Margin | Partial | Same bands as Phase 1, `call_margin`, and `top_up` with extra RWA. Variation margin in USDC is not implemented | [`repo-dvp`](contracts/repo-dvp/src/lib.rs), [`repoMargin`](services/keeper/src/jobs/repoMargin.ts) |
| Fail path | Diverged | `default_close` (uncured margin call) and `default_at_maturity` give the lender RWA worth the amount owed at the guarded price with no haircut, and return the surplus units to the borrower. The lender bears any shortfall. The PRD says the lender keeps all the RWA. The module doc at the top of the file describes both paths | [`repo-dvp`](contracts/repo-dvp/src/lib.rs) |
| Legal wrapper | Built | `propose` stores a 32-byte `agreement_hash` | [`repo-dvp`](contracts/repo-dvp/src/lib.rs) |
| Matching | Diverged | The lender proposes terms and the borrower accepts, in the console's repo page. There is no RFQ step or quote request | [`RepoView`](apps/console/src/pages/RepoView.tsx) |
| Yield during repo | Not started | Manufactured payments are not implemented; the contract's module doc lists it as a gap | [`repo-dvp`](contracts/repo-dvp/src/lib.rs) |
| "Done when": 3 counterparties, $10M notional | Not started | Not measured; testnet only | – |

### Architecture (§6)

| Item | Status | What the code does | Where |
|---|---|---|---|
| §6.2 `Registry` | Diverged | Stores configs and roles, with timelocked changes. The other contracts do not read it at runtime; haircuts, thresholds and spreads are set on each contract by its admin. Syncing from `Registry` is open work | [`ARCHITECTURE.md`](ARCHITECTURE.md), [`registry`](contracts/registry/src/lib.rs) |
| §6.2 `PriceGuard`, `PledgeVault`, `CreditLine`, `ExitDesk` | Built | Each exists and is tested. `PriceGuard` exposes `lastprice` as well as `guarded_price`. It does not read third-party SEP-40 contracts: the off-chain service pushes each source | [`contracts`](contracts) |
| §6.2 `RepoDvP` | Diverged | Escrows the RWA for the term. The two USDC legs move straight between the parties' wallets, by token allowance, instead of through the contract. The module doc at the top of the file says so | [`repo-dvp`](contracts/repo-dvp/src/lib.rs) |
| §6.2 48h timelock, pauser skips it | Built | `TIMELOCK_DELAY_SECONDS` is 48 hours; the pauser can only stop things | [`common/src/timelock.rs`](contracts/common/src/timelock.rs) |
| §6.3 Mode A, escrow | Built | `PledgeVault` holds the token | [`pledge-vault`](contracts/pledge-vault/src/lib.rs) |
| §6.3 Mode B, issuer-lien | Partial | The vault records the lien. The issuer-side freeze and clawback go through `issuer-gateway` adapters (Spiko, Etherfuse, Franklin) that are unconfirmed against live issuers | [`issuer-gateway`](services/issuer-gateway/README.md) |
| §6.3 Mode C, custodian-lien | Partial | `CustodyMode::CustodianLien` is recorded like mode B. There is no custodian API or tri-party flow | [`common/src/asset.rs`](contracts/common/src/asset.rs) |
| §6.3 Shared `Custody` contract | Not started | No such contract. `common/src/custody.rs` stores a custody address and nothing reads it | [`common/src/custody.rs`](contracts/common/src/custody.rs) |
| §6.6 Upgrades, 48h timelock | Partial | Only `Registry` and `PriceGuard` can be upgraded in place, through `queue_upgrade` and `execute_upgrade` behind the 48h timelock. `PledgeVault`, `CreditLine`, `ExitDesk` and `RepoDvP` have no upgrade entry point, so a change to them means a new deployment. "Freeze core logic after audit" has not happened: there has been no audit | [`AUDIT_NOTES.md`](contracts/AUDIT_NOTES.md), [`common/src/upgrade.rs`](contracts/common/src/upgrade.rs) |

### Price Guard (§6.4)

| Item | Status | What the code does | Where |
|---|---|---|---|
| Source: issuer NAV | Diverged | Read from the issuer's API (Etherfuse, Spiko) and signed by Ballast's publisher key, which the contract verifies as the registered per-asset key. The issuer does not sign | [`ARCHITECTURE.md`](ARCHITECTURE.md#pricing), [`navSignature.ts`](services/price-guard/src/navSignature.ts) |
| Source: independent feed | Built | RedStone, pushed by the service with `publish_source`. Chainlink is not integrated | [`redstoneAdapter.ts`](services/price-guard/src/adapters/redstoneAdapter.ts) |
| Source: last redemption price | Not started | The contract accepts a source named `redemp`, but nothing publishes one: the indexer only mirrors events. [`docs/runbooks/price-halt.md`](docs/runbooks/price-halt.md) describes it as if it existed | [`price-guard/src/adapters/types.ts`](services/price-guard/src/adapters/types.ts) |
| Source: DEX or RFQ price, monitoring only | Not started | No code reads a DEX or RFQ price | – |
| Rule: fewer than 2 fresh sources | Built | `Degraded`, value held at the last good price | [`price-guard`](contracts/price-guard/src/lib.rs) |
| Rule: sources differ by more than the band | Built | `Degraded` and an alert; the band is per asset (`band_bps`), with no built-in default | [`price-guard`](contracts/price-guard/src/lib.rs) |
| Rule: daily move over the band | Built | Sticky `Halted` until a risk operator calls `confirm_halt_cleared`; a rolling window band (`window_move_band_bps`) is an addition | [`price-halt.md`](docs/runbooks/price-halt.md) |
| Rule: stale source | Built | Per-asset `max_staleness_s`, optionally per source | [`price-guard`](contracts/price-guard/src/lib.rs) |
| Rule: liquidation needs `Ok` and a second read | Built | `poke` flags the breach; `liquidate` needs a later ledger, an `Ok` price and a still-confirmed breach | [`credit-line`](contracts/credit-line/src/lib.rs) |
| Median calculation | Built | Odd count: the middle value. Even count: the two middle values averaged, rounded down | [`price-guard`](contracts/price-guard/src/lib.rs) |
| Collateral value | Built | `units × guarded_price × (1 − haircut)` | [`common/src/risk.rs`](contracts/common/src/risk.rs) |
| Haircut: base and FX add-on | Built | `haircut_base_bps + haircut_fx_bps`, capped at 100% | [`common/src/asset.rs`](contracts/common/src/asset.rs) |
| Haircut: liquidity and concentration add-ons | Not started | The formula has no such terms and no service computes them | – |

### Off-chain services (§6.5)

| Service | Status | What the code does | Where |
|---|---|---|---|
| `api` | Built | REST, SEP-10 login, institution API keys, webhooks, KYB and sanctions gate | [`services/api`](services/api/README.md) |
| `price-guard` | Built | Fetches issuer NAV and RedStone, signs, publishes, alerts on stale or diverging sources | [`services/price-guard`](services/price-guard/src) |
| `indexer` | Partial | Mirrors contract events into `chain_event`. Reading history from the S3 data lake is a stub that throws, so anything older than the RPC's retention window cannot be recovered | [`services/indexer`](services/indexer/README.md) |
| `margin-monitor` | Diverged | Polls `CreditLine.ltv` every 15 seconds (not on price updates) and records `margin_event` rows. It does not call liquidation; the keeper does | [`services/margin-monitor`](services/margin-monitor/README.md) |
| `keeper` | Built | Collateral sync, interest accrual, cure expiry (arms and runs liquidation), repo margin, repo unwind | [`services/keeper`](services/keeper/src/jobs) |
| `issuer-gateway` | Partial | Internal endpoints for authorize, SEP-8 approve, lien freeze and release, redeem; the issuer APIs behind them are unconfirmed | [`services/issuer-gateway`](services/issuer-gateway/README.md) |
| `payout-hop` | Partial | See Phase 2, anchor payout hop | [`services/payout-hop`](services/payout-hop/README.md) |
| `ledger` | Partial | Nightly reconciliation of recorded pledges against `chain_event`, and the journal export. It does not reconcile draws, repayments or balances | [`services/ledger`](services/ledger/README.md) |

### Security and launch (§11)

| Item | Status | What the code does | Where |
|---|---|---|---|
| Mainnet caps ($1M total, $250K per borrower) | Not started | No such limit. `MAX_LIMIT` in `credit-line` is an overflow bound, not a business cap | [`credit-line`](contracts/credit-line/src/lib.rs) |
| Audits, bug bounty, 3-of-5 admin multisig | Not started | Pre-audit; see [`SECURITY.md`](SECURITY.md) and [`contracts/AUDIT_NOTES.md`](contracts/AUDIT_NOTES.md) | – |

---

## 1. Summary

Stellar holds about $4B of tokenized real-world assets, and almost none of it does any work.
Anchors and payment fintechs, meanwhile, lock cash that earns nothing in prefunding accounts at
every corridor endpoint.

Ballast connects the two. An anchor pledges tokenized T-bills or money-market fund shares it
already holds and draws USDC against them. Later, the same engine lets a holder swap an RWA token
for USDC instantly, and lets two parties do a same-day repo.

Ballast writes the contracts, prices the collateral and watches the positions. In the first
phase, a regulated lender partner supplies the USDC, so Ballast does not need a balance sheet to
launch.

It ships in three products on one engine, sold first to Latin American fintechs:

1. the **collateral rail**
2. **instant exit**
3. **intraday repo**

---

## 2. Problem and evidence

### 2.1 Pain statements

> **An anchor or payment fintech** keeps idle cash in prefunding accounts so payouts can settle
> instantly. That cash earns nothing. Its treasury may already hold tokenized T-bills on Stellar,
> but no lender on Stellar accepts them as collateral for a prefunding or FX line. REASONED from
> the prefunding model (VERIFIED in the 2026-09-09 corridor diligence) and the absence of such a
> product (below).

> **A holder of a tokenized money-market fund on Stellar** who needs to pay someone must redeem
> through the issuer on the issuer's schedule, then move the cash. The fund token cannot fund a
> payment directly. REASONED.

> **A lender with idle USDC** has no safe, rule-respecting way on Stellar to lend against
> Treasuries for hours or days. REASONED.

### 2.2 The numbers

| Fact | Value | Status |
|---|---|---|
| RWA value on Stellar | $3.996B on 2026-08-29, up from $868.8M at end-2025 | VERIFIED |
| Largest issuers | Spiko ~$1.55B (39%), Realiz $559M, Tradable $548M, Franklin Templeton $546M, Ondo $535M | VERIFIED |
| Non-US government debt on Stellar | ~$490M; Stellar leads Ethereum in this category (2026-08-20) | VERIFIED |
| RWA used in Blend lending pools | ~$2M, against $127M total Blend TVL | VERIFIED (source is RedStone, which sells oracles) |
| RWA used in Templar vaults | ~$8.4M, against deJAAA, deJTRSY, CETES and USTRY | VERIFIED |
| Total Stellar DeFi TVL | $213M–$259M (sources disagree) | VERIFIED |
| Broadridge tokenized repo (not on Stellar) | $351B per day average, August 2026 | VERIFIED |
| Tokenized MMF as exchange collateral | Binance × Franklin Templeton: BENJI shares stay with Ceffu custody and count as margin; live since Feb 2026 | VERIFIED |

About 99.7% of Stellar's RWA value is outside DeFi. The same assets already serve as collateral
at large scale elsewhere.

### 2.3 Why now

| Clock | Date | Status |
|---|---|---|
| Figure YLDS (SEC-registered yield-bearing dollar) live on Stellar, aimed at LATAM fintechs | 2026-05-05 | VERIFIED |
| Anchorage Digital custodies Etherfuse tokenized CETES on Stellar | 2026-06-15 | VERIFIED |
| RedStone SEP-40 feeds for USDY, deJTRSY, deJAAA and Etherfuse debt | 2026-07/08 | VERIFIED |
| OpenZeppelin RWA Wizard makes SEP-57 / T-REX issuance no-code (testnet) | 2026-08-27 | VERIFIED |
| Stellar RWA value quadrupled in eight months | 2026-08-29 | VERIFIED |
| DTCC plans to connect its tokenization service to Stellar | H1 2027 | VERIFIED |

The assets, custody and price feeds arrived in 2026. Nobody has built the layer that puts them
to work.

### 2.4 What exists, and why it is not this

| Project | What it does | Gap |
|---|---|---|
| **Blend v2** | Isolated lending pools. Each pool admin sets collateral factors; changes wait 7 days | Built for liquid crypto. Collateral value ignores liquidity. The YieldBlox pool lost ~61.3M XLM + 1.01M USDC to a manipulated RWA price. RWA use ~$2M. VERIFIED |
| **Templar** | Lending vaults on six Stellar RWAs (deJAAA, deJTRSY, CETES, USTRY and others), opened 2026-04-01 | Retail/DeFi lending. No anchor credit lines, no issuer-in-the-loop controls, no repo. ~$8.4M. VERIFIED (scope REASONED) |
| **Octarine** (SCF #44, $129,700) | Quote-request (RFQ) secondary liquidity for Stellar RWAs, whitelisted and KYC'd parties | A trading venue. Not credit, not payment exits. **Partner** candidate: a liquidation and exit venue for Ballast. VERIFIED |
| **Huma** | Senior/junior tranche vault for Soroban | Testnet only. Receivables credit, not RWA collateral. VERIFIED |
| **Binance × Ceffu** | Tokenized MMF as off-exchange margin | Exchange margin only. Not on Stellar, not for anchors. VERIFIED |
| **Broadridge DLR, JPMorgan Kinexys** | Institutional tokenized repo | Permissioned bank ledgers. Not on Stellar. VERIFIED (DLR); Kinexys REASONED |
| **Issuer redemption desks** (Spiko, Franklin, Ondo, Etherfuse) | Primary redemption | Run on the issuer's schedule. No credit, no instant exit on Stellar found. REASONED (absence of evidence) |
| **Custodians** (Anchorage, Fireblocks, Copper) | Custody; Anchorage holds CETES tokens | No Stellar collateral programme found. **Partner** candidates. REASONED (absence of evidence) |

The absence of an equivalent product on Stellar was not found by any search. It is not proven.
Phase 0 must confirm it.

---

## 3. Goals and non-goals

### Goals

1. Let an anchor draw USDC against tokenized Treasuries it holds, within one business day of
   onboarding, without the assets leaving issuer-approved accounts.
2. Never lend or liquidate on a single price source. Price RWAs so that the YieldBlox failure
   cannot happen here.
3. Respect every issuer control: authorisation, freeze, clawback, SEP-8 approval and SEP-57
   identity checks. A regulated issuer should be comfortable naming Ballast as an approved holder.
4. Put **$25M of RWA value to work within 12 months of Phase 1 launch** (ASSUMPTION target; see
   §13).
5. Stay out of balance-sheet lending until the product is proven. Capital comes from partners in
   Phase 1.

### Non-goals

- **Issuing tokens.** The OpenZeppelin RWA Wizard covers this.
- **A retail lending market.** Blend and Templar serve retail. Ballast serves businesses.
- **A public AMM or exchange.** Octarine and the classic DEX exist. Ballast routes to them.
- **Cross-chain bridging.** Out of scope for this repo.
- **Reconciliation software for transfer agents.** Out of scope for this repo.
- **Reusable KYC.** This idea was killed on 2026-09-09. Ballast uses partner and issuer KYC.
- **Uncollateralised credit.** Every USDC out is backed by pledged assets.

---

## 4. Users and jobs to be done

| User | Job | Product |
|---|---|---|
| **Anchor / payment fintech treasurer** | "Earn yield on prefunding without losing the ability to pay out instantly." | Collateral rail |
| **Anchor operations lead** | "When a big payout arrives and prefunding is short, get USDC in minutes, not days." | Collateral rail (draw), instant exit |
| **Fintech end user holding YLDS, CETES or USDY** | "Pay someone now from my savings token." | Instant exit, through the anchor |
| **Institutional lender / credit fund** | "Lend USDC against Treasuries with automatic margining and a clear default path." | Collateral rail (lender side), repo |
| **Market maker** | "Borrow USDC overnight against my Treasury inventory." | Repo |
| **RWA issuer** (Spiko, Etherfuse, Franklin, Ondo, Figure) | "More uses for my token, without losing control of who holds it." | All; the issuer is a partner, not a customer |
| **Custodian** (Anchorage-class) | "Offer collateral services on assets I already hold." | Custodian-lien mode (§6.3) |

---

## 5. Product scope by phase

### Phase 0 — Discovery and kill criteria (weeks 0–6)

**The one question:** why is ~$4B of Stellar RWA supply not used in DeFi? Each answer leads
somewhere different:

| Answer | Consequence |
|---|---|
| Issuers restrict transfers and whitelists | Ballast must be issuer-in-the-loop. Issuer-lien mode (§6.3) becomes the default. |
| Missing oracles and risk settings after the USTRY exploit | The Price Guard (§6.4) is the core product. |
| Holders do not want to borrow | **Stop.** This repo's core assumption doesn't hold. |

**Work:**

1. **Interviews.** 3–5 anchors and fintechs (§14 targets), 2 issuers (Spiko, Etherfuse first),
   1 lender, 1 custodian.
2. **Legal memo** covering four questions (counsel, one jurisdiction first):
   - pledge versus title-transfer for tokenized fund shares
   - whether Ballast is a lender or arranger
   - licensing for the lender partner
   - whether issuers can authorise a contract address as a holder
3. **Technical checks** (the §18 "verify" items):
   - How the SAC treats contract balances of `AUTH_REQUIRED` assets.
   - Whether issuers require SEP-8 approval for transfers into a contract.
   - How each target asset pays yield: rising NAV, or distributed shares.
4. **Competitor confirmation:** no live Stellar product for pledged-RWA credit, instant exit or
   repo.

**Exit criteria (all required):**

- 1 anchor signs a letter of intent to pledge at least $500K.
- 1 issuer agrees to authorise Ballast's vault or to run issuer-lien mode.
- 1 lender agrees to fund at least $2M of credit lines.
- The legal memo finds a structure that does not make Ballast a licensed lender in Phase 1.

**Kill criteria:** any exit criterion fails after 10 weeks, or a custodian, issuer or Blend pool
ships anchor collateral lines on Stellar first.

---

### Phase 1 — Collateral rail (months 1–4)

**Scope:** one anchor, one asset, one lender, one custody mode. Testnet by month 2; capped mainnet
by month 4.

| Feature | Detail |
|---|---|
| Asset onboarding | Registry entry per asset: issuer, SAC or SEP-57 contract, yield type, redemption terms, haircut inputs, price sources, custody mode |
| Pledge | Borrower pledges RWA tokens into a Pledge Vault position (escrow mode) or has them locked in place (issuer-lien mode) |
| Credit line | Lender commits a USDC limit to a borrower. Borrower draws and repays up to `collateral value × (1 − haircut)` |
| Interest | Fixed annual rate per line, accrued per ledger. Interest goes to the lender; Ballast's platform fee is taken on top |
| Yield pass-through | Distributed yield (new shares) credited to the borrower's position. Accumulating NAV just raises collateral value |
| Margin | LTV bands: **healthy / warning / margin call / liquidation**. Webhooks and email at each change |
| Top-up and cure | Borrower adds collateral or repays within a cure window (default 24h for MMFs; per asset) |
| Liquidation | After the cure window: issuer redemption to the lender, or transfer of collateral to the lender, or sale via Octarine RFQ. Never an AMM swap |
| Price Guard v1 | Median of issuer NAV and at least one independent feed (RedStone SEP-40). Deviation band and staleness checks (§6.4) |
| Consoles | Borrower: positions, headroom, draw/repay. Lender: exposure, margin status, defaults |
| Pause | A single pauser role can freeze new draws immediately. Liquidations and repayments continue |

**Phase 1 assets, in priority order** (Phase 0 decides):

1. **An EU/US T-bill MMF with a price feed.** Spiko is the largest on Stellar (~$1.55B). Franklin
   BENJI uses native Stellar controls.
2. **USDY.** The RedStone SEP-40 feed is live.
3. **CETES.** Anchorage custody, RedStone feed, and the LATAM wedge. It needs an MXN/USD FX
   haircut.

**Done when:**

- A mainnet anchor has drawn and repaid USDC against pledged RWA at least 10 times.
- One margin call has been cured end to end in a drill.
- A liquidation drill has recovered 100% of principal on testnet, through issuer redemption.

---

### Phase 2 — Instant exit (months 4–7)

**Scope:** RWA token → USDC in one transaction, for holders of Phase 1 assets.

| Feature | Detail |
|---|---|
| Exit quote | Price = Price Guard value × (1 − exit spread). The spread covers funding cost for the issuer redemption lag plus a risk buffer |
| Funding | USDC comes from a Ballast Exit Facility: a credit line from the Phase 1 lender, secured by the RWA tokens the desk takes in |
| Settlement | Atomic Soroban swap. The holder's RWA goes to the desk; USDC goes to the holder (or straight to an anchor payout, below) |
| Anchor payout hop | Contract accounts cannot pay anchors or exchanges that need a memo from a G-address (VERIFIED 2026-09-09). Payouts to anchors go through an operator G-account hop with the memo |
| Desk rebalancing | The desk redeems accumulated RWA with the issuer on its schedule and repays the facility |
| Limits | Per-holder and per-day caps; total desk inventory cap tied to facility size |
| Eligibility | Holder must already be authorised for the asset. Exit never lets an unapproved party receive or hold RWA |

**Done when:** at least $1M of cumulative exits, a median quote-to-settlement time under 10
seconds, and zero exits priced outside the Price Guard band.

---

### Phase 3 — Intraday and term repo (months 7–11)

**Scope:** two-party repo of RWA tokens against USDC, with atomic delivery-versus-payment (DvP)
on both legs.

| Feature | Detail |
|---|---|
| Trade types | Intraday (same-day unwind), overnight, open (callable), term (up to 30 days) |
| Leg 1 | Atomic: RWA from seller to buyer, USDC from buyer to seller. Both legs settle in one transaction or neither does |
| Leg 2 | Scheduled unwind: USDC plus repo interest back, RWA back. Either party can trigger it at maturity; a keeper triggers it if both are absent |
| Margin | Same bands as Phase 1. Variation margin in USDC or extra RWA |
| Fail path | If the cash borrower fails leg 2, the cash lender keeps the RWA (title transfer) and the remaining margin is settled |
| Legal wrapper | A GMRA-style master agreement signed off-chain; the contract references its hash |
| Matching | Phase 3 matches bilaterally through RFQ in the lender console. A multi-party book is out of scope |
| Yield during repo | Manufactured payment: yield paid on the RWA during the term is passed back to the original owner |

**Done when:**

- At least 3 counterparties are live.
- At least $10M of cumulative notional has been traded.
- There have been no failed leg-2 unwinds without a margin cure.

---

### Phase 4 — LATAM treasury bundle (from month 4, in parallel)

**Scope:** package the three products for Brazilian, Mexican and Argentine fintechs. This is a
go-to-market track, not a separate engine.

| Feature | Detail |
|---|---|
| Asset set | CETES, TESOURO (Etherfuse), YLDS (Figure), plus the Phase 1 USD MMF |
| FX-aware haircuts | Local-currency collateral against USDC credit adds an FX volatility haircut and a currency-mismatch cap |
| Treasury view | One dashboard: yield earned, credit headroom, exit capacity |
| Local payouts | Instant exit into local stablecoins through anchors, where they exist (ASSUMPTION: availability per market to be checked) |
| Onboarding kit | Checklist for the fintech's regulator: what it holds, where it is custodied, how it is valued |

**Done when:** 3 LATAM fintechs have live treasury bundles and at least $5M of pledged local
sovereign debt.

---

## 6. Architecture

### 6.1 System diagram

```mermaid
flowchart LR
  subgraph users["Users"]
    borrower["Anchor / fintech<br/>borrower console"]
    lender["Lender<br/>lender console"]
    holder["RWA holder<br/>via anchor app"]
  end

  subgraph offchain["Ballast services"]
    api["API + webhooks"]
    guard["Price Guard service<br/>NAV ingest, feeds, bands"]
    monitor["Margin monitor + keeper"]
    gateway["Issuer gateway<br/>auth, SEP-8, lien requests"]
    indexer["Indexer<br/>CAP-67 events via RPC"]
    db[("Postgres<br/>positions, audit log")]
  end

  subgraph soroban["Stellar / Soroban"]
    registry["Registry<br/>assets, roles, params"]
    oracle["PriceGuard contract<br/>SEP-40 compatible"]
    vault["PledgeVault"]
    credit["CreditLine"]
    exit["ExitDesk"]
    repo["RepoDvP"]
    rwa["RWA tokens<br/>SAC or SEP-57"]
    usdc["USDC SAC"]
  end

  subgraph external["Partners"]
    issuer["Issuer<br/>NAV, authorisation, redemption"]
    feeds["RedStone SEP-40<br/>(Chainlink when live)"]
    octarine["Octarine RFQ"]
    custodian["Custodian"]
  end

  borrower --> api
  lender --> api
  holder --> api
  api --> vault & credit & exit & repo
  guard --> oracle
  issuer --> guard
  feeds --> guard
  feeds --> oracle
  vault & credit & exit & repo --> registry
  vault & credit & exit & repo --> oracle
  vault --> rwa
  credit --> usdc
  exit --> rwa & usdc
  repo --> rwa & usdc
  indexer --> db
  monitor --> credit & repo
  monitor --> db
  gateway --> issuer
  monitor -. "liquidation sale" .-> octarine
  custodian -. "custodian-lien mode" .-> gateway
```

### 6.2 Contracts (Soroban, Rust)

| Contract | Responsibility | Holds funds? |
|---|---|---|
| `Registry` | Asset configs, haircut parameters, role addresses (admin, pauser, keeper, price publisher), timelocked changes | No |
| `PriceGuard` | Stores issuer-signed NAV, reads independent SEP-40 feeds, exposes a guarded `price()` that returns a value **plus a status** (`Ok`, `Degraded`, `Halted`). Also exposes the SEP-40 interface so other protocols can use it | No |
| `PledgeVault` | One position per (borrower, asset). Escrow mode holds RWA; issuer-lien mode records a lien on tokens held elsewhere | Escrow mode: RWA |
| `CreditLine` | Lender commitments, draws, repayments, interest accrual, LTV computation, margin state machine, liquidation entry point | USDC in transit only |
| `ExitDesk` | Quotes and settles RWA → USDC swaps within caps, drawing on the exit facility | RWA inventory, USDC float |
| `RepoDvP` | Repo trades: atomic leg 1, scheduled leg 2, margin, fail handling | RWA and USDC during term |

All contracts follow the same conventions:

- `require_auth` on every user action
- single-purpose admin functions
- a 48-hour timelock on parameter changes
- a pauser that skips the timelock but can only **stop** things, never move funds

### 6.3 Custody modes

The research showed regulated issuers on Stellar prefer native asset controls (BENJI uses
authorisation and clawback, with no custom contract; VERIFIED). Ballast supports three modes so
it can work with however an issuer operates.

| Mode | How collateral is held | How default works | Needs | Best for |
|---|---|---|---|---|
| **A. Escrow** | RWA moves into `PledgeVault` (a contract address) | Vault transfers to the lender or redeems | Issuer authorises the vault contract as a holder (SAC `set_authorized` or SEP-57 `verify_identity` registration) | Assets whose issuer can authorise a contract |
| **B. Issuer-lien** | RWA stays in the borrower's account. The issuer downgrades the trustline to `AUTHORIZED_TO_MAINTAIN_LIABILITIES` (can hold, cannot send) | Issuer claws back to the lender or redeems on Ballast's signed instruction | Issuer API or signer integration per pledge and release | Issuers that won't authorise contracts but will act on instructions |
| **C. Custodian-lien** | RWA sits with a qualified custodian (Anchorage-class) under a tri-party agreement. Ballast records the lien on-chain | Custodian delivers to the lender on Ballast's instruction | Tri-party legal agreement; custodian API | Institutions whose policy requires a qualified custodian; mirrors Binance/Ceffu |

**Default:** mode A where the issuer allows it, because it is the only mode with on-chain
enforcement. Mode B is the Phase 0 fallback. Mode C is Phase 2+ and led by a partner.

**SEP-57 note (VERIFIED):** under the OpenZeppelin RWA suite, every transfer checks
`verify_identity` on sender and receiver and runs `can_transfer` on the compliance contract.
There is no exemption for contracts, so `PledgeVault`, `ExitDesk` and `RepoDvP` each need a
registered identity with valid claims from the issuer's trusted claim issuers.

Uniswap v4's permissioned pools show a cleaner route: one adapter contract is registered once and
the other contracts keep internal balances. Ballast will use a single `Custody` contract behind
all three to keep issuer onboarding to one identity per asset. REASONED.

### 6.4 Price Guard

Why this is the core: the 2026-02-22 YieldBlox exploit used a manipulated Reflector DEX price for
USTRY to borrow about 61.3M XLM and 1.01M USDC from a Blend pool (VERIFIED). A thinly traded RWA
has a DEX price anyone can move. Ballast never lends against it or liquidates on it.

**Inputs, per asset:**

| Source | Role | Weight in median |
|---|---|---|
| Issuer NAV, signed by the issuer's key or published on a verified endpoint | Primary | 1 |
| Independent SEP-40 feed (RedStone today; Chainlink Data Feeds when live on Stellar) | Check | 1 |
| Last redemption price observed from issuer redemptions (indexer) | Check | 1 |
| DEX or RFQ price (classic DEX, Octarine) | **Monitoring only**, never used in the value | 0 |

**Rules:**

| Rule | Action |
|---|---|
| Fewer than 2 fresh sources | `Degraded`: no new draws, exits or repos. Existing positions keep the last good price |
| Any two sources differ by more than the asset's band (default 50 bps for USD MMFs, 150 bps for EM sovereign debt; ASSUMPTION) | `Degraded`, and an alert |
| Price moves more than the daily band against its own last value (default 1% for MMFs) | `Halted`: no liquidations until a human confirms. Draws paused |
| NAV older than its schedule plus grace (e.g. daily NAV + 6h) | Source counted as stale |
| Liquidation | Only allowed at `Ok` status **and** if a second price read, at least 1 ledger later, still confirms the breach |

The status is part of every price read, so contracts cannot accidentally use a degraded price.

**Median calculation:**
For an odd count of fresh sources, the median is the middle value of the sorted sources. For an even count, the median is the average of the two middle values rounded down (`(mid_left + mid_right) / 2`). This conservative rounding down prevents valuing collateral favourably for borrowers when independent sources diverge within the permitted band.

**Collateral value:**

```
collateral_value = units × guarded_price × (1 − haircut)
haircut          = base(asset_class)
                 + liquidity_addon(redemption_lag_days, daily_redemption_cap_use)
                 + fx_addon(collateral_ccy ≠ loan_ccy)
                 + concentration_addon(position_share_of_asset_supply)
```

**Starting haircuts** (ASSUMPTION; set with the lender partner in Phase 0):

| Asset class | Base | Typical total |
|---|---|---|
| USD government MMF, daily liquidity | 2% | 3–5% |
| Short-dated US Treasury token | 3% | 4–7% |
| EUR government MMF against USD loan | 2% + FX | 8–12% |
| EM sovereign bills (CETES, TESOURO) against USD loan | 5% + FX | 20–30% |

The **liquidity add-on is where the research's gap on liquidity-aware collateral lives**. No
lending protocol anywhere was found to adjust collateral for real liquidity (VERIFIED absence
across Blend and Morpho). Ballast computes it off-chain from indexer data:

- redemption queue
- turnover
- holder concentration

It publishes the add-on to `Registry` through the timelock. Emergency increases skip the
timelock; decreases never do.

### 6.5 Off-chain services (TypeScript)

| Service | Job |
|---|---|
| `api` | REST and webhooks for consoles and integrators; SEP-10 auth for Stellar accounts, plus API keys for institutions |
| `price-guard` | Pulls issuer NAV and feeds, signs and pushes updates to `PriceGuard` |
| `indexer` | CAP-67 events and contract events over Stellar RPC; S3 data lake for backfill (RPC keeps about 7 days; VERIFIED) |
| `margin-monitor` | Recomputes LTV on every price update and position event; drives the margin state machine; calls liquidation |
| `keeper` | Submits scheduled transactions: repo leg 2, interest accrual checkpoints, cure-window expiries |
| `issuer-gateway` | Requests authorisation, SEP-8 approvals, lien freeze and release, redemptions; one adapter per issuer |
| `payout-hop` | Operator G-account that forwards USDC to anchors with the required memo |
| `ledger` | Postgres double-entry books mirroring on-chain state; nightly on-chain vs. database reconciliation |

### 6.6 Key technical decisions

| Decision | Choice | Why |
|---|---|---|
| Chain | Stellar mainnet, Soroban contracts | The assets and anchors are here |
| Contract language | Rust, `soroban-sdk`, OpenZeppelin Stellar contracts where they apply | OZ identity and access modules are audited building blocks |
| Services | TypeScript, pnpm + Turborepo monorepo | Shared packages (`network-config`, `observability`) keep services consistent |
| Database | Postgres (not Convex) | A credit product needs double-entry books, point-in-time queries and auditor access |
| Price | Median of independent sources with status | The YieldBlox lesson |
| Liquidation | Issuer redemption or transfer in kind first; RFQ sale second; AMM never | Thin RWA markets cannot absorb forced sales |
| Custody | Mode A default, one shared `Custody` contract identity | Fewest issuer approvals, on-chain enforcement |
| Upgrades | Upgradeable contracts behind a 48h timelock and multisig admin in Phases 1–2; freeze core logic after audit | Credit logic will change early; users need notice |
| Capital | Partner-funded in Phase 1; Ballast facility in Phase 2; SEP-56 LP vault only in Phase 4+ and only if counsel clears it | Pool shares are probably securities (REASONED) |

---

## 7. Data model (Postgres)

```sql
-- Assets and parameters
asset (
  id uuid pk, code text, issuer_g text, contract_c text,
  standard text check (standard in ('classic_sac','sep57')),
  yield_type text check (yield_type in ('accumulating','distributing')),
  custody_mode text check (custody_mode in ('escrow','issuer_lien','custodian_lien')),
  ccy text, redemption_lag_days int, redemption_daily_cap numeric,
  nav_schedule text, price_band_bps int, daily_move_band_bps int,
  haircut_base_bps int, haircut_fx_bps int, status text, created_at timestamptz
)
asset_param_change (id, asset_id fk, field, old, new, queued_at, executes_at, tx_hash, executed_at)

-- Parties
party (id uuid pk, kind text check (kind in ('borrower','lender','holder','issuer','custodian','keeper')),
       legal_name, jurisdiction, kyb_status, kyb_provider, kyb_ref, created_at)
party_account (party_id fk, stellar_account text, role text, verified_at)

-- Credit
credit_line (id uuid pk, lender_id fk, borrower_id fk, loan_ccy text, limit numeric,
             rate_bps int, fee_bps int, cure_window_s int, status text, contract_line_id text,
             agreement_hash text, opened_at, closed_at)
pledge (id uuid pk, credit_line_id fk, asset_id fk, units numeric, custody_mode text,
        contract_position_id text, lien_ref text, status text, created_at)
draw (id, credit_line_id fk, amount, tx_hash, ledger, created_at)
repayment (id, credit_line_id fk, principal, interest, tx_hash, ledger, created_at)
margin_event (id, credit_line_id fk, from_state, to_state, ltv_bps, price_snapshot_id fk, created_at)
liquidation (id, credit_line_id fk, route text check (route in ('redeem','transfer','rfq')),
             units, proceeds, shortfall, tx_hashes text[], started_at, completed_at)

-- Price
price_observation (id, asset_id fk, source text, value numeric, observed_at, signature, stale bool)
price_snapshot (id, asset_id fk, guarded_value numeric, status text, sources jsonb, ledger, created_at)

-- Exit
exit_quote (id, holder_id fk, asset_id fk, units, price, spread_bps, usdc_out, expires_at, status)
exit_fill (id, quote_id fk, tx_hash, payout_route text, payout_memo text, created_at)

-- Repo
repo_trade (id uuid pk, cash_lender_id fk, cash_borrower_id fk, asset_id fk, units, cash_amount,
            rate_bps, kind text check (kind in ('intraday','overnight','open','term')),
            start_ledger, maturity_at, agreement_hash, status, leg1_tx, leg2_tx)
repo_margin_call (id, trade_id fk, amount, ccy, due_at, cured_at)

-- Books and audit
journal_entry (id, ref_type, ref_id, account, debit, credit, ccy, created_at)
audit_log (id, actor, action, payload jsonb, tx_hash, created_at)
chain_event (id, ledger, tx_hash, contract, topic, data jsonb, ingested_at)
reconciliation_run (id, scope, started_at, breaks int, report jsonb)
```

Every row that reflects on-chain state stores the `tx_hash` and ledger that produced it. The
nightly `reconciliation_run` compares Postgres books against contract state and CAP-67 events.
Any break pages the on-call engineer.

---

## 8. Contract interfaces (v1 sketch)

```rust
// Registry
fn asset(e: Env, asset: Address) -> AssetConfig;
fn queue_param(e: Env, admin: Address, asset: Address, change: ParamChange) -> u64; // 48h
fn execute_param(e: Env, id: u64);
fn raise_haircut_now(e: Env, risk: Address, asset: Address, add_bps: u32); // increase only, no timelock
fn pause(e: Env, pauser: Address, scope: PauseScope);   // stops new draws/exits/repos only
fn unpause(e: Env, admin: Address, scope: PauseScope);  // timelocked

// PriceGuard  (also implements SEP-40 lastprice/price for external readers)
fn publish_nav(e: Env, publisher: Address, asset: Address, value: i128, ts: u64, sig: BytesN<64>);
fn guarded_price(e: Env, asset: Address) -> GuardedPrice; // { value, status: Ok|Degraded|Halted, ts, sources }
fn confirm_halt_cleared(e: Env, risk: Address, asset: Address);

// PledgeVault
fn pledge(e: Env, borrower: Address, line: u64, asset: Address, units: i128);
fn release(e: Env, borrower: Address, line: u64, asset: Address, units: i128); // only if LTV stays healthy
fn record_lien(e: Env, gateway: Address, line: u64, asset: Address, units: i128, lien_ref: Bytes); // modes B/C

// CreditLine
fn open(e: Env, lender: Address, borrower: Address, limit: i128, rate_bps: u32, cure_s: u64, agreement: BytesN<32>) -> u64;
fn fund(e: Env, lender: Address, line: u64, amount: i128);
fn draw(e: Env, borrower: Address, line: u64, amount: i128, to: Address);
fn repay(e: Env, payer: Address, line: u64, amount: i128);
fn ltv(e: Env, line: u64) -> LtvView;           // { debt, collateral_value, ltv_bps, state, price_status }
fn poke(e: Env, line: u64) -> MarginState;      // anyone; moves the state machine
fn liquidate(e: Env, keeper: Address, line: u64, route: LiquidationRoute);

// ExitDesk
fn quote(e: Env, asset: Address, units: i128) -> ExitQuote;
fn exit(e: Env, holder: Address, asset: Address, units: i128, min_usdc: i128, to: Address) -> i128;

// RepoDvP
fn propose(e: Env, cash_lender: Address, terms: RepoTerms) -> u64;
fn accept_and_settle(e: Env, cash_borrower: Address, id: u64); // atomic leg 1
fn unwind(e: Env, caller: Address, id: u64);                     // leg 2
fn call_margin(e: Env, keeper: Address, id: u64);
fn default_close(e: Env, keeper: Address, id: u64);
```

### Invariants (property tests and audit targets)

1. **Never over-lent.** `draw` fails if post-draw LTV exceeds the healthy threshold using the
   `guarded_price` at status `Ok`.
2. **No draws on a bad price.** No draw, exit or new repo proceeds unless price status is `Ok`.
3. **No quick liquidation.** No liquidation without an `Ok` price confirmed on two reads at least
   1 ledger apart, and an expired cure window.
4. **Collateral is released in only two ways:** `release` with healthy post-release LTV, or
   `liquidate`. Nothing else can move RWA out of `PledgeVault`.
5. **Pausing cannot move funds.** `pause` blocks new risk only. Repayment, cure and liquidation
   always work while paused.
6. **The admin cannot move user funds.** No admin function can send pledged RWA or lender USDC
   to an arbitrary address.
7. **Repo legs are atomic.** Leg 1 settles both assets or neither.
8. **Issuer controls stay intact.** Every RWA transfer out of a Ballast contract goes to an address
   the issuer has authorised. If the target is not authorised, the transfer reverts; it is never
   routed somewhere else.
9. **Books match the chain.** Sum of positions in Postgres equals contract balances per asset at
   each reconciliation. A mismatch is a P1 incident.

---

## 9. API (v1)

This section lists every route `services/api` registers, as of the code in `services/api/src/routes` and `services/api/src/server.ts`. A test, `services/api/src/__tests__/prd-routes.test.ts`, fails when a route is added, removed or renamed without this list changing. The request and response bodies of the transaction-building routes are described in the OpenAPI document the service serves at `GET /v1/openapi.json`; that document does not yet cover the read, auth, webhook or API-key routes.

Routes marked **Added** are not in the original design. Routes marked **Differs** behave differently from the original design; the differences are listed below the route list.

### Authentication

| Who | How |
|---|---|
| A Stellar account | SEP-10. `POST /v1/auth/challenge` returns a challenge transaction; the wallet signs it; `POST /v1/auth/token` verifies it and returns a session JWT, sent as `Authorization: Bearer <token>`. Single-signer accounts only |
| An institution | An API key with an HMAC signature: headers `x-api-key`, `x-timestamp`, `x-nonce` and `x-signature`. The signature covers the method, path, query and a hash of the body; the timestamp bounds replay and each nonce is single use |
| Nobody | Routes marked *public* below need no credentials |

Every other route needs one of the first two, and acts only for the calling party.

### Routes

```
Auth
POST   /v1/auth/challenge                          public   SEP-10 challenge transaction for an account            Added
POST   /v1/auth/token                              public   signed challenge → session JWT                         Added
POST   /v1/auth/dev-login                          public   JWT for a linked account with no proof of key          Added
                                                            ownership. Registered only when ENABLE_DEV_LOGIN=true;
                                                            the service refuses to start with it in production

API keys (session only: an API key cannot manage API keys)
POST   /v1/api-keys                                         create a key; the secret is shown once                 Added
GET    /v1/api-keys                                         list the caller's keys                                 Added
DELETE /v1/api-keys/{keyId}                                 revoke a key                                           Added

Assets and prices
GET    /v1/assets                                  public   supported assets, haircuts, price status
GET    /v1/assets/{id}/price                       public   guarded price, sources, status, history
                                                            (?limit= 1-500, default 50; ?from= ?to=)
GET    /v1/public/markets                          public   every asset's on-chain guarded price next to the       Added
                                                            latest raw reading from each source

Parties and compliance
GET    /v1/parties/by-account/{account}                     the onboarded party behind a G-address                 Added
GET    /v1/compliance/status                                the caller's own compliance standing                   Added

Credit lines
POST   /v1/credit-lines                                     lender opens a line for a borrower; unsigned XDR
GET    /v1/credit-lines/{id}                                limit, drawn, rate, state; the contract's own view
                                                            once the line is on-chain
POST   /v1/credit-lines/{id}/fund                           lender funds the line; unsigned XDR                    Added
POST   /v1/credit-lines/{id}/withdrawals                    lender withdraws undrawn funds or interest;            Added
                                                            unsigned XDR
POST   /v1/credit-lines/{id}/pledges                        borrower pledges collateral; unsigned XDR
DELETE /v1/credit-lines/{id}/pledges/{pledgeId}             release; unsigned XDR if the line stays Healthy
POST   /v1/credit-lines/{id}/draws                          borrower draws; unsigned XDR                           Differs
POST   /v1/credit-lines/{id}/repayments                     borrower repays; unsigned XDR. `amount` is a cap:
                                                            the contract applies min(amount, owed)
POST   /v1/credit-lines/{id}/close-liquidation              lender closes a liquidated line; unsigned XDR          Added

Exit desk
POST   /v1/exit/quotes                                      { asset, units } → price, spread, USDC out, expiry
POST   /v1/exit/quotes/{id}/execute                         unsigned XDR; `minUsdcOut` may not be below 99% of     Differs
                                                            the quote

Repo
POST   /v1/repo/proposals                                   terms → trade id and unsigned XDR
POST   /v1/repo/proposals/{id}/accept                       unsigned XDR for atomic leg 1
POST   /v1/repo/trades/{id}/unwind                          unsigned XDR for leg 2
POST   /v1/repo/trades/{id}/top-ups                         cash borrower adds collateral to cure a margin call;   Added
                                                            unsigned XDR

Transactions
POST   /v1/tx/submit                                        takes the signed envelope back, submits it, waits for  Added
                                                            the result and applies it to the books
GET    /v1/tx/{hash}                                        status of a transaction this API built for the caller  Added
POST   /v1/tx/{hash}/settle                                 applies the result of a transaction the caller         Added
                                                            submitted some other way, or whose submit timed out

Positions and reports
GET    /v1/positions?party=                                 the caller's credit lines, pledges, exit quotes and
                                                            repo trades. `party` must be the caller
GET    /v1/reports/daily                                    the caller's margin events, liquidations, draws and    Differs
                                                            repayments, with price snapshots (?date= or ?from=
                                                            &to=, at most 31 days; ?format=json|csv)

Webhooks
GET    /v1/webhooks/events                                  the event names that can be subscribed to              Added
POST   /v1/webhooks/subscriptions                           register an https endpoint and its events; the         Added
                                                            signing secret is shown once
GET    /v1/webhooks/subscriptions                           list the caller's subscriptions                        Added
PATCH  /v1/webhooks/subscriptions/{id}                      change a subscription                                  Added
DELETE /v1/webhooks/subscriptions/{id}                      deactivate a subscription; its history is kept         Added
GET    /v1/webhooks/subscriptions/{id}/deliveries           delivery attempts for a subscription                   Added
POST   /v1/webhooks/subscriptions/{id}/rotate-secret        new signing secret, returned once; the old one signs   Added
                                                            alongside it for 24 h
POST   /v1/webhooks/deliveries/{id}/redeliver               put a dead-lettered delivery back in the queue         Added

Service
GET    /v1/openapi.json                            public   OpenAPI 3.1 document for the transaction-building      Added
                                                            routes
GET    /healthz                                    public   liveness                                               Added
GET    /readyz                                     public   readiness                                              Added
```

A route that returns unsigned XDR answers `201` with `{ xdr, txHash }` and, where one was created, the id of the new record. Nothing has happened on-chain at that point. The caller signs the envelope and either sends it back through `POST /v1/tx/submit` or submits it some other way and then calls `POST /v1/tx/{hash}/settle`.

### Where the API differs from the original design

- **`POST /v1/credit-lines/{id}/draws`** returns unsigned XDR only. The optional payout to an anchor with a memo is not part of this route.
- **`POST /v1/exit/quotes/{id}/execute`** returns unsigned XDR only. There is no server-side payout hop to an anchor on this route. One quote can have only one pending execute at a time.
- **`GET /v1/reports/daily`** covers margin events, liquidations, draws, repayments and price snapshots for the caller's own lines. It does not include positions, marks or P&L. It takes a single `date` or a `from`/`to` range of at most 31 days, and refuses a report of more than 10,000 rows.
- **`GET /v1/positions`** returns only the caller's own book: `party` must be the caller's party id.
- **Submission is a route of its own.** The original design returned unsigned XDR and left submission to the caller. The API now also takes the signed envelope back (`/v1/tx/submit`) so it can apply the result to its books, and only for transactions it built for that caller. It is not a general relay.
- **The lender's side has routes.** `fund`, `withdrawals` and `close-liquidation` exist because the contract has those lender-authorized functions and there was no other way to reach them through the API.

### Webhooks

Deliveries are HMAC-signed and retried with backoff. A delivery that exhausts its retries is dead-lettered and can be queued again with `POST /v1/webhooks/deliveries/{id}/redeliver`.

| Event | Status |
|---|---|
| `price.status_changed` | Deliverable |
| `margin.state_changed` | Deliverable |
| `margin.call_issued` | Deliverable |
| `margin.cured` | Deliverable |
| `liquidation.started` | Deliverable |
| `liquidation.completed` | Deliverable |
| `exit.filled` | Deliverable |
| `repo.leg1_settled` | Deliverable |
| `repo.unwind_due` | Reserved: nothing emits it yet, so it cannot be subscribed to |
| `repo.defaulted` | Reserved: nothing emits it yet, so it cannot be subscribed to |

`GET /v1/webhooks/events` returns the deliverable names. The list in code is `DELIVERABLE_WEBHOOK_EVENTS` in `packages/domain-types/src/webhook.ts`.

### Not yet

Planned in the original design and not served today:

- A payout to an anchor, with a memo, as part of a draw.
- A server-side payout hop to an anchor as part of an exit.
- Positions, marks and P&L in the daily report.
- The `repo.unwind_due` and `repo.defaulted` webhook events.
- Multi-signature accounts at login: SEP-10 verification is single-signer.
- An OpenAPI description of the read, auth, webhook and API-key routes.

Ballast never holds customer signing keys. Every state change the customer initiates returns
unsigned XDR for them to sign. The only exceptions are the keeper and the payout hop, which are
operator keys held in KMS.

---

## 10. Legal, regulatory and custody position

All ASSUMPTION until the Phase 0 legal memo.

| Phase | Ballast's role | What that should avoid | Who carries the licence |
|---|---|---|---|
| 1 | Technology provider and collateral agent. Writes contracts, prices, monitors, instructs on default | Ballast is not the lender and does not hold USDC | The lender partner |
| 2 | Operator of an exit facility funded by a lender | Buying RWA tokens at a discount may count as dealing in securities | Counsel; possibly done through a licensed partner's entity |
| 3 | Venue or arranger for bilateral repo | Could count as operating a trading venue or ATS | Counsel; bilateral RFQ only, no multi-party order book |
| 4+ | LP vault manager | Pool shares are probably securities | Only with a registered or exempt structure |

**Non-negotiables:**

- **KYB for every party.** Through the lender partner's programme or an established provider. No
  new KYC product (the killed idea).
- **Sanctions screening** on every account before any authorisation request to an issuer.
- **Travel Rule data** for USDC transfers above thresholds, in the corridor partner's format.
- **Master agreements** (credit agreement, pledge agreement, GMRA-style repo) signed off-chain,
  with their hash stored on-chain.
- **Issuer eligibility rules override Ballast rules.** If an issuer's register says a party is not
  eligible, Ballast refuses to act, even mid-liquidation. The collateral then goes to the lender
  through issuer redemption.

---

## 11. Security

| Area | Control |
|---|---|
| Audits | Two independent audits before mainnet: contracts, and Price Guard economics. Re-audit on any change to `CreditLine`, `PledgeVault` or `RepoDvP` |
| Admin | 3-of-5 multisig; 48h timelock on parameters and upgrades; separate pauser key |
| Operator keys | Keeper, price publisher and payout hop in KMS; each with the narrowest role; balances capped and monitored |
| Price | §6.4 guard. Publisher key compromise is limited because one source cannot move the median outside the band |
| Mainnet caps | Phase 1: $1M total credit, $250K per borrower. Raised only after 30 days without incident, through the timelock |
| Testing | Unit and property tests for every invariant in §8; fork tests against mainnet state; Price Guard fuzzing with adversarial price paths, including a replay of the USTRY manipulation |
| Drills | Monthly: margin call → cure; liquidation via redemption; price source outage; pauser use; key rotation |
| Bug bounty | From mainnet launch; scope: contracts and Price Guard |
| Monitoring | Alerts: price `Degraded`/`Halted`, any line in margin call, keeper balance low, reconciliation break, RPC lag > 60s. A `Halted` alert is handled with the [PriceGuard halt runbook](docs/runbooks/price-halt.md) |

---

## 12. Pricing and unit economics

| Product | Payer | Model | Starting point (ASSUMPTION) |
|---|---|---|---|
| Collateral rail | Borrower, through the rate | Platform fee on drawn balance | 50–100 bps a year on drawn USDC |
| Collateral rail | Lender | Collateral-agent fee | 10–25 bps a year on committed limit |
| Instant exit | Holder | Exit spread | 10–40 bps for USD MMFs; more for EM debt |
| Repo | Cash borrower | Fee on notional | 2–5 bps per trade + 5–10% of the repo interest |
| Price Guard | Other protocols (Blend pools, Templar) | Data licence for the SEP-40 guarded feed | $1–3K a month per protocol |

### Illustrative anchor

**Assumptions:** a 4% T-bill yield and a 7% credit line rate. Both are to be confirmed; neither is
a verified market figure.

- **Today:** the anchor keeps $5M of prefunding in cash, earning 0%.
- **With Ballast:** it holds $5M in a tokenized T-bill MMF earning $200K a year. It keeps a $4.75M
  credit line (5% haircut) and draws on average $1M for an average of 60 days a year.
  - Interest cost: $1M × 7% × 60/365 ≈ $11.5K.
  - Ballast fee on that drawn balance at 75 bps: ≈ $1.2K.
- **Net benefit to the anchor:** ≈ $187K a year.
- **Ballast revenue from this anchor:** ≈ $1.2K (borrower) + $4.75M × 15 bps ≈ $7.1K (lender) ≈
  **$8.3K a year**.

**Conclusion:** per-anchor revenue is small. Ballast needs about **$250M of committed lines, or
exit and repo volume**, to reach $1M+ ARR from this product alone. Repo and exit spreads on
turnover scale better than fees on credit lines. REASONED.

That is why the three products are one company, and why Phase 3 matters.

---

## 13. Metrics and SLOs

**North star:** RWA value put to work. That is pledged collateral plus exit volume over the
trailing 30 days plus average repo notional outstanding, in USD.

| Metric | Phase 1 (month 4) | Phase 2 (month 7) | Phase 3 (month 11) | Month 16 |
|---|---|---|---|---|
| RWA value put to work | $1M | $5M | $15M | $25M |
| Active borrowers | 1 | 3 | 6 | 10 |
| Assets onboarded | 1 | 2 | 4 | 6 |
| Lenders / cash providers | 1 | 1 | 3 | 5 |
| Principal loss | 0 | 0 | 0 | 0 |
| Price status `Ok` time per asset | ≥ 99% | ≥ 99.5% | ≥ 99.5% | ≥ 99.5% |
| Margin state computed after price update | < 1 ledger | < 1 ledger | < 1 ledger | < 1 ledger |
| Exit quote-to-settlement median | — | < 10 s | < 10 s | < 10 s |
| Reconciliation breaks unresolved > 24h | 0 | 0 | 0 | 0 |
| API availability | 99.5% | 99.9% | 99.9% | 99.9% |

Targets are ASSUMPTION and should be reset after Phase 0 interviews.

---

## 14. Go-to-market

**First customers** (targets; their Stellar activity was VERIFIED on 2026-09-09 or 2026-09-16,
their interest is ASSUMPTION):

| Type | Targets | Why |
|---|---|---|
| Anchors / fintechs (borrowers) | Anclap (Argentina), Cowrie and NGNC (Nigeria), nTokens, Zeam (Brazil) | LATAM ones fit Phase 4 |
| Issuers (partners) | Spiko, Etherfuse, Franklin Templeton, Figure, Ondo | Largest or most LATAM-relevant RWAs on Stellar |
| Custodian (partner) | Anchorage Digital | Already custodies Etherfuse CETES on Stellar |
| Liquidity (partner) | Octarine | Liquidation and exit venue; SCF-funded, KYC'd RFQ |
| Price data (partner) | RedStone | Live SEP-40 feeds for target assets |
| Lenders | Institutional crypto lenders and credit funds with Stellar exposure | Named in Phase 0 |

**Distribution:**

- **SDF Market Development teams and the anchor network.** Ballast is a reason for an anchor to
  hold RWAs, which serves SDF's $1B network-asset-value target (VERIFIED).
- **SCF.** Build award through the Open or Integration track. Also watch for a new RFP, since the
  RFP track says "more coming soon" (VERIFIED).
- **Blend and Templar.** License the Price Guard SEP-40 feed. This brings early revenue and puts
  Ballast in front of every RWA pool.

**Content:** a monthly "Stellar RWA utilisation" report from Ballast's indexer. It covers what is
issued versus what is put to work, and price-source health per asset. No one publishes this
today.

---

## 15. Team and timeline

| Role | Phase 0–1 | Phase 2–3 |
|---|---|---|
| Founder: product, partnerships, fundraising | 1 | 1 |
| Soroban / Rust engineer | 1 | 2 |
| Backend engineer (TypeScript, Postgres, indexing) | 1 | 1 |
| Risk and credit lead (haircuts, margin policy; ex-repo desk or prime brokerage) | 0.5 | 1 |
| Legal counsel (fractional, securities and lending) | 0.3 | 0.5 |
| Frontend (consoles) | 0.3 | 0.5 |
| Security audits | — | 2 audits before mainnet |

| Phase | Months | Gate |
|---|---|---|
| 0 Discovery | 0–1.5 | LOIs from an anchor, an issuer and a lender; legal memo |
| 1 Collateral rail | 1.5–5.5 | Audit passed; capped mainnet; 10 draw/repay cycles |
| 2 Instant exit | 5.5–8.5 | $1M exits; facility live |
| 3 Repo | 8.5–12.5 | 3 counterparties; $10M notional |
| 4 LATAM bundle | 5.5 onwards | 3 fintechs; $5M local sovereign debt pledged |

**Prior art / conventions this repo follows:**

- Contract conventions: timelock, pauser, no-custody-by-admin invariant.
- SEP-10 client shape.

---

## 16. Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Holders don't want to borrow against RWAs (the unanswered utilisation question) | Medium | Fatal | Phase 0 gate; stop if this doesn't clear |
| Issuers refuse to authorise contracts or run liens | Medium | High | Three custody modes; start with the most cooperative issuer; custodian-lien as fallback |
| Price manipulation or a stale NAV causes wrong draws or liquidations | Medium | High | Price Guard: median, bands, status, two-read liquidation, DEX price excluded; USTRY replay in tests |
| A pledged RWA's issuer freezes or claws back the collateral | Low | High | Concentration caps per issuer; issuer agreements define what happens to pledged units; asset-level haircut for issuer risk |
| Redemption gate or suspension (MMF stress) | Low | High | Liquidity add-on; per-asset exposure caps; repayment in kind to the lender allowed |
| Regulatory reclassification (Ballast as lender, dealer or venue) | Medium | High | Partner-carried licences; bilateral only; counsel before each phase |
| Smart contract bug | Medium | Fatal | Two audits, invariant tests, mainnet caps, bounty, pauser |
| Revenue too small per anchor (§12) | High | Medium | Scale through exit and repo turnover; Price Guard feed licensing |
| Custodians, Blend or Templar ship anchor credit lines | Medium | Medium | Move fast on anchors; partner rather than compete (license the Price Guard to them) |
| Chainlink or RedStone ship a guarded NAV feed on Stellar | Medium | Low | Consume it as another source; Ballast's product is credit, not data |
| Lender partner withdraws | Medium | High | Two lenders by Phase 2; line terms with notice periods |
| FX shock on EM collateral | Medium | High | FX add-on; currency-mismatch cap; shorter cure windows for EM assets |
| Contract accounts can't pay anchors directly | Certain | Low | Operator G-account payout hop (known from 2026-09-09) |

---

## 17. Open questions for Phase 0

1. **The utilisation question.** Why is Stellar RWA supply not in DeFi: issuer restrictions,
   oracles, or no demand?
2. **Contract balances.** How does the SAC handle a contract address holding an `AUTH_REQUIRED`
   asset? Does the issuer need to call `set_authorized` on the contract, and do Spiko, Franklin and
   Etherfuse allow it?
3. **SEP-8.** Do any target issuers use SEP-8 approval servers? If so, every pledge, exit and repo
   transfer needs an approval round-trip.
4. **Yield on pledged units.** How does each target asset pay yield (rising NAV or distributed
   shares), and where do distributions go when units sit in a contract?
5. **Anchor licensing.** Can anchors legally pledge treasury assets and borrow for prefunding in
   their jurisdictions (Argentina, Brazil, Mexico, Nigeria)?
6. **Lender economics.** What rate and haircut does a lender want for USD MMF collateral lent to
   an anchor? Does it want an on-chain line or an off-chain facility with on-chain collateral?
7. **Issuer liquidation.** Will issuers redeem to a lender on Ballast's instruction during a
   liquidation, and how fast?
8. **Octarine.** Is Octarine live on mainnet, does it support SEP-57 tokens, and would it act as a
   liquidation venue?
9. **Existing products.** Is any custodian (Anchorage, Fireblocks, Copper) already running a
   Stellar collateral programme privately?
10. **Anchor-first or exit-first?** Is instant exit a stronger first product than credit lines?
    Phase 0 interviews may reorder Phases 1 and 2.

---

## 18. Facts this PRD depends on

| Fact | Status | Source |
|---|---|---|
| Stellar RWA market $3.996B (2026-08-29); issuer breakdown | VERIFIED | Cointelegraph citing SDF Dune dashboard `dune.com/stellar/rwas` |
| Blend RWA pools ~$2M; Templar ~$8.4M; Stellar DeFi TVL $213–259M | VERIFIED (vendor source) | RedStone report via crypto.news, 2026-08 |
| Non-US government debt on Stellar ~$490M, ahead of Ethereum | VERIFIED | stellar.org blog, 2026-08-20 |
| Etherfuse TESOURO ~$400K, 94 trustlines; CETES ~$4.1M | VERIFIED | stellar.expert |
| Anchorage custodies Etherfuse CETES tokens (not the bonds, which sit at INDEVAL / BBVA Mexico) | VERIFIED | anchorage.com, 2026-06-15 |
| Figure YLDS live on Stellar 2026-05-05 | VERIFIED | stellar.org press |
| BENJI uses native Stellar authorisation and clawback; P2P transfers; daily dividend, accrual on transfer | VERIFIED | stellar.org case study; Franklin Templeton press release |
| Binance × Franklin Templeton off-exchange collateral via Ceffu, live | VERIFIED | CoinDesk, 2026-02-11 |
| Broadridge DLR $351B/day tokenized repo (Aug 2026) | VERIFIED | Broadridge press release, 2026-09-02 |
| YieldBlox exploit 2026-02-22 via manipulated Reflector USTRY price; ~61.3M XLM + 1.01M USDC; SLP-0006 freezes accounts only | VERIFIED (figures from SLP-0006 draft) | stellar-protocol `limits/slp-0006.md`, issue #1981 |
| Blend v2: admin-set `ReserveConfig`; 7-day `queue_set_reserve` → `set_reserve` delay; collateral not liquidity-aware | VERIFIED | Blend docs; `blend-contracts-v2/pool/src/pool/config.rs` |
| RedStone SEP-40 feeds: USDY, JTRSY, JAAA, deJTRSY, deJAAA, Etherfuse debt | VERIFIED (vendor posts) | RedStone blog 2026-08-05 and 2026-06-04 |
| Chainlink on Stellar announced, not live; docs PR is a draft | VERIFIED | stellar.org blog; smartcontractkit/documentation PR #4162 |
| OZ RWA suite: `verify_identity(from)`, `verify_identity(to)`, `can_transfer` on every transfer; no contract exemption | VERIFIED | docs.openzeppelin.com/stellar-contracts/tokens/rwa |
| Uniswap v4 permissioned pools: adapter holds token, pool trades virtual balance, issuer checker contract | VERIFIED | blog.uniswap.org, 2026-08-24 |
| Octarine: SCF #44, $129,700, RFQ for Stellar RWAs, whitelisted participants | VERIFIED | SCF #44 recap; octarine.finance |
| Huma Soroban tranche vault, testnet only | VERIFIED | npm `@huma-finance/soroban-tranche-vault` |
| Morpho RWA markets: fixed LLTV at creation; curators adjust vault caps; no liquidity-aware pricing | VERIFIED | Morpho blog and docs |
| CAP-67 (Final, Protocol 23): classic `transfer`/`mint`/`burn`/`clawback`/`set_authorized` events | VERIFIED | stellar-protocol `core/cap-0067.md` |
| Stellar RPC keeps ~7 days of events; public S3 ledger data lake exists | VERIFIED (2026-09-09) | Stellar RPC docs |
| Contract accounts can't pay anchors/exchanges needing a G-address memo | VERIFIED (2026-09-09) | corridor diligence |
| `AUTH_REQUIRED`: only fully authorised trustlines can pay, receive, place orders or join liquidity pools | VERIFIED | developers.stellar.org, control-asset-access |
| DTCC tokenization service connects to Stellar H1 2027 | VERIFIED | DTCC press release 2026-05-27 |
| SCF 7.0 RFP track: only a LayerZero DVN and an x402 facilitator in Q3 2026; SDF $1B network asset value target | VERIFIED | SCF handbook; stellar.org/foundation/strategy |
| SAC behaviour for contract-held `AUTH_REQUIRED` balances | **To verify** in Phase 0 | CAP-46-06 / SAC docs |
| Target issuers' use of SEP-8 approval servers | **To verify** in Phase 0 | issuer `stellar.toml` files |
| Yield mechanics for Spiko, USDY, CETES, YLDS | **To verify** in Phase 0 | issuer docs |
