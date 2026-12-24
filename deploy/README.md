# Deploying Ballast

`docker-compose.prod.yml` runs the price layer on one host: Postgres, a one-shot migration, the API,
the price-guard publisher, the indexer, and Caddy serving the console and terminating TLS (certificates
are fetched and renewed automatically).

```
cp deploy/.env.prod.example deploy/.env.prod        # fill it in
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d --build
```

Add `--profile lending` for the keeper, margin monitor and ledger once the lending contracts exist.

## Deployment Constraints

### Keeper: Single Instance Only
- **Constraint**: Run exactly **one** instance of the `keeper` service per operator signing account (`--scale keeper=1`).
- **Why**: The keeper signs on-chain transactions using a single operator key. Concurrent instances attempting to sign at the same time cause sequence number collisions (`txBadSeq`), redundant gas fees, and race conditions leading to duplicate liquidation bookings.
- **Restarts**: Deployments must use a **stop-before-start** strategy rather than overlapping rolling updates. The compose file configures `stop_grace_period: 70s` so in-flight keeper jobs can finish before shutdown.
- **Advisory locks**: Postgres advisory locks (`pg_try_advisory_lock`) are used internally to prevent concurrent job runs if an overlap occurs, but scaling replicas is unsupported. See `services/keeper/README.md`.

## Images

- **Service images** (`--target service --build-arg SERVICE=<name>`) hold one service's compiled `dist/` and
  its production dependencies, run `node` directly under `tini` as the `node` user, and stop promptly on
  `docker stop`. The API, issuer-gateway and payout-hop have a `HEALTHCHECK`. The service is fixed at build
  time: setting `SERVICE` on a running container does nothing.
- **The tools image** (`--target tools`) has the sources, dev dependencies and `tsx`. `migrate` and `seed` use
  it, and it runs the other operator commands, for example:

```
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod run --rm migrate \
  pnpm --filter @ballast/db compliance kyb <partyId> approved
```

## Before the first start

1. **Run the shadow run first** (`scripts/shadow-run.sh`, or `PRICE_GUARD_PUBLISH=false` here) for a week
   or two and read the divergence and staleness in Postgres.
2. **Deploy the on-chain price layer** with `scripts/deploy-mainnet-prices.sh` (it previews with
   `--dry-run`, refuses to run without `CONFIRM_MAINNET=deploy-prices`, and never creates keys). Copy the
   ids from `.env.mainnet-deploy` into `.env.prod`.
3. **Keys.** The price publisher and keeper sign with Vault Transit (AppRole) or AWS KMS; the local
   raw-secret mode throws under `NODE_ENV=production`. The publisher account needs a little XLM; the
   services alert when it runs low (`OPERATOR_MIN_XLM`).
   The API's own secrets (`JWT_SIGNING_SECRET`, `SEP10_SERVER_SECRET`, `WEBHOOK_SECRET_KEY`,
   `API_KEY_SECRET_KEY`) can instead be mounted as files and named with `<NAME>_FILE`
   (e.g. `JWT_SIGNING_SECRET_FILE=/run/secrets/jwt`), the Docker/Kubernetes secrets convention, so
   they never appear in the container's environment.
4. **DNS** for `API_DOMAIN` and `CONSOLE_DOMAIN` must point at this host and ports 80/443 must be open
   before Caddy starts, or certificate issuance fails.
5. **Seed the asset table** once the stack is up (see the next section); without it nothing is published.

### Client addresses and CORS

The API enforces per-IP rate limits and failed-authentication lockouts (e.g. 30 failed auth attempts per
minute per client address). Because Caddy terminates TLS and proxies requests to `api:3000`, every request
would otherwise appear to originate from the Caddy container's IP, causing all users to share a single rate
limit and lockout bucket.

`TRUST_PROXY` controls how Fastify derives `request.ip` from `X-Forwarded-For`:

- **`false` (default when unset):** Ignores `X-Forwarded-For` and uses the direct TCP peer address. Safe
  only when no reverse proxy sits in front of the API.
