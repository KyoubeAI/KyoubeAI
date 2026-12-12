#!/usr/bin/env bats
# update.sh against a scratch git repo (tags and branches made here) and a docker
# stub that logs every call. backup.sh and restore.sh are stubs too; scripts/lib/host.sh is the real one.

setup() {
  export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
  export MARKS="$BATS_TEST_TMPDIR/marks" STUB_LOG="$BATS_TEST_TMPDIR/docker-calls"
  STUB_BIN="$BATS_TEST_TMPDIR/bin"
  mkdir -p "$MARKS" "$STUB_BIN"
  # Answers the preflight questions, logs everything (and the image .env names at each build), and (when asked) fails
  # the first `compose up` or `compose build`, reports images as missing, or fails `pull`. An image that is there has the id
  # $STUB_IMAGE_ID and was created at $STUB_IMAGE_CREATED (empty: no time to compare). The app container ($STUB_APP_CID,
  # none by default) runs the image $STUB_CONTAINER_IMAGE. The database lists the agents' harnesses as $STUB_AGENTS and
  # the sign-in accounts that share a provider and account id as $STUB_AUTH_DUPLICATES, and cannot be read at all when
  # $STUB_DB_UNREADABLE is set; `kyoube harness missing` answers $STUB_MISSING. `kyoube agent-rules` fails when
  # $STUB_FAIL_AGENT_RULES is set.
  cat > "$STUB_BIN/docker" <<'EOF'
#!/bin/sh
echo "$*" >> "$STUB_LOG"
case "$*" in
  "info --format {{.Architecture}}") echo x86_64 ;;
  "info --format {{.MemTotal}}") echo 8000000000 ;;
  "version --format {{.Server.Version}}") echo 27.0.0 ;;
  "compose ps -aq app") [ -z "${STUB_APP_CID:-}" ] || echo "$STUB_APP_CID" ;;
  "compose ps -q app") [ -n "${STUB_APP_STOPPED:-}" ] || echo app123 ;;
  "compose start app") [ -z "${STUB_FAIL_START:-}" ] || exit 1 ;;
  "inspect -f {{.Image}} "*) echo "${STUB_CONTAINER_IMAGE:-sha256:stub}" ;;
  "compose exec -T db psql "*" from account "*)
    [ -z "${STUB_DB_UNREADABLE:-}" ] || exit 1
    [ -z "${STUB_AUTH_DUPLICATES:-}" ] || echo "$STUB_AUTH_DUPLICATES" ;;
  "compose exec -T db psql "*) [ -z "${STUB_DB_UNREADABLE:-}" ] || exit 1; [ -z "${STUB_AGENTS:-}" ] || echo "$STUB_AGENTS" ;;
  "compose exec -T -u node app kyoube harness missing "*) [ -z "${STUB_MISSING:-}" ] || echo "$STUB_MISSING" ;;
  "compose exec -T -u node app kyoube agent-rules "*) [ -z "${STUB_FAIL_AGENT_RULES:-}" ] || exit 1 ;;
  "compose up "*) if [ -n "${STUB_FAIL_UP:-}" ] && [ ! -e "$STUB_LOG.up" ]; then touch "$STUB_LOG.up"; exit 1; fi ;;
  "compose build "*)
    echo "$(sed -n 's/^KYOUBE_IMAGE=//p' .env):$(sed -n 's/^KYOUBE_VERSION=//p' .env)" >> "$STUB_LOG.builds"
    if [ -n "${STUB_FAIL_BUILD:-}" ] && [ ! -e "$STUB_LOG.build" ]; then touch "$STUB_LOG.build"; exit 1; fi ;;
  "image inspect -f {{.Id}} "*) [ -z "${STUB_NO_IMAGE:-}" ] || exit 1; echo "${STUB_IMAGE_ID:-sha256:stub}" ;;
  "image inspect -f {{.Created}} "*) [ -z "${STUB_NO_IMAGE:-}" ] || exit 1; echo "${STUB_IMAGE_CREATED:-}" ;;
  "image inspect "*) [ -z "${STUB_NO_IMAGE:-}" ] || exit 1 ;;
  "pull "*)
    [ -z "${STUB_FAIL_PULL:-}" ] || exit 1
    # STUB_PULL_FAILS=N: the first N pulls fail, the next one works.
    if [ -n "${STUB_PULL_FAILS:-}" ]; then
      echo x >> "$STUB_LOG.pulls"
      [ "$(wc -l < "$STUB_LOG.pulls")" -gt "$STUB_PULL_FAILS" ] || exit 1
    fi ;;
esac
exit 0
EOF
  chmod +x "$STUB_BIN/docker"
  # A pull that is retried waits between tries; the tests do not.
  printf '#!/bin/sh\necho "$*" >> "$STUB_LOG.sleeps"\n' > "$STUB_BIN/sleep"
  chmod +x "$STUB_BIN/sleep"

  # origin: v1.1.0, an untagged commit, v1.2.0 (main sits on it). backup.sh and restore.sh are stubs that log; the
  # backup has a SHA256SUMS like a real one, and the restore fails once when STUB_FAIL_RESTORE is set.
  SEED="$BATS_TEST_TMPDIR/seed"; INST="$BATS_TEST_TMPDIR/inst"
  mkdir -p "$SEED/scripts/lib"
  cp "$BATS_TEST_DIRNAME/../../update.sh" "$SEED/"
  cp "$BATS_TEST_DIRNAME/../lib/host.sh" "$SEED/scripts/lib/"
  cat > "$SEED/scripts/backup.sh" <<'EOF'
#!/bin/sh
echo run >> "$MARKS/backups"
echo "backup.sh ran" >> "$STUB_LOG"
# STUB_HANG_BACKUP: a backup that is still running when the test interrupts update.sh (/bin/sleep: the sleep stub is a
# no-op). It records its own pid and its child's, and logs when it is stopped.
if [ -n "${STUB_HANG_BACKUP:-}" ]; then
  trap 'echo "backup.sh stopped" >> "$STUB_LOG"; exit 143' TERM
  echo $$ > "$MARKS/backup-pid"
  /bin/sleep 20 &
  echo $! > "$MARKS/backup-child-pid"
  touch "$MARKS/backup-started"
  wait
fi
if [ -n "${STUB_FAIL_BACKUP:-}" ]; then echo "backup: the db is unreachable" >&2; exit 1; fi
mkdir -p "$MARKS/backup-dir"
echo dump > "$MARKS/backup-dir/kyoubeai.dump"
(cd "$MARKS/backup-dir" && sha256sum kyoubeai.dump > SHA256SUMS)
echo "backup written to $MARKS/backup-dir"
EOF
  cat > "$SEED/scripts/restore.sh" <<'EOF'
#!/bin/sh
if [ -n "${STUB_FAIL_RESTORE:-}" ] && [ ! -e "$MARKS/restore-failed" ]; then touch "$MARKS/restore-failed"; exit 1; fi
echo "$1" >> "$MARKS/restores"
EOF
  printf 'KYOUBE_CORE_VERSION=2026.916.1\nKYOUBE_VERSION=dev\n' > "$SEED/.env.example"
  git -C "$SEED" init -q
  git -C "$SEED" symbolic-ref HEAD refs/heads/main
  git -C "$SEED" add -A
  git -C "$SEED" commit -qm one && git -C "$SEED" tag v1.1.0
  git -C "$SEED" commit -q --allow-empty -m mid
  git -C "$SEED" commit -q --allow-empty -m two && git -C "$SEED" tag v1.2.0
  git clone -q "$SEED" "$INST"
  printf 'KYOUBE_VERSION=1.1.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
}

run_update() { run env PATH="$STUB_BIN:$PATH" "$INST/update.sh" "$@"; }

# nothing_happened: no backup, no state file, and docker was only asked the preflight questions.
nothing_happened() {
  [ ! -e "$MARKS/backups" ] || { echo "a backup was taken"; return 1; }
  [ ! -e "$INST/.kyoube/env.before-update" ] || { echo "the rollback point was replaced"; return 1; }
  if grep -E '^(pull|compose (up|build|stop|exec))' "$STUB_LOG"; then echo "docker was changed"; return 1; fi
}

backups_taken() { wc -l < "$MARKS/backups" | tr -d ' '; }

# call_line CALL: the line of STUB_LOG where docker was first run with exactly CALL (empty when it never was).
call_line() { grep -nFx -- "$1" "$STUB_LOG" | head -1 | cut -d: -f1 || true; }

# write_unfinished TO REF: the state an update leaves when it stopped before the end.
write_unfinished() {
  mkdir -p "$INST/.kyoube"
  printf 'mode=%s\nfrom=%s\nto=%s\nref=%s\nbackup=%s\ndone=0\n' "${MODE:-release}" "${FROM:-v1.1.0}" "$1" "$2" "$MARKS/backup-dir" > "$INST/.kyoube/update-state"
  cp "$INST/.env" "$INST/.kyoube/env.before-update"
  mkdir -p "$MARKS/backup-dir"
  echo dump > "$MARKS/backup-dir/kyoubeai.dump"
  (cd "$MARKS/backup-dir" && sha256sum kyoubeai.dump > SHA256SUMS)
}

@test "an untagged commit that is part of the release's history moves forward" {
  git -C "$INST" checkout -q "$(git -C "$INST" rev-parse v1.2.0~1)"
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI "*" -> v1.2.0"* ]]
  [ "$(backups_taken)" = 1 ]
  git -C "$INST" tag --points-at HEAD | grep -Fx v1.2.0
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=1" ]
}

@test "update.sh refuses a release that does not contain this checkout's commit, before any backup" {
  git -C "$INST" commit -q --allow-empty -m ahead-of-the-release
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"databases only migrate forward"* ]]
  [[ "$output" == *"./update.sh --edge"* ]]
  [[ "$output" == *"./update.sh --rollback"* ]]
  nothing_happened
  [ -z "$(git -C "$INST" tag --points-at HEAD)" ]
}

@test "update.sh --edge refuses a branch that has diverged from its upstream, before any backup" {
  git -C "$SEED" commit -q --allow-empty -m upstream-only
  git -C "$INST" commit -q --allow-empty -m local-only
  head_before="$(git -C "$INST" rev-parse HEAD)"
  run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"diverged"* ]]
  [[ "$output" == *"nothing was changed"* ]]
  nothing_happened
  [ "$(git -C "$INST" rev-parse HEAD)" = "$head_before" ]
}

