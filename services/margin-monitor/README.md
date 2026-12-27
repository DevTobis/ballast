# services/margin-monitor

Polling worker that watches every open credit line and records when its margin state changes. It has no
HTTP surface and sends no transactions, so it needs no operator key.

Every poll it selects `credit_line` rows with status `open` and an on-chain `contract_line_id`, and for each
one calls `CreditLine.ltv` (a read-only simulation). The LTV and state (`Healthy`, `Warning`, `MarginCall`,
`Liquidation`, as the contract defines them) always come from the contract, never from off-chain arithmetic,
so they match what a real liquidation would use. The result is compared with the line's latest
`margin_event`; a line with no prior event counts as `Healthy`.

On a change it inserts a `margin_event` (`from_state`, `to_state`, `ltv_bps`, and the newest `price_snapshot`
for the first pledged asset of the line, if any) and logs it. Moving to `MarginCall` or `Liquidation` also
fires a `margin_call` alert. Recovering from an unhealthy state (`MarginCall` or `Liquidation`) back into
`Healthy` or `Warning` fires a `margin_recovered` alert. An unchanged state writes nothing. A failure on one
line is logged and the other lines are still checked.

## Timing and Cure Window Latency

### Detection Latency
The margin monitor runs a continuous polling loop (`MARGIN_MONITOR_POLL_MS`, default 15,000 ms / 15 seconds).
- **Worst-case detection latency**: `MARGIN_MONITOR_POLL_MS` + duration of the polling pass across all open credit lines.
- During quiet conditions, a collateral shortfall or price drop is detected within seconds of the price snapshot being published.

### Relationship to the Cure Window
The keeper's `cure-expiry` liquidation job explicitly uses the monitor's `margin_event.created_at` timestamp as the start of the borrower's cure clock (`breachStart = event.createdAt` in `services/keeper/src/jobs/cureExpiry.ts:94-98`):
- If the margin monitor is delayed, stopped, or experiencing slow poll passes, the `created_at` timestamp is recorded later than the true on-chain price breach.
- Consequently, **any monitor delay directly extends the effective cure window** afforded to the borrower before liquidation can be triggered on-chain.

### Choosing MARGIN_MONITOR_POLL_MS vs. cureWindowS
- Keep `MARGIN_MONITOR_POLL_MS` significantly smaller (e.g. 15–30 seconds) than contractual line cure windows (`cureWindowS`, typically hours or days).
- If poll duration grows as line volume scales, monitor metrics and tune `MARGIN_MONITOR_POLL_MS` to ensure detection lag remains a negligible fraction of `cureWindowS`.

### Sizing MARGIN_MONITOR_POLL_MS (RPC Calls & DB Queries)
The polling loop in `src/index.ts` and `src/poll.ts` loads open `credit_line` rows, checks the lines that have a `contract_line_id` in batches of `MARGIN_MONITOR_CONCURRENCY` (default `10`) via `recomputeLine(...)`, and starts the `MARGIN_MONITOR_POLL_MS` sleep **only after the entire pass finishes**.

