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
  # The harness reads CI too, and these tests run on CI.
  unset CI KEEP KYOUBE_SMOKE_LICENSE KYOUBE_SMOKE_REQUIRE_LICENSE SMOKE_SKIP_LEGACY
}

teardown() {
  rm -rf "$WORK"
}

# smoke_case BODY: runs the harness (with the smoke's own shell options), a docker that does nothing,
# then BODY. BODY's first line is line $BODY_AT of the script.
smoke_case() {
  [ -s "$WORK/harness.sh" ] || { echo "no harness block in scripts/smoke.sh"; return 1; }
  {
    echo '#!/usr/bin/env bash'
    cat "$WORK/harness.sh"
    echo 'docker() { :; }'
    printf '%s\n' "$1"
  } >"$WORK/case.sh"
  BODY_AT=$(($(wc -l <"$WORK/harness.sh") + 3))
  run --separate-stderr bash "$WORK/case.sh"
}

# signal_case SIGNAL TARGET BODY [SECOND STALL]: runs the harness and BODY as smoke_case does, but in a
# session of its own, waits for BODY to write the shell's pid to $TMPDIR/ready, sends SIGNAL to that shell
# (TARGET "shell") or to its whole process group (TARGET "group", as a CI cancel or Ctrl-C does), and
# leaves the exit status in $status and the output in $output and $stderr. docker calls are logged to
# $WORK/docker.log, each with a "done: " line when it returns. With SECOND, the docker call named STALL
# ("logs" or "down") takes a second, and SECOND goes the same way while it runs, as GitHub's SIGTERM
# follows its cancel's SIGINT. A background job of a non-interactive shell starts with SIGINT ignored,
# and bash cannot trap a signal ignored at entry, so the case starts with every signal's default action.
signal_case() {
  local signal="$1" target="$2" second="${4:-}" stall="${5:-}" pid i
  [ -s "$WORK/harness.sh" ] || { echo "no harness block in scripts/smoke.sh"; return 1; }
  {
    echo '#!/usr/bin/env bash'
    cat "$WORK/harness.sh"
    cat <<'STUB'
docker() {
  echo "$*" >>"$TMPDIR/docker.log"
  if [[ -n "${STALL:-}" && " $* " == *" $STALL "* ]]; then : >"$TMPDIR/stalled"; sleep 1; fi
  echo "done: $*" >>"$TMPDIR/docker.log"
}
STUB
    printf '%s\n' "$3"
  } >"$WORK/case.sh"
  rm -f "$WORK/ready" "$WORK/stalled" "$WORK/docker.log"
  STALL="$stall" setsid --wait env --default-signal bash "$WORK/case.sh" >"$WORK/out" 2>"$WORK/err" &
  local job=$!
  for i in $(seq 1 100); do [ -s "$WORK/ready" ] && break; sleep 0.05; done
  pid="$(cat "$WORK/ready")"
  send_signal "$signal" "$target" "$pid"
  if [ -n "$second" ]; then
    for i in $(seq 1 100); do [ -e "$WORK/stalled" ] && break; sleep 0.05; done
    [ -e "$WORK/stalled" ] || { echo "the teardown never reached $stall"; return 1; }
    send_signal "$second" "$target" "$pid"
  fi
  status=0
  wait "$job" || status=$?
  output="$(cat "$WORK/out")"
  stderr="$(cat "$WORK/err")"
  mapfile -t stderr_lines <"$WORK/err"
}

send_signal() { # signal target pid
  if [ "$2" = group ]; then kill -s "$1" -- "-$3"; else kill -s "$1" "$3"; fi
}

# torn_down: the teardown ran to its end, once, and the scratch folder is gone.
torn_down() {
  [ "$(grep -c -- '^done: .* down -v --remove-orphans$' "$WORK/docker.log")" -eq 1 ] || { cat "$WORK/docker.log"; return 1; }
  [ "$(grep -c -- '^done: volume rm -f kyoube-smoke_paperclip-home$' "$WORK/docker.log")" -eq 1 ] || { cat "$WORK/docker.log"; return 1; }
  [ -z "$(find "$WORK" -mindepth 1 -maxdepth 1 -type d -name 'tmp.*')" ]
}

