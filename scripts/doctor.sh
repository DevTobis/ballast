#!/usr/bin/env bash
# Checks that the tools the other scripts shell out to are installed and new enough, so a missing
# one is reported up front instead of half-way through a deployment. Read-only: installs nothing,
# sends nothing.
#
# Usage:
#   scripts/doctor.sh                 # check everything
#   scripts/doctor.sh --for deploy    # only what deploy.sh needs
#   scripts/doctor.sh --for dev       # only what dev-setup.sh needs
#   scripts/doctor.sh --for mainnet   # only what deploy-mainnet-prices.sh needs
#
# Exits 0 when every check passes, 1 when a tool is missing or too old, 2 on bad usage.
#
# Those three scripts run it as `"$BASH" scripts/doctor.sh`, so the bash version checked is the one
# running them. Keep this file working on bash 3.2 (the macOS default): it has to run there to say
# that bash is too old. That means no associative arrays, `mapfile` or `${var,,}`.

set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  cat <<'EOT'
Usage: scripts/doctor.sh [--for deploy|dev|mainnet]

Checks required tools and versions. Without --for, checks everything.

Options:
  --for SCOPE   Only check what one script needs:
                  deploy   scripts/deploy.sh
                  dev      scripts/dev-setup.sh
                  mainnet  scripts/deploy-mainnet-prices.sh
  -h, --help    Show this help message and exit
EOT
}

SCOPE=all
while [[ $# -gt 0 ]]; do
  case "$1" in
    --for)
      case "${2:-}" in
        deploy|dev|mainnet) SCOPE=$2 ;;
        *)
          echo "!!! --for needs one of: deploy, dev, mainnet (got '${2:-}')" >&2
          usage >&2
          exit 2 ;;
      esac
      shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "!!! Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

FAILED=0
HINTS=""

row() { printf '%-24s %-10s %-12s %s\n' "$1" "$2" "$3" "$4"; }

fail() {
  local name=$1 required=$2 found=$3 status=$4 hint=$5
  row "$name" "$required" "$found" "$status"
  FAILED=$((FAILED + 1))
  HINTS+="  - $name: $hint"$'\n'
}

# Prints the first dotted version number in a command's output. Fails if the command is absent, exits
# non-zero or prints no version - so a stub such as Windows' `python3` Store alias counts as missing.
version_of() {
  local out re='([0-9]+\.[0-9]+(\.[0-9]+)*)'
  command -v "$1" >/dev/null 2>&1 || return 1
  out=$("$@" 2>/dev/null </dev/null) || return 1
  [[ "$out" =~ $re ]] || return 1
  echo "${BASH_REMATCH[1]}"
}

# at_least <found> <minimum>: compares major.minor.
at_least() {
  local major=${1%%.*} rest=${1#*.} min_major=${2%%.*} min_minor=${2#*.}
  local minor=${rest%%.*}
  (( 10#$major > min_major || (10#$major == min_major && 10#$minor >= min_minor) ))
}

# check <name> <minimum or "any"> <install hint> <version command...>
check() {
  local name=$1 min=$2 hint=$3 required=any found
  shift 3
  [[ "$min" == any ]] || required=">= $min"
  if ! found=$(version_of "$@"); then
    fail "$name" "$required" - MISSING "$hint"
  elif [[ "$min" != any ]] && ! at_least "$found" "$min"; then
    fail "$name" "$required" "$found" "TOO OLD" "$hint"
  else
    row "$name" "$required" "$found" OK
  fi
}

check_bash() {
  local found="${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}.${BASH_VERSINFO[2]}"
  if at_least "$found" 4.0; then
    row bash ">= 4.0" "$found" OK
  else
    fail bash ">= 4.0" "$found" "TOO OLD" \
      "install a newer bash and put it first on PATH (macOS: brew install bash)"
  fi
}

check_node() { check node 22.12 "install Node.js 22.12 or newer: https://nodejs.org/en/download" node --version; }
check_pnpm() { check pnpm 9.0 "corepack enable pnpm, or npm install -g pnpm: https://pnpm.io/installation" pnpm --version; }
check_stellar() {
  check stellar 25.2 "install stellar-cli 25.2 or newer: https://developers.stellar.org/docs/tools/cli/install-cli" \
    stellar --version
}
check_cargo() { check cargo any "install Rust with rustup: https://rustup.rs" cargo --version; }
check_python() { check python3 3.9 "install Python 3.9 or newer: https://www.python.org/downloads/" python3 --version; }
check_openssl() { check openssl any "install openssl with your package manager" openssl version; }
check_curl() { check curl any "install curl with your package manager" curl --version; }

# Asks rustc where the target's standard library lives instead of parsing `rustup target list`, so a
# Rust installed without rustup is judged on what it can actually build.
check_wasm_target() {
  local target=wasm32v1-none dir=""
  if command -v rustc >/dev/null 2>&1; then
    dir=$(rustc --print target-libdir --target "$target" 2>/dev/null </dev/null) || dir=""
  fi
  if [[ -n "$dir" && -d "$dir" ]]; then
    row "$target target" installed installed OK
  else
    fail "$target target" installed - MISSING "rustup target add $target"
  fi
}

# Either engine will do. Docker is tried first, as in dev-setup.sh.
check_container_engine() {
  local engine found
  for engine in docker podman; do
    if found=$(version_of "$engine" --version); then
      row "docker or podman" any "$found" "OK ($engine)"
      return
    fi
  done
  fail "docker or podman" any - MISSING \
    "install Docker (https://docs.docker.com/get-docker/) or Podman (https://podman.io/docs/installation)"
}

case "$SCOPE" in
  # python3 is for configure-nav-key.sh, which deploy.sh runs near its end.
  deploy)  CHECKS="bash stellar cargo wasm_target python" ;;
  dev)     CHECKS="bash node pnpm stellar openssl container_engine" ;;
  mainnet) CHECKS="bash stellar cargo wasm_target python curl" ;;
  all)     CHECKS="bash node pnpm stellar cargo wasm_target python openssl curl container_engine" ;;
esac

row TOOL REQUIRED FOUND STATUS
for c in $CHECKS; do "check_$c"; done

if (( FAILED > 0 )); then
  {
    echo
    echo "!!! $FAILED check(s) failed. To fix:"
    printf '%s' "$HINTS"
    echo "Then re-run scripts/doctor.sh$([[ "$SCOPE" == all ]] || echo " --for $SCOPE")."
  } >&2
  exit 1
fi
