#!/usr/bin/env bash
# Checks that an existing deployment is wired the way scripts/deploy.sh, configure-nav-key.sh and
# configure-desks.sh left it. Read-only: every call is simulated and never submitted, so it sends no
# transaction, spends nothing and needs no funded account (it simulates from a placeholder address).
# Safe to run at any time, on any network that has a `.env.<network>-deploy`.
#
# Usage:
#   scripts/verify-deployment.sh [network]     # network defaults to `testnet`
#
# It prints OK, FAIL or SKIP for each check and exits 1 if any check failed. A SKIP means the
# deployed contract has no such function or argument (it was built from a different version of
# contracts/): that is reported, not counted as a failure.
#
# Environment:
#   VERIFY_DEPLOY_FILE           check this file instead of `.env.<network>-deploy`
#   PRICE_MAX_STALENESS_S        the staleness deploy.sh was run with (default 46800, as there)
#   RWA_ASSET_CODE               the asset code configure-nav-key.sh was run with (default RWA1)
#   STELLAR_SIMULATION_SOURCE    the address to simulate from; any valid G-address, it need not exist
#
# Checked, with the getters each one uses:
#   - each of the six contract ids is a contract on the network    (stellar contract info interface)
#   - Registry:    roles, not paused, and RWA1's config            (roles, is_paused, asset)
#   - PriceGuard:  roles, RWA1's bands and staleness, the NAV signature requirement and the
#                  attestor key, the asset code, the `redstone` source, and that guarded_price is
#                  `Ok`                                            (roles, asset_config,
#                  require_nav_signature, issuer_pubkey, asset_code, is_source_allowed, guarded_price)
#   - ExitDesk:    the cash token, RWA1 enabled and not paused, the config it reads (the PriceGuard
#                  it consults, spread and caps), a funded float, and that a quote for 1 RWA1 returns
#                                                                   (usdc, is_asset_enabled, is_paused,
#                  asset_config, the cash token's balance, quote)
#   - RepoDvp:     the cure window of 86400s, RWA1 enabled and not paused, and the config it reads
#                  (the PriceGuard it consults, haircut, thresholds, caps) (cure_grace_seconds,
#                  is_asset_enabled, is_paused, asset_config)
#
# NOT checked, because the contracts have no getter for it yet. Each needs a contract-side change
# (file it separately in the contracts area):
#   - CreditLine: its asset config (PriceGuard, cash token, haircut, thresholds), the PledgeVault it
#     reports to (set_vault), and its roles
#   - PledgeVault: its asset config (the CreditLine, custody mode), the gateway, and its roles
#   - ExitDesk, RepoDvp: their roles (Registry and PriceGuard have `roles`)
#   - RepoDvp: the cash token it was given (ExitDesk has `usdc`)
#   - Who holds each role on CreditLine and PledgeVault is therefore only known from the Registry
#     and PriceGuard, which are initialized with the same five addresses
#
# The expected values below are the ones deploy.sh, configure-nav-key.sh and configure-desks.sh
# write. If you change one there, change it here.

set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in
  -h | --help)
    sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
esac

NETWORK=${1:-testnet}
DEPLOY_FILE=${VERIFY_DEPLOY_FILE:-.env.${NETWORK}-deploy}
SIM_SOURCE=${STELLAR_SIMULATION_SOURCE:-GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN}

[[ -f "$DEPLOY_FILE" ]] || {
  echo "!!! $DEPLOY_FILE not found - run scripts/deploy.sh $NETWORK first, or point VERIFY_DEPLOY_FILE at a deploy file" >&2
  exit 2
}
# shellcheck source=/dev/null
source "$DEPLOY_FILE"

# --- What deploy.sh and configure-desks.sh set ------------------------------------------------
UNIT=10000000
ASSET_CODE=${RWA_ASSET_CODE:-RWA1}
MAX_STALENESS_S=${PRICE_MAX_STALENESS_S:-46800}
EXPECTED_CURE_GRACE_S=86400