# interrupted SIGNAL STATUS: the run reported being stopped by SIGNAL, once, on its last line.
interrupted() {
  [ "$(grep -c '^smoke FAILED' "$WORK/err")" -eq 1 ] || { cat "$WORK/err"; return 1; }
  [[ "${stderr_lines[-1]}" == "smoke FAILED: interrupted by SIG$1 (exit $2) in \"a long section\" after "*" s; skipped before it: none" ]]
  ! grep -q -- '--- smoke failed at ' "$WORK/err"
  ! grep -q 'smoke passed' "$WORK/out" "$WORK/err"
}

# failed_at LINE: the one report the ERR trap gives for a failure at line LINE of the case's body
# (counted from 1). Fails unless there is exactly one report.
failed_at() {
  local reports
  reports="$(printf '%s\n' "${stderr_lines[@]}" | grep -c -- '^--- smoke failed at ' || true)"
  [ "$reports" -eq 1 ] || { echo "expected one ERR report, got $reports:"; printf '%s\n' "${stderr_lines[@]}"; return 1; }
  printf '%s\n' "${stderr_lines[@]}" | grep -F -- "--- smoke failed at $WORK/case.sh:$((BODY_AT + $1 - 1))"
}

# no_report: the ERR trap said nothing.
no_report() {
  ! printf '%s\n' "${stderr_lines[@]}" | grep -F -- '--- smoke failed at ' || { printf '%s\n' "${stderr_lines[@]}"; return 1; }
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
  [[ "${lines[-1]}" == "smoke passed in "*" s; skipped: none" ]]
}

@test "a run that stops in a section shows that section's time as where it stopped" {
  smoke_case 'step "first section"
step "the failing section"
exit 1'
  [ "$status" -eq 1 ]
  printf '%s\n' "${stderr_lines[@]}" | grep -Eqx ' +0 s  first section'
  printf '%s\n' "${stderr_lines[@]}" | grep -Eqx ' +0 s  the failing section \(stopped here\)'
  [[ "${stderr_lines[-1]}" == 'smoke FAILED (exit 1) in "the failing section" after '*' s; skipped before it: none' ]]
}

@test "a failing command at the top level: its line, the command, its status and the section; the EXIT trap runs once" {
  smoke_case 'step "checks"
ls /nonexistent-smoke-path
echo "not reached"'
  [ "$status" -eq 2 ]
  report="$(failed_at 2)"
  [[ "$report" == *' (exit 2), in "checks": ls /nonexistent-smoke-path' ]]
  [[ "$output" != *"not reached"* ]]
  [ "$(printf '%s\n' "${stderr_lines[@]}" | grep -c '^smoke FAILED (exit 2) in "checks"')" -eq 1 ]
  [[ "${stderr_lines[-1]}" == 'smoke FAILED (exit 2) in "checks"'* ]]
}

@test "a failing command inside a function: the line in the function, and where the function was called" {
  smoke_case 'step "checks"
check() {
  false
}
check'
  [ "$status" -eq 1 ]
  report="$(failed_at 3)"
  [[ "$report" == *" in check (called from line $((BODY_AT + 4))) (exit 1), in \"checks\": false" ]]
}

@test "a failing command inside \$( ): the assignment's line, reported once" {
  smoke_case 'step "checks"
VALUE="$(echo partial; false)"
echo "not reached"'
  [ "$status" -eq 1 ]
  report="$(failed_at 2)"
  [[ "$report" == *': VALUE="$(echo partial; false)"' ]]
  [[ "$output" != *"not reached"* ]]
}

@test "a failing command inside a pipeline: the pipeline's line" {
  smoke_case 'step "checks"
false | cat
echo "not reached"'
  [ "$status" -eq 1 ]
  failed_at 2
  [[ "$output" != *"not reached"* ]]
}

@test "a failing command in an if condition, or in a function called from one: no report, the smoke goes on" {
  smoke_case 'if false; then echo "not printed"; fi
check() { false; echo "the rest of check ran"; }
if ! check; then echo "not printed"; fi
step_done'
  [ "$status" -eq 0 ]
  no_report
  [[ "$output" == *"the rest of check ran"* ]]
  [[ "$output" != *"not printed"* ]]
  [[ "${lines[-1]}" == "smoke passed in "* ]]
}

