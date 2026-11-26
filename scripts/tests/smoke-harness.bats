#!/usr/bin/env bats
# The smoke's harness: the block of scripts/smoke.sh between "harness: begin" and "harness: end",
# which times each section, names where a failure stopped the smoke and tears down. Each test runs that
# block, as it is in the file, at the head of a small script of its own, with docker stood in for.

bats_require_minimum_version 1.5.0

ROOT="$BATS_TEST_DIRNAME/../.."

setup() {
  WORK="$(mktemp -d)"
  sed -n '/^# --- harness: begin/,/^# --- harness: end/p' "$ROOT/scripts/smoke.sh" >"$WORK/harness.sh"
  # The harness's own mktemp -d lands in WORK, so a test can see what it kept.
  export TMPDIR="$WORK"
  unset KEEP KYOUBE_SMOKE_LICENSE KYOUBE_SMOKE_REQUIRE_LICENSE SMOKE_SKIP_LEGACY
}

teardown() {
  rm -rf "$WORK"
}

# smoke_case BODY: runs the harness, a docker that does nothing, then BODY. BODY's first line is line
# $BODY_AT of the script.
smoke_case() {
  [ -s "$WORK/harness.sh" ] || { echo "no harness block in scripts/smoke.sh"; return 1; }
  {
    echo '#!/usr/bin/env bash'
    echo 'set -Eeuo pipefail'
    cat "$WORK/harness.sh"
    echo 'docker() { :; }'
    printf '%s\n' "$1"
  } >"$WORK/case.sh"
  BODY_AT=$(($(wc -l <"$WORK/harness.sh") + 4))
  run --separate-stderr bash "$WORK/case.sh"
}

@test "each section's time is printed when the smoke ends, then the total and the result on the last line" {
  smoke_case 'step "first section"
sleep 1
step "second section"
step_done
echo "==> smoke passed"'
  [ "$status" -eq 0 ]
  [[ "$output" == *"==> first section"*"==> second section"*"==> smoke passed"* ]]
  printf '%s\n' "${lines[@]}" | grep -Eqx ' +[1-9] s  first section'
  printf '%s\n' "${lines[@]}" | grep -Eqx ' +0 s  second section'
  printf '%s\n' "${lines[@]}" | grep -Eqx ' +[1-9] s  in all'
  [[ "${lines[-1]}" == "smoke passed in "*" s"* ]]
}

@test "a run that stops in a section shows that section's time as where it stopped" {
  smoke_case 'step "first section"
step "the failing section"
exit 1'
  [ "$status" -eq 1 ]
  printf '%s\n' "${stderr_lines[@]}" | grep -Eqx ' +0 s  first section'
  printf '%s\n' "${stderr_lines[@]}" | grep -Eqx ' +0 s  the failing section \(stopped here\)'
  [[ "${stderr_lines[-1]}" == 'smoke FAILED (exit 1) in "the failing section" after '*' s'* ]]
}
