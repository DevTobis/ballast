#!/usr/bin/env bash
# Validates the deployment configuration without starting anything and without any secret:
#
#   - docker-compose.yml and deploy/docker-compose.prod.yml parse and resolve (`docker compose config`)
#   - the services each file produces are the expected ones, with and without the `lending` (and
#     `seed`) profiles, so a service that is dropped, renamed or moved behind a profile is noticed
#   - every `${VARIABLE}` the prod compose file reads is documented in deploy/.env.prod.example
#   - deploy/Caddyfile is valid Caddy configuration (`caddy validate`, in the same `caddy:2-alpine`
#     image the console is built on)
#
# deploy/docker-compose.prod.yml reads `.env.prod`, which is never committed, so the prod checks run
# on a throwaway copy of deploy/ with the example file standing in for it. A real deploy/.env.prod is
# never read or touched. Every value is a dummy.
#
#   scripts/check-deploy-config.sh    # run by CI; needs `docker` with the compose plugin
#
# COMPOSE_CMD (default `docker compose`) and CONTAINER_CLI (default `docker`) can be set to run it
# with another runtime, for example CONTAINER_CLI=podman.

set -euo pipefail
cd "$(dirname "$0")/.."

read -r -a COMPOSE <<< "${COMPOSE_CMD:-docker compose}"
CONTAINER=${CONTAINER_CLI:-docker}

# The services expected from each file. Update these together with the compose file.
ROOT_SERVICES="postgres stellar"
PROD_SERVICES="api caddy indexer migrate postgres price-guard"
LENDING_SERVICES="keeper ledger margin-monitor"
SEED_SERVICES="seed"

# Dummy values for the variables the prod compose file interpolates.
export POSTGRES_PASSWORD=dummy-not-a-secret
export API_DOMAIN=a.test
export CONSOLE_DOMAIN=c.test
export STELLAR_NETWORK_PASSPHRASE=dummy-passphrase

failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
ok() { echo "ok:   $*"; }

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# Runs compose with the given arguments; on failure prints its output and records a failure.
compose_ok() {
  local label=$1
  shift
  if "${COMPOSE[@]}" "$@" config -q > "$WORK/out" 2>&1; then
    ok "$label"
  else
    fail "$label"
    sed 's/^/      /' "$WORK/out" >&2
  fi
}

# Compares the services compose resolves with the expected, space-separated list.
services_are() {
  local label=$1 expected=$2
  shift 2
  local got
  if ! got=$("${COMPOSE[@]}" "$@" config --services 2> "$WORK/err" | sort | tr '\n' ' '); then
    fail "$label: compose failed"
    sed 's/^/      /' "$WORK/err" >&2
    return
  fi
  expected=$(echo "$expected" | tr ' ' '\n' | sort | tr '\n' ' ')
  if [[ "$got" == "$expected" ]]; then
    ok "$label: $got"
  else
    fail "$label: expected [${expected% }], got [${got% }]"
  fi
}

# --- docker-compose.yml (local development) ----------------------------------------------------
compose_ok "docker-compose.yml is valid" -f docker-compose.yml
services_are "docker-compose.yml services" "$ROOT_SERVICES" -f docker-compose.yml

# --- deploy/docker-compose.prod.yml, on a copy with the example standing in for .env.prod -------
mkdir -p "$WORK/prod/deploy"
cp deploy/docker-compose.prod.yml deploy/Caddyfile deploy/.env.prod.example "$WORK/prod/deploy/"
cp deploy/.env.prod.example "$WORK/prod/deploy/.env.prod"
PROD=(-f deploy/docker-compose.prod.yml --env-file deploy/.env.prod.example)

(
  cd "$WORK/prod"
  failures_before=$failures
  compose_ok "prod compose is valid" "${PROD[@]}"
  compose_ok "prod compose is valid with --profile lending" --profile lending "${PROD[@]}"
  compose_ok "prod compose is valid with --profile seed" --profile seed "${PROD[@]}"
  services_are "prod services, no profile" "$PROD_SERVICES" "${PROD[@]}"
  services_are "prod services, --profile lending" "$PROD_SERVICES $LENDING_SERVICES" --profile lending "${PROD[@]}"
  services_are "prod services, --profile seed" "$PROD_SERVICES $SEED_SERVICES" --profile seed "${PROD[@]}"
  exit $((failures - failures_before))
) || failures=$((failures + $?))

# Every ${VARIABLE} the compose file reads must be a documented line in the example env file, or a
# deployer filling it in is never told to set it.
vars=$(grep -oE '\$\{[A-Za-z_][A-Za-z0-9_]*' deploy/docker-compose.prod.yml | sed 's/^\${//' | sort -u)
if [[ -z "$vars" ]]; then
  fail "found no \${VARIABLE} in deploy/docker-compose.prod.yml; this check is out of date"
fi
for v in $vars; do
  if grep -qE "^$v=" deploy/.env.prod.example; then
    ok "deploy/.env.prod.example documents $v"
  else
    fail "deploy/docker-compose.prod.yml reads \${$v} but deploy/.env.prod.example does not set it"
  fi
done

# --- deploy/Caddyfile ---------------------------------------------------------------------------
if "$CONTAINER" run --rm -i -e API_DOMAIN="$API_DOMAIN" -e CONSOLE_DOMAIN="$CONSOLE_DOMAIN" \
  caddy:2-alpine caddy validate --config /dev/stdin --adapter caddyfile \
  < deploy/Caddyfile > "$WORK/caddy.out" 2>&1; then
  ok "deploy/Caddyfile is valid"
else
  fail "deploy/Caddyfile is not valid"
  sed 's/^/      /' "$WORK/caddy.out" >&2
fi

if (( failures > 0 )); then
  echo "!!! $failures check(s) failed" >&2
  exit 1
fi
echo "deployment configuration checks passed"