@test "a failing command with || true: no report, the smoke goes on" {
  smoke_case 'false || true
missing() { ls /nonexistent-smoke-path; }
missing 2>/dev/null || true
step_done'
  [ "$status" -eq 0 ]
  no_report
}

@test "a failure the smoke tolerates in a subshell, a process substitution or a background job: no report" {
  smoke_case 'VALUE="$(false; echo kept)"
[ "$VALUE" = kept ]
while read -r line; do :; done < <(grep -o nothing /dev/null | sort)
( false ) & wait $! || true
step_done'
  [ "$status" -eq 0 ]
  no_report
}

@test "an exit the smoke makes itself names its section, without an ERR report" {
  smoke_case 'step "checks"
{ echo "the check says what failed" >&2; exit 1; }'
  [ "$status" -eq 1 ]
  no_report
  printf '%s\n' "${stderr_lines[@]}" | grep -Fx -- '--- smoke failed (exit 1) in "checks"; last app logs ---'
  [[ "${stderr_lines[-1]}" == 'smoke FAILED (exit 1) in "checks"'* ]]
}

@test "KEEP=1 keeps the scratch folder of a failed run and says where it is" {
  export KEEP=1
  smoke_case 'echo evidence >"$TMP/evidence"
false'
  [ "$status" -eq 1 ]
  kept="$(printf '%s\n' "${stderr_lines[@]}" | sed -n 's/^--- KEEP=1: the stack is still up and the smoke.s files are in //p')"
  [ -n "$kept" ]
  [ "$(cat "$kept/evidence")" = evidence ]
}

@test "the scratch folder goes after a passed run with KEEP=1, and after a failed run without it" {
  export KEEP=1
  smoke_case 'echo "$TMP" >"$TMPDIR/tmp-path"
step_done'
  [ "$status" -eq 0 ]
  [ ! -e "$(cat "$WORK/tmp-path")" ]
  unset KEEP
  smoke_case 'echo "$TMP" >"$TMPDIR/tmp-path"
false'
  [ "$status" -eq 1 ]
  [ ! -e "$(cat "$WORK/tmp-path")" ]
}

@test "the report shows a failed command as written, so a key it passes in a variable is not printed" {
  smoke_case 'SMOKE_KEY="KYB1.secret-payload.secret-signature"
apply() { return 1; }
apply "$SMOKE_KEY"'
  [ "$status" -eq 1 ]
  report="$(failed_at 3)"
  [[ "$report" == *': apply "$SMOKE_KEY"' ]]
  [[ "$output$stderr" != *secret-payload* ]]
}

@test "a function that returns non-zero is reported where it was called, with the call as written" {
  smoke_case 'step "plugins"
wait_for_thing() {
  echo "the thing never came" >&2
  return 1
}
wait_for_thing kyoube.apps "1.2.3"'
  [ "$status" -eq 1 ]
  report="$(failed_at 6)"
  [[ "$report" == *' (exit 1), in "plugins": wait_for_thing kyoube.apps "1.2.3"' ]]
}

@test "each skipped part says why when it is skipped, and the last line names them all" {
  smoke_case 'step "licensing"
skip "licensed path" "KYOUBE_SMOKE_LICENSE is not set" licensed
step "browser"
skip "brand-live-check" "KYOUBE_ALLOW_NO_CHROME=1 and no Chrome"
step_done'
  [ "$status" -eq 0 ]
  printf '%s\n' "${lines[@]}" | grep -Fx '    licensed path SKIPPED: KYOUBE_SMOKE_LICENSE is not set'
  printf '%s\n' "${lines[@]}" | grep -Fx '    brand-live-check SKIPPED: KYOUBE_ALLOW_NO_CHROME=1 and no Chrome'
  [[ "${lines[-1]}" == "smoke passed in "*" s; skipped: licensed path, brand-live-check" ]]
}

@test "a failed run's last line names what it skipped before it stopped" {
  smoke_case 'step "licensing"
skip "licensed path" "KYOUBE_SMOKE_LICENSE is not set" licensed
false'
  [ "$status" -eq 1 ]
  [[ "${stderr_lines[-1]}" == 'smoke FAILED (exit 1) in "licensing" after '*' s; skipped before it: licensed path' ]]
}