@test "update.sh refuses a different update while one is unfinished, and keeps the rollback point" {
  write_unfinished v1.2.0 "$(git -C "$INST" rev-parse v1.1.0)"
  cp "$INST/.kyoube/update-state" "$BATS_TEST_TMPDIR/state-before"
  run_update --version 1.1.0 --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"an update to v1.2.0 did not finish: run ./update.sh to resume it, or ./update.sh --rollback to undo it"* ]]
  run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"an update to v1.2.0 did not finish"* ]]
  [ ! -e "$MARKS/backups" ]
  cmp "$INST/.kyoube/update-state" "$BATS_TEST_TMPDIR/state-before"
  ! grep -E '^(pull|compose (up|build|stop|exec))' "$STUB_LOG" || false
}

@test "an unfinished edge update is resumed with --edge, and plain update.sh points there" {
  MODE=edge FROM=main@abc write_unfinished main@def "$(git -C "$INST" rev-parse HEAD)"
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"an update to main@def did not finish: run ./update.sh --edge to resume it"* ]]
}

@test "update.sh resumes an unfinished release update without a new backup" {
  git -C "$INST" checkout -q v1.1.0
  write_unfinished v1.2.0 "$(git -C "$INST" rev-parse v1.1.0)"
  run_update --version v1.2.0 --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"resuming the unfinished update to v1.2.0"* ]]
  [ ! -e "$MARKS/backups" ]
  git -C "$INST" tag --points-at HEAD | grep -Fx v1.2.0
  grep -Fx "KYOUBE_VERSION=1.2.0" "$INST/.env"
  grep -F "compose up -d --no-build --wait" "$STUB_LOG"
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=1" ]
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$(git -C "$INST" rev-parse v1.1.0)" ]
}

@test "a release update that failed to restart is resumed by the next run, not reported as done" {
  git -C "$INST" checkout -q v1.1.0
  STUB_FAIL_UP=1 run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"./update.sh --rollback"* ]]
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=0" ]
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"resuming the unfinished update to v1.2.0"* ]]
  [[ "$output" != *"already on"* ]]
  [ "$(backups_taken)" = 1 ]
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=1" ]
}

@test "an edge update whose build failed is resumed by the next run and builds again" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_FAIL_BUILD=1 run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"the build failed"* ]]
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"resuming the unfinished update"* ]]
  [[ "$output" != *"already up to date"* ]]
  [ "$(backups_taken)" = 1 ]
  [ "$(grep -c '^compose build' "$STUB_LOG")" = 2 ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$SEED" rev-parse HEAD)" ]
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=1" ]
}

@test "update.sh --edge fast-forwards to the upstream, backs up once and rebuilds" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI main@"*" -> origin/main (1 new commits)"* ]]
  [[ "$output" != *"switching this install"* ]]
  [ "$(backups_taken)" = 1 ]
  grep -Fx "compose build app" "$STUB_LOG"
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$SEED" rev-parse HEAD)" ]
}

@test "update.sh --edge on a source build that is up to date does nothing" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"already up to date"* ]]
  nothing_happened
}

@test "update.sh --edge on a published-image install switches .env to the source image before building" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"switching this install from the published image to a source build"* ]]
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = kyoubeai ]
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = dev ]
  # the rollback point keeps the published image
  grep -Fx "KYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai" "$INST/.kyoube/env.before-update"
  grep -Fx "KYOUBE_VERSION=1.2.0" "$INST/.kyoube/env.before-update"
}

@test "update.sh --edge on a published-image install with no new commits still rebuilds from source" {
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" != *"already up to date"* ]]
  [[ "$output" == *"switching this install from the published image to a source build"* ]]
  grep -Fx "compose build app" "$STUB_LOG"
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = kyoubeai ]
}

@test "rolling back an edge update that switched a published-image install builds nothing and restores the published image" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [ "$(cat "$STUB_LOG.builds")" = "kyoubeai:dev" ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to v1.2.0"* ]]
  # still the one build of the update; the rollback built nothing
  [ "$(cat "$STUB_LOG.builds")" = "kyoubeai:dev" ]
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = ghcr.io/kyoubeai/kyoubeai ]
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = 1.2.0 ]
  [ ! -e "$INST/.kyoube/update-state" ]
}

@test "rolling back an edge update on a source build rebuilds the previous code" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(cat "$STUB_LOG.builds")" = "$(printf 'kyoubeai:dev\nkyoubeai:dev')" ]
}

@test "a rollback downloads the published image it returns to before stopping anything" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  STUB_NO_IMAGE=1 run_update --rollback --yes
  [ "$status" -eq 0 ]
  pull_line="$(grep -n '^pull ghcr.io/kyoubeai/kyoubeai:1.2.0$' "$STUB_LOG" | cut -d: -f1)"
  stop_line="$(grep -n '^compose stop app$' "$STUB_LOG" | tail -1 | cut -d: -f1)"
  [ -n "$pull_line" ] && [ "$pull_line" -lt "$stop_line" ]
}

@test "a rollback whose image cannot be downloaded stops before changing anything and keeps the rollback point" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  head_before="$(git -C "$INST" rev-parse HEAD)"
  : > "$STUB_LOG"
  STUB_NO_IMAGE=1 STUB_FAIL_PULL=1 run_update --rollback --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"could not download ghcr.io/kyoubeai/kyoubeai:1.2.0"* ]]
  [[ "$output" == *"nothing was changed"* ]]
  ! grep -E '^compose (up|build|stop)' "$STUB_LOG" || false
  [ "$(git -C "$INST" rev-parse HEAD)" = "$head_before" ]
  [ -e "$INST/.kyoube/update-state" ]
}

# An install from 1.0 gets update.sh by checking out the new release, so the checkout is ahead of the stack: what .env
# selects (KYOUBE_VERSION) is what the stack runs. setup() leaves the checkout on v1.2.0 with KYOUBE_VERSION=1.1.0.

# came_from REF: move the checkout to REF, then back to v1.2.0, so HEAD@{1} is REF (a fresh clone has no earlier position).
came_from() {
  git -C "$INST" checkout -q "$1"
  git -C "$INST" checkout -q v1.2.0
}

@test "the first update from 1.0: a checkout already on the release updates a stack that runs an older one, with no checkout" {
  head_before="$(git -C "$INST" rev-parse HEAD)"
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI v1.1.0 -> v1.2.0"* ]]
  [[ "$output" != *"already on"* ]]
  [ "$(backups_taken)" = 1 ]
  state="$INST/.kyoube/update-state"
  [ "$(grep '^from=' "$state")" = "from=v1.1.0" ]
  [ "$(grep '^to=' "$state")" = "to=v1.2.0" ]
  [ "$(grep '^ref=' "$state")" = "ref=$(git -C "$INST" rev-parse v1.1.0)" ]
  [ "$(grep '^done=' "$state")" = "done=1" ]
  grep -Fx "KYOUBE_VERSION=1.2.0" "$INST/.env"
  grep -Fx "KYOUBE_VERSION=1.1.0" "$INST/.kyoube/env.before-update"
  grep -F "compose up -d --no-build --wait" "$STUB_LOG"
  [ "$(git -C "$INST" rev-parse HEAD)" = "$head_before" ]
  ! git -C "$INST" reflog | grep -q 'checkout:' || false
}

@test "rolling back the first update from 1.0 returns to the old release's commit and .env" {
  run_update --yes
  [ "$status" -eq 0 ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.1.0)" ]
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = 1.1.0 ]
  [ "$(cat "$MARKS/restores")" = "$MARKS/backup-dir" ]
  [ ! -e "$INST/.kyoube/update-state" ]
}

# legacy: the image repository releases were published to before the move to the KyoubeAI organization.
legacy() { (. "$BATS_TEST_DIRNAME/../lib/host.sh" && printf '%s\n' "$KYOUBE_IMAGE_LEGACY"); }

@test "an install on the repository releases used to be published to switches to the current one as it updates" {
  old="$(legacy)"
  printf 'KYOUBE_VERSION=1.1.0\nKYOUBE_IMAGE=%s\nCOMPOSE_PROJECT_NAME=inst\n' "$old" > "$INST/.env"
  STUB_NO_IMAGE=1 run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"the published image moved from $old to ghcr.io/kyoubeai/kyoubeai"* ]]
  [[ "$output" != *"built its own image"* ]]
  grep -Fx "pull ghcr.io/kyoubeai/kyoubeai:1.2.0" "$STUB_LOG"
  ! grep -F "pull $old:" "$STUB_LOG" || false
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = ghcr.io/kyoubeai/kyoubeai ]
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = 1.2.0 ]
  grep -Fx "KYOUBE_IMAGE=$old" "$INST/.kyoube/env.before-update"
}

@test "rolling back the switch from the old repository returns to it, where the old release's image still is" {
  old="$(legacy)"
  printf 'KYOUBE_VERSION=1.1.0\nKYOUBE_IMAGE=%s\nCOMPOSE_PROJECT_NAME=inst\n' "$old" > "$INST/.env"
  run_update --yes
  [ "$status" -eq 0 ]
  STUB_NO_IMAGE=1 run_update --rollback --yes
  [ "$status" -eq 0 ]
  grep -Fx "pull $old:1.1.0" "$STUB_LOG"
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = "$old" ]
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = 1.1.0 ]
  [ ! -e "$INST/.kyoube/update-state" ]
}

@test "the first update from 1.0 is refused when the old release has no tag here, even if the checkout has an earlier position" {
  # the code the stack runs is found by the release's tag; a guess from the reflog is not good enough
  came_from "$(git -C "$INST" rev-parse v1.2.0~1)"
  printf 'KYOUBE_VERSION=1.0.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"git has no tag v1.0.0 here"* ]]
  [[ "$output" == *"git fetch --tags"* ]]
  nothing_happened
  [ ! -e "$INST/.kyoube/update-state" ]
}

@test "the first update from 1.0 is refused before the backup when the old release's tag cannot be found" {
  printf 'KYOUBE_VERSION=1.0.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  cp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"git has no tag v1.0.0 here"* ]]
  [[ "$output" == *"nothing was changed"* ]]
  [[ "$output" == *"set KYOUBE_VERSION in .env to the release the stack really runs"* ]]
  nothing_happened
  [ ! -e "$INST/.kyoube/update-state" ]
  cmp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
}

