#!/usr/bin/env bash
# Deploys all six Ballast contracts to a Stellar network and wires them together: roles,
# price-guard config, one test RWA asset, one test USDC-like asset, and a registry entry -
# everything `e2e-smoke.sh` then exercises with real signed, submitted transactions.
#
# Usage:
#   scripts/deploy.sh [network] [--force]
#
# `network` is an optional positional argument naming any network the `stellar` CLI knows about
# (e.g. `local` or `testnet`); it defaults to `local` when omitted. Output is written to
# `.env.<network>-deploy` at the repo root (e.g. `.env.local-deploy` or `.env.testnet-deploy`), so
# each network's deploy output is kept separate and e2e-smoke.sh (see its own `network` argument)
# can pick the matching one back up.
#
# A redeploy abandons the previous one: every run regenerates the nine role identities, and the old
# keys are the only way to administer the old contracts. So the script refuses to start, before it
# changes anything, if any of those identities or `.env.<network>-deploy` already exists, and says
# which. Pass `--force` (or set FORCE_REDEPLOY=1) to go ahead; it first moves the old deploy file to
# `.env.<network>-deploy.<timestamp>.bak` and writes the old secret keys to
# `.env.<network>-deploy.<timestamp>.keys.bak` (mode 0600). Both are ignored by git and Docker.
#
# Prerequisites:
#   - the tools `scripts/doctor.sh --for deploy` checks for (this script runs it first)
#   - For `local`: `stellar container start local` running (see README.md's "Local end-to-end
#     run" section). For `testnet`: no local network needed, just the `stellar` CLI with network
#     access - see scripts/README.md's "Testnet end-to-end run" section.
#   - contracts already built (`stellar contract build` in each contracts/<name>/ directory, or
#     just let this script do it)
#
# CLI flag names below were derived from `stellar contract info interface --wasm <path>` (works
# fully offline, no network needed - see contracts/README.md) but the auto-generated
# `contract invoke` flags weren't hand-verified against a live deployment before this script was
# written (the sandbox this was built in had an extremely slow Docker pull). If a flag name is
# wrong, `stellar contract invoke --id <CID> --source admin --network local -- <fn> --help`
# against your own live deployment will show the real one - fix here and send a PR.
#
# Outputs contract IDs (and everything else needed by e2e-smoke.sh) to .env.<network>-deploy at
# the repo root.
#
# NOTE on identities: `stellar keys generate --overwrite` used below is NOT network-namespaced -
# the CLI's local identity store keys off the name alone (`admin`, `pauser`, etc.), not
# name+network. Running this script for `testnet` after having already run it for `local` will
# overwrite those same-named local identities with new testnet-funded keypairs. If you depend on
# a prior local deploy's identities (e.g. for re-running e2e-smoke.sh against `local` later),
# back them up first or use distinct CLI identity names.

set -euo pipefail
cd "$(dirname "$0")/.."

NETWORK=local
FORCE=0
[[ "${FORCE_REDEPLOY:-}" == "1" ]] && FORCE=1
network_given=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -*)
      echo "!!! unknown option: $arg (usage: scripts/deploy.sh [network] [--force])" >&2
      exit 2
      ;;
    *)
      if (( network_given )); then
        echo "!!! more than one network given: $NETWORK and $arg" >&2
        exit 2
      fi
      NETWORK=$arg
      network_given=1
      ;;
  esac
done
OUT_FILE=".env.${NETWORK}-deploy"

# The role identities this script creates. They live in the CLI's identity store by name alone, so
# they are shared by every network.
IDENTITIES=(admin pauser keeper price_publisher risk borrower lender rwa_issuer usdc_issuer)

log() { echo ">>> $*"; }

log "Checking required tools"
"$BASH" scripts/doctor.sh --for deploy
GIT_COMMIT=$(git rev-parse HEAD 2>/dev/null || echo "unknown")
if [[ -n "$(git status --porcelain 2>/dev/null)" ]]; then
  GIT_DIRTY=true
else
  GIT_DIRTY=false
fi
STELLAR_CLI_VERSION=$(stellar --version 2>/dev/null | head -n1 || echo "unknown")

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"
  fi
}