@test "KYOUBE_SMOKE_REQUIRE_LICENSE=1 fails a licensed part that would be skipped, and lets other skips through" {
  export KYOUBE_SMOKE_REQUIRE_LICENSE=1 KYOUBE_SMOKE_LICENSE=set-but-not-used-here
  smoke_case 'step "licensing"
skip "brand-live-check" "KYOUBE_ALLOW_NO_CHROME=1 and no Chrome"
skip "need-to-know" "KYOUBE_SMOKE_LICENSE is not set" licensed
echo "not reached"'
  [ "$status" -eq 1 ]
  printf '%s\n' "${lines[@]}" | grep -Fx '    brand-live-check SKIPPED: KYOUBE_ALLOW_NO_CHROME=1 and no Chrome'
  printf '%s\n' "${stderr_lines[@]}" | grep -Fx 'need-to-know would be skipped (KYOUBE_SMOKE_LICENSE is not set), but KYOUBE_SMOKE_REQUIRE_LICENSE=1 requires it to run'
  [[ "$output" != *"not reached"* && "$output" != *"need-to-know SKIPPED"* ]]
}

@test "KYOUBE_SMOKE_REQUIRE_LICENSE=1 without KYOUBE_SMOKE_LICENSE stops before anything starts" {
  export KYOUBE_SMOKE_REQUIRE_LICENSE=1
  smoke_case 'echo "started"'
  [ "$status" -eq 1 ]
  [[ "$stderr" == *"KYOUBE_SMOKE_REQUIRE_LICENSE=1 but KYOUBE_SMOKE_LICENSE is not set"* ]]
  [[ "$output" != *started* ]]
  [ -z "$(find "$WORK" -mindepth 1 -maxdepth 1 -type d)" ]
}

@test "CI requires the smoke's licence except on a fork's or Dependabot's pull request, which get no secrets" {
  grep -Fx "          KYOUBE_SMOKE_REQUIRE_LICENSE: \${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && github.actor != 'dependabot[bot]' && '1' || '0' }}" "$ROOT/.github/workflows/ci.yml"
  grep -Fx '          KYOUBE_SMOKE_LICENSE: ${{ secrets.KYOUBE_SMOKE_LICENSE }}' "$ROOT/.github/workflows/ci.yml"
}

@test "the weekly smoke against the core's beta always requires the licence (its schedule and manual runs get secrets)" {
  grep -Fx '          KYOUBE_SMOKE_REQUIRE_LICENSE: "1"' "$ROOT/.github/workflows/upstream-beta.yml"
  grep -Fx '          KYOUBE_SMOKE_LICENSE: ${{ secrets.KYOUBE_SMOKE_LICENSE }}' "$ROOT/.github/workflows/upstream-beta.yml"
  # Only triggers that get secrets: a schedule and a manual run, never a pull request.
  ! grep -E '^  (pull_request|pull_request_target|push):' "$ROOT/.github/workflows/upstream-beta.yml"
}

@test "SMOKE_SKIP_LEGACY=1 skips the two legacy rehearsals, says so, and names them on the last line" {
  sed -n '/^if \[\[ "\${SMOKE_SKIP_LEGACY:-0}" == "1" \]\]; then$/,/^fi$/p' "$ROOT/scripts/smoke.sh" >"$WORK/legacy.sh"
  [ -s "$WORK/legacy.sh" ] || { echo "no SMOKE_SKIP_LEGACY gate in scripts/smoke.sh"; return 1; }
  # Both legacy sections sit in the branch that runs without the setting.
  sed -n '/^else$/,/^fi$/p' "$WORK/legacy.sh" | grep -Fx '  step "migration rehearsal: turn the stack into the 0.1.x layout, then migrate it"'
  sed -n '/^else$/,/^fi$/p' "$WORK/legacy.sh" | grep -Fx '  step "restore a 0.1.x-named backup"'
  export SMOKE_SKIP_LEGACY=1
  smoke_case "$(cat "$WORK/legacy.sh")
step_done"
  [ "$status" -eq 0 ]
  printf '%s\n' "${lines[@]}" | grep -Fx '    migration rehearsal SKIPPED: SMOKE_SKIP_LEGACY=1'
  printf '%s\n' "${lines[@]}" | grep -Fx '    legacy-named restore SKIPPED: SMOKE_SKIP_LEGACY=1'
  [[ "${lines[-1]}" == "smoke passed in "*" s; skipped: migration rehearsal, legacy-named restore" ]]
}