@test "a checkout on an older release than the one the stack runs is refused as a downgrade, before the backup" {
  printf 'KYOUBE_VERSION=1.3.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  cp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"v1.2.0 is older than v1.3.0"* ]]
  [[ "$output" == *"databases only migrate forward"* ]]
  [[ "$output" == *"git checkout v1.3.0"* ]]
  [[ "$output" != *"--rollback"* ]]
  nothing_happened
  [ ! -e "$INST/.kyoube/update-state" ]
  cmp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
}

@test "a stack that already runs the release the checkout is on is left alone" {
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"already on v1.2.0"* ]]
  nothing_happened
}

@test "a checkout on the release whose stack runs a source build switches it to the published release" {
  came_from v1.1.0
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI source build -> v1.2.0"* ]]
  [[ "$output" == *"this install built its own image"* ]]
  [ "$(backups_taken)" = 1 ]
  state="$INST/.kyoube/update-state"
  [ "$(grep '^from=' "$state")" = "from=source build" ]
  [ "$(grep '^ref=' "$state")" = "ref=$(git -C "$INST" rev-parse v1.1.0)" ]
  [ "$(grep '^done=' "$state")" = "done=1" ]
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = ghcr.io/kyoubeai/kyoubeai ]
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = 1.2.0 ]
  grep -Fx "KYOUBE_VERSION=dev" "$INST/.kyoube/env.before-update"
  [ ! -e "$STUB_LOG.builds" ]
}

@test "a stack whose .env has no KYOUBE_VERSION is a source build too" {
  came_from v1.1.0
  printf 'COMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --yes
  [ "$status" -eq 0 ]
  [ "$(grep '^from=' "$INST/.kyoube/update-state")" = "from=source build" ]
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = 1.2.0 ]
}

@test "rolling back the switch from a source build restores the source image's .env and builds nothing" {
  came_from v1.1.0
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --yes
  [ "$status" -eq 0 ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to source build"* ]]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.1.0)" ]
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = kyoubeai ]
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = dev ]
  [ ! -e "$STUB_LOG.builds" ]
  ! grep '^pull' "$STUB_LOG" || false
  [ ! -e "$INST/.kyoube/update-state" ]
}

@test "the switch from a source build is refused before the backup when the checkout has no earlier position" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  cp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"source build"* ]]
  [[ "$output" == *"rollback point"* ]]
  [[ "$output" == *"git checkout <commit>"* ]]
  nothing_happened
  [ ! -e "$INST/.kyoube/update-state" ]
  cmp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
}

# local_commit WHEN: a commit on the branch (not on origin), committed at WHEN (ISO 8601).
local_commit() {
  GIT_COMMITTER_DATE="$1" git -C "$INST" commit -q --allow-empty -m local
}

@test "update.sh --edge rebuilds a source image that is older than the checkout, with no new commits" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_IMAGE_CREATED=2000-01-01T00:00:00.000000000Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"the image is older than this checkout; rebuilding"* ]]
  [[ "$output" != *"already up to date"* ]]
  [[ "$output" != *"switching this install"* ]]
  [ "$(backups_taken)" = 1 ]
  grep -Fx "compose build app" "$STUB_LOG"
  state="$INST/.kyoube/update-state"
  [ "$(grep '^mode=' "$state")" = "mode=edge" ]
  [ "$(grep '^done=' "$state")" = "done=1" ]
  # a fresh clone has no earlier position: the rollback point is the current commit, and the user is told
  [ "$(grep '^ref=' "$state")" = "ref=$(git -C "$INST" rev-parse HEAD)" ]
  [[ "$output" == *"returns the data but not older code"* ]]
}

@test "an edge update of a stale image records the checkout's earlier position; rolling back keeps the branch's commits, checks that position out detached and rebuilds it" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  previous="$(git -C "$INST" rev-parse HEAD)"
  local_commit 2030-01-01T12:00:00+00:00
  tip="$(git -C "$INST" rev-parse HEAD)"
  STUB_IMAGE_CREATED=2030-01-01T13:30:00+02:00 run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"the image is older than this checkout; rebuilding"* ]]
  [[ "$output" != *"not older code"* ]]
  [[ "$output" == *"Update KyoubeAI main@$(git -C "$INST" rev-parse --short "$previous") -> main@$(git -C "$INST" rev-parse --short HEAD):"* ]]
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$previous" ]
  [ "$(grep '^head=' "$INST/.kyoube/update-state")" = "head=$tip" ]
  [ "$(grep '^from=' "$INST/.kyoube/update-state")" = "from=main@$(git -C "$INST" rev-parse --short "$previous")" ]
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=1" ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to main@$(git -C "$INST" rev-parse --short "$previous")"* ]]
  [[ "$output" == *"To follow it again: git checkout main"* ]]
  # the branch is where it was before the update, with its commit; the code the image was built from is checked out beside it
  [ "$(git -C "$INST" rev-parse main)" = "$tip" ]
  ! git -C "$INST" symbolic-ref -q HEAD || false
  [ "$(git -C "$INST" rev-parse HEAD)" = "$previous" ]
  [ "$(cat "$STUB_LOG.builds")" = "$(printf 'kyoubeai:dev\nkyoubeai:dev')" ]
  [ "$(sed -n 's/^commit=//p' "$INST/.kyoube/built-commit")" = "$previous" ]
  # --edge follows a branch, and says how to get back to one
  run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"git checkout main first"* ]]
}

@test "update.sh --edge leaves a source image that is newer than the checkout alone" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_IMAGE_CREATED=2999-01-01T00:00:00.5Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"already up to date"* ]]
  nothing_happened
}

@test "update.sh --edge compares the image's time with the commit's across time zones" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  local_commit 2030-01-01T12:00:00+00:00
  # 14:30 at +02:00 is 12:30 UTC, half an hour after the commit; 13:30 at +02:00 is 11:30 UTC, half an hour before it
  STUB_IMAGE_CREATED=2030-01-01T14:30:00+02:00 run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"already up to date"* ]]
  nothing_happened
  STUB_IMAGE_CREATED=2030-01-01T13:30:00+02:00 run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"the image is older than this checkout; rebuilding"* ]]
}

@test "update.sh --edge rebuilds when the source image is not on this machine" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_NO_IMAGE=1 run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"the image kyoubeai:dev is not on this machine; rebuilding"* ]]
  [ "$(backups_taken)" = 1 ]
  grep -Fx "compose build app" "$STUB_LOG"
}

# A rollback point is only as good as the code it names: the update must never put older or unrelated code on data that
# newer code migrated, so the point has to be part of the new code's history.

# release_1_3_0: origin gets a v1.3.0 after v1.2.0.
release_1_3_0() {
  git -C "$SEED" commit -q --allow-empty -m three && git -C "$SEED" tag v1.3.0
}

@test "a stack built from source code newer than the release is not moved onto the release, and the suggested fix works" {
  git -C "$SEED" commit -q --allow-empty -m after-1.2.0-with-new-migrations
  git -C "$INST" pull -q
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.2.0
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"nothing shows which code it was built from"* ]]
  [[ "$output" == *"./update.sh --edge"* ]]
  nothing_happened
  [ ! -e "$INST/.kyoube/update-state" ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.2.0)" ]
  # the fix it names: back on the branch, --edge rebuilds the source image (older than the checkout by its clock)
  git -C "$INST" checkout -q main
  STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [ "$(backups_taken)" = 1 ]
  grep -Fx "compose build app" "$STUB_LOG"
}

@test "a stack on a release that v1.2.0 does not contain is not moved onto v1.2.0, and the fix the message names works" {
  git -C "$SEED" checkout -q -b side v1.1.0
  git -C "$SEED" commit -q --allow-empty -m hotfix-a && git -C "$SEED" tag v1.1.1
  git -C "$SEED" commit -q --allow-empty -m hotfix-b && git -C "$SEED" tag v1.1.2
  git -C "$SEED" checkout -q main
  printf 'KYOUBE_VERSION=1.1.1\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"(v1.1.1,"*") is not part of v1.2.0's history"* ]]
  [[ "$output" == *"git checkout v1.1.1"* ]]
  [[ "$output" == *"./update.sh --version <x.y.z>"* ]]
  nothing_happened
  [ ! -e "$INST/.kyoube/update-state" ]
  # the fix it names: the release the stack runs, then a release that contains it
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.1.1
  run_update --version 1.1.2 --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI v1.1.1 -> v1.1.2"* ]]
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$(git -C "$INST" rev-parse v1.1.1)" ]
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=1" ]
}

# hotfix_upstream: origin has a maintenance branch cut from v1.1.0 (it lacks what v1.2.0 migrated), committed later than anything else.
hotfix_upstream() {
  git -C "$SEED" checkout -q -b hotfix v1.1.0
  GIT_COMMITTER_DATE=2031-01-01T00:00:00Z git -C "$SEED" commit -q --allow-empty -m hotfix-on-1.1
  git -C "$SEED" checkout -q main
  git -C "$INST" fetch -q
}

@test "update.sh --edge with no record of the build cannot tell an older branch from the one the image was built from: it rebuilds and says rollback returns no older code" {
  hotfix_upstream
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  git -C "$INST" checkout -q hotfix
  STUB_IMAGE_CREATED=2030-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"the image is older than this checkout; rebuilding"* ]]
  [[ "$output" == *"returns the data but not older code"* ]]
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$(git -C "$INST" rev-parse HEAD)" ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse origin/hotfix)" ]
}

@test "update.sh --edge on an older branch than the image was built from is refused (from the record of the build)" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  hotfix_upstream
  git -C "$INST" checkout -q hotfix
  head_before="$(git -C "$INST" rev-parse HEAD)"
  STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"the code this stack runs (source build, $(git -C "$INST" rev-parse --short main)) is not part of this checkout's history"* ]]
  [[ "$output" == *"git branch --contains $(git -C "$INST" rev-parse --short main)"* ]]
  [ "$(backups_taken)" = 1 ]
  [ "$(grep -c '^compose build' "$STUB_LOG")" = 1 ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$head_before" ]
}

