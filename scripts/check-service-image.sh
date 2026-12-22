#!/usr/bin/env bash
# Builds the images deploy/docker-compose.prod.yml uses, plus the two internal HTTP services it does not
# run, and checks what they promise:
#
#   - a service image has no test files, no dev dependencies, no workspace sources and no console build,
#     and runs as `node`
#   - `migrate` and `seed` work from the tools image, and every service starts (HTTP ones turn healthy)
#   - `docker stop` on an idle service returns in under STOP_LIMIT_MS (default 2000)
#
# Prints the image sizes. Uses its own compose project, throwaway keys and an RPC address nothing listens
# on; it reads no .env file and publishes no port.
#
#   scripts/check-service-image.sh    # run by CI; needs `docker` with the compose plugin (2.24+)

set -euo pipefail
cd "$(dirname "$0")/.."

ROOT=$PWD
STOP_LIMIT_MS=${STOP_LIMIT_MS:-2000}
PROJECT=ballast-image-check
COMPOSE_SERVICES=(api price-guard indexer keeper margin-monitor ledger)
INTERNAL_SERVICES=(issuer-gateway payout-hop)
SERVICES=("${COMPOSE_SERVICES[@]}" "${INTERNAL_SERVICES[@]}")

WORK=$(mktemp -d)
mkdir "$WORK/deploy"
cp deploy/docker-compose.prod.yml deploy/Caddyfile "$WORK/deploy/"
touch "$WORK/deploy/.env.prod"

# The real compose file, building from this checkout and tagging images so they can be inspected.
{
  echo "services:"
  for s in "${COMPOSE_SERVICES[@]}" migrate seed caddy; do
    echo "  $s:"
    echo "    image: $PROJECT:$s"
    echo "    build: { context: \"$ROOT\" }"
    # Production refuses a raw signing key, and there is no Vault here.
    if [[ $s == keeper ]]; then echo "    environment: { NODE_ENV: development }"; fi
  done
} > "$WORK/override.yml"

export POSTGRES_PASSWORD=dummy API_DOMAIN=a.test CONSOLE_DOMAIN=c.test
export STELLAR_NETWORK_PASSPHRASE="Standalone Network ; February 2017"