@test "SMOKE_SKIP_LEGACY=1 is refused on CI before anything starts, and CI never sets it" {
  export SMOKE_SKIP_LEGACY=1 CI=true
  smoke_case 'echo "started"'
  [ "$status" -eq 1 ]
  [[ "$stderr" == *"SMOKE_SKIP_LEGACY=1 is for local runs"* ]]
  [[ "$output" != *started* ]]
  ! grep -rn SMOKE_SKIP_LEGACY "$ROOT/.github"
}

@test "after the first ensure-plugins the smoke waits for each of the seven plugins at its shipped version, the terminal too" {
  sed -n '/^step "install plugins via kyoube ensure-plugins"$/,/^step /p' "$ROOT/scripts/smoke.sh" >"$WORK/install.sh"
  [ -s "$WORK/install.sh" ]
  for plugin in terminal apps files studio agent-rules license notify; do
    var="$(tr 'a-z-' 'A-Z_' <<<"$plugin")_SHIPPED"
    grep -Fx "wait_for_plugin kyoube.$plugin \"\$$var\"" "$WORK/install.sh" || { echo "no wait_for_plugin for kyoube.$plugin"; return 1; }
    grep -Eq "^${var}=\"\\\$\\(jq -r \\.version \"\\\$ROOT/plugins/kyoube-$plugin/package.json\"\\)\"$" "$ROOT/scripts/smoke.sh" || { echo "no $var read from the plugin's package.json"; return 1; }
  done
  # No single sample of the plugin list stands in for a wait.
  ! grep -n 'pluginKey == "kyoube.terminal")) | length == 1 and .\[0\].status == "ready"' "$WORK/install.sh"
}

@test "a smoke stopped by SIGTERM takes the failure path: logs, one teardown, and a last line that says so" {
  signal_case TERM shell 'step "a long section"
echo $$ >"$TMPDIR/ready"
while :; do sleep 0.1; done'
  [ "$status" -eq 143 ]
  [[ "$output$stderr" != *"smoke passed"* ]]
  printf '%s\n' "${stderr_lines[@]}" | grep -Fx -- '--- smoke interrupted by SIGTERM (exit 143) in "a long section"; last app logs ---'
  printf '%s\n' "${stderr_lines[@]}" | grep -Eqx ' +[0-9]+ s  a long section \(stopped here\)'
  [[ "${stderr_lines[-1]}" == 'smoke FAILED: interrupted by SIGTERM (exit 143) in "a long section" after '*' s; skipped before it: none' ]]
  [ "$(grep -c -- '^compose .* logs --tail 200 app$' "$WORK/docker.log")" -eq 1 ]
  [ "$(grep -c -- '^compose .* down -v --remove-orphans$' "$WORK/docker.log")" -eq 1 ]
  ! printf '%s\n' "${stderr_lines[@]}" | grep -F -- '--- smoke failed at '
}

@test "a smoke stopped by SIGINT to its process group, as a CI cancel or Ctrl-C does, fails the same way and KEEP=1 keeps its files" {
  export KEEP=1
  signal_case INT group 'step "a long section"
echo evidence >"$TMP/evidence"
echo $$ >"$TMPDIR/ready"
sleep 30'
  [ "$status" -eq 130 ]
  [[ "$output$stderr" != *"smoke passed"* ]]
  [[ "${stderr_lines[-1]}" == 'smoke FAILED: interrupted by SIGINT (exit 130) in "a long section" after '*' s; skipped before it: none' ]]
  kept="$(printf '%s\n' "${stderr_lines[@]}" | sed -n 's/^--- KEEP=1: the stack is still up and the smoke.s files are in //p')"
  [ "$(cat "$kept/evidence")" = evidence ]
  ! grep -- ' down -v' "$WORK/docker.log"
  ! printf '%s\n' "${stderr_lines[@]}" | grep -F -- '--- smoke failed at '
}

@test "a second SIGTERM while the logs are printed does not cut the teardown short; the first signal is reported" {
  signal_case TERM shell 'step "a long section"
echo $$ >"$TMPDIR/ready"
while :; do sleep 0.1; done' TERM logs
  [ "$status" -eq 143 ]
  torn_down
  interrupted TERM 143
}

