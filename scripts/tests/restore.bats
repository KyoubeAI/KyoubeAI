#!/usr/bin/env bats
# restore.sh in a scratch copy of the repo, with a docker stub that logs every call and answers like a running stack,
# against a hand-made backup directory. The real scripts/lib/host.sh is used.

setup() {
  export STUB_LOG="$BATS_TEST_TMPDIR/docker-calls"
  STUB_BIN="$BATS_TEST_TMPDIR/bin"; REPO="$BATS_TEST_TMPDIR/repo"; BK="$BATS_TEST_TMPDIR/backup"
  mkdir -p "$STUB_BIN" "$REPO/scripts/lib" "$BK"
  cp "$BATS_TEST_DIRNAME/../restore.sh" "$REPO/scripts/"
  cp "$BATS_TEST_DIRNAME/../lib/host.sh" "$REPO/scripts/lib/"
  # The app container (id app123) runs an image whose KYOUBE_VERSION is $STUB_KYOUBE_VERSION (default 1.18.2).
  cat > "$STUB_BIN/docker" <<'EOF2'
#!/bin/sh
echo "$*" >> "$STUB_LOG"
case "$*" in
  "compose ps -q db") echo db123 ;;
  "compose ps -aq app") echo app123 ;;
  "inspect -f {{ index .Config.Labels \"com.docker.compose.project\" }} app123") echo stubproj ;;
  "inspect -f {{range .Config.Env}}{{println .}}{{end}} app123")
    echo "PATH=/usr/bin"
    echo "KYOUBE_VERSION=${STUB_KYOUBE_VERSION:-1.18.2}" ;;
esac
exit 0
EOF2
  chmod +x "$STUB_BIN/docker"
  for f in kyoubeai.dump kyoube.dump kyoubeai-home.tgz; do echo data > "$BK/$f"; done
  printf -- '-- roles\nCREATE ROLE kyoube;\n' > "$BK/roles.sql"
}