@test "update.sh --edge after a visit to another branch never moves the branch onto that branch's commit, not even by a rollback" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  git -C "$INST" checkout -q -b experiment v1.1.0
  git -C "$INST" commit -q --allow-empty -m experiment
  git -C "$INST" checkout -q main
  main_before="$(git -C "$INST" rev-parse main)"
  # the reflog's last position (the experiment branch) is not an earlier commit of main, so it is not used as one
  STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$main_before" ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(git -C "$INST" rev-parse main)" = "$main_before" ]
}

@test "update.sh --edge that rebuilt from cache does not back up and rebuild again on every run" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  # an image whose clock stays old, as after a build that came entirely from cache
  STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [ "$(sed -n 's/^commit=//p' "$INST/.kyoube/built-commit")" = "$(git -C "$INST" rev-parse HEAD)" ]
  [ "$(sed -n 's/^image=//p' "$INST/.kyoube/built-commit")" = sha256:stub ]
  for i in 1 2; do
    STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
    [ "$status" -eq 0 ]
    [[ "$output" == *"already up to date"* ]]
  done
  [ "$(backups_taken)" = 1 ]
  [ "$(grep -c '^compose build' "$STUB_LOG")" = 1 ]
}

@test "update.sh --edge ignores the record of a build when the image has been replaced since" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  STUB_IMAGE_ID=sha256:built-by-hand STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"the image is older than this checkout; rebuilding"* ]]
  [ "$(backups_taken)" = 2 ]
  # a replaced image that is newer than the checkout is left alone
  STUB_IMAGE_ID=sha256:built-by-hand-2 STUB_IMAGE_CREATED=2999-01-01T00:00:00Z run_update --edge --yes
  [[ "$output" == *"already up to date"* ]]
}

@test "update.sh --edge rebuilds an image the record says was built from an earlier commit, and a rollback re-records the build" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  built_from="$(git -C "$INST" rev-parse HEAD)"
  local_commit 2030-01-01T12:00:00+00:00
  # newer than the commit by its clock, but the record says it was built from the commit before
  STUB_IMAGE_CREATED=2999-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"the image was built from $(git -C "$INST" rev-parse --short "$built_from"), not from this checkout; rebuilding"* ]]
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$built_from" ]
  [ "$(sed -n 's/^commit=//p' "$INST/.kyoube/built-commit")" = "$(git -C "$INST" rev-parse HEAD)" ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$built_from" ]
  [ "$(sed -n 's/^commit=//p' "$INST/.kyoube/built-commit")" = "$built_from" ]
}

# The stack runs what .env says, whatever this checkout is on.

@test "the first update from 1.0 records the release the stack runs when the checkout is on a newer release than the stack" {
  release_1_3_0
  # stack 1.1.0 (from setup), checkout hand-moved to v1.2.0 (HEAD, from setup), the newest release is v1.3.0
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI v1.1.0 -> v1.3.0"* ]]
  [ "$(grep '^from=' "$INST/.kyoube/update-state")" = "from=v1.1.0" ]
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$(git -C "$INST" rev-parse v1.1.0)" ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.3.0)" ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.1.0)" ]
}

@test "a stack that runs a newer release than an explicit --version is refused even when the checkout is on an older one" {
  release_1_3_0
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.1.0
  printf 'KYOUBE_VERSION=1.3.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  cp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  run_update --version 1.2.0 --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"v1.2.0 is older than v1.3.0, the release this stack runs"* ]]
  [[ "$output" == *"git checkout v1.3.0"* ]]
  nothing_happened
  [ ! -e "$INST/.kyoube/update-state" ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.1.0)" ]
  cmp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
}

@test "a KYOUBE_VERSION that is neither a release nor dev is not reported as already on the release" {
  for value in 1.2.0-rc1 latest; do
    printf 'KYOUBE_VERSION=%s\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' "$value" > "$INST/.env"
    run_update --yes
    [ "$status" -ne 0 ]
    [[ "$output" == *"KYOUBE_VERSION=$value and KYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai in .env are neither a release (x.y.z) nor the source build"* ]]
    [[ "$output" == *"Set KYOUBE_VERSION in .env to the release the stack runs"* ]]
    [[ "$output" != *"./install.sh"* ]]
    [[ "$output" != *"already on"* ]]
    nothing_happened
  done
}

# One invariant: the code the stack runs (its release's tag, or the commit a source build was recorded as built from)
# has to be part of the history of the code the update moves to, on every path.

# recorded_source_build: the stack is a source build of main past v1.2.0 that update.sh recorded (published 1.1.0 -> --edge).
recorded_source_build() {
  git -C "$SEED" commit -q --allow-empty -m after-1.2.0-with-new-migrations
  git -C "$INST" pull -q
  printf 'KYOUBE_VERSION=1.1.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  built="$(git -C "$INST" rev-parse HEAD)"
  [ "$(sed -n 's/^commit=//p' "$INST/.kyoube/built-commit")" = "$built" ]
  cp "$INST/.kyoube/update-state" "$BATS_TEST_TMPDIR/state-before"
  cp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
}

# stayed_put: the refused run took no second backup, built nothing more, pulled nothing, and kept the state and .env.
stayed_put() {
  [ "$(backups_taken)" = 1 ]
  [ "$(grep -c '^compose build' "$STUB_LOG")" = 1 ]
  ! grep '^pull' "$STUB_LOG" || false
  cmp "$INST/.kyoube/update-state" "$BATS_TEST_TMPDIR/state-before"
  cmp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
}

@test "a recorded source build newer than the release is not replaced by the release when the checkout was moved back to an older one" {
  recorded_source_build
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.1.0
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"the code this stack runs (source build, $(git -C "$INST" rev-parse --short "$built")) is not part of v1.2.0's history"* ]]
  [[ "$output" == *"./update.sh --edge"* ]]
  stayed_put
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.1.0)" ]
  # the fix it names: the branch the stack was built from, then --edge (nothing to do: the image was built from it)
  git -C "$INST" checkout -q main
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"already up to date"* ]]
  stayed_put
}

@test "a recorded source build newer than the release is not replaced by the release after a hop to an older release and back" {
  recorded_source_build
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.1.0
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.2.0
  run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"is not part of v1.2.0's history"* ]]
  stayed_put
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.2.0)" ]
}

@test "update.sh --edge does not rebuild an older upstream branch over an image that was built from a newer one" {
  hotfix_upstream
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  cp "$INST/.kyoube/update-state" "$BATS_TEST_TMPDIR/state-before"
  cp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  git -C "$INST" checkout -q hotfix
  # upstream's hotfix branch gets a commit: the update would fast-forward it and rebuild older code
  git -C "$SEED" checkout -q hotfix
  git -C "$SEED" commit -q --allow-empty -m hotfix-2
  git -C "$SEED" checkout -q main
  head_before="$(git -C "$INST" rev-parse HEAD)"
  STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"is not part of origin/hotfix's history"* ]]
  [[ "$output" == *"git branch --contains"* ]]
  stayed_put
  [ "$(git -C "$INST" rev-parse HEAD)" = "$head_before" ]
}

@test "update.sh --edge does not rebuild a branch that lacks the published release the stack runs, and the fix it names works" {
  hotfix_upstream
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  git -C "$INST" checkout -q hotfix
  run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"the code this stack runs (v1.2.0,"*") is not part of this checkout's history"* ]]
  [[ "$output" == *"git branch -a --contains v1.2.0"* ]]
  nothing_happened
  [ ! -e "$INST/.kyoube/update-state" ]
  # the fix it names: a branch that contains the release, then --edge
  git -C "$INST" checkout -q main
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [ "$(backups_taken)" = 1 ]
  grep -Fx "compose build app" "$STUB_LOG"
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = dev ]
}

@test "a KYOUBE_VERSION that is neither a release nor dev is refused even when the checkout is not on the release" {
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.1.0
  for value in 1.3.0-rc1 latest; do
    printf 'KYOUBE_VERSION=%s\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' "$value" > "$INST/.env"
    run_update --yes
    [ "$status" -ne 0 ]
    [[ "$output" == *"KYOUBE_VERSION=$value and KYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai in .env are neither a release (x.y.z) nor the source build"* ]]
    [[ "$output" != *"Update KyoubeAI"* ]]
    nothing_happened
    [ ! -e "$INST/.kyoube/update-state" ]
    [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.1.0)" ]
  done
  # and --edge refuses it too
  git -C "$INST" checkout -q main
  run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"neither a release (x.y.z) nor the source build"* ]]
}

@test "a stack that already runs the release, with the checkout somewhere else, takes no backup and only moves the checkout" {
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.1.0
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"already on v1.2.0"* ]]
  [[ "$output" != *"Update KyoubeAI"* ]]
  nothing_happened
  [ ! -e "$INST/.kyoube/update-state" ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.2.0)" ]
}

# A rollback never moves a branch earlier than where it stood before the update.

@test "rolling back an edge update from a published image keeps the branch's own commits and checks the release out detached" {
  git -C "$SEED" commit -q --allow-empty -m upstream-after-1.2.0
  git -C "$INST" pull -q
  git -C "$INST" commit -q --allow-empty -m my-local-unpushed
  tip="$(git -C "$INST" rev-parse HEAD)"
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI v1.2.0 -> "* ]]
  [ "$(grep '^from=' "$INST/.kyoube/update-state")" = "from=v1.2.0" ]
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$(git -C "$INST" rev-parse v1.2.0)" ]
  [ "$(grep '^head=' "$INST/.kyoube/update-state")" = "head=$tip" ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to v1.2.0"* ]]
  [[ "$output" == *"this checkout is at v1.2.0, not on a branch; main keeps its own commits. To follow it again: git checkout main"* ]]
  [ "$(git -C "$INST" rev-parse main)" = "$tip" ]
  git -C "$INST" merge-base --is-ancestor "$tip" main
  ! git -C "$INST" symbolic-ref -q HEAD || false
  [ "$(git -C "$INST" describe --tags --exact-match HEAD)" = v1.2.0 ]
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = ghcr.io/kyoubeai/kyoubeai ]
  [ "$(sed -n 's/^KYOUBE_VERSION=//p' "$INST/.env")" = 1.2.0 ]
  # the one build is the update's; the rollback built nothing
  [ "$(cat "$STUB_LOG.builds")" = "kyoubeai:dev" ]
  [ ! -e "$INST/.kyoube/update-state" ]
}

