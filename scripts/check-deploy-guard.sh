#!/usr/bin/env bash
# Checks that scripts/deploy.sh refuses to replace an existing deployment's keys or deploy file
# unless it is given --force, and that --force backs both up first. Runs offline: a stand-in
# `stellar` on PATH keeps its identities in a temp directory, and deploy.sh is copied there, so
# your real identities and `.env.*-deploy` files are never read or written.
#
#   scripts/check-deploy-guard.sh

set -euo pipefail
cd "$(dirname "$0")/.."
SRC="$PWD/scripts/deploy.sh"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

NAMES=(admin pauser keeper price_publisher risk borrower lender rwa_issuer usdc_issuer)

# A `stellar` that stores identities as files in $STUB_STATE and logs each call to $STUB_LOG.
#   STUB_FAIL_AT=<words>  exit 1 when the call starts with these words ("contract build")
#   STUB_FAIL_SECRET=1    make `keys secret` fail
#   STUB_BREAK_AFTER_GENERATE=1  make `keys address` fail once any identity was generated, which
#                         stops deploy.sh right after it creates them
mkdir -p "$WORK/bin"
cat > "$WORK/bin/stellar" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$STUB_LOG"
case "$1 $2" in
  "keys address")
    [[ "${STUB_BREAK_AFTER_GENERATE:-}" == "1" && -e "$STUB_STATE/.generated" ]] && exit 1
    [[ -e "$STUB_STATE/$3" ]] || { echo "error: no identity $3" >&2; exit 1; }
    echo "G${3^^}ADDRESS"; exit 0 ;;
  "keys secret")
    [[ "${STUB_FAIL_SECRET:-}" == "1" ]] && exit 1
    [[ -e "$STUB_STATE/$3" ]] || exit 1
    echo "S${3^^}SECRET"; exit 0 ;;
  "keys generate")
    touch "$STUB_STATE/$3" "$STUB_STATE/.generated"; exit 0 ;;
esac
if [[ -n "${STUB_FAIL_AT:-}" && "$*" == "$STUB_FAIL_AT"* ]]; then exit 1; fi
# deploy.sh hashes each contract's wasm after building it; run from contracts/<name>.
if [[ "$1 $2" == "contract build" ]]; then
  c=$(basename "$PWD")
  mkdir -p ../target/wasm32v1-none/release
  : > "../target/wasm32v1-none/release/ballast_${c//-/_}.wasm"
fi
exit 0
STUB
chmod +x "$WORK/bin/stellar"

failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
ok() { echo "ok:   $*"; }

# A fresh sandbox: the script under test lives in $ROOT/scripts so its `cd ..` lands in $ROOT.
new_case() {
  ROOT="$WORK/case-$1"
  rm -rf "$ROOT"
  mkdir -p "$ROOT/scripts" "$ROOT/state"
  for c in common registry price-guard pledge-vault credit-line exit-desk repo-dvp; do mkdir -p "$ROOT/contracts/$c"; done
  cp "$SRC" "$ROOT/scripts/deploy.sh"
  # deploy.sh runs the toolchain check first; this test is about the guard, so stand in for it.
  echo "exit 0" > "$ROOT/scripts/doctor.sh"
  export STUB_STATE="$ROOT/state" STUB_LOG="$ROOT/calls.log"
  : > "$STUB_LOG"
  unset STUB_FAIL_AT STUB_FAIL_SECRET STUB_BREAK_AFTER_GENERATE FORCE_REDEPLOY
}
add_identities() { for n in "${NAMES[@]}"; do touch "$ROOT/state/$n"; done; }
# Runs deploy.sh in the sandbox; output goes to $ROOT/out, the exit code to $code.
run_deploy() {
  code=0
  (cd "$ROOT" && PATH="$WORK/bin:$PATH" bash scripts/deploy.sh "$@") > "$ROOT/out" 2>&1 || code=$?
}
called() { grep -q "$1" "$STUB_LOG"; }

# 1. Nothing exists yet: no refusal, it goes on to build.
new_case fresh
STUB_FAIL_AT="contract build" run_deploy testnet
if called "^contract build" && ! grep -q "Refusing" "$ROOT/out"; then ok "a fresh setup is not refused"; else fail "a fresh setup was refused or never started"; fi

# 2. Identities exist, no flag: refuses, names them, changes nothing.
new_case identities
add_identities
before=$(ls "$ROOT/state" | sort | tr '\n' ' ')
run_deploy testnet
after=$(ls "$ROOT/state" | sort | tr '\n' ' ')
[[ $code -eq 1 ]] && ok "existing identities: exit 1" || fail "existing identities: exit $code, wanted 1"
for n in "${NAMES[@]}"; do
  grep -q "  $n  " "$ROOT/out" || fail "the refusal does not name $n"
done
grep -q -- "--force" "$ROOT/out" && ok "the refusal names the flag" || fail "the refusal does not mention --force"
if called "keys generate" || called "contract build"; then fail "it started work before refusing"; else ok "it stopped before building or generating"; fi
[[ "$before" == "$after" ]] && ok "no identity was touched" || fail "identities changed"
[[ -z "$(find "$ROOT" -maxdepth 1 -name '.env*')" ]] && ok "no file was written" || fail "a file was written"