@test "SIGTERM after a cancel's SIGINT, as GitHub sends it, lands in the teardown and does not cut it short" {
  signal_case INT group 'step "a long section"
echo $$ >"$TMPDIR/ready"
while :; do sleep 0.1; done' TERM down
  [ "$status" -eq 130 ]
  torn_down
  interrupted INT 130
}

@test "SIGINT after SIGTERM while the logs are printed does not cut the teardown short either" {
  signal_case TERM group 'step "a long section"
echo $$ >"$TMPDIR/ready"
while :; do sleep 0.1; done' INT logs
  [ "$status" -eq 143 ]
  torn_down
  interrupted TERM 143
}

@test "a smoke stopped by SIGHUP (its terminal or ssh session went away) fails the same way" {
  signal_case HUP shell 'step "a long section"
echo $$ >"$TMPDIR/ready"
while :; do sleep 0.1; done'
  [ "$status" -eq 129 ]
  torn_down
  interrupted HUP 129
}

@test "a smoke whose output reader went away (SIGPIPE) fails, tears down, and says so on stderr" {
  smoke_case 'true' # writes the harness
  {
    echo '#!/usr/bin/env bash'
    cat "$WORK/harness.sh"
    echo 'docker() { echo "$*" >>"$TMPDIR/docker.log"; echo "done: $*" >>"$TMPDIR/docker.log"; }'
    echo 'step "a long section"'
    echo 'for i in $(seq 1 200); do echo "line $i"; sleep 0.01; done'
  } >"$WORK/case.sh"
  rm -f "$WORK/docker.log"
  set +e
  env --default-signal bash "$WORK/case.sh" 2>"$WORK/err" | head -1 >/dev/null
  status=${PIPESTATUS[0]}
  set -e
  mapfile -t stderr_lines <"$WORK/err"
  [ "$status" -eq 141 ]
  torn_down
  touch "$WORK/out"
  interrupted PIPE 141
}

@test "a smoke whose stdout and stderr reader went away (2>&1 | tee, and tee died) still tears down" {
  smoke_case 'true' # writes the harness
  {
    echo '#!/usr/bin/env bash'
    cat "$WORK/harness.sh"
    echo 'docker() { echo "$*" >>"$TMPDIR/docker.log"; echo "done: $*" >>"$TMPDIR/docker.log"; }'
    echo 'step "a long section"'
    echo 'for i in $(seq 1 200); do echo "line $i"; sleep 0.01; done'
  } >"$WORK/case.sh"
  rm -f "$WORK/docker.log"
  set +e
  env --default-signal bash "$WORK/case.sh" 2>&1 | head -1 >/dev/null
  status=${PIPESTATUS[0]}
  set -e
  [ "$status" -eq 141 ]
  torn_down
}

@test "the weekly beta smoke checks its licence secret first, and opens an issue about the core only when the smoke failed" {
  wf="$ROOT/.github/workflows/upstream-beta.yml"
  check="$(awk '/^      - name: The smoke.s licence secret is set$/{on=1} on && /^        run: \|$/{getline; sub(/^ +/, ""); print; exit}' "$wf")"
  [ -n "$check" ]
  KYOUBE_SMOKE_LICENSE="" run bash -c "$check"
  [ "$status" -eq 1 ]
  [[ "$output" == *"KYOUBE_SMOKE_LICENSE repository secret is empty or missing"* ]]
  KYOUBE_SMOKE_LICENSE="KYB1.x.y" run bash -c "$check"
  [ "$status" -eq 0 ]
  # The check runs before the smoke, the smoke step has an id, and the issue step depends on its outcome.
  check_at="$(grep -n "^      - name: The smoke's licence secret is set$" "$wf" | cut -d: -f1)"
  smoke_at="$(grep -n '^      - name: Smoke against the core image.s beta channel$' "$wf" | cut -d: -f1)"
  [ "$check_at" -lt "$smoke_at" ]
  sed -n "${smoke_at},\$p" "$wf" | grep -Fxm1 '        id: smoke'
  sed -n '/^      - name: Open an issue on failure$/,/^        uses:/p' "$wf" | grep -Fx "        if: failure() && steps.smoke.outcome == 'failure'"
}
