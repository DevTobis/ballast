# Shared setup for the bats tests in this directory.
#
# The scripts under scripts/ move funds and call the `stellar` CLI, so none of these tests run
# them. A test pulls out the one helper it checks, with load_retry, and runs it against stub
# executables that are placed first in PATH. Nothing here needs the stellar CLI, a network or a
# real sleep.

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"

# Puts $BATS_TEST_TMPDIR/bin first in PATH, with a `sleep` that records its arguments and returns
# at once. Calls are appended to $SLEEP_LOG, one line each.
use_stubs() {
  STUB_BIN="$BATS_TEST_TMPDIR/bin"
  SLEEP_LOG="$BATS_TEST_TMPDIR/sleep.log"
  mkdir -p "$STUB_BIN"
  : >"$SLEEP_LOG"
  printf '#!/bin/sh\necho "$*" >>"%s"\n' "$SLEEP_LOG" >"$STUB_BIN/sleep"
  chmod +x "$STUB_BIN/sleep"
  PATH="$STUB_BIN:$PATH"
  export PATH SLEEP_LOG
}

# Defines the shell function $1 in this shell from its copy in scripts/$2 (default: deploy.sh). The
# scripts cannot be sourced, because they run their deploy as soon as they are read, so the
# function is cut out of the file, from its "name() {" line to the first "}" at the start of a line.
load_function() {
  local name="$1" script="${2:-deploy.sh}" body
  body="$(extract_function "$name" "$script")"
  if [[ -z "$body" ]]; then
    echo "$name() not found in scripts/$script" >&2
    return 1
  fi
  eval "$body"
}

# Prints the text of the function $1 as it is written in scripts/$2.
extract_function() {
  awk -v name="$1" '$0 ~ "^" name "\\(\\) \\{" {on = 1} on {print} on && /^\}/ {exit}' "$REPO_ROOT/scripts/$2"
}

# Writes an executable named $1 into the stub directory. It counts its own calls in
# $BATS_TEST_TMPDIR/$1.count, and for call number n it:
#   - exits 1, writing "boom n" to stderr, while n is below $2 (the call that should succeed);
#   - otherwise writes "ok n" to stdout and exits 0.
# With $2 of 0 it never succeeds.
make_flaky() {
  local name="$1" succeed_on="$2"
  COUNTER="$BATS_TEST_TMPDIR/$name.count"
  : >"$COUNTER"
  cat >"$STUB_BIN/$name" <<STUB
#!/bin/bash
echo x >>"$COUNTER"
n=\$(wc -l <"$COUNTER" | tr -d ' ')
if [ "$succeed_on" -ne 0 ] && [ "\$n" -ge "$succeed_on" ]; then
  echo "ok \$n"
  exit 0
fi
echo "boom \$n" >&2
exit 1
STUB
  chmod +x "$STUB_BIN/$name"
}

# The number of times the stub made by make_flaky was called.
calls() {
  wc -l <"$COUNTER" | tr -d ' '
}

# The number of times the stubbed sleep was called.
sleeps() {
  wc -l <"$SLEEP_LOG" | tr -d ' '
}
