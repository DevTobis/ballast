#!/usr/bin/env bats
#
# retry() wraps every `stellar` call in the deploy and e2e scripts: up to 6 attempts, a short
# sleep between them, status 1 once they run out. Callers capture its output with
# $(retry stellar ...), and TROUBLESHOOTING.md relies on a call that failed after landing being
# tried again. These tests pin that down against the copy in deploy.sh.

bats_require_minimum_version 1.5.0
load test_helper

setup() {
  use_stubs
  load_function retry deploy.sh
}

@test "a command that works first time runs once, with no sleep and no notice" {
  make_flaky flaky 1
  run --separate-stderr retry flaky
  [ "$status" -eq 0 ]
  [ "$output" = "ok 1" ]
  [ -z "$stderr" ]
  [ "$(calls)" -eq 1 ]
  [ "$(sleeps)" -eq 0 ]
}

@test "a command that succeeds on attempt 3 returns 0 and prints its stdout once" {
  make_flaky flaky 3
  run --separate-stderr retry flaky
  [ "$status" -eq 0 ]
  [ "$(calls)" -eq 3 ]
  # Only the last attempt wrote to stdout, and it is passed through once, unchanged.
  [ "$output" = "ok 3" ]
}

@test "the two failures before it get a notice on stderr, numbered out of 6" {
  make_flaky flaky 3
  run --separate-stderr retry flaky
  [ "$status" -eq 0 ]
  [ "${#stderr_lines[@]}" -eq 4 ]
  [ "${stderr_lines[0]}" = "boom 1" ]
  [ "${stderr_lines[1]}" = ">>> transient failure, retrying (1/6): flaky" ]
  [ "${stderr_lines[2]}" = "boom 2" ]
  [ "${stderr_lines[3]}" = ">>> transient failure, retrying (2/6): flaky" ]
}

@test "the captured output of \$(retry ...) is the final attempt's stdout and nothing else" {
  make_flaky flaky 3
  captured="$(retry flaky 2>/dev/null)"
  [ "$captured" = "ok 3" ]
}

@test "a command that succeeds on the last allowed attempt (6) still returns 0" {
  make_flaky flaky 6
  run --separate-stderr retry flaky
  [ "$status" -eq 0 ]
  [ "$(calls)" -eq 6 ]
  [ "$output" = "ok 6" ]
  [ "$(sleeps)" -eq 5 ]
}

@test "a command that always fails returns 1 after exactly 6 attempts" {
  make_flaky flaky 0
  run --separate-stderr retry flaky
  [ "$status" -eq 1 ]
  [ "$(calls)" -eq 6 ]
  [ -z "$output" ]
}

@test "after 6 attempts it says so on stderr, naming the command and its arguments" {
  make_flaky flaky 0
  run --separate-stderr retry flaky contract invoke --id C123
  [ "$status" -eq 1 ]
  [ "${stderr_lines[-1]}" = "!!! command failed after 6 attempts: flaky contract invoke --id C123" ]
}

@test "it says so once, and prints five retry notices before it, (1/6) to (5/6)" {
  make_flaky flaky 0
  run --separate-stderr retry flaky
  [ "$(printf '%s\n' "${stderr_lines[@]}" | grep -c '^!!! command failed after 6 attempts')" -eq 1 ]
  [ "$(printf '%s\n' "${stderr_lines[@]}" | grep -c '^>>> transient failure, retrying')" -eq 5 ]
  [ "$(printf '%s\n' "${stderr_lines[@]}" | grep -c '(6/6)')" -eq 0 ]
  for i in 1 2 3 4 5; do
    printf '%s\n' "${stderr_lines[@]}" | grep -qF ">>> transient failure, retrying ($i/6): flaky"
  done
}

@test "it returns 1 whatever status the command failed with" {
  printf '#!/bin/sh\necho x >>"%s"\nexit 7\n' "$BATS_TEST_TMPDIR/seven.count" >"$STUB_BIN/seven"
  chmod +x "$STUB_BIN/seven"
  run --separate-stderr retry seven
  [ "$status" -eq 1 ]
  [ "$(wc -l <"$BATS_TEST_TMPDIR/seven.count" | tr -d ' ')" -eq 6 ]
}

@test "a command that does not exist is tried 6 times and then fails with 1" {
  run --separate-stderr retry no-such-command-for-retry-test
  [ "$status" -eq 1 ]
  [ "$(sleeps)" -eq 5 ]
  [ "${stderr_lines[-1]}" = "!!! command failed after 6 attempts: no-such-command-for-retry-test" ]
}