Per pass (for `N` open lines with a `contract_line_id`):
- **RPC calls:** `N` read-only `CreditLine.ltv` simulations (`1` per line).
- **DB queries (steady state, no state change):** `1 + N` (`1` query for open `credit_line` rows + `1` latest `margin_event` query per line).
- **DB queries (when a line's state changes):** up to **`3` additional queries** for that line (`1` `pledge` lookup, `1` `price_snapshot` lookup when a pledge exists, and `1` `margin_event` insert).

**Formulas** (pause `P = MARGIN_MONITOR_POLL_MS` in ms, average pass duration `D` in ms):
- `passes_per_hour = 3_600_000 / (P + D)`
- `rpc_calls_per_hour = N * passes_per_hour`
- `db_queries_per_hour (steady state) = (1 + N) * passes_per_hour`

Upper-bound estimates per hour when `D << P`:

| Open lines (`N`) | `15 s` (`240` passes/hr) — RPC / DB | `30 s` (`120` passes/hr) — RPC / DB | `60 s` (`60` passes/hr) — RPC / DB |
| --- | --- | --- | --- |
| `10` | `2,400` / `2,640` | `1,200` / `1,320` | `600` / `660` |
| `50` | `12,000` / `12,240` | `6,000` / `6,120` | `3,000` / `3,060` |
| `100` | `24,000` / `24,240` | `12,000` / `12,120` | `6,000` / `6,060` |
| `250` | `60,000` / `60,240` | `30,000` / `30,120` | `15,000` / `15,060` |

**Public RPC rate limits:** Public Soroban RPC endpoints apply strict per-IP/per-second rate limits. At `100` open lines and the default `15 s` interval (`24,000` simulations/hr, ~`6.7` req/s if passes are fast), a public RPC can throttle or fail simulations, delaying breach detection and extending effective cure windows. When running against a rate-limited RPC, raise `MARGIN_MONITOR_POLL_MS` (keeping it well under `cureWindowS`) or configure `STELLAR_RPC_URL` to use a dedicated RPC node. A batch sends its simulations at once, so lower `MARGIN_MONITOR_CONCURRENCY` if the RPC rejects bursts. Because the pause begins after each pass ends, slow RPC responses naturally reduce effective pass frequency as `D` grows.

## LTV samples

`margin_event` only records state changes, so a line sitting in `Warning` leaves no trail. Each pass also
writes a `margin_sample` row (`credit_line_id`, `ltv_bps`, `state`, `sampled_at`) for a line when:

- it has no sample yet,
- LTV moved by at least `MARGIN_SAMPLE_BPS` (default `100`) since the last sample, or
- the last sample is at least `MARGIN_SAMPLE_MINUTES` old (default `60`).

Both must be positive integers; anything else falls back to the default. Sampling adds one query per
line per pass to the query counts above, plus one insert when a row is written.

**Retention:** rows are never deleted by the service. At the defaults a quiet line adds 24 rows a day.
Delete old rows on your own schedule, for example
`DELETE FROM margin_sample WHERE sampled_at < now() - interval '90 days';`. Nothing reads these rows to
make decisions, so removing them is safe.

## Alerts and Webhook Delivery

When a credit line transitions into `MarginCall` or `Liquidation`, the monitor fires a `margin_call` alert via `@ballast/observability`. Alerts are logged to stdout and posted as JSON to `ALERT_WEBHOOK_URL` (if configured).

### Sample Payload

```json
{
  "text": "[ballast/margin-monitor] margin_call (line-f47ac10b)",
  "content": "[ballast/margin-monitor] margin_call (line-f47ac10b)",
  "service": "margin-monitor",
  "kind": "margin_call",
  "context": {
    "creditLineId": "line-f47ac10b",
    "state": "MarginCall",
    "ltvBps": 8500
  },
  "at": "2026-10-15T12:00:00.000Z"
}
```

- `text`: Alert summary for Slack-compatible integrations.
- `content`: Alert summary for Discord-compatible integrations.
- `service`: `"margin-monitor"`.
- `kind`: `"margin_call"`.
- `context`:
  - `creditLineId`: The database UUID of the credit line.
  - `state`: The contract margin state (`"MarginCall"` or `"Liquidation"`).
  - `ltvBps`: The loan-to-value ratio in basis points (e.g. `8500` = 85.00%).
- `at`: ISO 8601 timestamp of alert generation.

### Cooldown and Deduplication Rule

- **Cooldown window**: Defined by `ALERT_COOLDOWN_S` (default `900` seconds / 15 minutes).
- **Dedupe key**: Formatted as `${kind}:${creditLineId}:${state}` (e.g. `margin_call:line-f47ac10b:MarginCall`).
- **Suppression**: Repeated alerts for the same line in the same state within the cooldown window are suppressed from webhook dispatch (always logged to console).
- **Escalation**: Because the target state is included in the dedupe key, a line escalating from `MarginCall` to `Liquidation` within 15 minutes generates a distinct key (`margin_call:line-f47ac10b:Liquidation`) and is delivered immediately without being suppressed by the previous warning (see [#53](https://github.com/DevTobis/ballast/issues/53)).

### Current Limitations

- **Summary Text Headline**: The outer `text` and `content` fields format as `[ballast/margin-monitor] margin_call (<creditLineId>)` and do not include the specific target state in the text string itself. Downstream consumers and notification parsers must inspect `context.state` (or `context.ltvBps`) to distinguish between an initial `MarginCall` and an urgent `Liquidation` escalation. The escalation itself is no longer swallowed by the cooldown, because the state is part of the dedupe key (#53).

## How it connects to the rest

- `services/api` has a webhook outbox that scans new `margin_event` rows and enqueues deliveries to
  subscribers. This service does not call the API.
- `services/keeper`'s `cure-expiry` job reads the latest `margin_event` to decide which lines to poke and
  liquidate, and counts the cure window from these rows' timestamps. This service never liquidates.
- `services/price-guard` writes the `price_snapshot` rows referenced by `margin_event`.

## Run

```
pnpm dev                                          # from the repo root, with every other service
pnpm --filter @ballast/service-margin-monitor dev # this service only (tsx watch)
pnpm --filter @ballast/service-margin-monitor build && pnpm --filter @ballast/service-margin-monitor start
```

The repo-root `.env` is loaded automatically.

## Environment

- `DATABASE_URL`: Postgres.
- `STELLAR_NETWORK`, `STELLAR_RPC_URL`, `STELLAR_HORIZON_URL`, `STELLAR_NETWORK_PASSPHRASE`: network.
- `STELLAR_SIMULATION_SOURCE`: funded account the `ltv` simulation runs as. Required; it never signs.
- `CREDIT_LINE_CONTRACT_ID`: required; startup fails without it.
- `MARGIN_SAMPLE_BPS`, `MARGIN_SAMPLE_MINUTES`: see [LTV samples](#ltv-samples).
- `MARGIN_MONITOR_POLL_MS`: pause between polls, default `15000`. The next poll starts after the previous
  one finishes plus this pause.
- `MARGIN_MONITOR_CONCURRENCY`: how many lines are checked at once, default `10`. Anything that is not a
  positive whole number uses the default. Each pass logs how many lines it checked and how long it took.
- `ALERT_WEBHOOK_URL`, `ALERT_COOLDOWN_S`: optional delivery of the `margin_call` alert; it is always logged.

## Source map

- `src/index.ts`: startup, the polling loop, per-line error handling.
- `src/monitor.ts`: `recomputeLine`, the read, compare and record step.

## Tests

`pnpm --filter @ballast/service-margin-monitor test` (vitest). `monitor.test.ts` uses a stubbed database
query chain, a stubbed `CreditLineClient` and a spy alerter. It covers: no write when the state is
unchanged; a `margin_event` plus alert on the move to `MarginCall`; a first event treated as coming from
`Healthy`. The polling loop in `index.ts` is not covered. Test doubles live only in `*.test.ts`; `src` has
no mock data.

## Shutdown

On `SIGTERM` or `SIGINT`, the monitor finishes any in-flight poll pass, cancels the pause between polls immediately, closes the database pool (`db.$client.end()`), and exits without leaving an insert-then-alert sequence half-written.

## Does not

- Subscribe to price updates or chain events: it polls, so a state change is seen up to one interval late
  (a code comment calls polling a stand-in until the indexer's `chain_event` stream can drive it).
- Record a repeat of the same state, or distinguish a changed LTV within a state.
- Check repo trades: repo margin is handled by `services/keeper`'s `repo-margin` job.
- Send webhooks or call `liquidate`.