@test "update.sh --edge fast-forwards from where the branch stood, not from the release the rollback returns to" {
  git -C "$SEED" commit -q --allow-empty -m up-1
  git -C "$INST" pull -q
  git -C "$SEED" commit -q --allow-empty -m up-2
  up1="$(git -C "$INST" rev-parse HEAD)"
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  # the build is of the upstream tip: the fast-forward happened although the rollback point (the release) is not HEAD
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$SEED" rev-parse HEAD)" ]
  [ "$(sed -n 's/^commit=//p' "$INST/.kyoube/built-commit")" = "$(git -C "$SEED" rev-parse HEAD)" ]
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$(git -C "$INST" rev-parse v1.2.0)" ]
  [ "$(grep '^head=' "$INST/.kyoube/update-state")" = "head=$up1" ]
  # the rollback undoes the fast-forward only: the branch goes back to where it stood, not to the release
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(git -C "$INST" rev-parse main)" = "$up1" ]
  [ "$(git -C "$INST" describe --tags --exact-match HEAD)" = v1.2.0 ]
}

# A rollback in progress: until it finishes, nothing but --rollback may run, or a plain run would back up and boot the
# half-restored data and replace the rollback point.

@test "a rollback that stopped in restore.sh blocks every other run until ./update.sh --rollback finishes it" {
  run_update --yes
  [ "$status" -eq 0 ]
  STUB_FAIL_RESTORE=1 run_update --rollback --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"the restore failed"* ]]
  [ "$(grep '^rollback=' "$INST/.kyoube/update-state")" = "rollback=1" ]
  : > "$STUB_LOG"
  for args in "--yes" "--edge --yes" "--version 1.2.0 --yes"; do
    # shellcheck disable=SC2086
    run_update $args
    [ "$status" -ne 0 ]
    [[ "$output" == *"a rollback did not finish: run ./update.sh --rollback"* ]]
  done
  [ "$(backups_taken)" = 1 ]
  ! grep -E '^(pull|compose (up|build|stop|exec))' "$STUB_LOG" || false
  STUB_FAIL_RESTORE=1 run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to v1.1.0"* ]]
  [ "$(cat "$MARKS/restores")" = "$MARKS/backup-dir" ]
  [ ! -e "$INST/.kyoube/update-state" ]
  grep -Fx "KYOUBE_VERSION=1.1.0" "$INST/.env"
  # the .env the rollback replaced is kept, and the user is told where
  grep -Fx "KYOUBE_VERSION=1.2.0" "$INST/.kyoube/env.before-rollback"
  [[ "$output" == *"the .env this rollback replaced is kept as .kyoube/env.before-rollback"* ]]
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI v1.1.0 -> v1.2.0"* ]]
  [ "$(backups_taken)" = 2 ]
}

@test "a rollback whose backup does not match its SHA256SUMS is refused before anything stops" {
  run_update --yes
  [ "$status" -eq 0 ]
  echo damaged >> "$MARKS/backup-dir/kyoubeai.dump"
  cp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  head_before="$(git -C "$INST" rev-parse HEAD)"
  : > "$STUB_LOG"
  run_update --rollback --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"does not match its SHA256SUMS"* ]]
  [[ "$output" == *"nothing was changed"* ]]
  ! grep -E '^(pull|compose (up|build|stop|exec))' "$STUB_LOG" || false
  [ ! -e "$MARKS/restores" ]
  cmp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  [ "$(git -C "$INST" rev-parse HEAD)" = "$head_before" ]
  ! grep -q '^rollback=' "$INST/.kyoube/update-state" || false
}

@test "--rollback without a terminal needs --yes, and is refused before anything stops" {
  run_update --yes
  [ "$status" -eq 0 ]
  : > "$STUB_LOG"
  run_update --rollback </dev/null
  [ "$status" -ne 0 ]
  [[ "$output" == *"./update.sh --rollback --yes"* ]]
  ! grep -E '^(pull|compose (up|build|stop|exec))' "$STUB_LOG" || false
  [ -e "$INST/.kyoube/update-state" ]
  grep -Fx "KYOUBE_VERSION=1.2.0" "$INST/.env"
}

@test "a commit made on the branch after an --edge update survives --rollback, and the message says where everything is" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  before="$(git -C "$INST" rev-parse HEAD)"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [ "$(grep '^after=' "$INST/.kyoube/update-state")" = "after=$(git -C "$SEED" rev-parse HEAD)" ]
  git -C "$INST" commit -q --allow-empty -m mine-after-the-update
  mine="$(git -C "$INST" rev-parse HEAD)"
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(git -C "$INST" rev-parse main)" = "$mine" ]
  ! git -C "$INST" symbolic-ref -q HEAD || false
  [ "$(git -C "$INST" rev-parse HEAD)" = "$before" ]
  [[ "$output" == *"main has commits made after the update; left it at $(git -C "$INST" rev-parse --short "$mine"); this checkout is at $(git -C "$INST" rev-parse --short "$before"), not on a branch"* ]]
  [[ "$output" != *"keeps its own commits"* ]]
}

@test "a rollback that failed after its detached checkout is finished by running it again, which keeps the branch" {
  git -C "$SEED" commit -q --allow-empty -m up-1
  git -C "$INST" pull -q
  git -C "$SEED" commit -q --allow-empty -m up-2
  up1="$(git -C "$INST" rev-parse HEAD)"
  printf 'KYOUBE_VERSION=1.2.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  STUB_FAIL_RESTORE=1 run_update --rollback --yes
  [ "$status" -ne 0 ]
  ! git -C "$INST" symbolic-ref -q HEAD || false
  [ "$(git -C "$INST" rev-parse main)" = "$up1" ]
  STUB_FAIL_RESTORE=1 run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(git -C "$INST" rev-parse main)" = "$up1" ]
  [ "$(git -C "$INST" describe --tags --exact-match HEAD)" = v1.2.0 ]
  [[ "$output" == *"this checkout is at v1.2.0, not on a branch; main keeps its own commits. To follow it again: git checkout main"* ]]
  [ ! -e "$INST/.kyoube/update-state" ]
}

@test "after a rollback leaves the checkout detached, --edge names the branch the update followed" {
  git -C "$SEED" commit -q --allow-empty -m newer
  git -C "$INST" checkout -q -b work --track origin/main
  printf 'KYOUBE_VERSION=1.1.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.1.0)" ]
  run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"git checkout work first (the branch the last --edge update followed)"* ]]
}

@test "a release update checks out the release's tag, not a local branch of the same name" {
  git -C "$INST" branch v1.2.0 v1.1.0 2>/dev/null
  git -C "$INST" -c advice.detachedHead=false checkout -q --detach v1.1.0^0
  run_update --yes
  [ "$status" -eq 0 ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse refs/tags/v1.2.0)" ]
  ! git -C "$INST" symbolic-ref -q HEAD || false
}

@test "an unfinished --edge update is not resumed from a checkout moved back past where it started" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  started="$(git -C "$INST" rev-parse HEAD)"
  STUB_FAIL_BUILD=1 run_update --edge --yes
  [ "$status" -ne 0 ]
  git -C "$INST" reset -q --hard v1.1.0
  run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"does not contain $(git -C "$INST" rev-parse --short "$started"), where the unfinished update started"* ]]
  [[ "$output" == *"./update.sh --rollback"* ]]
  [ "$(grep -c '^compose build' "$STUB_LOG")" = 1 ]
  [ "$(git -C "$INST" rev-parse HEAD)" = "$(git -C "$INST" rev-parse v1.1.0)" ]
}

# Two source installs on one machine that share a tag: what a stack runs is its app container's image, not the tag.

@test "update.sh --edge rebuilds a stack whose app container runs an older build than its tag now names" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  # the tag was built after this checkout's commit (by another install), so its clock alone says up to date
  STUB_APP_CID=app1 STUB_CONTAINER_IMAGE=sha256:mine STUB_IMAGE_CREATED=2999-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"has been rebuilt since this stack's app container was created"* ]]
  [[ "$output" != *"already up to date"* ]]
  [ "$(backups_taken)" = 1 ]
  [ "$(grep -c '^compose build' "$STUB_LOG")" = 1 ]
}

@test "update.sh --edge rebuilds a recorded build of this checkout when another install has rebuilt the shared tag since" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_APP_CID=app1 STUB_IMAGE_CREATED=2000-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [ "$(sed -n 's/^commit=//p' "$INST/.kyoube/built-commit")" = "$(git -C "$INST" rev-parse HEAD)" ]
  # the container still runs this stack's build (sha256:stub); the tag now names another install's build
  STUB_APP_CID=app1 STUB_CONTAINER_IMAGE=sha256:stub STUB_IMAGE_ID=sha256:theirs STUB_IMAGE_CREATED=2999-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"has been rebuilt since this stack's app container was created"* ]]
  [ "$(backups_taken)" = 2 ]
  # with the container and the tag in step again, there is nothing to do
  STUB_APP_CID=app1 STUB_CONTAINER_IMAGE=sha256:theirs STUB_IMAGE_ID=sha256:theirs STUB_IMAGE_CREATED=2999-01-01T00:00:00Z run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"already up to date"* ]]
}

@test "a local KYOUBE_IMAGE of its own counts as a source build, and --edge builds that tag" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai-mystack\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  [[ "$output" != *"switching this install from the published image"* ]]
  [ "$(cat "$STUB_LOG.builds")" = "kyoubeai-mystack:dev" ]
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = kyoubeai-mystack ]
}

@test "a release update moves a local KYOUBE_IMAGE of its own to the published image" {
  came_from v1.1.0
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai-mystack\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI source build -> v1.2.0"* ]]
  [[ "$output" == *"this install built its own image"* ]]
  [ "$(sed -n 's/^KYOUBE_IMAGE=//p' "$INST/.env")" = ghcr.io/kyoubeai/kyoubeai ]
}

@test "update.sh runs every kyoube command in the container as node" {
  STUB_AGENTS='pi_local 1' STUB_MISSING=pi run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"agents use: pi_local 1"* ]]
  grep -Fx "compose exec -T -u node app kyoube harness missing pi_local" "$STUB_LOG"
  grep -Fx "compose exec -T -u node app kyoube harness install pi" "$STUB_LOG"
  grep -Fx "compose exec -T -u node app kyoube doctor" "$STUB_LOG"
  [ -z "$(grep 'kyoube ' "$STUB_LOG" | grep -v '^compose exec -T -u node app kyoube ' || true)" ]
}

