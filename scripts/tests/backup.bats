#!/usr/bin/env bats
# backup.sh in a scratch copy of the repo, with a docker stub that logs every call and answers like a running stack.
# The real scripts/lib/host.sh is used.

setup() {
  export STUB_LOG="$BATS_TEST_TMPDIR/docker-calls"
  STUB_BIN="$BATS_TEST_TMPDIR/bin"; REPO="$BATS_TEST_TMPDIR/repo"
  mkdir -p "$STUB_BIN" "$REPO/scripts/lib"
  cp "$BATS_TEST_DIRNAME/../backup.sh" "$REPO/scripts/"
  cp "$BATS_TEST_DIRNAME/../lib/host.sh" "$REPO/scripts/lib/"
  # A running stack: a db, an app container (id app123) whose image carries KYOUBE_VERSION and PAPERCLIP_BUILD_VERSION.
  cat > "$STUB_BIN/docker" <<'EOF2'
#!/bin/sh
echo "$*" >> "$STUB_LOG"
case "$*" in
  "compose ps -q db") echo db123 ;;
  "compose ps -aq app") echo app123 ;;
  "inspect -f {{ index .Config.Labels \"com.docker.compose.project\" }} app123") echo stubproj ;;
  "inspect -f {{range .Config.Env}}{{println .}}{{end}} app123")
    echo "PATH=/usr/bin"
    [ -z "${STUB_NO_VERSION:-}" ] || exit 0
    echo "PAPERCLIP_BUILD_VERSION=v2026.1023.0-0-g1b4c80381"
    echo "KYOUBE_VERSION=${STUB_KYOUBE_VERSION:-1.18.2}" ;;
  "compose exec -T db pg_dump "*) echo "-- dump" ;;
  "compose exec -T db pg_dumpall "*) echo 'CREATE ROLE kyoube;' ;;
  "run --rm --volumes-from "*)
    # With STUB_HOME_FIXTURE the archive command really runs, on that folder standing in for /kyoubeai.
    if [ -n "${STUB_HOME_FIXTURE:-}" ]; then
      for last in "$@"; do :; done
      sh -c "$(printf '%s' "$last" | sed "s#/kyoubeai#$STUB_HOME_FIXTURE#g")"
    else
      echo "tgz"
    fi ;;
esac
exit 0
EOF2
  chmod +x "$STUB_BIN/docker"
  export BACKUP_DIR="$BATS_TEST_TMPDIR/backups"
}

run_backup() { run env PATH="$STUB_BIN:$PATH" bash "$REPO/scripts/backup.sh" "$@"; }

# mode FILE: the permission bits in octal (GNU stat, then BSD stat).
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