# Refuse to replace a deployment's keys by accident. Runs before anything is built, generated or
# written, so a refusal changes nothing.
existing=()
for name in "${IDENTITIES[@]}"; do
  if stellar keys address "$name" >/dev/null 2>&1; then
    existing+=("$name")
  fi
done
if (( ${#existing[@]} > 0 )) || [[ -e "$OUT_FILE" ]]; then
  if (( FORCE == 0 )); then
    {
      echo "!!! Refusing to redeploy: this would replace what already exists, and the old"
      echo "!!! deployment could then no longer be administered (its keys would be gone)."
      if (( ${#existing[@]} > 0 )); then
        echo "!!! Identities that would be regenerated (shared by every network, not just $NETWORK):"
        for name in "${existing[@]}"; do
          echo "!!!   $name  $(stellar keys address "$name")"
        done
      fi
      if [[ -e "$OUT_FILE" ]]; then
        echo "!!! File that would be overwritten: $OUT_FILE"
      fi
      echo "!!! Nothing was changed. To go ahead anyway, run: scripts/deploy.sh $NETWORK --force"
      echo "!!! (or set FORCE_REDEPLOY=1). The old keys and deploy file are backed up first."
    } >&2
    exit 1
  fi

  stamp=$(date +%Y%m%d-%H%M%S)
  if (( ${#existing[@]} > 0 )); then
    keys_backup="$OUT_FILE.$stamp.keys.bak"
    (umask 077; : > "$keys_backup")
    for name in "${existing[@]}"; do
      # Assigned on its own line so a failed lookup stops the script before anything is replaced.
      secret=$(stellar keys secret "$name")
      printf '%s=%s\n' "$name" "$secret" >> "$keys_backup"
    done
    chmod 600 "$keys_backup"
    echo ">>> --force: old secret keys saved to $keys_backup (mode 0600). Keep it safe."
  fi
  if [[ -e "$OUT_FILE" ]]; then
    mv "$OUT_FILE" "$OUT_FILE.$stamp.bak"
    echo ">>> --force: old deploy file moved to $OUT_FILE.$stamp.bak"
  fi
fi

# Testnet RPC calls in this sandbox have shown intermittent transient TLS failures
# ("BadRecordMac") unrelated to the contract logic itself - retry each `stellar` network call a
# few times with a short backoff before giving up for real.
retry() {
  local -i attempt=1
  local -i max_attempts=6
  until "$@"; do
    if (( attempt >= max_attempts )); then
      echo "!!! command failed after ${max_attempts} attempts: $*" >&2
      return 1
    fi
    echo ">>> transient failure, retrying (${attempt}/${max_attempts}): $*" >&2
    attempt+=1
    sleep 3
  done
}

log "Building contracts"
(
  cd contracts
  for c in common registry price-guard pledge-vault credit-line exit-desk repo-dvp; do
    (cd "$c" && stellar contract build -q)
  done
)

declare -A WASM_SHA256
log "Contract wasm SHA-256 hashes (commit=${GIT_COMMIT}, dirty=${GIT_DIRTY}, stellar=${STELLAR_CLI_VERSION}):"
for c in registry price-guard pledge-vault credit-line exit-desk repo-dvp; do
  wasm="contracts/target/wasm32v1-none/release/ballast_${c//-/_}.wasm"
  WASM_SHA256[$c]=$(sha256_file "$wasm")
  log "  $c  ${WASM_SHA256[$c]}"
done

log "Generating and funding identities"
for name in "${IDENTITIES[@]}"; do
  retry stellar keys generate "$name" --network "$NETWORK" --fund --overwrite -q
done

ADMIN=$(stellar keys address admin)
PAUSER=$(stellar keys address pauser)
KEEPER=$(stellar keys address keeper)
PRICE_PUBLISHER=$(stellar keys address price_publisher)
RISK=$(stellar keys address risk)
BORROWER=$(stellar keys address borrower)
LENDER=$(stellar keys address lender)
RWA_ISSUER=$(stellar keys address rwa_issuer)
USDC_ISSUER=$(stellar keys address usdc_issuer)

log "Issuing test assets (RWA1, TUSD) and their SAC wrappers"
retry stellar contract asset deploy --asset "RWA1:$RWA_ISSUER" --source admin --network "$NETWORK" >/dev/null
RWA_SAC=$(retry stellar contract id asset --asset "RWA1:$RWA_ISSUER" --network "$NETWORK")

retry stellar contract asset deploy --asset "TUSD:$USDC_ISSUER" --source admin --network "$NETWORK" >/dev/null
USDC_SAC=$(retry stellar contract id asset --asset "TUSD:$USDC_ISSUER" --network "$NETWORK")

log "Trustlines and classic balances for the borrower (RWA1) and lender (TUSD)"
retry stellar tx new change-trust --source borrower --line "RWA1:$RWA_ISSUER" --network "$NETWORK" >/dev/null
retry stellar tx new payment --source rwa_issuer --destination "$BORROWER" --asset "RWA1:$RWA_ISSUER" \
  --amount 100000000000 --network "$NETWORK" >/dev/null

retry stellar tx new change-trust --source lender --line "TUSD:$USDC_ISSUER" --network "$NETWORK" >/dev/null
retry stellar tx new payment --source usdc_issuer --destination "$LENDER" --asset "TUSD:$USDC_ISSUER" \
  --amount 1000000000000 --network "$NETWORK" >/dev/null

# The borrower also needs a TUSD trustline: e2e-smoke.sh's `draw` transfers TUSD from CreditLine to
# the borrower, and a classic Stellar asset (even moved via its SAC wrapper) cannot reach an
# account with no trustline for it - discovered the hard way on a real testnet run, where `draw`
# failed with "trustline entry is missing for account" until this was added.
retry stellar tx new change-trust --source borrower --line "TUSD:$USDC_ISSUER" --network "$NETWORK" >/dev/null

log "Deploying contracts"
declare -A CID
for c in registry price-guard pledge-vault credit-line exit-desk repo-dvp; do
  wasm="contracts/target/wasm32v1-none/release/ballast_${c//-/_}.wasm"
  CID[$c]=$(retry stellar contract deploy --wasm "$wasm" --source admin --network "$NETWORK")
  log "  $c -> ${CID[$c]}"
done

log "Initializing roles on every contract"
for c in registry price-guard pledge-vault credit-line exit-desk repo-dvp; do
  retry stellar contract invoke --id "${CID[$c]}" --source admin --network "$NETWORK" -- initialize \
    --admin "$ADMIN" --pauser "$PAUSER" --keeper "$KEEPER" \
    --price_publisher "$PRICE_PUBLISHER" --risk "$RISK" >/dev/null
  log "  $c initialized"
done

log "Registering RWA1 in the Registry"
retry stellar contract invoke --id "${CID[registry]}" --source admin --network "$NETWORK" -- register_asset \
  --admin "$ADMIN" --asset "$RWA_SAC" \
  --config "{\"issuer\":\"$RWA_ISSUER\",\"contract\":\"$RWA_SAC\",\"standard\":\"ClassicSac\",\"yield_type\":\"Accumulating\",\"custody_mode\":\"Escrow\",\"ccy\":\"USD\",\"redemption_lag_days\":1,\"haircut_base_bps\":500,\"haircut_fx_bps\":0,\"price_band_bps\":50,\"daily_move_band_bps\":100,\"status\":\"active\"}" \
  >/dev/null

# 13h: RedStone's USTRY feed updates about every 12h and PriceGuard needs two fresh sources, so a
# shorter window leaves the guard Degraded for part of every day. It can only be loosened later
# through the timelocked queue_config; override PRICE_MAX_STALENESS_S only to tighten it.
PRICE_MAX_STALENESS_S=${PRICE_MAX_STALENESS_S:-46800}
log "Configuring PriceGuard for RWA1 (50bps band, 100bps daily move, ${PRICE_MAX_STALENESS_S}s staleness - RedStone's USTRY feed was seen updating every 12h, so under ~13h the guard is Degraded part of each day)"
retry stellar contract invoke --id "${CID[price-guard]}" --source admin --network "$NETWORK" -- configure_asset \
  --admin "$ADMIN" --asset "$RWA_SAC" --band_bps 50 --daily_move_band_bps 100 \
  --window_seconds 86400 --window_move_band_bps 100 --max_staleness_s "$PRICE_MAX_STALENESS_S" >/dev/null

# One name per feed (#84): `redstone` is the name services/price-guard publishes the RedStone feed
# under. The issuer NAV needs no entry; `issuer` is reserved for publish_nav.
log "Allowlisting price sources for RWA1 in PriceGuard"
retry stellar contract invoke --id "${CID[price-guard]}" --source admin --network "$NETWORK" -- configure_source \
  --admin "$ADMIN" --asset "$RWA_SAC" --name redstone --enabled true >/dev/null

# The vault takes only its CreditLine and the custody mode: `release` checks health with
# CreditLine::ltv_after, so haircut, thresholds and PriceGuard are set once, on CreditLine (#180).
log "Configuring PledgeVault for RWA1 (escrow mode)"
retry stellar contract invoke --id "${CID[pledge-vault]}" --source admin --network "$NETWORK" -- configure_asset \
  --admin "$ADMIN" --asset "$RWA_SAC" --credit_line "${CID[credit-line]}" \
  --custody_mode '"Escrow"' >/dev/null

# These thresholds must match the API's API_MARGIN_WARNING_BPS / API_MARGIN_CALL_BPS /
# API_MARGIN_LIQUIDATION_BPS (defaults 7000/8000/9000), or the API's fallback margin state and
# release check disagree with the chain.
log "Configuring CreditLine for RWA1/TUSD"
retry stellar contract invoke --id "${CID[credit-line]}" --source admin --network "$NETWORK" -- configure_asset \
  --admin "$ADMIN" --asset "$RWA_SAC" --price_guard "${CID[price-guard]}" --usdc "$USDC_SAC" \
  --haircut_bps 500 --thresholds '{"warning_bps":7000,"margin_call_bps":8000,"liquidation_bps":9000}' >/dev/null

log "Telling CreditLine which PledgeVault reports its collateral (so a release is seen by the next draw)"
retry stellar contract invoke --id "${CID[credit-line]}" --source admin --network "$NETWORK" -- set_vault \
  --admin "$ADMIN" --vault "${CID[pledge-vault]}" >/dev/null

cat > "$OUT_FILE" <<EOF
# Generated by scripts/deploy.sh - source this before running e2e-smoke.sh
NETWORK=$NETWORK
GIT_COMMIT=$GIT_COMMIT
GIT_DIRTY=$GIT_DIRTY
STELLAR_CLI_VERSION="$STELLAR_CLI_VERSION"
WASM_SHA256_REGISTRY=${WASM_SHA256[registry]}
WASM_SHA256_PRICE_GUARD=${WASM_SHA256[price-guard]}
WASM_SHA256_PLEDGE_VAULT=${WASM_SHA256[pledge-vault]}
WASM_SHA256_CREDIT_LINE=${WASM_SHA256[credit-line]}
WASM_SHA256_EXIT_DESK=${WASM_SHA256[exit-desk]}
WASM_SHA256_REPO_DVP=${WASM_SHA256[repo-dvp]}
ADMIN=$ADMIN
PAUSER=$PAUSER
KEEPER=$KEEPER
PRICE_PUBLISHER=$PRICE_PUBLISHER
RISK=$RISK
BORROWER=$BORROWER
LENDER=$LENDER
RWA_ISSUER=$RWA_ISSUER
USDC_ISSUER=$USDC_ISSUER
RWA_SAC=$RWA_SAC
USDC_SAC=$USDC_SAC
REGISTRY_CID=${CID[registry]}
PRICE_GUARD_CID=${CID[price-guard]}
PLEDGE_VAULT_CID=${CID[pledge-vault]}
CREDIT_LINE_CID=${CID[credit-line]}
EXIT_DESK_CID=${CID[exit-desk]}
REPO_DVP_CID=${CID[repo-dvp]}
EOF

log "Wrote $OUT_FILE"

# PriceGuard enforces NAV signatures by default; this registers the price publisher's key (the
# attestor services/price-guard signs with) for RWA1. It reads the file written above.
scripts/configure-nav-key.sh "$NETWORK"

scripts/configure-desks.sh "$NETWORK"

log "Done. Run scripts/e2e-smoke.sh next, or scripts/dev-setup.sh to bring up the services."