@test "update.sh runs one fresh agent-rules pass just before doctor, and a failing pass does not stop it" {
  STUB_FAIL_AGENT_RULES=1 run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI v1.1.0 -> v1.2.0"* ]]
  [ "$(grep -cFx "compose exec -T -u node app kyoube agent-rules --once" "$STUB_LOG")" = 1 ]
  pass="$(call_line "compose exec -T -u node app kyoube agent-rules --once")"
  doctor="$(call_line "compose exec -T -u node app kyoube doctor")"
  [ -n "$pass" ] && [ -n "$doctor" ]
  [ "$pass" -lt "$doctor" ]
  # the pass waits for the restart to be healthy
  [ "$(call_line "compose up -d --no-build --wait --wait-timeout 600")" -lt "$pass" ]
}

@test "a rollback runs doctor but no agent-rules pass, since the image it returns to may not have the command" {
  run_update --yes
  [ "$status" -eq 0 ]
  : > "$STUB_LOG"
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to v1.1.0"* ]]
  grep -Fx "compose exec -T -u node app kyoube doctor" "$STUB_LOG"
  ! grep -F "agent-rules" "$STUB_LOG" || false
}

@test "update.sh waits for the restart for 600 seconds by default" {
  run_update --yes
  [ "$status" -eq 0 ]
  grep -Fx "compose up -d --no-build --wait --wait-timeout 600" "$STUB_LOG"
}

@test "update.sh waits for the restart as long as KYOUBE_START_TIMEOUT says" {
  KYOUBE_START_TIMEOUT=1200 run_update --yes
  [ "$status" -eq 0 ]
  grep -Fx "compose up -d --no-build --wait --wait-timeout 1200" "$STUB_LOG"
}

@test "update.sh takes KYOUBE_START_TIMEOUT from .env when the shell does not set it" {
  printf 'KYOUBE_START_TIMEOUT=1200\n' >> "$INST/.env"
  run_update --yes
  [ "$status" -eq 0 ]
  grep -Fx "compose up -d --no-build --wait --wait-timeout 1200" "$STUB_LOG"
  ! grep -F -- "--wait-timeout 600" "$STUB_LOG" || false
  [[ "$output" != *"put KYOUBE_START_TIMEOUT="* ]]
}

@test "update.sh says in one line to put a shell KYOUBE_START_TIMEOUT that differs from .env in .env" {
  KYOUBE_START_TIMEOUT=1200 run_update --yes
  [ "$status" -eq 0 ]
  grep -Fx "compose up -d --no-build --wait --wait-timeout 1200" "$STUB_LOG"
  [[ "$output" == *"put KYOUBE_START_TIMEOUT=1200 in .env"* ]]
  ! grep -F KYOUBE_START_TIMEOUT "$INST/.env" || false
}

@test "update.sh refuses a KYOUBE_START_TIMEOUT that is not a number, before it changes anything" {
  KYOUBE_START_TIMEOUT=ten run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"KYOUBE_START_TIMEOUT"* ]]
  nothing_happened
}

@test "a restart that does not come back healthy first says to read the log and run update.sh again, then offers the rollback" {
  STUB_FAIL_UP=1 run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"docker compose logs -f app"* ]]
  [[ "$output" == *"./update.sh --rollback"* ]]
  before="${output%%./update.sh --rollback*}"
  [[ "$before" == *"docker compose logs -f app"* ]]
  [[ "$before" == *"./update.sh again"* ]]
}

# The app is stopped for the backup only: stop, backup, start, and the rest of the update runs with the app up.
@test "update.sh stops the app for the backup only: stop, backup, start, then the restart on the new release" {
  run_update --yes
  [ "$status" -eq 0 ]
  stop="$(call_line "compose stop app")"
  backup="$(call_line "backup.sh ran")"
  start="$(call_line "compose start app")"
  up="$(call_line "compose up -d --no-build --wait --wait-timeout 600")"
  [ -n "$stop" ] && [ -n "$backup" ] && [ -n "$start" ] && [ -n "$up" ]
  [ "$stop" -lt "$backup" ]
  [ "$backup" -lt "$start" ]
  [ "$start" -lt "$up" ]
  [ "$(grep -cFx "compose stop app" "$STUB_LOG")" = 1 ]
  [ "$(grep -cFx "compose start app" "$STUB_LOG")" = 1 ]
}

@test "update.sh starts the app again when the backup fails, then stops with the backup's error and changes nothing more" {
  STUB_FAIL_BACKUP=1 run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"the db is unreachable"* ]]
  [[ "$output" == *"the backup failed"* ]]
  stop="$(call_line "compose stop app")"
  backup="$(call_line "backup.sh ran")"
  start="$(call_line "compose start app")"
  [ -n "$stop" ] && [ -n "$backup" ] && [ -n "$start" ]
  [ "$stop" -lt "$backup" ]
  [ "$backup" -lt "$start" ]
  [ ! -e "$INST/.kyoube/update-state" ]
  ! grep -E '^(compose up|compose build|pull)' "$STUB_LOG" || false
}

@test "an edge update stops the app for its backup only too, and builds with the app up" {
  git -C "$SEED" commit -q --allow-empty -m newer
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --edge --yes
  [ "$status" -eq 0 ]
  stop="$(call_line "compose stop app")"; backup="$(call_line "backup.sh ran")"
  start="$(call_line "compose start app")"; build="$(grep -n '^compose build app$' "$STUB_LOG" | head -1 | cut -d: -f1)"
  [ "$stop" -lt "$backup" ] && [ "$backup" -lt "$start" ] && [ "$start" -lt "$build" ]
}

@test "update.sh starts the app again when it is interrupted during the backup, and exits non-zero" {
  # INT is not tested: a shell started in the background of a non-interactive shell (as here) is born ignoring it.
  for sig in TERM HUP; do
    : > "$STUB_LOG"; rm -f "$MARKS/backup-started" "$MARKS/backups" "$INST/.kyoube/update-state"
    env PATH="$STUB_BIN:$PATH" STUB_HANG_BACKUP=1 "$INST/update.sh" --yes > "$BATS_TEST_TMPDIR/out-$sig" 2>&1 < /dev/null &
    pid=$!
    for _ in $(seq 1 100); do [ -e "$MARKS/backup-started" ] && break; /bin/sleep 0.1; done
    [ -e "$MARKS/backup-started" ]
    kill -"$sig" "$pid"
    rc=0; wait "$pid" || rc=$?
    [ "$rc" -ne 0 ] || { echo "$sig: exit 0"; return 1; }
    stop="$(call_line "compose stop app")"; start="$(call_line "compose start app")"
    [ -n "$stop" ] && [ -n "$start" ] && [ "$stop" -lt "$start" ] || { echo "$sig: no start after the stop"; cat "$STUB_LOG"; return 1; }
    ! grep -E '^(compose up|compose build)' "$STUB_LOG" || false
  done
}

@test "update.sh stops the backup it is interrupted in, and what the backup started, before it starts the app again" {
  for sig in TERM HUP; do
    : > "$STUB_LOG"; rm -f "$MARKS/backup-started" "$MARKS/backups" "$MARKS/backup-pid" "$MARKS/backup-child-pid" "$INST/.kyoube/update-state"
    env PATH="$STUB_BIN:$PATH" STUB_HANG_BACKUP=1 "$INST/update.sh" --yes > "$BATS_TEST_TMPDIR/out-$sig" 2>&1 < /dev/null &
    pid=$!
    for _ in $(seq 1 100); do [ -e "$MARKS/backup-started" ] && break; /bin/sleep 0.1; done
    [ -e "$MARKS/backup-started" ]
    kill -"$sig" "$pid"
    rc=0; wait "$pid" || rc=$?
    [ "$rc" -ne 0 ]
    # Whatever is left is stopped here, so a failed run leaves nothing behind; then it is reported.
    left=""
    for f in backup-pid backup-child-pid; do
      p="$(cat "$MARKS/$f")"
      for _ in $(seq 1 30); do kill -0 "$p" 2>/dev/null || break; /bin/sleep 0.1; done
      if kill -0 "$p" 2>/dev/null; then left="$left $f"; kill -9 "$p" 2>/dev/null || true; fi
    done
    [ -z "$left" ] || { echo "$sig: still running after update.sh ended:$left"; return 1; }
    stopped="$(call_line "backup.sh stopped")"; start="$(call_line "compose start app")"
    [ -n "$stopped" ] && [ -n "$start" ] && [ "$stopped" -lt "$start" ] || { echo "$sig: the backup was not stopped before the start"; cat "$STUB_LOG"; return 1; }
  done
}

@test "update.sh says the backup failed, then how to start the stopped app, when both the backup and the start fail" {
  STUB_FAIL_BACKUP=1 STUB_FAIL_START=1 run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"the db is unreachable"* ]]
  [[ "$output" != *"backup is good"* ]]
  [[ "$output" == *"the backup failed"* ]]
  [[ "$output" == *"docker compose start app"* ]]
  failed="$(grep -n "the backup failed" <<< "$output" | head -1 | cut -d: -f1)"
  stopped="$(grep -n "is stopped" <<< "$output" | head -1 | cut -d: -f1)"
  [ -n "$failed" ] && [ -n "$stopped" ]
  [ "$failed" -le "$stopped" ]
  [[ "${output#*the backup failed}" == *"is stopped"* ]]
  [ ! -e "$INST/.kyoube/update-state" ]
  ! grep -E '^(compose up|compose build)' "$STUB_LOG" || false
}

@test "update.sh leaves an app that was not running alone: no stop, no start" {
  STUB_APP_STOPPED=1 run_update --yes
  [ "$status" -eq 0 ]
  [ "$(backups_taken)" = 1 ]
  ! grep -Fx "compose stop app" "$STUB_LOG" || false
  ! grep -Fx "compose start app" "$STUB_LOG" || false
}

@test "update.sh says plainly when the app cannot be started again after a good backup, and goes no further" {
  STUB_FAIL_START=1 run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"backup is good"* ]]
  [[ "$output" == *"app is stopped"* ]]
  [[ "$output" == *"docker compose start app"* ]]
  [ "$(backups_taken)" = 1 ]
  [ ! -e "$INST/.kyoube/update-state" ]
  ! grep -E '^(compose up|compose build)' "$STUB_LOG" || false
}