REQUIRED=(ADMIN PAUSER KEEPER PRICE_PUBLISHER RISK RWA_ISSUER RWA_SAC USDC_SAC
  REGISTRY_CID PRICE_GUARD_CID PLEDGE_VAULT_CID CREDIT_LINE_CID EXIT_DESK_CID REPO_DVP_CID)
missing=()
for name in "${REQUIRED[@]}"; do
  [[ -n "${!name:-}" ]] || missing+=("$name")
done
if ((${#missing[@]} > 0)); then
  echo "!!! $DEPLOY_FILE does not define: ${missing[*]}" >&2
  exit 2
fi
command -v jq >/dev/null 2>&1 || { echo "!!! jq is required" >&2; exit 2; }
command -v stellar >/dev/null 2>&1 || { echo "!!! the stellar CLI is required" >&2; exit 2; }

# --- Reporting --------------------------------------------------------------------------------
declare -i N_OK=0 N_FAIL=0 N_SKIP=0

section() { printf '\n%s\n' "$1"; }
ok() {
  N_OK+=1
  printf '  OK    %s\n' "$1"
}
fail() {
  N_FAIL+=1
  printf '  FAIL  %s\n' "$1"
  if [[ -n "${2:-}" ]]; then printf '%s\n' "$2" | sed 's/^/          /'; fi
}
skip() {
  N_SKIP+=1
  printf '  SKIP  %s\n' "$1"
  if [[ -n "${2:-}" ]]; then printf '%s\n' "$2" | sed 's/^/          /'; fi
}

# --- Reading ----------------------------------------------------------------------------------
ERR_FILE=$(mktemp)
trap 'rm -f "$ERR_FILE"' EXIT
OUT=""
ERR=""
declare -i RC=0

# Transient RPC trouble worth another go, as TROUBLESHOOTING.md describes. A contract's own error
# is not retried.
TRANSIENT='error sending request|timed out|timeout|connection (reset|closed|refused)|BadRecordMac|502|503|504|429|temporarily'

# call CONTRACT FUNCTION [ARGUMENT...]: one simulated call. Leaves stdout in OUT, stderr in ERR and
# the exit status in RC; never exits the script.
call() {
  local id=$1 fn=$2
  shift 2
  local -i attempt=1
  while :; do
    RC=0
    OUT=$(stellar contract invoke --id "$id" --network "$NETWORK" --source-account "$SIM_SOURCE" --send no \
      -- "$fn" "$@" 2>"$ERR_FILE") || RC=$?
    ERR=$(<"$ERR_FILE")
    if ((RC == 0)); then return 0; fi
    if ((attempt < 4)) && grep -qiE "$TRANSIENT" <<<"$ERR"; then
      ((attempt += 1))
      sleep 2
      continue
    fi
    return 0
  done
}

# The first line of the CLI's error that says what went wrong.
first_error() {
  local line
  line=$(grep -iE 'error' <<<"$ERR" | head -n1 || true)
  [[ -n "$line" ]] || line=$(grep -v '^[[:space:]]*$' <<<"$ERR" | tail -n1 || true)
  printf '%s' "${line:-no error text from the CLI}"
}

# usable NAME [HINT]: true if the last call worked. Otherwise reports it, as a SKIP when the contract
# has no such function or argument and as a FAIL for anything else, and returns 1.
usable() {
  ((RC == 0)) && return 0
  if ((RC == 2)) && grep -qE 'unrecognized subcommand|unexpected argument' <<<"$ERR"; then
    skip "$1" "this contract has no such function or argument: it was deployed from a different version of contracts/"
  else
    fail "$1" "$(first_error)${2:+
$2}"
  fi
  return 1
}

# --- Comparing --------------------------------------------------------------------------------
# expect NAME LABEL EXPECTED ACTUAL: an exact string comparison.
expect() {
  if [[ "$3" == "$4" ]]; then ok "$1"; else fail "$1" "$2: expected $3, got $4"; fi
}

# expect_fields NAME JSON PATH=EXPECTED...: compares fields of a JSON object. PATH may reach into
# nested objects with dots (thresholds.warning_bps). Every difference is listed.
expect_fields() {
  local name=$1 json=$2
  shift 2
  if ! jq -e 'type == "object"' >/dev/null 2>&1 <<<"$json"; then
    fail "$name" "expected a JSON object, got: ${json:-nothing}"
    return
  fi
  local diffs="" pair path want got
  for pair in "$@"; do
    path=${pair%%=*}
    want=${pair#*=}
    got=$(jq -r --arg p "$path" 'getpath($p | split(".")) | if . == null then "<missing>" else tostring end' <<<"$json")
    [[ "$got" == "$want" ]] || diffs+="$path: expected $want, got $got"$'\n'
  done
  if [[ -z "$diffs" ]]; then ok "$name"; else fail "$name" "${diffs%$'\n'}"; fi
}

# A G-address is base32(version byte | 32-byte key | 2-byte checksum): the key is bytes 1..33. The
# same derivation as configure-nav-key.sh.
publisher_key_hex() {
  python3 -c 'import base64,sys; print(base64.b32decode(sys.argv[1])[1:33].hex())' "$1"
}

short() { printf '%s…%s' "${1:0:5}" "${1: -4}"; }

echo "Verifying the $NETWORK deployment in $DEPLOY_FILE"
echo "(read-only: every call is simulated; nothing is sent and no account is needed)"

# --- Contracts exist --------------------------------------------------------------------------
section "Contracts"
declare -A EXISTS
for pair in "registry:$REGISTRY_CID" "price-guard:$PRICE_GUARD_CID" "pledge-vault:$PLEDGE_VAULT_CID" \
  "credit-line:$CREDIT_LINE_CID" "exit-desk:$EXIT_DESK_CID" "repo-dvp:$REPO_DVP_CID"; do
  name=${pair%%:*}
  id=${pair#*:}
  attempt=1
  while :; do
    RC=0
    stellar contract info interface --id "$id" --network "$NETWORK" >/dev/null 2>"$ERR_FILE" || RC=$?
    ERR=$(<"$ERR_FILE")
    if ((RC == 0)) || ((attempt >= 4)) || ! grep -qiE "$TRANSIENT" <<<"$ERR"; then break; fi
    ((attempt += 1))
    sleep 2
  done
  if ((RC == 0)); then
    EXISTS[$name]=1
    ok "$name is a contract on $NETWORK ($(short "$id"))"
  else
    EXISTS[$name]=0
    fail "$name is a contract on $NETWORK ($(short "$id"))" "$(first_error)"
  fi
done

# --- Registry ---------------------------------------------------------------------------------
section "Registry"
if ((EXISTS[registry])); then
  call "$REGISTRY_CID" roles
  if usable "the roles"; then
    expect_fields "roles match the deploy file" "$OUT" admin="$ADMIN" pauser="$PAUSER" keeper="$KEEPER" \
      price_publisher="$PRICE_PUBLISHER" risk="$RISK"
  fi
  call "$REGISTRY_CID" is_paused --scope All
  if usable "not paused"; then expect "not paused" "is_paused" false "$OUT"; fi
  call "$REGISTRY_CID" asset --asset "$RWA_SAC"
  if usable "$ASSET_CODE is registered" "was register_asset run for $RWA_SAC?"; then
    expect_fields "$ASSET_CODE is registered with the values deploy.sh set" "$OUT" \
      status=active issuer="$RWA_ISSUER" contract="$RWA_SAC" standard=ClassicSac yield_type=Accumulating \
      custody_mode=Escrow ccy=USD redemption_lag_days=1 haircut_base_bps=500 haircut_fx_bps=0 \
      price_band_bps=50 daily_move_band_bps=100
  fi
else
  skip "Registry checks" "the Registry is not a contract on $NETWORK"
fi

# --- PriceGuard -------------------------------------------------------------------------------
section "PriceGuard"
if ((EXISTS[price-guard])); then
  call "$PRICE_GUARD_CID" roles
  if usable "the roles"; then
    expect_fields "roles match the deploy file" "$OUT" admin="$ADMIN" pauser="$PAUSER" keeper="$KEEPER" \
      price_publisher="$PRICE_PUBLISHER" risk="$RISK"
  fi

  call "$PRICE_GUARD_CID" asset_config --asset "$RWA_SAC"
  if usable "$ASSET_CODE has a guard config" "was configure_asset run for $RWA_SAC?"; then
    if [[ "$OUT" == "null" || -z "$OUT" ]]; then
      fail "$ASSET_CODE has a guard config" "the PriceGuard has no config for $RWA_SAC"
    else
      expect_fields "bands and staleness match deploy.sh (staleness ${MAX_STALENESS_S}s)" "$OUT" \
        band_bps=50 daily_move_band_bps=100 window_seconds=86400 window_move_band_bps=100 \
        max_staleness_s="$MAX_STALENESS_S"
    fi
  fi

  call "$PRICE_GUARD_CID" require_nav_signature --asset "$RWA_SAC"
  if usable "NAV signature is required"; then expect "NAV signature is required" "require_nav_signature" true "$OUT"; fi

  call "$PRICE_GUARD_CID" issuer_pubkey --asset "$RWA_SAC"
  if usable "the NAV attestor key is the price publisher's" "was configure-nav-key.sh run?"; then
    if ! command -v python3 >/dev/null 2>&1; then
      skip "NAV attestor key is the price publisher's" "python3 is needed to derive the key"
    elif want=$(publisher_key_hex "$PRICE_PUBLISHER" 2>/dev/null); then
      if [[ "$OUT" == "null" || -z "$OUT" ]]; then
        fail "NAV attestor key is the price publisher's" "no key is registered for $RWA_SAC: run scripts/configure-nav-key.sh $NETWORK"
      else
        expect "NAV attestor key is the price publisher's" "issuer_pubkey" "$want" "$(jq -r . <<<"$OUT")"
      fi
    else
      fail "NAV attestor key is the price publisher's" "cannot derive a key from PRICE_PUBLISHER=$PRICE_PUBLISHER"
    fi
  fi

  want_hex=$(printf %s "$ASSET_CODE" | od -An -tx1 | tr -d ' \n')
  call "$PRICE_GUARD_CID" asset_code --asset "$RWA_SAC"
  if usable "asset code is $ASSET_CODE"; then
    if [[ "$OUT" == "null" || -z "$OUT" ]]; then
      fail "asset code is $ASSET_CODE" "no asset code is bound to $RWA_SAC: run scripts/configure-nav-key.sh $NETWORK"
    else
      expect "asset code is $ASSET_CODE" "asset_code" "$want_hex" "$(jq -r . <<<"$OUT")"
    fi
  fi

  call "$PRICE_GUARD_CID" is_source_allowed --asset "$RWA_SAC" --name redstone
  if usable "the redstone source is allowed"; then expect "the redstone source is allowed" "is_source_allowed" true "$OUT"; fi

  call "$PRICE_GUARD_CID" guarded_price --asset "$RWA_SAC"
  if usable "guarded_price is Ok"; then
    status=$(jq -r '.status // "<missing>"' <<<"$OUT" 2>/dev/null || echo "<unreadable>")
    if [[ "$status" == "Ok" ]]; then
      ok "guarded_price is Ok (value $(jq -r '.value' <<<"$OUT"))"
    else
      fail "guarded_price is Ok" "status is $status, with $(jq -r '.sources | length' <<<"$OUT" 2>/dev/null || echo '?') fresh sources
PriceGuard needs fresh readings from both the issuer NAV and the oracle, each newer than ${MAX_STALENESS_S}s.
Is the price-guard service publishing (pnpm dev)? See TROUBLESHOOTING.md, \"The guard says Degraded\"."
    fi
  fi
else
  skip "PriceGuard checks" "the PriceGuard is not a contract on $NETWORK"
fi

# --- ExitDesk ---------------------------------------------------------------------------------
section "ExitDesk"
if ((EXISTS[exit-desk])); then
  call "$EXIT_DESK_CID" usdc
  if usable "the cash token"; then expect "cash token is the deployment's TUSD" "usdc" "$USDC_SAC" "$(jq -r . <<<"$OUT")"; fi

  call "$EXIT_DESK_CID" is_asset_enabled --asset "$RWA_SAC"
  if usable "$ASSET_CODE is enabled"; then expect "$ASSET_CODE is enabled" "is_asset_enabled" true "$OUT"; fi

  call "$EXIT_DESK_CID" is_paused --scope Exits
  if usable "exits are not paused"; then expect "exits are not paused" "is_paused" false "$OUT"; fi

  call "$EXIT_DESK_CID" asset_config --asset "$RWA_SAC"
  if usable "$ASSET_CODE config" "was configure-desks.sh run?"; then
    expect_fields "config matches configure-desks.sh, and reads this PriceGuard" "$OUT" \
      price_guard="$PRICE_GUARD_CID" spread_bps=25 per_holder_daily_cap=$((10000 * UNIT)) \
      desk_daily_cap=$((50000 * UNIT)) desk_inventory_cap=$((1000000 * UNIT))
  fi

  call "$USDC_SAC" balance --id "$EXIT_DESK_CID"
  if usable "the float"; then
    float=$(jq -r . <<<"$OUT")
    if [[ "$float" =~ ^[1-9][0-9]*$ ]]; then
      ok "the float is funded ($(awk -v b="$float" 'BEGIN { printf "%.7f", b / 1e7 }') TUSD)"
    else
      fail "the float is funded" "the desk holds $float of $(short "$USDC_SAC"): configure-desks.sh funds it with 5,000 TUSD"
    fi
  fi

  call "$EXIT_DESK_CID" quote --asset "$RWA_SAC" --units "$UNIT"
  usable "a quote for 1 $ASSET_CODE returns" "a quote needs a fresh guarded_price and a funded float" &&
    ok "a quote for 1 $ASSET_CODE returns" || true
else
  skip "ExitDesk checks" "the ExitDesk is not a contract on $NETWORK"
fi

# --- RepoDvp ----------------------------------------------------------------------------------
section "RepoDvp"
if ((EXISTS[repo-dvp])); then
  call "$REPO_DVP_CID" cure_grace_seconds
  if usable "the cure window"; then expect "the cure window is ${EXPECTED_CURE_GRACE_S}s" "cure_grace_seconds" "$EXPECTED_CURE_GRACE_S" "$OUT"; fi

  call "$REPO_DVP_CID" is_asset_enabled --asset "$RWA_SAC"
  if usable "$ASSET_CODE is enabled"; then expect "$ASSET_CODE is enabled" "is_asset_enabled" true "$OUT"; fi

  call "$REPO_DVP_CID" is_paused --scope Repos
  if usable "repos are not paused"; then expect "repos are not paused" "is_paused" false "$OUT"; fi

  call "$REPO_DVP_CID" asset_config --asset "$RWA_SAC"
  if usable "$ASSET_CODE config" "was configure-desks.sh run?"; then
    expect_fields "config matches configure-desks.sh, and reads this PriceGuard" "$OUT" \
      price_guard="$PRICE_GUARD_CID" haircut_bps=500 thresholds.warning_bps=7000 \
      thresholds.margin_call_bps=8000 thresholds.liquidation_bps=9000 \
      max_cash_per_trade=1000000000000 max_term_seconds=2592000
  fi
else
  skip "RepoDvp checks" "the RepoDvp is not a contract on $NETWORK"
fi

# --- Summary ----------------------------------------------------------------------------------
printf '\n%d ok, %d failed, %d skipped\n' "$N_OK" "$N_FAIL" "$N_SKIP"
if ((N_FAIL > 0)); then
  echo "!!! the deployment in $DEPLOY_FILE does not match what the scripts set up" >&2
  exit 1
fi