compose() {
  docker compose -p "$PROJECT" -f "$WORK/deploy/docker-compose.prod.yml" -f "$WORK/override.yml" \
    --profile lending --profile seed "$@"
}
cleanup() {
  for s in "${INTERNAL_SERVICES[@]}"; do docker rm -f "$PROJECT-$s" >/dev/null 2>&1 || true; done
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
ok() { echo "ok:   $*"; }

echo "== build"
compose build
pids=()
for s in "${INTERNAL_SERVICES[@]}"; do
  docker build -q --target service --build-arg "SERVICE=$s" -t "$PROJECT:$s" . >/dev/null &
  pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid"; done

echo "== contents"
for s in "${SERVICES[@]}"; do
  unwanted=$(docker run --rm "$PROJECT:$s" sh -c '
    find /app -name "*.test.ts"
    find /app/dist /app/node_modules/.pnpm/@ballast* \( -name "*.test.*" -o -name __tests__ -o -name __fixtures__ \) -not -path "*/node_modules/*/node_modules/[!@]*"
    find /app -maxdepth 1 \( -name src -o -name apps -o -name services -o -name packages \)
    find /app/node_modules/.pnpm -path "*/@ballast/*/src" -prune -print
    find /app/node_modules/.pnpm -maxdepth 1 \( -name "typescript@*" -o -name "vitest@*" -o -name "tsx@*" \
      -o -name "turbo@*" -o -name "vite@*" -o -name "esbuild@*" -o -name "drizzle-kit@*" -o -name "@types+node*" \)
  ')
  name=$(docker run --rm "$PROJECT:$s" node -p 'require("/app/package.json").name')
  user=$(docker run --rm "$PROJECT:$s" id -un)
  if [[ -n $unwanted ]]; then
    fail "$s: unwanted files in the image"
    head -20 <<< "$unwanted" >&2
  elif [[ $name != "@ballast/service-$s" ]]; then
    fail "$s: the image holds $name"
  elif [[ $user != node ]]; then
    fail "$s: runs as $user"
  else
    ok "$s: production files only, runs as node"
  fi
done

echo "== start"
docker run --rm "$PROJECT:api" node --input-type=module -e '
  import { randomBytes } from "node:crypto";
  import { Keypair, StrKey } from "@stellar/stellar-sdk";
  const hex = () => randomBytes(32).toString("hex");
  const contract = () => StrKey.encodeContract(randomBytes(32));
  const env = {
    STELLAR_NETWORK: "local",
    STELLAR_RPC_URL: "http://127.0.0.1:1",
    STELLAR_HORIZON_URL: "http://127.0.0.1:1",
    STELLAR_SIMULATION_SOURCE: Keypair.random().publicKey(),
    REGISTRY_CONTRACT_ID: contract(),
    PRICE_GUARD_CONTRACT_ID: contract(),
    PLEDGE_VAULT_CONTRACT_ID: contract(),
    CREDIT_LINE_CONTRACT_ID: contract(),
    EXIT_DESK_CONTRACT_ID: contract(),
    REPO_DVP_CONTRACT_ID: contract(),
    USDC_SAC_CONTRACT_ID: contract(),
    REDSTONE_FEED_CONTRACT_IDS: JSON.stringify({ CETES: contract() }),
    REDSTONE_RPC_URL: "http://127.0.0.1:1",
    CONSOLE_ORIGIN: "https://c.test",
    SEP10_HOME_DOMAIN: "c.test",
    SEP10_WEB_AUTH_DOMAIN: "a.test",
    SEP10_SERVER_SECRET: Keypair.random().secret(),
    JWT_SIGNING_SECRET: hex(),
    WEBHOOK_SECRET_KEY: hex(),
    API_KEY_SECRET_KEY: hex(),
    INTERNAL_API_TOKEN: hex(),
    PRICE_GUARD_PUBLISH: "false",
    KEEPER_SECRET_KEY: Keypair.random().secret(),
    PAYOUT_HOP_SECRET_KEY: Keypair.random().secret(),
    PAYOUT_HOP_USDC_ISSUER: Keypair.random().publicKey(),
    PAYOUT_HOP_ALLOWED_DESTINATIONS: Keypair.random().publicKey(),
    // Long, so that stopping the indexer has to interrupt its sleep.
    INDEXER_POLL_INTERVAL_MS: "60000",
  };
  for (const [key, value] of Object.entries(env)) console.log(`${key}=${value}`);
' > "$WORK/deploy/.env.prod"
echo "STELLAR_NETWORK_PASSPHRASE=$STELLAR_NETWORK_PASSPHRASE" >> "$WORK/deploy/.env.prod"

# `up` fails unless the migration exits 0.
if compose up -d --no-build "${COMPOSE_SERVICES[@]}"; then
  ok "migrate applied the migrations"
else
  compose logs migrate >&2
  exit 1
fi
for s in "${INTERNAL_SERVICES[@]}"; do
  docker run -d --name "$PROJECT-$s" --network "${PROJECT}_default" --env-file "$WORK/deploy/.env.prod" \
    -e NODE_ENV=development -e "DATABASE_URL=postgres://ballast:$POSTGRES_PASSWORD@postgres:5432/ballast" \
    "$PROJECT:$s" >/dev/null
done

# Still running, and not because compose restarted it after a crash.
is_up() { [[ $(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$1") == "true 0" ]]; }
container() {
  case $1 in
    issuer-gateway | payout-hop) echo "$PROJECT-$1" ;;
    *) compose ps -aq "$1" ;;
  esac
}
# The line each worker logs once it is up and idle.
ready_line() {
  case $1 in
    price-guard) echo "price-guard: cycle complete" ;;
    indexer) echo "indexer: poll (complete|failed)" ;;
    keeper) echo "keeper: scheduled jobs registered" ;;
    margin-monitor) echo "margin-monitor service started" ;;
    ledger) echo "ledger: reconciliation schedule started" ;;
  esac
}
is_ready() {
  local line
  line=$(ready_line "$1")
  if [[ -n $line ]]; then
    grep -qE "$line" <<< "$(docker logs "$2" 2>&1)"
  else
    [[ $(docker inspect -f '{{.State.Health.Status}}' "$2") == healthy ]]
  fi
}

for s in "${SERVICES[@]}"; do
  id=$(container "$s")
  deadline=$((SECONDS + 60))
  until is_ready "$s" "$id" || ! is_up "$id" || ((SECONDS > deadline)); do sleep 0.5; done
  if ! is_ready "$s" "$id" || ! is_up "$id"; then
    fail "$s: did not start"
    docker logs --tail 30 "$id" >&2
    continue
  fi

  begin=$(date +%s%N)
  docker stop -t 10 "$id" >/dev/null
  took=$((($(date +%s%N) - begin) / 1000000))
  code=$(docker inspect -f '{{.State.ExitCode}}' "$id")
  if ((took >= STOP_LIMIT_MS)) || [[ $code == 137 ]]; then
    fail "$s: docker stop took ${took}ms (exit $code)"
  else
    ok "$s: started, stopped in ${took}ms (exit $code)"
  fi
done

if compose run --rm --no-deps seed > "$WORK/seed" 2>&1 && grep -q seeded "$WORK/seed"; then
  ok "seed filled the asset table"
else
  fail "seed"
  tail -20 "$WORK/seed" >&2
fi

echo "== sizes"
{
  echo "| Image | Size |"
  echo "| --- | ---: |"
  for s in "${SERVICES[@]}" migrate caddy; do
    label=$s
    if [[ $s == migrate ]]; then label=tools; fi
    if [[ $s == caddy ]]; then label=console; fi
    docker image inspect -f '{{.Size}}' "$PROJECT:$s" | awk -v l="$label" '{ printf "| %s | %.0f MB |\n", l, $1 / 1e6 }'
  done
} | tee "$WORK/sizes"
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then { echo "## Image sizes"; echo; cat "$WORK/sizes"; } >> "$GITHUB_STEP_SUMMARY"; fi

if ((failures > 0)); then
  echo "$failures check(s) failed" >&2
  exit 1
fi
echo "All image checks passed"
