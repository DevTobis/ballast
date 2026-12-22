#!/usr/bin/env bash
# End-to-end drill for webhook delivery and retries against a local HTTP receiver.
#
# Prerequisites:
#   - `scripts/dev-setup.sh [network]` has been run (`WEBHOOK_SECRET_KEY` set in `.env`)
#   - `pnpm dev` is up (set `API_WEBHOOK_INTERVAL_MS=1000` for fast retry loops)
#
# Usage:
#   scripts/e2e-webhooks.sh [network]

set -euo pipefail
cd "$(dirname "$0")/.."

NETWORK=${1:-testnet}

set -a
# shellcheck source=/dev/null
source ".env.${NETWORK}-deploy"
# shellcheck source=/dev/null
source .env
set +a

export LENDER_SECRET BORROWER_SECRET API_URL
LENDER_SECRET=$(stellar keys secret lender)
BORROWER_SECRET=$(stellar keys secret borrower)
API_URL="http://localhost:${API_PORT:-3000}"

pnpm --filter @ballast/service-api exec tsx e2e/webhooks.ts