@test "backup.sh writes a directory only its owner can enter, and files only its owner can read" {
  # A permissive caller umask is the common case on a server.
  umask 022
  run_backup
  [ "$status" -eq 0 ]
  out="$(sed -n 's/^backup written to //p' <<<"$output")"
  [ -d "$out" ]
  [ "$(mode "$out")" = 700 ]
  [ -n "$(ls "$out")" ]
  for f in "$out"/*; do
    [ "$(mode "$f")" = 600 ] || { echo "$f is mode $(mode "$f")"; return 1; }
  done
}

@test "backup.sh archives the home volume through a read-only mount" {
  run_backup
  [ "$status" -eq 0 ]
  grep -E '^run --rm --volumes-from app123:ro ' "$STUB_LOG"
}

@test "migrate-from-0.1.sh sets umask 077 before it creates its snapshot directory" {
  umask_line="$(grep -n '^  umask 077' "$BATS_TEST_DIRNAME/../migrate-from-0.1.sh" | head -1 | cut -d: -f1)"
  mkdir_line="$(grep -n 'mkdir -p "\$SNAP"' "$BATS_TEST_DIRNAME/../migrate-from-0.1.sh" | head -1 | cut -d: -f1)"
  [ -n "$umask_line" ] && [ -n "$mkdir_line" ]
  [ "$umask_line" -lt "$mkdir_line" ]
}

@test "dev-db.sh publishes its throwaway Postgres on the loopback interface only" {
  grep -q -- '-p 127.0.0.1:5433:5432' "$BATS_TEST_DIRNAME/../dev-db.sh"
  ! grep -Eq -- '-p 5433:5432|-p 0\.0\.0\.0' "$BATS_TEST_DIRNAME/../dev-db.sh"
}

@test "backup.sh writes a MANIFEST with the image's KyoubeAI version, the core version and a UTC time, and lists it in SHA256SUMS" {
  run_backup
  [ "$status" -eq 0 ]
  out="$(sed -n 's/^backup written to //p' <<<"$output")"
  [ "$(wc -l < "$out/MANIFEST" | tr -d ' ')" = 3 ]
  [ "$(sed -n 1p "$out/MANIFEST")" = "kyoubeai_version=1.18.2" ]
  [ "$(sed -n 2p "$out/MANIFEST")" = "core_version=2026.1023.0" ]
  [[ "$(sed -n 3p "$out/MANIFEST")" =~ ^created_utc=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]
  grep -E '^[0-9a-f]{64}  MANIFEST$' "$out/SHA256SUMS"
  [ "$(mode "$out/MANIFEST")" = 600 ]
  (cd "$out" && sha256sum -c SHA256SUMS)
}

@test "backup.sh writes unknown for a version the image does not carry" {
  STUB_NO_VERSION=1 run_backup
  [ "$status" -eq 0 ]
  out="$(sed -n 's/^backup written to //p' <<<"$output")"
  grep -Fx "kyoubeai_version=unknown" "$out/MANIFEST"
  grep -Fx "core_version=unknown" "$out/MANIFEST"
}

@test "the home archive holds the core's file storage (converted skill packages, since core 2026.1117.0) and the skill cache, and leaves out the download caches" {
  # Core 2026.1117.0 moves skill package contents out of PostgreSQL into the core's file storage, by default
  # <home>/instances/default/data/storage/<companyId>/skill-packages/<id>/ (files.tar.gz, manifest.json), and an older
  # image cannot rebuild them. A backup without that folder restores a database whose skills point at nothing.
  home="$BATS_TEST_TMPDIR/home"
  pkg="$home/instances/default/data/storage/5e3f724c/skill-packages/8cddde9b"
  mkdir -p "$pkg" "$home/instances/default/skills/5e3f724c/__packages__" "$home/.cache/apt" "$home/.npm/_cacache"
  echo tgz > "$pkg/files.tar.gz"; echo '{}' > "$pkg/manifest.json"
  echo x > "$home/.cache/apt/junk"; echo x > "$home/.npm/_cacache/junk"
  STUB_HOME_FIXTURE="$home" run_backup
  [ "$status" -eq 0 ]
  out="$(sed -n 's/^backup written to //p' <<<"$output")"
  listing="$(tar tzf "$out/kyoubeai-home.tgz")"
  grep -Fx './instances/default/data/storage/5e3f724c/skill-packages/8cddde9b/files.tar.gz' <<<"$listing"
  grep -Fx './instances/default/data/storage/5e3f724c/skill-packages/8cddde9b/manifest.json' <<<"$listing"
  grep -Fx './instances/default/skills/5e3f724c/__packages__/' <<<"$listing"
  [ -z "$(grep -F '.cache' <<<"$listing" || true)" ]
  [ -z "$(grep -F '.npm' <<<"$listing" || true)" ]
}

@test "restore.sh extracts the whole home archive, so the file storage comes back with the database that points at it" {
  # The archive is replaced wholesale (everything under /kyoubeai is removed, then the archive is extracted): no path
  # filter, no exclude, so whatever backup.sh archived is what returns.
  line="$(grep -F 'tar xzf - -C /kyoubeai' "$BATS_TEST_DIRNAME/../restore.sh")"
  [[ "$line" != *--exclude* && "$line" != *--wildcards* ]]
  [[ "$line" == *"tar xzf - -C /kyoubeai'"* ]]
}

@test "an interrupted backup kills its archive container by its name and removes the partial archive (TERM, as update.sh sends it, and HUP)" {
  # A docker in front of the stub: the archive run writes part of an archive, then runs (10 s at most) until a
  # `docker kill` comes; everything else goes to the stub.
  front="$BATS_TEST_TMPDIR/front"; mkdir -p "$front"
  cat > "$front/docker" <<EOF2
#!/bin/sh
case "\$*" in
  "run --rm --volumes-from "*) echo "\$*" >> "\$STUB_LOG"; printf partial; i=0
       while [ ! -f "\$STUB_LOG.killed" ] && [ \$i -lt 100 ]; do sleep 0.1; i=\$((i + 1)); done; exit 137 ;;
  "kill "*) echo "\$*" >> "\$STUB_LOG"; touch "\$STUB_LOG.killed"; exit 0 ;;
esac
exec "$STUB_BIN/docker" "\$@"
EOF2
  chmod +x "$front/docker"
  for case in TERM:143 HUP:129; do
    signal="${case%:*}"; want="${case#*:}"
    export STUB_LOG="$BATS_TEST_TMPDIR/calls-$signal" BACKUP_DIR="$BATS_TEST_TMPDIR/backups-$signal"
    env PATH="$front:$STUB_BIN:$PATH" bash "$REPO/scripts/backup.sh" > "$BATS_TEST_TMPDIR/out-$signal" 2>&1 3>&- &
    pid=$!
    for _ in $(seq 100); do grep -q '^run --rm --volumes-from ' "$STUB_LOG" 2>/dev/null && break; sleep 0.1; done
    kill -s "$signal" "$pid"
    got=0; wait "$pid" || got=$?
    [ "$got" = "$want" ] || { echo "$signal: exit $got"; cat "$BATS_TEST_TMPDIR/out-$signal"; return 1; }
    name="$(sed -n 's/^run .* --name \([^ ]*\) .*/\1/p' "$STUB_LOG")"
    [[ "$name" == stubproj-backup-[0-9]*T[0-9]*Z ]] || { echo "$signal: no named run in $(cat "$STUB_LOG")"; return 1; }
    grep -qx "kill $name" "$STUB_LOG"
    out="$(ls -d "$BACKUP_DIR"/*)"
    [ ! -e "$out/kyoubeai-home.tgz" ]
    [ ! -e "$out/SHA256SUMS" ]
    grep -qF "backup: removed the partial $out/kyoubeai-home.tgz; $out is not a usable backup" "$BATS_TEST_TMPDIR/out-$signal"
    ! grep -q '^backup written to' "$BATS_TEST_TMPDIR/out-$signal" || false
  done
}

