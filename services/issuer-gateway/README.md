# services/issuer-gateway

Internal HTTP front for RWA issuers' back offices: authorisation to hold an asset, SEP-8 transaction
approval, lien freeze and release, and redemption. One adapter per issuer (Spiko, Etherfuse, Franklin)
sits behind a common `IssuerAdapter` interface. Every call is recorded in `audit_log`
(`actor = 'issuer-gateway'`).

## Endpoints

All `POST`, under `/internal/issuers/:code/` where `:code` is `spiko`, `etherfuse` or `franklin`:

| path | body | action logged |
|---|---|---|
| `authorize` | `assetCode`, `holderAddress` | `issuer.authorize` |
| `sep8-approve` | `assetCode`, `txXdr` | `issuer.sep8_approve` |
| `lien-freeze` | `assetCode`, `holderAddress`, `units` (decimal string) | `issuer.lien_freeze` |
| `lien-release` | `assetCode`, `lienRef` | `issuer.lien_release` |
| `redeem` | `assetCode`, `units`, `destination` | `issuer.redeem` |

Every route takes a JSON object as its body. A request with no body, a `null` body, an array or a bare
value is answered `400 { "error": "request body must be a JSON object" }` before any issuer is called
and without an audit row. The token check comes first, so a caller without the token gets `401`
whatever it sent. The fields inside the object are not validated here yet.

### Idempotency keys (lien-freeze, redeem)

A lien or a redemption is a lasting obligation at the issuer, so a caller that times out and retries
must not create a second one. Send an `Idempotency-Key` header (1-255 printable ASCII characters, no
spaces) on `lien-freeze` and `redeem`:

- The first request claims `(issuer code, route, key)` in `issuer_idempotency` before calling the issuer,
  then stores the issuer's result. The issuer code is matched case-insensitively.
- A later request with the same key and the same parameters gets that stored result with
  `Idempotent-Replayed: true`. The issuer is not called and no audit row is written.
- The same key with different parameters is `422`. `units` is compared as a number, so `"01000"` equals
  `"1000"`. The same key on another issuer or route is unrelated.
- While the first request is still waiting on the issuer, the same key gets `409`; retry later.
- If the issuer call fails, the claim is released and the same key can be retried.
- The key is also sent to the issuer as an `Idempotency-Key` header, so an issuer that honours it can drop
  a duplicate the gateway cannot see (a retry after a timeout that did reach it). Whether any issuer
  honours it is unknown, like the rest of these back-office endpoints.
- A malformed key is `400`. The audit row of a keyed request records `idempotencyKey`.

**Requests without the header behave exactly as before:** every request reaches the issuer, and nothing
is stored or forwarded. The other three routes ignore the header.

## Adapters

There is no mock mode. An issuer is served only when `<ISSUER>_API_BASE_URL` and `<ISSUER>_API_KEY` are
both set; otherwise its endpoints fail (HTTP 500) and never return an approval. An unknown code also
returns 500. Adapters are built per request, so issuers can be configured independently.

- SEP-8 follows the Stellar Regulated Assets protocol: the adapter POSTs `{ tx }` to
  `<ISSUER>_SEP8_APPROVAL_SERVER_URL` (default `<base URL>/sep8`) and maps `success`, `revised`,
  `rejected` and `pending` onto the interface.
- Outbound HTTP requests have a 15-second timeout by default, including reading the response body.
  Timeout errors name the issuer and adapter operation. Requests are not automatically retried:
  a timeout does not establish whether the issuer processed the request.
- Authorisation, liens and redemptions call `POST /v1/authorizations`, `POST /v1/liens`,
  `DELETE /v1/liens/:ref` and `POST /v1/redemptions` with a bearer key. **These endpoints are guesses**:
  none of the three issuers publishes such an API. They are marked TODO in the adapters and must be
  replaced with whatever each issuer provides under its integration agreement. Nothing here has run
  against a real issuer.

## Caller identity

Callers must send `x-caller`, a short name for the service making the request (for example `keeper`).
`x-request-id` is optional; a UUID is generated when it is absent. Every response to an authenticated
request returns `x-request-id`, and every `audit_log` payload records `requestId` and `caller`
(`unknown` if `x-caller` is missing). Values longer than 128 characters or not printable ASCII are
treated as absent. Both are self-reported and are not proof of who called.

## Security

Every request needs `x-internal-token` equal to `INTERNAL_API_TOKEN` (at least 32 characters,
constant-time compare); the service will not start without it. It binds to `127.0.0.1` unless
`ISSUER_GATEWAY_HOST` is set. Request bodies are not validated beyond that, and only `units` is parsed
(as a bigint). Keep it on a private network.

## Run

```
pnpm --filter @ballast/service-issuer-gateway dev      # tsx watch, loads the repo-root .env
pnpm --filter @ballast/service-issuer-gateway build && pnpm --filter @ballast/service-issuer-gateway start
```

`pnpm dev` at the root also starts it; only `INTERNAL_API_TOKEN` and `DATABASE_URL` are needed to boot.

## Environment

| variable | purpose |
|---|---|
| `INTERNAL_API_TOKEN` | shared secret for the header above |
| `ISSUER_GATEWAY_PORT` (3001), `ISSUER_GATEWAY_HOST` (127.0.0.1) | listen address |
| `ISSUER_GATEWAY_TIMEOUT_MS` (15000) | per-request issuer API and SEP-8 HTTP timeout in milliseconds, including the response body; integer from 1 to 2147483647 (invalid values fail before the request) |
| `DATABASE_URL` | Postgres, for `audit_log` and `issuer_idempotency` |
| `SPIKO_`, `ETHERFUSE_`, `FRANKLIN_` + `API_BASE_URL`, `API_KEY`, `SEP8_APPROVAL_SERVER_URL` | per-issuer back office: nine variables, listed below |

