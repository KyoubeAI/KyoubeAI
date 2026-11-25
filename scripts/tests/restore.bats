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