@test "a backup that is not interrupted names its archive container after the project and its time, and kills nothing" {
  run_backup
  [ "$status" -eq 0 ]
  grep -E '^run --rm --volumes-from app123:ro --name stubproj-backup-[0-9]{8}T[0-9]{6}Z ' "$STUB_LOG"
  ! grep -q '^kill ' "$STUB_LOG" || false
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
run_backup_front() { run env PATH="$FRONT:$STUB_BIN:$PATH" bash "$REPO/scripts/backup.sh" "$@"; }
# first_line PATTERN: the number of the first line of the docker log that matches the extended regex, or nothing.
first_line() { grep -nE -- "$1" "$STUB_LOG" | head -1 | cut -d: -f1; }

@test "by default backup.sh archives in the app container's own image, by id, as root through its sh, checked first, and downloads nothing" {
  # An air-gapped host: every download fails. The app container may be stopped (update.sh stops it): only ps -aq is asked.
  front_docker 'case "$1" in pull) exit 1 ;; esac'
  run_backup_front
  [ "$status" -eq 0 ]
  [[ "$output" == *"backup written to "* ]]
  check="$(first_line '^run --rm -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 sha256:appimage -c command -v tar && command -v gzip$')"
  archive="$(first_line '^run --rm --volumes-from app123:ro --name stubproj-backup-[0-9]{8}T[0-9]{6}Z -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 sha256:appimage -c ')"
  dump="$(first_line '^compose exec -T db pg_dump ')"
  # One test per line: bats stops on a failed command, but not on one that is not last in an && list.
  [ -n "$check" ]
  [ -n "$archive" ]
  [ -n "$dump" ]
  [ "$check" -lt "$dump" ]
  [ "$dump" -lt "$archive" ]
  ! grep -E '^(pull|image inspect)|^compose ps -q app$' "$STUB_LOG" || false
}

@test "backup.sh archives in KYOUBE_BACKUP_IMAGE when it is set, and downloads it only when it is not on this machine" {
  front_docker 'case "$*" in "image inspect mirror.example/alpine:3.20") [ -z "${STUB_IMAGE_MISSING:-}" ] || exit 1 ;; esac'
  KYOUBE_BACKUP_IMAGE=mirror.example/alpine:3.20 run_backup_front
  [ "$status" -eq 0 ]
  grep -Fx "image inspect mirror.example/alpine:3.20" "$STUB_LOG"
  ! grep -E '^pull|^inspect -f \{\{\.Image\}\}' "$STUB_LOG" || false
  grep -Fx "run --rm -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 mirror.example/alpine:3.20 -c command -v tar && command -v gzip" "$STUB_LOG"
  grep -E '^run --rm --volumes-from app123:ro --name [^ ]+ -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 mirror.example/alpine:3.20 -c ' "$STUB_LOG"
  : > "$STUB_LOG"
  STUB_IMAGE_MISSING=1 KYOUBE_BACKUP_IMAGE=mirror.example/alpine:3.20 run_backup_front
  [ "$status" -eq 0 ]
  [ "$(first_line '^pull mirror.example/alpine:3.20$')" -lt "$(first_line '^run --rm -e PATH=')" ]
}

@test "an image that cannot run tar and gzip stops backup.sh before anything is dumped or written, saying which image" {
  front_docker 'case "$*" in "run --rm -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 "*) exit 127 ;; esac'
  run_backup_front
  [ "$status" -eq 1 ]
  [[ "$output" == *"backup: cannot run tar and gzip in the app container's image (sha256:appimage); nothing was changed. Set KYOUBE_BACKUP_IMAGE to an image that has both"* ]]
  ! grep -E '^compose exec|^run --rm --volumes-from' "$STUB_LOG" || false
  [ ! -e "$BACKUP_DIR" ]
  KYOUBE_BACKUP_IMAGE=busybox:musl run_backup_front
  [ "$status" -eq 1 ]
  [[ "$output" == *"backup: cannot run tar and gzip in KYOUBE_BACKUP_IMAGE (busybox:musl); nothing was changed. Name an image that has both, or unset KYOUBE_BACKUP_IMAGE"* ]]
  [ ! -e "$BACKUP_DIR" ]
}

@test "backup.sh with no app container says so as before, and looks at no image" {
  front_docker '[ "$*" = "compose ps -aq app" ] && exit 0'
  run_backup_front
  [ "$status" -eq 1 ]
  [ "$output" = "backup: no 'app' container in this compose project — is the stack created?" ]
  ! grep -E '^(run|pull|image inspect|inspect -f \{\{\.Image\}\})' "$STUB_LOG" || false
}

# live_tar STATUS [LINE...]: runs backup.sh with the archive run's script run here, on a folder standing in for
# /kyoubeai, and a GNU tar that writes an archive, prints each LINE on stderr (GNU tar's own wording) and exits STATUS.
live_tar() {
  local home="$BATS_TEST_TMPDIR/home" faketar="$BATS_TEST_TMPDIR/faketar" line
  mkdir -p "$home" "$faketar"; echo x > "$home/f"
  front_docker 'case "$*" in "run --rm --volumes-from "*) for last in "$@"; do :; done; exec sh -c "$(printf "%s" "$last" | sed "s#/kyoubeai#'"$home"'#g")" ;; esac'
  : > "$faketar/lines"
  for line in "${@:2}"; do printf '%s\n' "$line" >> "$faketar/lines"; done
  printf '#!/bin/sh\nif [ "$1" = --version ]; then echo "tar (GNU tar) 1.35"; exit 0; fi\nprintf tgz\ncat "%s" >&2\nexit %s\n' \
    "$faketar/lines" "$1" > "$faketar/tar"
  chmod +x "$faketar/tar"
  rm -rf "$BACKUP_DIR"
  run env PATH="$FRONT:$faketar:$STUB_BIN:$PATH" bash "$REPO/scripts/backup.sh"
}
CHANGED="tar: ./instances/default/logs/server.log: file changed as we read it"
REMOVED="tar: ./instances/default/run/a1.tmp: File removed before we read it"
SHRANK="tar: ./instances/default/data/big.bin: File shrank by 49000000 bytes; padding with zeros"
SOCKET="tar: ./.ssh/agent.sock: socket ignored"
LIVE_LINE="backup: the home volume was archived while the app was running; files or folders that changed or were removed while tar read them:"
POINT_IN_TIME="Stop the app first (docker compose stop app) for a point-in-time copy."

@test "a live backup keeps a file that changed while tar read it, shows tar's line, and ends saying it was archived live and how many" {
  live_tar 1 "$CHANGED"
  [ "$status" -eq 0 ]
  [[ "$output" == *"$CHANGED"* ]]
  [[ "$output" == *"backup written to "* ]]
  [ "${lines[${#lines[@]}-1]}" = "$LIVE_LINE 1. $POINT_IN_TIME" ]
}

@test "a live backup keeps going past files removed while tar read them, and counts them with the changed ones" {
  live_tar 1 "$REMOVED" "${REMOVED/a1/a2}" "tar: .: file changed as we read it"
  [ "$status" -eq 0 ]
  [[ "$output" == *"$REMOVED"* ]]
  [ "${lines[${#lines[@]}-1]}" = "$LIVE_LINE 3. $POINT_IN_TIME" ]
}

@test "a file that shrank while tar read it (tar pads it with zeros) fails the backup, with tar's line shown and no backup written" {
  live_tar 1 "$SHRANK"
  [ "$status" -ne 0 ]
  [[ "$output" == *"$SHRANK"* ]]
  [[ "$output" == *"backup: archiving the kyoubeai-home volume failed (tar's lines are above);"*"is not a usable backup"* ]]
  [[ "$output" != *"backup written to "* ]]
  [[ "$output" != *"$LIVE_LINE"* ]]
}

@test "a shrunk file among changed and removed ones still fails the backup" {
  live_tar 1 "$CHANGED" "$SHRANK" "$REMOVED"
  [ "$status" -ne 0 ]
  [[ "$output" == *"$SHRANK"* ]]
  [[ "$output" != *"backup written to "* ]]
}

@test "a socket tar leaves out does not stop a live backup, and is not counted" {
  live_tar 1 "$SOCKET" "$CHANGED"
  [ "$status" -eq 0 ]
  [ "${lines[${#lines[@]}-1]}" = "$LIVE_LINE 1. $POINT_IN_TIME" ]
}

@test "every other tar result is what it was: 0 is a backup with no live line; 1 with no such line, BusyBox's short read, and 2 fail" {
  live_tar 0
  [ "$status" -eq 0 ]
  [[ "$output" == *"backup written to "* ]]
  [[ "$output" != *"$LIVE_LINE"* ]]
  live_tar 0 "$SOCKET"
  [ "$status" -eq 0 ]
  [[ "$output" != *"$LIVE_LINE"* ]]
  for case in "1" "1|tar: short read" "2|tar: ./x: Cannot open: Permission denied"; do
    if [[ "$case" == *"|"* ]]; then live_tar "${case%%|*}" "${case#*|}"; else live_tar "$case"; fi
    [ "$status" -ne 0 ] || { echo "'$case' passed: $output"; return 1; }
    [[ "$output" != *"backup written to "* ]] || { echo "'$case' wrote a backup"; return 1; }
  done
}

@test "every docker run of backup.sh takes nothing from the home volume's PATH: absolute shell, fixed PATH, no MSYS path rewriting" {
  # The app image's PATH starts with /kyoubeai/.local/bin, which agents can write: a sh, tar or gzip there must not run.
  front_docker ''
  run_backup_front
  [ "$status" -eq 0 ]
  # A run's -c script may span lines: each run starts a line with MSYS_NO_PATHCONV=.
  [ "$(grep -c '^MSYS_NO_PATHCONV=' "$STUB_LOG.runs")" -eq 2 ]
  grep '^MSYS_NO_PATHCONV=' "$STUB_LOG.runs" > "$BATS_TEST_TMPDIR/runs"
  while IFS= read -r line; do
    [[ "$line" == "MSYS_NO_PATHCONV=1 run --rm "*"-e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 sha256:appimage -c "* ]] \
      || { echo "unsafe: $line"; return 1; }
  done < "$BATS_TEST_TMPDIR/runs"
}