- **Hop count (e.g. `1`, recommended behind Caddy):** Trusts the right-most *N* proxy hops. Behind a single
  Caddy instance that appends the real client IP, `TRUST_PROXY=1` ensures Fastify reads the address Caddy
  appended rather than an attacker-supplied left-most header value.
- **CIDR list / IP string (e.g. `172.16.0.0/12` or `127.0.0.1`):** Trusts `X-Forwarded-For` only when the
  immediate peer falls within the given address or CIDR range.
- **`true`:** Trusts the left-most entry in `X-Forwarded-For` unconditionally. Only use this if an upstream
  proxy strips and overwrites any client-supplied `X-Forwarded-For` header; otherwise a client can spoof its
  address to bypass rate limits.

**Network isolation:** Port `3000` on the `api` container must **not** be published or reachable from outside
the Docker network except through Caddy. If clients can connect to port `3000` directly while `TRUST_PROXY`
is enabled, they can forge `X-Forwarded-For` freely.

**How to verify `TRUST_PROXY`:**

1. Confirm port `3000` is unreachable from outside the host (connections should time out or be refused).
2. Send repeated unauthenticated or invalid-key requests through Caddy with a spoofed header:
   ```bash
   curl -i -H "X-Forwarded-For: 1.2.3.4" -H "x-api-key: invalid" "https://$API_DOMAIN/v1/positions"
   ```
3. With `TRUST_PROXY=1` (or a CIDR matching Caddy), the API logs and rate-limits your **real** client IP
   (the hop Caddy appended), so changing the spoofed `X-Forwarded-For` value does **not** reset the `429`
   lockout. If changing the header bypasses the `429`, `TRUST_PROXY` is too permissive (e.g. `true` with
   header appending).

**CORS (`CONSOLE_ORIGIN`):**

`CONSOLE_ORIGIN` is passed directly to `@fastify/cors`'s `origin` option and is required in production
(`*` is never allowed). It must be a **single exact origin** consisting of scheme, host, and optional port,
with **no trailing slash** and no path (for example `https://console.example.com`, not
`https://console.example.com/`).

## Seed the asset table

The price-guard publishes the rows of the `asset` table whose `status` is `active`, and nothing but
this step fills it. Skip it and the price-guard logs `cycle complete` with `count: 0` forever while the
public live-price page stays empty. Run it once, after `up` and after step 2 (the on-chain assets
must already be configured, because the rows go live as soon as they exist):

```
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod --profile seed run --rm seed
```

It reads `scripts/shadow-assets.json` and prints `CODE: seeded (<contract id>)` per asset. It is safe
to repeat: assets already in the table print `already seeded` and are left alone. Check the result:

```
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod exec postgres \
  psql -U ballast -d ballast -c "select code, status, contract_c from asset order by code"
```

You should see one `active` row per entry in `scripts/shadow-assets.json` (three today), and each
`contract_c` should equal the matching `SAC_<CODE>` line in `.env.mainnet-deploy`. Within a cron tick
(one minute by default) `docker compose ... logs price-guard` shows `price-guard: cycle complete` with
`count` equal to that number of rows.

## When an alert fires

Set `ALERT_WEBHOOK_URL` in `deploy/.env.prod` to receive alerts. What to do about each one is in
[`docs/runbooks/`](../docs/runbooks/README.md):

- [Price Halted or Degraded](../docs/runbooks/price-halt.md)
- [Operator balance low](../docs/runbooks/low-balance.md)
- [Reconciliation break](../docs/runbooks/reconciliation-break.md)
- [Indexer lag](../docs/runbooks/indexer-lag.md)
- [Key rotation](../docs/runbooks/key-rotation.md) (Vault Transit, AppRole, SEP-10)

## Verified so far

CI runs `scripts/check-service-image.sh` on every pull request: it builds the images, applies the
migrations and the seed, starts every service above against an empty database and stops it again. With the
production secrets missing a service exits at once with the list of what is missing, rather than booting
insecurely. That run uses throwaway keys and no Stellar network; the full stack against a real network and
TLS issuance have not been run end to end.

