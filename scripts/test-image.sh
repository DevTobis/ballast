#!/usr/bin/env bash
# Smoke-tests the built service Docker image (`docker build --target service`).
# Verifies two invariants:
#   1. Starting `SERVICE=api` with missing production secrets exits non-zero and lists the missing vars.
#   2. Starting `SERVICE=api` with all required production secrets and a dummy DATABASE_URL serves
#      `GET /healthz` -> `{"ok":true}` without requiring a live Postgres instance.
#
#   scripts/test-image.sh [image-name]   # defaults to ballast-service; set BUILD=1 to force build

set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE="${1:-ballast-service}"
CONTAINER_ID=""

cleanup() {
  if [[ -n "$CONTAINER_ID" ]]; then
    docker rm -f "$CONTAINER_ID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [[ "${BUILD:-0}" == "1" ]] || ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "==> Building service image ($IMAGE)..."
  docker build --target service -t "$IMAGE" .
fi

echo "==> Case 1: missing production secrets must exit non-zero with a clear list"
set +e
missing_output=$(docker run --rm -e SERVICE=api "$IMAGE" 2>&1)
missing_status=$?
set -e

if [[ "$missing_status" -eq 0 ]]; then
  echo "!!! Expected non-zero exit when production secrets are missing, got 0" >&2
  echo "$missing_output" >&2
  exit 1
fi

expected_msg="missing required env vars in production: SEP10_SERVER_SECRET, JWT_SIGNING_SECRET, WEBHOOK_SECRET_KEY, API_KEY_SECRET_KEY, CONSOLE_ORIGIN"
if ! grep -Fq "$expected_msg" <<<"$missing_output"; then
  echo "!!! Output did not contain expected missing-vars message:" >&2
  echo "    expected: $expected_msg" >&2
  echo "    actual:" >&2
  echo "$missing_output" >&2
  exit 1
fi
echo "    ok: exited $missing_status with expected missing env var list"

echo "==> Case 2: configured production secrets + dummy DATABASE_URL must serve /healthz"
sep10_secret=$(docker run --rm --entrypoint sh "$IMAGE" -c \
  "cd /app/services/api && node --input-type=module -e 'import { Keypair } from \"@stellar/stellar-sdk\"; console.log(Keypair.random().secret());'")
jwt_secret=$(docker run --rm --entrypoint node "$IMAGE" -e \
  "console.log(require('node:crypto').randomBytes(32).toString('hex'))")
webhook_secret=$(docker run --rm --entrypoint node "$IMAGE" -e \
  "console.log(require('node:crypto').randomBytes(32).toString('hex'))")
api_key_secret=$(docker run --rm --entrypoint node "$IMAGE" -e \
  "console.log(require('node:crypto').randomBytes(32).toString('hex'))")
dummy_contract=$(docker run --rm --entrypoint sh "$IMAGE" -c \
  "cd /app/services/api && node --input-type=module -e 'import { StrKey } from \"@stellar/stellar-sdk\"; console.log(StrKey.encodeContract(Buffer.alloc(32, 1)));'")

CONTAINER_ID=$(docker run -d -p 127.0.0.1::3000 \
  -e SERVICE=api \
  -e DATABASE_URL=postgres://ballast:ballast@127.0.0.1:5432/ballast \
  -e STELLAR_NETWORK=testnet \
  -e STELLAR_RPC_URL=https://soroban-testnet.stellar.org \
  -e STELLAR_HORIZON_URL=https://horizon-testnet.stellar.org \
  -e STELLAR_NETWORK_PASSPHRASE="Test SDF Network ; September 2015" \
  -e REGISTRY_CONTRACT_ID="$dummy_contract" \
  -e PRICE_GUARD_CONTRACT_ID="$dummy_contract" \
  -e PLEDGE_VAULT_CONTRACT_ID="$dummy_contract" \
  -e CREDIT_LINE_CONTRACT_ID="$dummy_contract" \
  -e EXIT_DESK_CONTRACT_ID="$dummy_contract" \
  -e REPO_DVP_CONTRACT_ID="$dummy_contract" \
  -e SEP10_SERVER_SECRET="$sep10_secret" \
  -e JWT_SIGNING_SECRET="$jwt_secret" \
  -e WEBHOOK_SECRET_KEY="$webhook_secret" \
  -e API_KEY_SECRET_KEY="$api_key_secret" \
  -e CONSOLE_ORIGIN=https://console.example.com \
  "$IMAGE")

mapped=$(docker port "$CONTAINER_ID" 3000/tcp | head -n 1)
host_port="${mapped##*:}"
if [[ -z "$host_port" ]]; then
  echo "!!! Failed to resolve mapped host port for container $CONTAINER_ID" >&2
  docker logs "$CONTAINER_ID" >&2 || true
  exit 1
fi

healthz_body=""
for _ in $(seq 1 30); do
  if ! docker inspect -f '{{.State.Running}}' "$CONTAINER_ID" 2>/dev/null | grep -qx 'true'; then
    echo "!!! Service container exited unexpectedly before /healthz responded:" >&2
    docker logs "$CONTAINER_ID" >&2 || true
    exit 1
  fi
  if healthz_body=$(curl -fsS --max-time 2 "http://127.0.0.1:${host_port}/healthz" 2>/dev/null); then
    break
  fi
  sleep 1
done

if [[ "$healthz_body" != '{"ok":true}' ]]; then
  echo "!!! /healthz did not return {\"ok\":true}; got: $healthz_body" >&2
  docker logs "$CONTAINER_ID" >&2 || true
  exit 1
fi

echo "    ok: GET /healthz returned $healthz_body"
echo "Service image smoke test passed"
