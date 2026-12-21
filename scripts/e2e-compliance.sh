#!/usr/bin/env bash
# End-to-end drill for the KYB compliance gate.
#
# Prerequisites:
#   - `scripts/dev-setup.sh [network]` has been run
#   - `services/api` is running with `COMPLIANCE_ENFORCED=true`
#
# Usage:
#   scripts/e2e-compliance.sh [network]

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

pnpm --filter @ballast/service-api exec tsx e2e/compliance.ts
