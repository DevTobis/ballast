# services/api

REST API for the console and for institutions. Two ways to authenticate; everything except `/healthz`, `/readyz`,
`/v1/openapi.json`, `GET /v1/assets*` and `GET /v1/public/markets` needs one of them.

For production reverse-proxy (`TRUST_PROXY`) and browser CORS (`CONSOLE_ORIGIN`) configuration behind Caddy,
see [`deploy/README.md` (Client addresses and CORS)](../../deploy/README.md#client-addresses-and-cors).

## OpenAPI specification

An OpenAPI 3.1 document is served at `GET /v1/openapi.json` (unauthenticated). It describes all transaction-building POST routes (`/v1/credit-lines`, `/v1/exit`, `/v1/repo`), documenting request body shapes, 201 response envelopes (`{ xdr, txHash, ... }`), and field formats. All monetary amounts are documented as decimal strings (representing 7-decimal fixed-point integers scaled by 10^7, matching Stellar stroop format).

## Health and readiness

- `GET /healthz`: Public, unauthenticated liveness check. Always returns `{ ok: true }`.
- `GET /readyz`: Public, unauthenticated readiness check with a short timeout. Checks Postgres (`SELECT 1`) and the Stellar RPC (`getLatestLedger`). Returns 200 `{ ok: true, dependencies: { database: "ok", rpc: "ok" } }` only when both checks pass. Returns 503 `{ ok: false, dependencies: { database: "ok" | "failed", rpc: "ok" | "failed" } }` on failure without exposing connection strings or internal credentials.

## Session (SEP-10)

`POST /v1/auth/challenge`, sign the returned transaction with your Stellar key, `POST /v1/auth/token`.
You get an HS256 JWT (12h) to send as `Authorization: Bearer <jwt>`.

## Institution API keys

Create a key while signed in with a session:

```
POST /v1/api-keys   { "label": "ops", "expiresInDays": 90 }   ->   { "keyId": "bk_…", "secret": "…", "expiresAt": "…" }
```

The secret is shown once. Keys can only be created, listed (`GET /v1/api-keys`) and revoked
(`DELETE /v1/api-keys/:keyId`) with a session, never with a key. To rotate, create the new key, move
traffic over, then revoke the old one.

`expiresInDays` (1-365) is optional; without it the key never expires. An expired key gets
`401 api key authentication failed: expired` and no longer counts towards the 10 active keys. It
stays in the list with its `expiresAt`. During the last 7 days, authenticated responses carry an
`x-api-key-expires-at` header.

Send these headers on every request:

| header | value |
|---|---|
| `x-api-key` | the `keyId` |
| `x-timestamp` | unix seconds; must be within 5 minutes of the server clock |
| `x-nonce` | 16-64 chars of `[A-Za-z0-9_-]`, never reused |
| `x-signature` | hex HMAC-SHA256 of the string below, keyed with the secret |

```
v1
<x-timestamp>
<x-nonce>
<HTTP METHOD in capitals>
<path and query exactly as sent, e.g. /v1/positions?party=…>
<sha256 hex of the raw request body; of the empty string when there is no body>
```

(joined with `\n`). The body is hashed as the exact bytes you send, so sign the same string you put on
the wire. A request that fails authentication gets `401`; 30 failures a minute from one address get
`429`. Each key is limited to 1,000 requests a minute.

```ts
import { createHash, createHmac, randomBytes } from "node:crypto";

function signed(method: string, path: string, body: string, keyId: string, secret: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const canonical = ["v1", timestamp, nonce, method, path, createHash("sha256").update(body).digest("hex")].join("\n");
  return {
    "x-api-key": keyId,
    "x-timestamp": timestamp,
    "x-nonce": nonce,
    "x-signature": createHmac("sha256", secret).update(canonical).digest("hex"),
  };
}
```

## Webhooks

`POST /v1/webhooks/subscriptions { "url": "https://…", "events": ["margin.call_issued"] }` returns a
signing secret once. `GET /v1/webhooks/events` lists the events that can be subscribed to (price status changes; margin state changes, calls and cures; liquidation started and completed; exit filled; repo leg 1 settled). A subscriber is sent what happens after it subscribes, not earlier history. Each
delivery is a POST with:

- `x-ballast-event`, `x-ballast-delivery`
- `x-ballast-signature: t=<unix>,v1=<hex>` where `v1` is the HMAC-SHA256 of `<t>.<raw body>` under your
  secret. Recompute it, compare in constant time, and reject if `t` is more than 5 minutes old.
  While a secret is being rotated there is one `v1` per secret, newest first (`t=<unix>,v1=<new>,v1=<old>`):
  accept the delivery if any `v1` matches. Do not parse the header into a map, which keeps only one of them.

A non-2xx answer is retried after 30s, 2m, 10m, 1h and 6h. After the sixth failed attempt the delivery is
dead-lettered; see it under `GET /v1/webhooks/subscriptions/:id/deliveries` and requeue it with
`POST /v1/webhooks/deliveries/:id/redeliver`. Delivery is at least once, so dedupe on
`x-ballast-delivery`. Redirects are not followed, and URLs that resolve to a private or reserved address
are refused. That covers every block of the IANA special-purpose IPv4 registry (loopback, private use,
carrier-grade NAT, link-local, the TEST-NET documentation ranges, benchmarking, 6to4 relay, multicast and
the reserved class E range) and the IPv6 forms that carry them, such as `::ffff:127.0.0.1`. A URL's port
must be on the allowlist: `WEBHOOK_ALLOWED_PORTS` (comma-separated, e.g. `443,8443`), which defaults to
443 only when `NODE_ENV=production` and to any port otherwise. A subscription (or a delivery) on another
port is refused with `webhook URL port <n> is not allowed (allowed: …)`.

An active subscription can be updated with `PATCH /v1/webhooks/subscriptions/:id` accepting optional `url` (re-validated against the private address filter) and `events`. Only the owning party can patch its subscription. The signing secret is retained unchanged and is omitted from the response.

To replace the signing secret, call `POST /v1/webhooks/subscriptions/:id/rotate-secret`. It returns
`{ id, secret, previousSecretExpiresAt }`, and like at creation the new secret is shown only this once.
For the next 24 hours every delivery is signed with both secrets, so switch your receiver to the new one
within that window and nothing is dropped. After `previousSecretExpiresAt` only the new secret signs.
Rotating again inside the window retires the secret that was current, so at most two are ever valid. Each
rotation writes a `webhook.rotate_secret` audit entry with the subscription id and the expiry, never a
secret. Only the owning party can rotate, and an inactive subscription answers 404.

## Compliance gate

With `COMPLIANCE_ENFORCED=true` (the default in production), these routes refuse a party unless its KYB
status is `approved` and it has a recent clear sanctions screening: opening a line, funding, pledging,
drawing, exit quotes and execution, repo proposals and acceptance. A request that names a counterparty
(the borrower on a new line, the cash borrower on a repo) screens them too. Repaying, releasing,
withdrawing and unwinding are never gated, so a party can always get out.

Screening checks the party's legal name and every Stellar account it uses against the US Treasury OFAC
SDN list (names, aliases and published digital-currency addresses). The list is downloaded from OFAC,
refreshed every 12 hours, and screening fails closed (`503`) if no copy younger than 7 days is available.
A match records a `compliance_check`, writes `sanctions.match` to the audit log and holds the party
until a person reviews it. This is a strict name and address screen, so it will miss spelling variants;
it is a first control, not a substitute for a commercial screening provider.

A name matches only as a whole: the same words in any order, ignoring case, punctuation and legal-form
words (`Ltd`, `Corp`, ...), so a short alias such as `ETA` or `BNC` is screened but a party called
`ETA Holdings` is not a match for it. A listed name is left out of the screen only when there is nothing
to match on: no letters or digits, a word of one or two characters, digits alone, or a single generic
word (`BANK`, `TRADING`, a name particle such as `ABU` or `AL`). Every load logs `sanctions list loaded`
with the number of rows, of name keys screened, of names left out and why (`skippedByReason`), and of
listings that have no name left to screen for (`entriesWithoutScreenedName`); `SanctionsList.skipped`
lists the names themselves. On the OFAC files of 2026-12-17 this leaves 62 of about 44,000 names out;
the earlier rule of at least five characters left out 943 and left 119 listings with no matchable name.

KYB itself is a person's decision, made outside the API:

```
pnpm --filter @ballast/db compliance kyb <partyId> approved <provider> <reference>
pnpm --filter @ballast/db compliance clear <partyId> <reviewer> "reviewed: different entity, same name"
```

A manual clear is persistent for the reviewed entity matches (`entNum`s). When screening re-runs after the 24-hour TTL (`SCREENING_TTL_MS`), previously reviewed and cleared matches do not re-hold the party, preventing false positives from recurring daily. If OFAC lists a new match under a different `entNum`, the party is held again for review.

### Gated routes

With `COMPLIANCE_ENFORCED=true` (the default in production), the compliance `preHandler` hook screens the calling party and any counterparty named in the request body before the route handler executes. If `COMPLIANCE_ENFORCED=false` (e.g. local dev), the hook is bypassed.

| Gated Route | Method | Caller Screened | Counterparty Field Screened | Description |
| --- | --- | --- | --- | --- |
| `/v1/credit-lines` | `POST` | Lender (`request.partyId`) | `body.borrowerId` | Opening a credit line |
| `/v1/credit-lines/:id/fund` | `POST` | Lender (`request.partyId`) | None | Funding credit line with USDC |
| `/v1/credit-lines/:id/pledges` | `POST` | Borrower (`request.partyId`) | None | Depositing collateral units |
| `/v1/credit-lines/:id/draws` | `POST` | Borrower (`request.partyId`) | None | Drawing USDC against credit line |
| `/v1/exit/quotes` | `POST` | Asset holder (`request.partyId`) | None | Requesting an exit desk quote |
| `/v1/exit/quotes/:id/execute` | `POST` | Asset holder (`request.partyId`) | None | Executing an exit quote |
| `/v1/repo/proposals` | `POST` | Cash lender (`request.partyId`) | `body.cashBorrowerId` | Proposing a repo trade |
| `/v1/repo/proposals/:id/accept` | `POST` | Cash borrower (`request.partyId`) | None | Accepting repo proposal (leg 1) |

### Non-gated routes

Routes that return money or allow a party to exit risk are intentionally **not** gated, ensuring a party can always settle obligations or withdraw funds:
- `POST /v1/credit-lines/:id/repayments` (repaying borrowed debt)
- `DELETE /v1/credit-lines/:id/pledges/:pledgeId` (releasing collateral)
- `POST /v1/credit-lines/:id/withdrawals` (withdrawing undrawn principal or interest)
- `POST /v1/credit-lines/:id/close-liquidation` (lender closing liquidated line)
- `POST /v1/repo/trades/:id/unwind` (unwinding repo at maturity)
- `POST /v1/repo/trades/:id/top-ups` (adding collateral to cure repo margin call)
- `POST /v1/tx/submit` (transaction submission is not gated today)
- Read-only queries (`GET /v1/*`)
- Webhook management and API key management

### Compliance hold responses

When a party is held or screening cannot proceed, the API returns:

| HTTP Status | Error Message | Meaning | Resolution |
| --- | --- | --- | --- |
| `403` | `party not found` | The authenticated caller or the screened counterparty ID does not exist in the database. | Register or verify the party ID. |
| `403` | `compliance hold: KYB is <status>` | The party's KYB verification is not `approved` (e.g. `pending`, `rejected`, `suspended`). | Contact platform operator. Operators update status via `pnpm --filter @ballast/db compliance kyb <partyId> approved <provider> <ref>`. |
| `403` | `compliance hold: sanctions screening needs review` | The party's legal name or Stellar account matched an entry on the OFAC SDN list and has not been cleared. | Contact platform operator. Operators review matches and clear false positives via `pnpm --filter @ballast/db compliance clear <partyId> <reviewer> "<reason>"`. |
| `503` | `sanctions list unavailable: <detail>` | The OFAC SDN list could not be loaded and there is no last good copy recent enough to keep screening against. Fails closed. | Wait for SDN list sync or check upstream network connectivity. |

### Checking a party's own status

`GET /v1/compliance/status` tells the caller (session or API key) where it stands, so the console can
show a banner and support does not need the database. It only reads: it never screens and never writes.

```json
{
  "kybStatus": "approved",
  "sanctions": { "result": "clear", "checkedAt": "2026-10-08T12:00:00.000Z" },
  "enforced": true,
  "allowed": true,
  "screeningDue": false
}
```

- `sanctions.result` is `clear`, `match` or `none` (never screened). Match details, entity IDs and list
  names are never returned.
- `enforced` is `false` when `COMPLIANCE_ENFORCED=false`. The gate is off then, so `allowed` is always `true`.
- `allowed` is whether the gate lets the party through on what is recorded now.
- `screeningDue` is `true` when the next gated call screens the party first: KYB is approved, there is no
  match, and there is no `clear` younger than the 24-hour TTL. That screening can still place a hold, or
  answer `503` if the list cannot be loaded.

### Screening cache TTL and false-positive resolution

- **24-hour TTL (`SCREENING_TTL_MS`)**: Clear screening results are cached and reused for 24 hours (`24 * 3600 * 1000` ms). After 24 hours, the next gated request triggers a fresh screen against the latest OFAC SDN list.
- **Match persistence**: A sanctions `match` is never aged out or expired automatically. It persists as a hold until manually reviewed.
- **Cleared matches**: When an operator clears a match with `pnpm --filter @ballast/db compliance clear ...`, the reviewed OFAC entity IDs (`entNum`s) are recorded. Subsequent 24-hour screenings ignore these reviewed entities so false positives do not recur daily.

## Statuses and Lifecycles

This section details the state machines for the core domain entities: credit lines, collateral pledges, exit quotes, repo trades, and transaction intents. Values match the database column definitions and JSDoc comments in `packages/db/src/schema.ts`.

### Credit Line (`credit_line`)

Possible statuses: `pending_open`, `open`, `liquidating`, `closed`, `failed`.

| Status | Type | Transition Trigger | Permitted Operations & Route Guards |
| --- | --- | --- | --- |
| `pending_open` | Initial | Created by `POST /v1/credit-lines` while the on-chain opening transaction is prepared. | Waiting for on-chain settlement. Any action requiring an active line (`fund`, `draws`, `repayments`, `pledges`, `withdrawals`) returns `409 credit line has not settled on-chain yet`. |
| `open` | Active | Set by `applySuccess` in `intents.ts` upon `credit_line.open` transaction settling on-chain (`contractLineId` assigned). | Permitted: `POST .../fund`, `POST .../draws`, `POST .../repayments`, `POST .../pledges`, `DELETE .../pledges/:pledgeId`, `POST .../withdrawals`. Cannot close liquidation: returns `409 credit line is open, not liquidating`. |
| `liquidating` | Remedial | Set by `services/keeper/src/jobs/cureExpiry.ts` when a margin call grace period expires uncured. | Collateral is seized in kind. Only permitted route: `POST .../close-liquidation` (lender closes line). Other routes return `409 credit line is liquidating, not open` or similar. |
| `closed` | Terminal | Set by `applySuccess` in `intents.ts` upon `credit_line.close_liquidated` transaction settling on-chain. | Terminal state (`closedAt` set). No further credit line operations permitted (`409 credit line is closed, not liquidating`). |
| `failed` | Terminal | Set by `applyFailure` in `intents.ts` if the initial `credit_line.open` transaction fails on-chain. | Terminal state. No operations permitted. |

### Pledge (`pledge`)

Possible statuses: `pending`, `active`, `pending_release`, `released`, `failed`.

| Status | Type | Transition Trigger | Permitted Operations & Route Guards |
| --- | --- | --- | --- |
| `pending` | Initial | Created by `POST /v1/credit-lines/:id/pledges` while the deposit transaction is prepared. | Waiting for on-chain deposit. Release is blocked: `DELETE .../pledges/:pledgeId` returns `409 pledge is pending, not active`. |
| `active` | Active | Set by `applySuccess` in `intents.ts` upon `pledge.create` transaction settling on-chain. | Active collateral backing the credit line. Release permitted via `DELETE .../pledges/:pledgeId` provided post-release LTV remains healthy (< 70%). |
| `pending_release` | In-Flight | Set by `DELETE /v1/credit-lines/:id/pledges/:pledgeId` while the release transaction is being submitted. | Release in-flight. Further release requests return `409 pledge is pending_release, not active`. Reverts to `active` via `applyFailure` if the release transaction fails on-chain. |
| `released` | Terminal | Set by `applySuccess` in `intents.ts` upon `pledge.release` transaction settling on-chain. | Terminal state. Collateral has left the vault. Cannot be released again (`409 pledge is released, not active`). |
| `failed` | Terminal | Set by `applyFailure` in `intents.ts` if the initial `pledge.create` deposit transaction fails on-chain. | Terminal state. No operations permitted. |

### Exit Quote (`exit_quote`)

Possible statuses: `open`, `expired`, `filled`.

| Status | Type | Transition Trigger | Permitted Operations & Route Guards |
| --- | --- | --- | --- |
| `open` | Initial | Created by `POST /v1/exit/quotes` with on-chain price and payout calculated from ExitDesk contract. | Can be executed via `POST /v1/exit/quotes/:id/execute` before `expiresAt`. If `expiresAt < now`, execution transitions quote to `expired` and returns `409 quote expired`. Disallows duplicate in-flight executes: returns `409 an execute for this quote is already pending`. |
| `expired` | Terminal | Set by `POST /v1/exit/quotes/:id/execute` when it is called after `expiresAt` (`routes/exit.ts`). Nothing else expires a quote, so an unexecuted quote stays `open` in the table after `expiresAt`. | Terminal state. Cannot be executed (`409 quote is expired` or `409 quote expired`). |
| `filled` | Terminal | Set by `applySuccess` in `intents.ts` upon `exit.execute` transaction settling on-chain (`exit_fill` recorded). | Terminal state. Cannot be re-executed (`409 quote is filled`). |

### Repo Trade (`repo_trade`)

Possible statuses: `proposed`, `settled`, `unwound`, `defaulted`, `failed`.

| Status | Type | Transition Trigger | Permitted Operations & Route Guards |
| --- | --- | --- | --- |
| `proposed` | Initial | Created by `POST /v1/repo/proposals` by the cash lender while proposal transaction is prepared. | Can be accepted by the cash borrower via `POST /v1/repo/proposals/:id/accept` once `contractTradeId` has settled on-chain. If proposal tx has not settled: `409 repo proposal has not settled on-chain yet`. Unwind or top-up returns `409 trade is proposed, not settled`. |
| `settled` | Active | Set by `applySuccess` in `intents.ts` upon `repo.accept` (leg 1) settling on-chain (`startLedger` and `leg1Tx` recorded). | Active trade. Permitted operations: `POST /v1/repo/trades/:id/top-ups` (cure margin call) and `POST /v1/repo/trades/:id/unwind` (at or after maturity). Cannot accept again (`409 trade is settled`). |
| `unwound` | Terminal | Set by `applySuccess` in `intents.ts` upon `repo.unwind` (leg 2) settling on-chain (`leg2Tx` recorded). | Terminal state. Collateral and cash returned. Further unwinds or top-ups return `409 trade is unwound, not settled`. |
| `defaulted` | Terminal | Set by the keeper: `repoMargin.ts` after it calls `default_close` once a margin call's cure deadline passes, and `repoMargin.ts` / `repoUnwind.ts` when they find the trade already `Defaulted` on-chain (for example after `default_at_maturity`). | Terminal state. Collateral retained by lender. No further operations permitted (`409 trade is defaulted, not settled`). |
| `failed` | Terminal | Set by `applyFailure` in `intents.ts` if `repo.propose` transaction fails on-chain. | Terminal state. No operations permitted. |

### Transaction Intent (`tx_intent`)

Possible statuses: `pending`, `settled`, `failed`, `expired`.

| Status | Type | Transition Trigger | Permitted Operations & Route Guards |
| --- | --- | --- | --- |
| `pending` | Initial | Created by `recordIntent` in `intents.ts` when unsigned transaction envelope XDR is generated. | Awaits signature and submission. `POST /v1/tx/submit` accepts only `pending` intents; duplicate submissions or unknown intents are rejected. `POST /v1/tx/:hash/settle` polls status. |
| `settled` | Terminal | Set by `applySuccess` in `intents.ts` when transaction inclusion in a ledger is confirmed by Stellar RPC (`settledAt` and `ledger` recorded). | Successfully closed transaction. Books updated. |
| `failed` | Terminal | Set by `applyFailure` in `intents.ts` when transaction simulation or execution fails on-chain (`error` recorded). | Optimistic row updates rolled back. |
| `expired` | Terminal | Set by `sweepPendingIntents` (`intents.ts`, run on an interval from `index.ts`) when RPC still has no record of the transaction `INTENT_EXPIRY_MS` (the unsigned-tx timeout plus 120 s) after the intent was created; `applyFailure` then rolls the optimistic rows back in the same database transaction. | Intent timed out without inclusion. |

## Amount and unit conventions

Request amounts go through `positiveAmount` (string of digits only or safe positive integer parsed to `BigInt`).
Zero, negative numbers, empty strings, hex strings, and unsafe floating-point numbers past `Number.MAX_SAFE_INTEGER` are rejected with 400.
For fields where zero is legal (e.g. `repoTradeActionSchema.contractTradeId`), `nonNegativeAmount` is used.
Responses that touch on-chain values serialise `BigInt` fields as plain integer-digit strings (see [The BigInt JSON serialiser](#the-bigint-json-serialiser)).
Routes that return raw database rows (positions, reports, webhook payloads) return decimal strings
instead. The two forms look different and must not be mixed without conversion.

### Scale factor

All monetary amounts use a fixed-point integer convention scaled by **10^7** — seven decimal places,
matching the Stellar stroop style used in the Ballast contracts.

```
human-readable value = scaled integer / 10_000_000
```

1 USDC is `10000000`. A scaled value of `1234567890` represents `123.4567890`.

| Scaled integer   | Decimal string (DB) | Human value       |
| ---------------- | ------------------- | ----------------- |
| `"10000000"`     | `"1.0000000"`       | 1 unit            |
| `"1234567890"`   | `"123.4567890"`     | 123.4567890 units |
| `"100000000000"` | `"10000.0000000"`   | 10 000 units      |

### Send amounts as strings, not numbers

**Always send monetary amounts as JSON strings, not bare numbers.** The amount schema accepts
safe JavaScript integers, but JSON numbers are IEEE 754 doubles: integers above 2^53 − 1 (roughly 900 trillion scaled
units) lose precision silently when the parser reads them, and numbers exceeding `Number.MAX_SAFE_INTEGER` will be rejected.
Use the string form in every request:

```json
{ "amount": "10000000" }
```

### Representations

| Form                 | Example       | Where it appears                                                          |
| -------------------- | ------------- | ------------------------------------------------------------------------- |
| Scaled integer       | `10000000`    | All request bodies; on-chain contract calls                               |
| JavaScript `BigInt`  | `10000000n`   | Internal; never in JSON                                                   |
| JSON string (scaled) | `"10000000"`  | Request bodies; responses where the value was a live `BigInt`             |
| Decimal string       | `"1.0000000"` | Database columns; returned as-is by positions, reports, webhooks          |
| Basis points         | `7500`        | Ratios such as `rateBps`, `ltvBps`, `haircutBps`; never a monetary amount |

### Conversion helpers

`@ballast/domain-types` provides two helpers:

| Helper                     | Input           | Output                                                                              |
| -------------------------- | --------------- | ----------------------------------------------------------------------------------- |
| `scaledToDecimalString(v)` | Scaled `BigInt` | Decimal string — used before writing to Postgres                                    |
| `decimalStringToScaled(v)` | Decimal string  | Scaled `BigInt` — used before passing a stored value to a contract call or response |

```ts
scaledToDecimalString(10000000n); // "1.0000000"
scaledToDecimalString(1234567890n); // "123.4567890"

decimalStringToScaled("1.0000000"); // 10000000n
decimalStringToScaled("123.4567890"); // 1234567890n
```

### The BigInt JSON serialiser

`buildServer` sets a reply serializer (`serializeReply` in `bigint-json.ts`) that emits every `BigInt`
as its plain integer-digit string. This means `10000000n` becomes `"10000000"`, **not** `"1.0000000"`.
It works the same in production and under `app.inject`, and `BigInt.prototype` is not patched, so code
that calls `JSON.stringify` itself on a value that may hold a `BigInt` must pass `bigintReplacer`
(the CSV report does); without it `JSON.stringify` throws.
Decimal strings appear only where routes return raw database rows without going through a `BigInt`.

### Credit-line endpoints

| Endpoint | Request Amount(s) | Internal Handling | Response Amount(s) & Format |
| --- | --- | --- | --- |
| `POST /v1/credit-lines` | `limit` (`bigintish`, scaled) | Passed to contract as `BigInt`; stored via `scaledToDecimalString` as `limitAmount` | `xdr`, `txHash`, `creditLineId` (no monetary fields) |
| `GET /v1/credit-lines/:id` | — | `limitAmount` (decimal string) converted via `decimalStringToScaled`; on-chain values arrive as `BigInt` | `limit` (scaled string via `decimalStringToScaled`); `drawn`, `funded`, `undrawn`, `claimableInterest`, `collateralValue`, `liquidation.*` (scaled strings via serialiser); `accruedInterest` (scaled string or null); `onChainStatus` (`"Open" \| "Liquidating" \| "Closed"` or null); `breachLedger` (integer or null); `ltvBps`, `rateBps`, `feeBps` (bps) |
| `POST /v1/credit-lines/:id/fund` | `amount` (`bigintish`, scaled) | Passed to contract as `BigInt`; `amount.toString()` (scaled digits) in intent payload | `xdr`, `txHash` (no monetary fields) |
| `POST /v1/credit-lines/:id/withdrawals` | `amount` (`bigintish`, scaled), `kind` (enum) | Passed to contract as `BigInt`; `amount.toString()` in intent payload | `xdr`, `txHash` (no monetary fields) |
| `POST /v1/credit-lines/:id/close-liquidation` | — | Calls `closeLiquidated` on contract directly; no amount | `xdr`, `txHash` (no monetary fields) |
| `POST /v1/credit-lines/:id/pledges` | `units` (`bigintish`, scaled) | Passed to contract as `BigInt`; stored via `scaledToDecimalString` in `pledge.units` | `xdr`, `txHash`, `pledgeId` (no monetary fields) |
| `DELETE /v1/credit-lines/:id/pledges/:pledgeId` | — | Stored `pledge.units` (decimal string) converted via `decimalStringToScaled` for contract `release` | `projectedLtvBps` (bps; no monetary fields) |
| `POST /v1/credit-lines/:id/draws` | `amount` (`bigintish`, scaled) | Passed to contract as `BigInt`; `amount.toString()` in audit log & intent payload | `xdr`, `txHash` (no monetary fields) |
| `POST /v1/credit-lines/:id/repayments` | `amount` (`bigintish`, scaled) | Passed to contract as `BigInt` (amount acts as a cap: on-chain `repay` applies `min(amount, owed)`); `amount.toString()` in audit log & intent payload | `xdr`, `txHash` (no monetary fields) |

### Exit endpoints

| Endpoint | Request Amount(s) | Internal Handling | Response Amount(s) & Format |
| --- | --- | --- | --- |
| `POST /v1/exit/quotes` | `units` (`bigintish`, scaled) | Passed to contract quote call; on-chain `price` and `usdcOut` returned as `BigInt`; all stored via `scaledToDecimalString` | `units`, `price`, `usdcOut` (scaled-integer strings via `decimalStringToScaled`); `spreadBps` (bps); `expiresAt` (ISO date) |
| `POST /v1/exit/quotes/:id/execute` | `minUsdcOut` (`bigintish`, scaled, optional: defaults to the quoted payout; below 99% of it is a 400), `to` (address). A second execute while one is pending for the quote is a 409. | Passed to contract as `BigInt`; stored `quote.units` converted via `decimalStringToScaled`; `minUsdcOut.toString()` in audit log | `xdr`, `txHash`, `quoteId` (no monetary fields) |

### Repo endpoints

| Endpoint | Request Amount(s) | Internal Handling | Response Amount(s) & Format |
| --- | --- | --- | --- |
| `POST /v1/repo/proposals` | `units`, `cashAmount` (`bigintish`, scaled); `rateBps` (bps); `maturityAt` (ISO date) | `units` and `cashAmount` passed to contract as `BigInt`, stored via `scaledToDecimalString`; `maturityAt` → Unix seconds | `xdr`, `txHash`, `tradeId` (no monetary fields) |
| `POST /v1/repo/proposals/:id/accept` | `contractTradeId` (optional `bigintish`) | Uses supplied or DB trade ID as `BigInt`; no monetary conversion | `xdr`, `txHash`, `tradeId` (no monetary fields) |
| `POST /v1/repo/trades/:id/unwind` | `contractTradeId` (optional `bigintish`) | Same as accept; no monetary conversion | `xdr`, `txHash`, `tradeId` (no monetary fields) |
| `POST /v1/repo/trades/:id/top-ups` | `units` (`bigintish`, scaled) | Passed to contract as `BigInt`; `units.toString()` in intent payload | `xdr`, `txHash`, `tradeId` (no monetary fields) |

### Asset endpoints

| Endpoint | Request Amount(s) | Internal Handling | Response Amount(s) & Format |
| --- | --- | --- | --- |
| `GET /v1/assets` | — | Selects all assets and price snapshots; picks latest snapshot per asset; `haircutBps = haircutBaseBps + haircutFxBps`; no conversion | `price.value` (raw DB column `guardedValue`, a decimal string); `price.status` (enum); `price.asOf` (ISO date); `haircutBps` (bps) |
| `GET /v1/assets/:id/price` | Optional query params: `limit` (1-500, default 50), `from` and `to` (ISO timestamps) | Returns latest snapshot and up to `limit` history rows (optionally filtered between `from` and `to`) ordered by `createdAt desc` | `value`, `history[*].guardedValue` (raw DB column `guardedValue`, decimal strings); `status` (enum); `ts` (ISO date) |

> **Note:** `guardedValue` is a decimal string, not a scaled integer: the price-guard service writes it with `scaledToDecimalString` (`services/price-guard/src/pipeline.ts`), e.g. `"0.0657660"`.

### Positions endpoint

| Endpoint | Request Field(s) | Internal Handling | Response Fields & Format |
| --- | --- | --- | --- |
| `GET /v1/positions` | `party` (UUID query param, required) | Verifies `party` matches authenticated caller; queries `creditLine`, `pledge`, `exitQuote`, and `repoTrade` tables; returns raw DB rows with no conversion | `creditLines.limitAmount`, `pledges.units`, `exitQuotes.{units, price, usdcOut}`, `repoTrades.{units, cashAmount}` — **all raw DB decimal strings** (e.g. `"10.0000000"`) |

### Reports endpoint

| Endpoint | Request Field(s) | Internal Handling | Response Fields & Format |
| --- | --- | --- | --- |
| `GET /v1/reports/daily` | `date` (`YYYY-MM-DD`, optional) or `from`/`to` (`YYYY-MM-DD`, max 31 days), `format` (`"json"` \| `"csv"`, optional) | Queries caller's `marginEvent`, `liquidation`, `draw`, `repayment`, and public `priceSnapshot` for UTC date/range; returns raw DB rows with no conversion; CSV sets `content-type: text/csv; charset=utf-8` and `content-disposition: attachment; filename="ballast-daily-<date>.csv"`, flattening rows with leading `kind` column | `draws.amount`, `repayments.amount`, `liquidations.{units, proceeds, shortfall}` (**decimal strings**); `priceSnapshots.guardedValue` (raw DB); `marginEvents.ltvBps` (bps) |

### Transactions

| Endpoint | Request Field(s) | Description |
| --- | --- | --- |
| `GET /v1/tx/:hash` | `hash` in path | Read-only status of a built transaction (`{ txHash, kind, refId, status, ledger, error?, createdAt, settledAt }`) without touching the chain. Returns 404 for foreign or unknown transactions. |
| `POST /v1/tx/:hash/settle` | `hash` in path | Settles an intent by checking the chain outcome and updating internal status. |
| `POST /v1/tx/submit` | `signedXdr` in body | Submits a signed transaction envelope and waits for settlement. If the send fails it answers `502 { error: "submission failed", reason? }`: `reason` is the network's result code (`tx_bad_seq`, ...) or `try_again_later`, and is absent for any other failure. The underlying error is only logged, because it can name the RPC host. |

### Webhook event payloads

The management endpoints (`POST|GET /v1/webhooks/subscriptions`, `DELETE /v1/webhooks/subscriptions/:id`, etc.) contain no monetary amounts. Webhook event deliveries carry payloads with the envelope `{ event, occurredAt, data }`.

| Event | Direction | Internal Handling | `data` Amount Field(s) & Format |
| --- | --- | --- | --- |
| `liquidation.completed` | Outbound POST | `data` copied verbatim from `liquidation` table; no conversion | `units`, `proceeds`, `shortfall` (**decimal strings**) |
| `exit.filled` | Outbound POST | `data` copied verbatim from `exit_quote` table; no conversion | `units`, `usdcOut` (**decimal strings**) |
| `repo.leg1_settled` | Outbound POST | `data` copied verbatim from `repo_trade` table; no conversion | `units`, `cashAmount` (**decimal strings**) |
| `price.status_changed` | Outbound POST | `data` copied verbatim from `price_snapshot` table; no conversion | `value` (**decimal string**) |
| `margin.state_changed`, `.call_issued`, `.cured`, `liquidation.started` | Outbound POST | `data` copied verbatim from `margin_event` table; no conversion | `ltvBps` (basis points — not monetary) |

All monetary fields in webhook `data` are decimal strings copied as-is from the database.

### Markets endpoint

| Endpoint | Request Field(s) | Internal Handling | Response Fields & Format |
| --- | --- | --- | --- |
| `GET /v1/public/markets` | — (public, unauthenticated) | Pairs active assets with latest snapshot (`guardedValue`) and observations (`issuer_nav`, `redstone`); computes `ageS` (seconds) and `divergenceBps` (basis points); returns raw DB values with no conversion | `guarded.value`, `sources.issuerNav.value`, `sources.redstone.value` (raw DB values); `divergenceBps`, `priceBandBps` (bps); `ageS` (seconds); `guarded.status` (enum) |

### Known format mismatches (Issue #313)

Routes that return raw database rows bypass `decimalStringToScaled`, producing decimal strings instead of the scaled-integer strings returned by entity and contract-touching routes:

| Mismatch | Route A (Scaled Integer) | Route B (Raw DB Decimal) | Affected Fields |
| --- | --- | --- | --- |
| **Credit lines** | `GET /v1/credit-lines/:id` (`"100000000"`) | `GET /v1/positions` (`"10.0000000"`) | `limit` vs `limitAmount` |
| **Exit quotes** | `POST /v1/exit/quotes` (`"10000000"`) | `GET /v1/positions` (`"1.0000000"`) | `units`, `price`, `usdcOut` |
| **Draws & Repayments** | Intent payloads in `POST .../draws`, `repayments` (`"100000000"`) | `GET /v1/reports/daily` (`"10.0000000"`) | `amount` |
| **Repo & Pledges** | `POST .../proposals`, `pledges` (`"100000000"`) | `GET /v1/positions` (`"10.0000000"`) | `units`, `cashAmount` |

Before passing values from `GET /v1/positions` or `GET /v1/reports/daily` into contract calls or request bodies, convert them:

```ts
import { decimalStringToScaled } from "@ballast/domain-types";
const scaled = decimalStringToScaled(position.creditLines[0].limitAmount);
```

## Margin thresholds configuration

The API's fallback margin classification and pledge release gates use three configurable thresholds in basis points:
- `API_MARGIN_WARNING_BPS` (default: `7000` / 70%)
- `API_MARGIN_CALL_BPS` (default: `8000` / 80%)
- `API_MARGIN_LIQUIDATION_BPS` (default: `9000` / 90%)

These must satisfy `API_MARGIN_WARNING_BPS < API_MARGIN_CALL_BPS < API_MARGIN_LIQUIDATION_BPS <= 10000`. They should match the per-asset thresholds configured on the `CreditLine` and `PledgeVault` smart contracts via `configure_asset`.


## Testing

Run the unit test suite with:

```bash
pnpm --filter @ballast/service-api test
```

Tests live under `services/api/src/__tests__/` and use Vitest with Fastify's `app.inject()` so routes
are exercised without binding a TCP port or running Postgres or Stellar RPC.

### Dependency injection

`buildServer({ config, db, contracts, chain })` accepts injectable fakes for:
- `db` — Drizzle database handle (`createFakeDb` or a per-test stateful fake)
- `contracts` — contract client bundle (cast as `ContractClients`)
- `chain` — transaction submission / settlement gateway (`ChainGateway`)

This keeps tests fast, deterministic, and offline.

### `fake-db.ts` pattern and limits

`services/api/src/__tests__/fake-db.ts` provides a minimal `createFakeDb` helper:
- `select().from(table)` returns the array registered for `table`.
- `.where()`, `.orderBy()`, and `.limit()` are **no-ops** — they always return the full registered array.
- Because no real Postgres is running, **UUID format errors, foreign-key errors, unique constraints, and SQL type coercion are not exercised**.
- Whenever a test depends on filtering, ordering, uniqueness, or row mutation across calls, write a small **stateful fake** (see `intents.test.ts` or `api-keys.test.ts`) instead of relying on `createFakeDb`.

### New route test template

```ts
import { describe, expect, it } from "vitest";
import { schema } from "@ballast/db";
import type { ApiConfig } from "../config.js";
import type { ContractClients } from "../contract-clients.js";
import { buildServer } from "../server.js";
import { signSessionToken } from "../session-token.js";
import { createFakeDb } from "./fake-db.js";

const config: ApiConfig = {
  port: 0,
  jwtSigningSecret: "test-signing-key",
  sep10ServerSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  sep10HomeDomain: "localhost",
  sep10WebAuthDomain: "localhost",
  networkPassphrase: "Test SDF Network ; September 2015",
  webhookSecretKey: "ab".repeat(32),
  apiKeySecretKey: "cd".repeat(32),
  complianceEnforced: false,
  consoleOrigin: "http://localhost:5173",
};

describe("GET /v1/example", () => {
  it("returns 200 for an authenticated session", async () => {
    const partyId = "33333333-3333-3333-3333-333333333333";
    const stellarAccount = "GABCDEFTESTACCOUNT";
    const db = createFakeDb(
      new Map([[schema.partyAccount, [{ partyId, stellarAccount, role: "borrower" }]]]),
    );
    const app = buildServer({ config, db, contracts: {} as ContractClients });
    const token = signSessionToken(stellarAccount, config.jwtSigningSecret);

    const res = await app.inject({
      method: "GET",
      url: `/v1/positions?party=${partyId}`,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
  });
});
```