# seal [MANIFEST-CONTENT]: writes MANIFEST when given, then SHA256SUMS over everything in the backup.
seal() {
  [ $# -eq 0 ] || printf '%s' "$1" > "$BK/MANIFEST"
  (cd "$BK" && rm -f SHA256SUMS && sha256sum -- * > SHA256SUMS)
}
manifest() { printf 'kyoubeai_version=%s\ncore_version=2026.1023.0\ncreated_utc=2026-11-25T10:00:00Z\n' "$1"; }

run_restore() { run env PATH="$STUB_BIN:$PATH" bash "$REPO/scripts/restore.sh" "$@"; }

@test "restore.sh refuses a backup from a newer release than the image it would start, naming both versions" {
  seal "$(manifest 1.18.10)"
  run_restore "$BK"
  [ "$status" -ne 0 ]
  [[ "$output" == *"1.18.10"* ]]
  [[ "$output" == *"1.18.2"* ]]
  [[ "$output" == *"--force-version"* ]]
  ! grep -Fx "compose stop app" "$STUB_LOG" || false
}

@test "restore.sh with --force-version restores a backup from a newer release" {
  seal "$(manifest 1.18.10)"
  run_restore "$BK" --force-version
  [ "$status" -eq 0 ]
  grep -Fx "compose stop app" "$STUB_LOG"
  [[ "$output" == *"restored from"* ]]
}

@test "restore.sh --force-version is accepted before the directory too" {
  seal "$(manifest 1.18.10)"
  run_restore --force-version "$BK"
  [ "$status" -eq 0 ]
}

@test "restore.sh restores a backup from the same or an older release" {
  seal "$(manifest 1.18.2)"
  run_restore "$BK"
  [ "$status" -eq 0 ]
  seal "$(manifest 1.9.0)"
  run_restore "$BK"
  [ "$status" -eq 0 ]
}

@test "restore.sh warns and goes on when the backup has no MANIFEST" {
  seal
  run_restore "$BK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"no MANIFEST"* ]]
  grep -Fx "compose stop app" "$STUB_LOG"
}

@test "restore.sh warns and goes on when a version cannot be compared" {
  seal "$(manifest garbled)"
  run_restore "$BK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"cannot compare"* ]]
  seal "$(manifest 1.18.10)"
  STUB_KYOUBE_VERSION=dev run_restore "$BK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"cannot compare"* ]]
}

@test "restore.sh refuses a backup whose MANIFEST was changed after it was written" {
  seal "$(manifest 1.18.2)"
  manifest 1.0.0 > "$BK/MANIFEST"
  run_restore "$BK"
  [ "$status" -ne 0 ]
  ! grep -Fx "compose stop app" "$STUB_LOG" || false
}

@test "restore.sh puts a backup from before 1.19.0 under a 1.19.0 image, which then migrates it forward" {
  seal "$(manifest 1.18.3)"
  STUB_KYOUBE_VERSION=1.19.0 run_restore "$BK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"restored from"* ]]
  [[ "$output" != *"skill packages"* ]]
  grep -Fx "compose stop app" "$STUB_LOG"
  grep -Fx "compose start app" "$STUB_LOG"
}

@test "restore.sh refuses 1.19.0's data under an older image and says the skill packages are why" {
  seal "$(printf 'kyoubeai_version=1.19.0\ncore_version=2026.1117.0\ncreated_utc=2026-11-26T10:00:00Z\n')"
  STUB_KYOUBE_VERSION=1.18.3 run_restore "$BK"
  [ "$status" -ne 0 ]
  [[ "$output" == *"1.19.0"* ]]
  [[ "$output" == *"1.18.3"* ]]
  [[ "$output" == *"skill packages"* ]]
  [[ "$output" == *"--force-version"* ]]
  ! grep -Fx "compose stop app" "$STUB_LOG" || false
}

@test "restore.sh --force-version still restores 1.19.0's data under an older image, and says it is dangerous" {
  seal "$(printf 'kyoubeai_version=1.19.0\ncore_version=2026.1117.0\ncreated_utc=2026-11-26T10:00:00Z\n')"
  STUB_KYOUBE_VERSION=1.18.3 run_restore "$BK" --force-version
  [ "$status" -eq 0 ]
  [[ "$output" == *"warning"* ]]
  [[ "$output" == *"skill packages"* ]]
}

# front_docker SCRIPT: a docker in front of the stub. It logs every call, answers the app container's image
# (sha256:appimage), records each `docker run` with its MSYS_NO_PATHCONV in $STUB_LOG.runs, then runs SCRIPT (sh, with the call's arguments: it may answer and exit) before the stub answers.
front_docker() {
  FRONT="$BATS_TEST_TMPDIR/front"; mkdir -p "$FRONT"
  cat > "$FRONT/docker" <<EOF2
#!/bin/sh
echo "\$*" >> "\$STUB_LOG"
[ "\$1" != run ] || echo "MSYS_NO_PATHCONV=\${MSYS_NO_PATHCONV:-unset} \$*" >> "\$STUB_LOG.runs"
[ "\$*" = "inspect -f {{.Image}} app123" ] && { echo sha256:appimage; exit 0; }
$1
STUB_LOG=/dev/null exec "$STUB_BIN/docker" "\$@"
EOF2
  chmod +x "$FRONT/docker"
}
run_restore_front() { run env PATH="$FRONT:$STUB_BIN:$PATH" bash "$REPO/scripts/restore.sh" "$@"; }
# first_line PATTERN: the number of the first line of the docker log that matches the extended regex, or nothing.
first_line() { grep -nE -- "$1" "$STUB_LOG" | head -1 | cut -d: -f1; }

@test "by default restore.sh extracts in the app container's own image (the one it will start), by id, as root through its sh, checked before the app stops, and downloads nothing" {
  seal "$(manifest 1.18.2)"
  # An air-gapped host: every download fails.
  front_docker 'case "$1" in pull) exit 1 ;; esac'
  run_restore_front "$BK"
  [ "$status" -eq 0 ]
  check="$(first_line '^run --rm -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 sha256:appimage -c command -v tar && command -v gzip$')"
  stop="$(first_line '^compose stop app$')"
  extract="$(first_line '^run --rm -i --volumes-from app123 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 sha256:appimage -c rm -rf ')"
  # One test per line: bats stops on a failed command, but not on one that is not last in an && list.
  [ -n "$check" ]
  [ -n "$stop" ]
  [ -n "$extract" ]
  [ "$check" -lt "$stop" ]
  [ "$stop" -lt "$extract" ]
  ! grep -E '^(pull|image inspect)' "$STUB_LOG" || false
}

@test "restore.sh puts the 0.1.x migration marker in with the same image, as root through its sh" {
  mv "$BK/kyoubeai.dump" "$BK/paperclip.dump"; mv "$BK/kyoubeai-home.tgz" "$BK/paperclip-home.tgz"
  seal
  front_docker ''
  run_restore_front "$BK"
  [ "$status" -eq 0 ]
  [[ "$output" == *"0.1.x backup"* ]]
  grep -E '^run --rm -i --volumes-from app123 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 sha256:appimage -c rm -rf .*exec tar xzf - -C /kyoubeai$' "$STUB_LOG"
  grep -E '^run --rm --volumes-from app123 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 sha256:appimage -c touch /kyoubeai/\.migrated-from-paperclip-home ' "$STUB_LOG"
}

@test "restore.sh extracts in KYOUBE_BACKUP_IMAGE when it is set, and downloads it only when it is not on this machine" {
  seal "$(manifest 1.18.2)"
  front_docker 'case "$*" in "image inspect mirror.example/alpine:3.20") [ -z "${STUB_IMAGE_MISSING:-}" ] || exit 1 ;; esac'
  KYOUBE_BACKUP_IMAGE=mirror.example/alpine:3.20 run_restore_front "$BK"
  [ "$status" -eq 0 ]
  grep -Fx "image inspect mirror.example/alpine:3.20" "$STUB_LOG"
  ! grep -E '^pull|^inspect -f \{\{\.Image\}\}' "$STUB_LOG" || false
  grep -E '^run --rm -i --volumes-from app123 -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 mirror.example/alpine:3.20 -c ' "$STUB_LOG"
  : > "$STUB_LOG"
  STUB_IMAGE_MISSING=1 KYOUBE_BACKUP_IMAGE=mirror.example/alpine:3.20 run_restore_front "$BK"
  [ "$status" -eq 0 ]
  [ "$(first_line '^pull mirror.example/alpine:3.20$')" -lt "$(first_line '^compose stop app$')" ]
}

@test "an image that cannot run tar and gzip stops restore.sh before the app stops or anything is restored, saying which image" {
  seal "$(manifest 1.18.2)"
  front_docker 'case "$*" in "run --rm -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 "*) exit 127 ;; esac'
  run_restore_front "$BK"
  [ "$status" -eq 1 ]
  [[ "$output" == *"restore: cannot run tar and gzip in the app container's image (sha256:appimage); nothing was changed. Set KYOUBE_BACKUP_IMAGE"* ]]
  ! grep -E '^compose (stop|exec)|^run --rm (-i )?--volumes-from' "$STUB_LOG" || false
  KYOUBE_BACKUP_IMAGE=busybox:musl run_restore_front "$BK"
  [ "$status" -eq 1 ]
  [[ "$output" == *"restore: cannot run tar and gzip in KYOUBE_BACKUP_IMAGE (busybox:musl); nothing was changed."* ]]
  ! grep -E '^compose (stop|exec)' "$STUB_LOG" || false
}

@test "restore.sh with no app container says to bring the stack up, as before, and looks at no image" {
  seal "$(manifest 1.18.2)"
  front_docker '[ "$*" = "compose ps -aq app" ] && exit 0'
  run_restore_front "$BK"
  [ "$status" -eq 1 ]
  [ "$output" = "restore: no 'app' container in this compose project — bring the stack up first" ]
  ! grep -E '^(run|pull|image inspect|inspect -f \{\{\.Image\}\})|^compose stop' "$STUB_LOG" || false
}

@test "every docker run of restore.sh takes nothing from the home volume's PATH: absolute shell, fixed PATH, no MSYS path rewriting" {
  # The app image's PATH starts with /kyoubeai/.local/bin, which agents can write: a sh, tar, rm, touch, stat or chown
  # there must not run, least of all as root on the volume about to be replaced.
  mv "$BK/kyoubeai.dump" "$BK/paperclip.dump"; mv "$BK/kyoubeai-home.tgz" "$BK/paperclip-home.tgz"
  seal
  front_docker ''
  run_restore_front "$BK"
  [ "$status" -eq 0 ]
  # A run's -c script may span lines: each run starts a line with MSYS_NO_PATHCONV=.
  [ "$(grep -c '^MSYS_NO_PATHCONV=' "$STUB_LOG.runs")" -eq 3 ]
  grep '^MSYS_NO_PATHCONV=' "$STUB_LOG.runs" > "$BATS_TEST_TMPDIR/runs"
  while IFS= read -r line; do
    [[ "$line" == "MSYS_NO_PATHCONV=1 run --rm "*"-e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 sha256:appimage -c "* ]] \
      || { echo "unsafe: $line"; return 1; }
  done < "$BATS_TEST_TMPDIR/runs"
}