# 3. Only the deploy file exists: refuses and names it.
new_case file-only
echo "NETWORK=testnet" > "$ROOT/.env.testnet-deploy"
run_deploy testnet
[[ $code -eq 1 ]] && grep -q ".env.testnet-deploy" "$ROOT/out" && ok "an existing deploy file is refused and named" || fail "the deploy file was not refused (exit $code)"
[[ "$(cat "$ROOT/.env.testnet-deploy")" == "NETWORK=testnet" ]] && ok "the deploy file is untouched" || fail "the deploy file changed"

# 4. A deploy file for another network does not block this one.
new_case other-network
echo "NETWORK=local" > "$ROOT/.env.local-deploy"
STUB_FAIL_AT="contract build" run_deploy testnet
called "^contract build" && ok "another network's deploy file does not block" || fail "another network's deploy file blocked the run"

# 5. --force: backs up the keys (mode 0600) and the deploy file, then goes on.
new_case force
add_identities
echo "NETWORK=testnet" > "$ROOT/.env.testnet-deploy"
STUB_FAIL_AT="contract build" run_deploy testnet --force
keys_bak=$(ls "$ROOT"/.env.testnet-deploy.*.keys.bak 2>/dev/null | head -n1 || true)
file_bak=$(find "$ROOT" -maxdepth 1 -name '.env.testnet-deploy.*.bak' ! -name '*.keys.bak' | head -n1)
[[ -n "$keys_bak" ]] && ok "--force wrote a keys backup" || fail "--force wrote no keys backup"
[[ -n "$file_bak" && "$(cat "$file_bak")" == "NETWORK=testnet" ]] && ok "--force kept the old deploy file as a timestamped .bak" || fail "--force did not keep the old deploy file"
[[ ! -e "$ROOT/.env.testnet-deploy" ]] && ok "--force moved the old deploy file away" || fail "--force left the old deploy file in place"
if [[ -n "$keys_bak" ]]; then
  [[ "$(stat -c %a "$keys_bak")" == "600" ]] && ok "the keys backup is mode 0600" || fail "the keys backup is mode $(stat -c %a "$keys_bak")"
  [[ "$(wc -l < "$keys_bak")" -eq ${#NAMES[@]} ]] && ok "the keys backup holds every identity" || fail "the keys backup has the wrong number of lines"
  grep -qx "admin=SADMINSECRET" "$keys_bak" && ok "the keys backup holds the secret, as name=secret" || fail "the keys backup lacks admin's secret"
fi
if grep -q "SADMINSECRET" "$ROOT/out"; then fail "a secret key was printed"; else ok "no secret key was printed"; fi
called "^contract build" && ok "--force went on to build" || fail "--force did not go on"

# 6. FORCE_REDEPLOY=1 and the flag before the network both work.
new_case env
add_identities
FORCE_REDEPLOY=1 STUB_FAIL_AT="contract build" run_deploy testnet
called "^contract build" && ok "FORCE_REDEPLOY=1 is accepted" || fail "FORCE_REDEPLOY=1 was refused"
new_case flag-first
add_identities
STUB_FAIL_AT="contract build" run_deploy --force testnet
called "^contract build" && [[ -e "$ROOT/.env.testnet-deploy.keys.bak" || -n "$(ls "$ROOT"/.env.testnet-deploy.*.keys.bak 2>/dev/null)" ]] \
  && ok "--force before the network names the right file" || fail "--force before the network misbehaved"

# 7. A key that cannot be read stops the run before anything is replaced.
new_case unreadable
add_identities
echo "NETWORK=testnet" > "$ROOT/.env.testnet-deploy"
STUB_FAIL_SECRET=1 run_deploy testnet --force
if [[ $code -ne 0 ]] && ! called "keys generate" && [[ -e "$ROOT/.env.testnet-deploy" ]]; then ok "an unreadable key stops the run, nothing replaced"; else fail "an unreadable key did not stop the run safely (exit $code)"; fi

# 8. Twice in a row without a flag: the second run stops. The first gets as far as creating the
#    identities, then stops.
new_case twice
STUB_BREAK_AFTER_GENERATE=1 run_deploy testnet
called "keys generate" && ok "the first run created identities" || fail "the first run never generated identities"
: > "$STUB_LOG"
run_deploy testnet
if [[ $code -eq 1 ]] && ! called "keys generate"; then ok "the second run stops before changing anything"; else fail "the second run was not stopped (exit $code)"; fi

# 9. Bad arguments.
new_case args
run_deploy testnet --frce
[[ $code -eq 2 ]] && ok "an unknown option is rejected" || fail "an unknown option gave exit $code"
run_deploy testnet local
[[ $code -eq 2 ]] && ok "two networks are rejected" || fail "two networks gave exit $code"

if (( failures > 0 )); then
  echo "!!! $failures check(s) failed" >&2
  exit 1
fi
echo "deploy.sh guard checks passed"