### Per-issuer variables

Nine variables, three per issuer, read in `src/registry.ts` each time an adapter is built:

| variable | required | default | secret | purpose |
|---|---|---|---|---|
| `SPIKO_API_BASE_URL` | required to serve Spiko | none | no | Base URL of Spiko's back-office API. Trailing slashes are removed; `/v1/...` paths are appended to it. |
| `SPIKO_API_KEY` | required to serve Spiko | none | **yes** | Sent to the back-office API as `Authorization: Bearer <key>`. |
| `SPIKO_SEP8_APPROVAL_SERVER_URL` | optional | `<SPIKO_API_BASE_URL>/sep8` | no | Spiko's SEP-8 approval server, used as given. |
| `ETHERFUSE_API_BASE_URL` | required to serve Etherfuse | none | no | Base URL of Etherfuse's back-office API. Trailing slashes are removed; `/v1/...` paths are appended to it. |
| `ETHERFUSE_API_KEY` | required to serve Etherfuse | none | **yes** | Sent to the back-office API as `Authorization: Bearer <key>`. |
| `ETHERFUSE_SEP8_APPROVAL_SERVER_URL` | optional | `<ETHERFUSE_API_BASE_URL>/sep8` | no | Etherfuse's SEP-8 approval server, used as given. |
| `FRANKLIN_API_BASE_URL` | required to serve Franklin | none | no | Base URL of Franklin's back-office API. Trailing slashes are removed; `/v1/...` paths are appended to it. |
| `FRANKLIN_API_KEY` | required to serve Franklin | none | **yes** | Sent to the back-office API as `Authorization: Bearer <key>`. |
| `FRANKLIN_SEP8_APPROVAL_SERVER_URL` | optional | `<FRANKLIN_API_BASE_URL>/sep8` | no | Franklin's SEP-8 approval server, used as given. |

- **Required means required for that issuer only.** The service starts with none of the nine set. An
  issuer whose base URL or key is unset or empty is unusable: all five of its endpoints, `sep8-approve`
  included, answer HTTP 500, because the adapter refuses to be built
  (`<Issuer>Adapter: missing required config: baseUrl, apiKey`, naming whichever is missing). The other
  issuers are unaffected.
- **Secrets.** The three `*_API_KEY` values are credentials: keep them out of version control and logs.
  The URLs are not secret. (`INTERNAL_API_TOKEN` and `DATABASE_URL` above are secrets too.)
- **SEP-8 fallback.** When `<ISSUER>_SEP8_APPROVAL_SERVER_URL` is unset or empty, the adapter posts to
  the issuer's base URL, after trailing slashes are removed, plus `/sep8`. When it is set, it is used
  exactly as written, with no trimming and no path added. Setting it does not make an issuer usable on
  its own: the base URL and key are still required. The SEP-8 request carries no API key.

## Source map

- `src/index.ts`: Fastify routes and audit logging.
- `src/idempotency.ts`: `Idempotency-Key` parsing and `runIdempotent` (claim, call once, store, replay).
- `src/registry.ts`: `getAdapter`, env-driven selection.
- `src/adapter.ts`: the `IssuerAdapter` interface.
- `src/adapters/`: `spikoAdapter.ts`, `etherfuseAdapter.ts`, `franklinAdapter.ts`, and `liveShared.ts`
  (bearer-auth JSON requests, SEP-8 call and response mapping).

## Tests

`pnpm --filter @ballast/service-issuer-gateway test` (vitest; `fetch` is stubbed, the database is a
fake). `src/index.test.ts` covers all five endpoints through the real adapters, the 500 for an
unconfigured or unknown issuer, and 401 without the token before any issuer is contacted.
`src/__tests__/liveAdapters.test.ts` covers fail-fast config checks, request shapes, error text on
non-2xx, the SEP-8 status mapping and URL override, and `getAdapter`. The stubbed responses are the
shapes the adapters expect, not recordings of a real issuer.
`src/__tests__/liveShared.test.ts` covers stalled fetches and response bodies, timeout configuration,
issuer/operation diagnostics, and the absence of automatic POST retries.
`src/idempotency.test.ts` drives both keyed routes through the real adapters against an in-memory
`issuer_idempotency` table. It covers:
- a replay returns the first result with one issuer call, and the key is forwarded;
- 422 for changed parameters, and equal `units` written differently counting as the same request;
- scoping by issuer and route;
- unchanged behaviour without a key;
- releasing the key after an issuer failure;
- 409 while the first request is in flight;
- a failed store or release being logged without hiding the issuer's answer;
- 400 for malformed keys.

## Known limits

- Nothing calls this service yet (`scripts/README.md` says the same).
- The back-office endpoints above are unverified; only the SEP-8 leg follows a published protocol.
- Failures surface as bare 500s, and the audit row is written after the adapter call returns, so a failed
  issuer call leaves no audit row.
- If the database fails to store a keyed result after the issuer succeeded, or to release a key after the
  issuer failed, the key stays `in_flight`: every later request with it gets `409` until the
  `issuer_idempotency` row is removed by hand. Both cases are logged at error level. Stored keys are
  never expired.
- A request whose issuer call timed out after reaching the issuer releases its key, so a retry with the
  same key does reach the issuer again. Only an issuer that honours the forwarded `Idempotency-Key`
  prevents a duplicate in that case.
