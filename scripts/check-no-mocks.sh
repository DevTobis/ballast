#!/usr/bin/env bash
# Fails if mock data or mock modes have crept back into code that ships. Prices, NAV, issuer
# responses and oracle readings must come from real sources; fakes belong in tests and fixtures only
# (CONTRIBUTING.md). The patterns name the things that used to exist, so this is a tripwire for the
# specific regressions, not a ban on the word.
#
#   scripts/check-no-mocks.sh        # run by CI

set -euo pipefail
shopt -s nullglob
cd "$(dirname "$0")/.."

PATTERN='PRICE_GUARD_MODE|ISSUER_GATEWAY_MODE|MOCK_PRICE_FILE|MOCK_ISSUER|\.mock-prices|[Mm]ock(Redstone|Issuer|Spiko|Etherfuse|Franklin|Price|Nav|Oracle)|(PRICE|ISSUER|ORACLE)_(MODE|SOURCE)=mock'

roots=()

add_glob() {
  local label=$1
  shift
  if (( $# == 0 )); then
    echo "!!! check-no-mocks.sh: expected scan root(s) for $label, found none" >&2
    exit 2
  fi
  roots+=("$@")
}

add_path() {
  if [[ ! -e "$1" ]]; then
    echo "!!! check-no-mocks.sh: required scan path missing: $1" >&2
    exit 2
  fi
  roots+=("$1")
}

add_glob "apps/*/src" apps/*/src
add_glob "services/*/src" services/*/src
add_glob "packages/*/src" packages/*/src
for p in scripts deploy .env.example docker-compose.yml Dockerfile .github; do
  add_path "$p"
done

contract_roots=()
for d in contracts/*/src; do
  [[ "$d" == "contracts/integration-tests/src" ]] && continue
  # Dev-only crate: it holds the shared test mocks and is only ever a dev-dependency.
  [[ "$d" == "contracts/test-utils/src" ]] && continue
  contract_roots+=("$d")
done
if (( ${#contract_roots[@]} == 0 )); then
  echo "!!! check-no-mocks.sh: expected scan root(s) for contracts/*/src, found none" >&2
  exit 2
fi

rc=0
hits=$(
  grep -rnE "$PATTERN" \
    --include='*.ts' --include='*.tsx' --include='*.js' --include='*.mjs' --include='*.sh' \
    --include='*.json' --include='*.env' --include='*.example' --include='*.yml' --include='*.yaml' \
    --include='Dockerfile' \
    --exclude-dir='__tests__' --exclude-dir='__fixtures__' --exclude-dir='e2e' \
    --exclude='*.test.*' --exclude='check-no-mocks.sh' \
    "${roots[@]}"
) || rc=$?

if (( rc > 1 )); then
  echo "!!! check-no-mocks.sh: grep failed with exit code $rc" >&2
  exit "$rc"
fi

# Scan shipped Rust contract code (excluding test.rs and #[cfg(test)] sections).
rs_hits=""
while IFS= read -r rs_file; do
  file_hits=$(awk '/^#\[cfg\(test\)\]/ { exit } { print FILENAME ":" NR ":" $0 }' "$rs_file" | grep -E "$PATTERN" || true)
  if [[ -n "$file_hits" ]]; then
    rs_hits+="${file_hits}"$'\n'
  fi
done < <(find "${contract_roots[@]}" -type f -name '*.rs' ! -name 'test.rs' ! -path '*/test/*')

if [[ -n "$rs_hits" ]]; then
  hits+="${hits:+$'\n'}${rs_hits%$'\n'}"
fi

if [[ -n "$hits" ]]; then
  echo "!!! mock data or a mock mode is back in shipped code:" >&2
  echo "$hits" >&2
  exit 1
fi
echo "no mock data or mock modes in shipped code"