@test "update.sh tries the image download three times before it gives up, and nothing was changed" {
  STUB_NO_IMAGE=1 STUB_FAIL_PULL=1 run_update --yes
  [ "$status" -ne 0 ]
  [ "$(grep -c '^pull ghcr.io/kyoubeai/kyoubeai:1.2.0$' "$STUB_LOG")" = 3 ]
  [[ "$output" == *"attempt 3 of 3"* ]]
  [[ "$output" == *"could not download ghcr.io/kyoubeai/kyoubeai:1.2.0"* ]]
  [ ! -e "$MARKS/backups" ]
  [ ! -e "$INST/.kyoube/update-state" ]
  ! grep -E '^compose (up|build|stop)' "$STUB_LOG" || false
  # the agents' harnesses are read before the question, for what it says first; nothing else ran in a container
  ! grep -E '^compose exec' "$STUB_LOG" | grep -v '^compose exec -T db psql ' || false
}

@test "update.sh goes on when the image download works on the third try" {
  STUB_NO_IMAGE=1 STUB_PULL_FAILS=2 run_update --yes
  [ "$status" -eq 0 ]
  [ "$(grep -c '^pull ghcr.io/kyoubeai/kyoubeai:1.2.0$' "$STUB_LOG")" = 3 ]
  [ "$(backups_taken)" = 1 ]
}

# ---- The rollback floor: core 2026.1117.0 (KyoubeAI 1.19.0) moves skill packages out of PostgreSQL, and an older image
# cannot read the data after that. ----

# floor_repo: origin gets v1.18.3, v1.19.0 and v1.19.1; the stack runs 1.18.3 with the checkout on v1.19.0.
floor_repo() {
  for v in 1.18.3 1.19.0 1.19.1; do
    git -C "$SEED" commit -q --allow-empty -m "release $v" && git -C "$SEED" tag "v$v"
  done
  git -C "$INST" fetch -q --tags origin
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.19.0
  printf 'KYOUBE_VERSION=1.18.3\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
}

# manifest_for VERSION: the MANIFEST of a backup taken by an instance running that KyoubeAI release.
manifest_for() {
  printf 'kyoubeai_version=%s\ncore_version=%s\ncreated_utc=2026-11-25T10:00:00Z\n' "$1" "${2:-2026.1117.0}" > "$MARKS/backup-dir/MANIFEST"
}

@test "a rollback to a release before 1.19.0 is allowed after 1.19.0 has run, because it restores the backup taken before the update" {
  floor_repo
  run_update --version 1.19.0 --yes
  [ "$status" -eq 0 ]
  grep -Fx "KYOUBE_VERSION=1.19.0" "$INST/.env"
  # the backup the update took was written by the instance while it ran 1.18.3: its data holds the skill contents
  manifest_for 1.18.3 2026.1023.0
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to v1.18.3"* ]]
  [ "$(cat "$MARKS/restores")" = "$MARKS/backup-dir" ]
  grep -Fx "KYOUBE_VERSION=1.18.3" "$INST/.env"
}

@test "a rollback to a release before 1.19.0 whose backup was written by 1.19.0 or later is refused before anything stops, saying why and what to do" {
  floor_repo
  run_update --version 1.19.0 --yes
  [ "$status" -eq 0 ]
  manifest_for 1.19.0
  : > "$STUB_LOG"
  cp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  run_update --rollback --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"skill packages"* ]]
  [[ "$output" == *"older image finds those skills without their files"* ]]
  [[ "$output" == *"1.19.0"* ]]
  [[ "$output" == *"nothing was changed"* ]]
  [[ "$output" == *"bash scripts/restore.sh"* ]]
  ! grep -E '^(pull|compose (up|build|stop|exec))' "$STUB_LOG" || false
  [ ! -e "$MARKS/restores" ]
  cmp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  ! grep -q '^rollback=' "$INST/.kyoube/update-state" || false
}

@test "a backup from a dev build is judged by its core version, which a 1.19.0 rollback also refuses" {
  floor_repo
  run_update --version 1.19.0 --yes
  [ "$status" -eq 0 ]
  manifest_for dev 2026.1117.0
  run_update --rollback --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"skill packages"* ]]
}

@test "an update to 1.19.0 that never became healthy can still be rolled back" {
  floor_repo
  STUB_FAIL_UP=1 run_update --version 1.19.0 --yes
  [ "$status" -ne 0 ]
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=0" ]
  manifest_for 1.18.3 2026.1023.0
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [ "$(cat "$MARKS/restores")" = "$MARKS/backup-dir" ]
  grep -Fx "KYOUBE_VERSION=1.18.3" "$INST/.env"
}

@test "a rollback to 1.19.0 itself, from a later release, is not held back by the floor" {
  floor_repo
  printf 'KYOUBE_VERSION=1.19.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.19.0
  run_update --yes
  [ "$status" -eq 0 ]
  grep -Fx "KYOUBE_VERSION=1.19.1" "$INST/.env"
  manifest_for 1.19.0
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  grep -Fx "KYOUBE_VERSION=1.19.0" "$INST/.env"
}

# floor_repo_on VERSION: floor_repo, with origin also holding v1.18.1 and v1.18.2 (before v1.18.3), and the stack on
# VERSION.
floor_repo_on() {
  for v in 1.18.1 1.18.2; do
    git -C "$SEED" commit -q --allow-empty -m "release $v" && git -C "$SEED" tag "v$v"
  done
  floor_repo
  printf 'KYOUBE_VERSION=%s\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' "$1" > "$INST/.env"
}

FLOOR_WARNING="backups taken while this instance ran 1.19.0 or later must not be restored on"

@test "a rollback from 1.19.0 to 1.18.2 warns that backups taken on 1.19.0 or later must not be restored there, and still succeeds" {
  floor_repo_on 1.18.2
  run_update --version 1.19.0 --yes
  [ "$status" -eq 0 ]
  manifest_for 1.18.2 2026.1023.0
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to v1.18.2"* ]]
  [[ "$output" == *"$FLOOR_WARNING v1.18.2"* ]]
  [[ "$output" == *"update to 1.19.0 or later first (./update.sh), then restore"* ]]
  [ "$(cat "$MARKS/restores")" = "$MARKS/backup-dir" ]
  grep -Fx "KYOUBE_VERSION=1.18.2" "$INST/.env"
  [ ! -e "$INST/.kyoube/update-state" ]
}

@test "a rollback that stays at or above 1.19.0 does not warn about restoring backups" {
  floor_repo_on 1.19.0
  run_update --yes
  [ "$status" -eq 0 ]
  grep -Fx "KYOUBE_VERSION=1.19.1" "$INST/.env"
  manifest_for 1.19.0
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to v1.19.0"* ]]
  [[ "$output" != *"$FLOOR_WARNING"* ]]
}

@test "a rollback that stays below 1.19.0 does not warn about restoring backups" {
  floor_repo_on 1.18.1
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.18.1
  run_update --version 1.18.2 --yes
  [ "$status" -eq 0 ]
  grep -Fx "KYOUBE_VERSION=1.18.2" "$INST/.env"
  manifest_for 1.18.1 2026.1023.0
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to v1.18.1"* ]]
  [[ "$output" != *"$FLOOR_WARNING"* ]]
}

@test "a rollback below 1.19.0 whose record does not say which release it left warns about restoring backups, since it cannot tell" {
  floor_repo_on 1.18.1
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.18.1
  run_update --version 1.18.2 --yes
  [ "$status" -eq 0 ]
  sed -i '/^to=/d' "$INST/.kyoube/update-state"
  manifest_for 1.18.1 2026.1023.0
  run_update --rollback --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"rolled back to v1.18.1"* ]]
  [[ "$output" == *"$FLOOR_WARNING v1.18.1"* ]]
}

@test "--version below 1.19.0 on a stack that runs 1.19.0 is refused as a downgrade, naming the skill packages, before any backup" {
  floor_repo
  printf 'KYOUBE_VERSION=1.19.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --version 1.18.3 --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"older than"* ]]
  [[ "$output" == *"skill packages"* ]]
  nothing_happened
}

@test "a checkout on a release before 1.19.0 over a stack that runs 1.19.0 is refused, naming the skill packages, before any backup" {
  floor_repo
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.18.3
  printf 'KYOUBE_VERSION=1.19.1\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  run_update --version 1.18.3 --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"skill packages"* ]]
  nothing_happened
}

@test "a rollback recreates the app container on the image it returns to before restore.sh runs, so restore.sh's tar runs in that image" {
  run_update --yes
  [ "$status" -eq 0 ]
  : > "$STUB_LOG"
  # The restore fails, so update.sh stops right after it: the log ends with what was done before restore.sh ran.
  STUB_FAIL_RESTORE=1 run_update --rollback --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"the restore failed"* ]]
  [ "$(grep -E '^compose up ' "$STUB_LOG" | tail -1)" = "compose up -d --no-build --no-deps --no-start app" ]
  grep -Fx "KYOUBE_VERSION=1.1.0" "$INST/.env"
}

# ---- The move to 1.23 (core 2026.1207.0): migration 0465 makes each sign-in account's provider and account id unique,
# the core's native runner is on after the first start, and agents on the retired antigravity_local adapter move to
# the core's own Antigravity. ----

AUTH_DUPLICATES_QUERY="select provider_id, account_id, count(*) from account group by provider_id, account_id having count(*) > 1"
RUNNER_NOTICE="the core's native runner (KyoubeAI Runner) is on"

# core1207_repo: origin gets v1.22.0 (core 2026.1117.0) and v1.23.0 (core 2026.1207.0); the stack runs 1.22.0 and the
# checkout is on v1.22.0.
core1207_repo() {
  sed -i 's/^KYOUBE_CORE_VERSION=.*/KYOUBE_CORE_VERSION=2026.1117.0/' "$SEED/.env.example"
  git -C "$SEED" commit -qam "release 1.22.0" && git -C "$SEED" tag v1.22.0
  sed -i 's/^KYOUBE_CORE_VERSION=.*/KYOUBE_CORE_VERSION=2026.1207.0/' "$SEED/.env.example"
  git -C "$SEED" commit -qam "release 1.23.0" && git -C "$SEED" tag v1.23.0
  git -C "$INST" fetch -q --tags origin
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.22.0
  printf 'KYOUBE_VERSION=1.22.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
}