@test "sleep is the stub: 3 seconds between attempts, never after the last one" {
  make_flaky flaky 0
  run --separate-stderr retry flaky
  [ "$(command -v sleep)" = "$STUB_BIN/sleep" ]
  [ "$(sleeps)" -eq 5 ]
  [ "$(sort -u "$SLEEP_LOG")" = "3" ]
}

@test "a command that failed after doing its work is run again" {
  # What TROUBLESHOOTING.md describes: the first call lands but reports failure, so it is repeated.
  ledger="$BATS_TEST_TMPDIR/ledger"
  cat >"$STUB_BIN/lands-then-fails" <<STUB
#!/bin/bash
echo landed >>"$ledger"
[ "\$(wc -l <"$ledger" | tr -d ' ')" -ge 2 ]
STUB
  chmod +x "$STUB_BIN/lands-then-fails"
  run --separate-stderr retry lands-then-fails
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$ledger" | tr -d ' ')" -eq 2 ]
}

@test "arguments reach the command as they were given, spaces and empty ones included" {
  cat >"$STUB_BIN/show-args" <<'STUB'
#!/bin/bash
printf '[%s]' "$@"
echo
STUB
  chmod +x "$STUB_BIN/show-args"
  run --separate-stderr retry show-args "a b" "" 'c"d' '$HOME' "*"
  [ "$status" -eq 0 ]
  [ "$output" = '[a b][][c"d][$HOME][*]' ]
}

@test "it works in a script that runs with set -e, as the deploy scripts do" {
  make_flaky flaky 3
  run --separate-stderr bash -c '
    set -euo pipefail
    '"$(declare -f retry)"'
    out=$(retry flaky)
    echo "got: $out"
    retry flaky >/dev/null   # a fourth call also succeeds
    echo "still running"
  '
  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "got: ok 3" ]
  [ "${lines[1]}" = "still running" ]
}

@test "under set -e, a command that never works leaves the caller to handle the 1" {
  make_flaky flaky 0
  run --separate-stderr bash -c '
    set -euo pipefail
    '"$(declare -f retry)"'
    retry flaky || echo "caller saw $?"
    echo "after"
  '
  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "caller saw 1" ]
  [ "${lines[1]}" = "after" ]
}

# The other scripts carry their own copies of retry(). Until they share one, this keeps them from
# drifting apart without anyone noticing.

@test "e2e-smoke.sh and configure-desks.sh have the same retry() as deploy.sh" {
  for script in e2e-smoke.sh configure-desks.sh; do
    diff <(extract_function retry deploy.sh) <(extract_function retry "$script")
  done
}

@test "every script's retry() makes 6 attempts, sleeps between them and returns 1" {
  for script in deploy.sh e2e-smoke.sh configure-desks.sh configure-nav-key.sh deploy-mainnet-prices.sh; do
    unset -f retry
    load_function retry "$script"
    make_flaky "flaky-$script" 0
    : >"$SLEEP_LOG"
    run --separate-stderr retry "flaky-$script"
    [ "$status" -eq 1 ] || { echo "$script: status $status, not 1" >&2; return 1; }
    [ "$(calls)" -eq 6 ] || { echo "$script: $(calls) attempts, not 6" >&2; return 1; }
    [ "$(sleeps)" -eq 5 ] || { echo "$script: $(sleeps) sleeps, not 5" >&2; return 1; }
    printf '%s\n' "${stderr_lines[@]}" | grep -q '^!!! command failed' || { echo "$script: no failure line" >&2; return 1; }
  done
}

@test "every script's retry() passes the final attempt's stdout through" {
  for script in deploy.sh e2e-smoke.sh configure-desks.sh configure-nav-key.sh deploy-mainnet-prices.sh; do
    unset -f retry
    load_function retry "$script"
    make_flaky "flaky-$script" 3
    run --separate-stderr retry "flaky-$script"
    [ "$status" -eq 0 ] || { echo "$script: status $status, not 0" >&2; return 1; }
    [ "$output" = "ok 3" ] || { echo "$script: output '$output'" >&2; return 1; }
  done
}

@test "the helper says so, and fails, when a script has no retry() to test" {
  run --separate-stderr load_function retry check-no-mocks.sh
  [ "$status" -eq 1 ]
  [ "$stderr" = "retry() not found in scripts/check-no-mocks.sh" ]
}