What CI does check, on every pull request, is that the configuration is well formed:
`scripts/check-deploy-config.sh` runs `docker compose config` on `docker-compose.yml` and on this
directory's compose file, asserts which services each produces (with and without `--profile lending`
and `--profile seed`), checks that every `${VARIABLE}` the compose file reads is in `.env.prod.example`,
and runs `caddy validate` on the `Caddyfile`. It uses dummy values and a throwaway copy of this
directory, so it needs no secrets and never reads your `.env.prod`. If you add or rename a service or a
variable, update the expected lists at the top of that script. Passing it says the files are valid, not
that the stack works.

## What is and is not covered

- Postgres data lives in the `pgdata` volume. Back it up; nothing here does.
- Single host, no failover. The services are safe to restart (every job is idempotent) but there is no
  second copy running.
- `docker-compose.yml` at the repo root is the local development stack, not this one.

### Container hardening and resource limits

Every Node service in `deploy/docker-compose.prod.yml` (via `x-service`) runs with:
- `read_only: true` and a `/tmp` `tmpfs` mount
- `cap_drop: [ALL]` and `security_opt: [no-new-privileges:true]`
- `pids_limit`, `mem_limit`, and `json-file` log rotation (`max-size` / `max-file`)

`postgres` and `caddy` also set `no-new-privileges:true`, `pids_limit`, `mem_limit`, and log rotation.
All limits can be overridden via environment variables:

| Variable | Default | Applies to |
|---|---|---|
| `SERVICE_MEM_LIMIT` | `512m` | Node services (`x-service`) |
| `SERVICE_PIDS_LIMIT` | `128` | Node services (`x-service`) |
| `POSTGRES_MEM_LIMIT` | `1g` | `postgres` |
| `POSTGRES_PIDS_LIMIT` | `256` | `postgres` |
| `CADDY_MEM_LIMIT` | `256m` | `caddy` |
| `CADDY_PIDS_LIMIT` | `128` | `caddy` |
| `LOG_MAX_SIZE` | `10m` | All services (`json-file`) |
| `LOG_MAX_FILE` | `5` | All services (`json-file`) |

## Replica Safety and Service Scaling

| Service | Replicas Allowed | What Breaks If Doubled | Restart Behaviour | Code Trace |
|---|---|---|---|---|
| `keeper` | **1 only** | Stellar account sequence collision (`txBadSeq`); race conditions on liquidations and repo margin calls; redundant gas fees. (Advisory locking mitigates temporary restarts, but multiple active replicas are unsupported). | Scheduled via `node-cron`. Missed ticks during downtime are not queued or backfilled; execution resumes at the next scheduled tick. | `services/keeper/src/index.ts:35`, `services/keeper/src/lock.ts` |
| `margin-monitor` | **1 only** | Concurrent instances poll the same lines, generating duplicate `margin_event` rows in Postgres, duplicate alert dispatches, and unnecessary contract simulation load. | Polling loop with delay. Resumes immediately on container startup; missed checks during downtime are evaluated on the first pass. | `services/margin-monitor/src/index.ts:22`, `services/margin-monitor/src/poll.ts` |
| `ledger` | **1 only** | Simultaneous reconciliation runs generate duplicate `reconciliation_run` and break audit records and duplicate alert notifications. | Scheduled task. Missed scheduled reconciliation runs are not backfilled; next run executes on schedule. | `services/ledger/src/index.ts`, `services/ledger/src/reconcile.ts` |
| `indexer` | **1 (idempotent)** | Safely deduplicates via unique constraint `chain_event_event_id_uq` (`onConflictDoNothing`), but concurrent replicas waste Stellar RPC credits, CPU, and DB connections scanning redundant ledger pages. | Poller loop. Reads the cursor or latest ledger from Postgres on startup and continues forward; missed ledgers during downtime are naturally caught up. | `services/indexer/src/poller.ts:235`, `services/indexer/src/index.ts` |

### Missed-Tick Policy
None of the operational services (keeper, margin-monitor, ledger) queue or replay missed cron ticks during container downtime. When restarted, cron jobs wait for the next scheduled tick without catch-up.