# only_read_the_database: nothing happened (no backup, no rollback point, no download, nothing started, stopped or
# built) except reads of the database, and the sign-in accounts were among them.
only_read_the_database() {
  [ ! -e "$MARKS/backups" ] || { echo "a backup was taken"; return 1; }
  [ ! -e "$INST/.kyoube/env.before-update" ] || { echo "the rollback point was replaced"; return 1; }
  if grep -E '^(pull|compose (up|build|stop|start))' "$STUB_LOG"; then echo "docker was changed"; return 1; fi
  if grep -E '^compose exec' "$STUB_LOG" | grep -v '^compose exec -T db psql '; then echo "something ran in a container"; return 1; fi
  grep -F "$AUTH_DUPLICATES_QUERY" "$STUB_LOG" >/dev/null || { echo "the sign-in accounts were not read"; return 1; }
}

# antigravity_sign_in: ANTIGRAVITY_SIGN_IN as docker/bootstrap/src/antigravity-move.ts exports it, the sentence the
# bootstrap's pass report gives.
antigravity_sign_in() {
  awk '/export const ANTIGRAVITY_SIGN_IN/ { f = 1 } f && /"/ { s = $0; sub(/^[^"]*"/, "", s); sub(/";[[:space:]]*$/, "", s); print s; exit }' \
    "$BATS_TEST_DIRNAME/../../docker/bootstrap/src/antigravity-move.ts"
}

# line_of TEXT: the first line of $output that contains TEXT (empty when none does).
line_of() { printf '%s\n' "$output" | grep -nF -- "$1" | head -1 | cut -d: -f1 || true; }

@test "an update across 1.23.0 stops before the backup or any image change when sign-in accounts share a provider and account id, naming the rows and the query" {
  core1207_repo
  cp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
  STUB_AUTH_DUPLICATES='credential|user-1|2' run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"credential|user-1|2"* ]]
  [[ "$output" == *"$AUTH_DUPLICATES_QUERY"* ]]
  [[ "$output" == *"migration 0465"* ]]
  [[ "$output" == *"Nothing was changed."* ]]
  [[ "$output" == *"docs/upgrading.md"* ]]
  [[ "$output" == *"then run ./update.sh again"* ]]
  only_read_the_database
  git -C "$INST" tag --points-at HEAD | grep -Fx v1.22.0
  cmp "$INST/.env" "$BATS_TEST_TMPDIR/env-before"
}

@test "an update across 1.23.0 with no duplicate sign-in accounts checks them before the backup and goes on" {
  core1207_repo
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI v1.22.0 -> v1.23.0"* ]]
  [ "$(backups_taken)" = 1 ]
  grep -Fx "KYOUBE_VERSION=1.23.0" "$INST/.env"
  checked="$(grep -nF "$AUTH_DUPLICATES_QUERY" "$STUB_LOG" | head -1 | cut -d: -f1)"
  [ -n "$checked" ]
  [ "$checked" -lt "$(call_line "backup.sh ran")" ]
}

@test "an update across 1.23.0 goes on with a warning when the database cannot be read for the sign-in account check" {
  core1207_repo
  STUB_DB_UNREADABLE=1 run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"warning: could not read the core's database to check for duplicate sign-in accounts"* ]]
  [ "$(backups_taken)" = 1 ]
  grep -Fx "KYOUBE_VERSION=1.23.0" "$INST/.env"
}

@test "an --edge update onto core 2026.1207.0 stops before the backup or the build when sign-in accounts share a provider and account id" {
  printf 'KYOUBE_VERSION=dev\nKYOUBE_IMAGE=kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  sed -i 's/^KYOUBE_CORE_VERSION=.*/KYOUBE_CORE_VERSION=2026.1207.0/' "$SEED/.env.example"
  git -C "$SEED" commit -qam "core 2026.1207.0"
  head_before="$(git -C "$INST" rev-parse HEAD)"
  STUB_AUTH_DUPLICATES='credential|user-1|2' run_update --edge --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"credential|user-1|2"* ]]
  [[ "$output" == *"$AUTH_DUPLICATES_QUERY"* ]]
  [[ "$output" == *"Nothing was changed."* ]]
  [[ "$output" == *"then run ./update.sh --edge again"* ]]
  only_read_the_database
  [ "$(git -C "$INST" rev-parse HEAD)" = "$head_before" ]
}

@test "an unfinished update across 1.23.0 is not restarted while sign-in accounts share a provider and account id, and says how to go on" {
  core1207_repo
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.23.0
  printf 'KYOUBE_VERSION=1.23.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  FROM=v1.22.0 write_unfinished v1.23.0 "$(git -C "$INST" rev-parse v1.22.0)"
  STUB_AUTH_DUPLICATES='credential|user-1|2' run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"credential|user-1|2"* ]]
  [[ "$output" == *"$AUTH_DUPLICATES_QUERY"* ]]
  [[ "$output" == *"The update to v1.23.0 is not finished."* ]]
  [[ "$output" == *"run ./update.sh to continue it, or ./update.sh --rollback to undo it"* ]]
  ! grep -E '^compose (up|stop)' "$STUB_LOG" || false
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=0" ]
  [ ! -e "$MARKS/backups" ]
}

@test "an unfinished update to 1.23.0 whose state names no earlier commit counts as crossing into core 2026.1207.0 and checks the sign-in accounts" {
  core1207_repo
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.23.0
  printf 'KYOUBE_VERSION=1.23.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  # No ref: the core of the code before the update cannot be read, so it counts as before 2026.1207.0
  # (never as the checkout's own .env.example).
  FROM=v1.22.0 write_unfinished v1.23.0 ""
  STUB_AUTH_DUPLICATES='credential|user-1|2' run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"credential|user-1|2"* ]]
  [[ "$output" == *"The update to v1.23.0 is not finished."* ]]
  [ "$(grep '^done=' "$INST/.kyoube/update-state")" = "done=0" ]
}

@test "an update across 1.23.0 says before the backup that the core's native runner will be on, also when no agent is on Antigravity" {
  core1207_repo
  STUB_AGENTS='pi_local 1' run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"$RUNNER_NOTICE"* ]]
  [[ "$output" == *"It runs upstream's Antigravity, and new agents still use the CLI adapters"* ]]
  [[ "$output" == *"turns it off under Settings → Adapters after the update"* ]]
  [[ "$output" != *"retired Antigravity adapter"* ]]
  [ "$(line_of "Update KyoubeAI v1.22.0 -> v1.23.0")" -lt "$(line_of "$RUNNER_NOTICE")" ]
  [ "$(line_of "$RUNNER_NOTICE")" -lt "$(line_of "==> backing up")" ]
}

@test "an update across 1.23.0 says how many agents move to the core's Antigravity and how they sign in, in the bootstrap's own words, and offers no agy" {
  sentence="$(antigravity_sign_in)"
  [ "${#sentence}" -gt 40 ]
  [[ "$sentence" == "Each moved agent needs an Antigravity sign-in"* ]]
  core1207_repo
  STUB_AGENTS=$'antigravity_local 2\npi_local 1' STUB_MISSING=pi run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"2 agents on KyoubeAI's retired Antigravity adapter move to the core's own Antigravity"* ]]
  [[ "$output" == *"$sentence"* ]]
  [[ "$output" == *"$RUNNER_NOTICE"* ]]
  [ "$(line_of "$sentence")" -lt "$(line_of "==> backing up")" ]
  # the core installs its own Antigravity runtime: agy is neither asked about nor offered
  grep -Fx "compose exec -T -u node app kyoube harness missing pi_local" "$STUB_LOG"
  ! grep -F "antigravity_local" "$STUB_LOG" | grep -F "harness" || false
  ! grep -F "harness install agy" "$STUB_LOG" || false
  [[ "$output" != *"agy"* ]]
}

@test "one agent on the retired Antigravity adapter is counted as one" {
  core1207_repo
  STUB_AGENTS='antigravity_local 1' run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"1 agent on KyoubeAI's retired Antigravity adapter moves to the core's own Antigravity"* ]]
  ! grep -F "kyoube harness missing" "$STUB_LOG" || false
}

@test "an update from 1.23.0 on neither checks the sign-in accounts nor repeats the runner notice, but still names agents left on the retired Antigravity adapter" {
  core1207_repo
  git -C "$SEED" commit -q --allow-empty -m "release 1.23.1" && git -C "$SEED" tag v1.23.1
  git -C "$INST" fetch -q --tags origin
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.23.0
  printf 'KYOUBE_VERSION=1.23.0\nKYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai\nCOMPOSE_PROJECT_NAME=inst\n' > "$INST/.env"
  STUB_AUTH_DUPLICATES='credential|user-1|2' STUB_AGENTS='antigravity_local 1' run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"Update KyoubeAI v1.23.0 -> v1.23.1"* ]]
  ! grep -F "$AUTH_DUPLICATES_QUERY" "$STUB_LOG" || false
  [[ "$output" != *"$RUNNER_NOTICE"* ]]
  [[ "$output" == *"1 agent on KyoubeAI's retired Antigravity adapter moves to the core's own Antigravity"* ]]
}

@test "update.sh's Antigravity sign-in sentence is the bootstrap's ANTIGRAVITY_SIGN_IN, word for word" {
  sentence="$(antigravity_sign_in)"
  [ "${#sentence}" -gt 40 ]
  grep -F -- "$sentence" "$BATS_TEST_DIRNAME/../../update.sh"
}

@test "from 1.22, the update.sh of a checkout already on v1.23.0 checks the sign-in accounts and gives the notice, as the docs say to update" {
  core1207_repo
  git -C "$INST" -c advice.detachedHead=false checkout -q v1.23.0
  STUB_AUTH_DUPLICATES='credential|user-1|2' run_update --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"the stack runs v1.22.0; this checkout is at v1.23.0"* ]]
  [[ "$output" == *"credential|user-1|2"* ]]
  only_read_the_database
  run_update --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"$RUNNER_NOTICE"* ]]
  grep -Fx "KYOUBE_VERSION=1.23.0" "$INST/.env"
  [ "$(grep '^ref=' "$INST/.kyoube/update-state")" = "ref=$(git -C "$INST" rev-parse v1.22.0)" ]
}
