#!/usr/bin/env bash
# KyoubeAI backup. Writes ${BACKUP_DIR:-<repo>/backups}/<UTC stamp>/ holding:
#
#   kyoubeai.dump      pg_dump -Fc of the core database
#   kyoube.dump        pg_dump -Fc of the Kyoube organisation database
#   roles.sql          the cluster-level `kyoube` and `kyoube_c_*` roles
#   kyoubeai-home.tgz  the /kyoubeai home volume (board key, harnesses and their logins; download caches are left out)
#   MANIFEST           three key=value lines: kyoubeai_version, core_version, created_utc (what restore.sh checks)
#   SHA256SUMS         checksums of the five files, by relative name
#
# Every docker command here is a plain `docker compose`, so COMPOSE_PROJECT_NAME
# and COMPOSE_ENV_FILES from the environment select which stack is backed up
# (see docs/operations.md). Nothing hard-codes a project name or an env file.
#
# The app keeps running: the dumps are transactionally consistent on their own,
# and the home volume is archived live. Stop the app first if you need the home
# volume to be point-in-time consistent with the databases.
set -euo pipefail
# A backup holds the user table, the board key and secrets/master.key: only the person who ran it may read it.
# Every file and directory below is created under this mask (directory 700, files 600).
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="${BACKUP_DIR:-$ROOT/backups}/$STAMP"
cd "$ROOT"
# sha256_sums: sha256sum, or shasum -a 256 on a Mac, which has no sha256sum. require_db and container_id (the app
# container may be stopped: update.sh stops it for the backup). backup_tar_image and require_tar_image.
# shellcheck source=scripts/lib/host.sh
. "$ROOT/scripts/lib/host.sh"

require_db "backup: the 'db' service is not running; start it before backing up"
APP_CID="$(container_id app)" || { echo "backup: no 'app' container in this compose project — is the stack created?" >&2; exit 1; }
PROJECT="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$APP_CID" | tr -d '\r')"
# The image tar runs in: the app container's own (it has tar and gzip, and needs no download), or KYOUBE_BACKUP_IMAGE,
# downloaded when it is not on this machine. Either way it must run tar and gzip before anything is written.
TAR_IMAGE="$(backup_tar_image "$APP_CID")"
[[ -z "${KYOUBE_BACKUP_IMAGE:-}" ]] || docker image inspect "$TAR_IMAGE" >/dev/null 2>&1 || docker pull "$TAR_IMAGE" >&2
require_tar_image backup "$TAR_IMAGE"

mkdir -p "$OUT"
echo "backup: project '$PROJECT' -> $OUT"

echo "backup: dumping the core (kyoubeai) database"
docker compose exec -T db pg_dump -U kyoubeai -Fc kyoubeai > "$OUT/kyoubeai.dump"

echo "backup: dumping the kyoube database"
docker compose exec -T db pg_dump -U kyoubeai -Fc kyoube > "$OUT/kyoube.dump"

# Roles are cluster-level state and live outside both per-database dumps: the
# `kyoube` login role, plus one NOLOGIN `kyoube_c_<hex>` role per company that
# owns that company's `c_<hex>` schema. Restoring onto a fresh cluster without
# them cannot reassign ownership, and every GRANT in kyoube.dump fails.
#
# pg_dumpall --roles-only emits one statement per line, so a line filter is
# enough. It keeps exactly three shapes and drops everything else (the
# `kyoubeai` superuser, the built-in pg_* roles, psql's \restrict wrapper,
# comments, SET lines):
#
#   CREATE ROLE <kyoube|kyoube_c_…>;
#   ALTER ROLE  <kyoube|kyoube_c_…> WITH …;
#   GRANT <kyoube|kyoube_c_…> TO <kyoube|kyoube_c_…> … [GRANTED BY …];
#
# --no-role-passwords keeps the `kyoube` password hash out of the backup;
# restore.sh re-applies the password from the db container's own environment.
echo "backup: dumping the kyoube cluster roles"
{
  echo "-- KyoubeAI cluster roles: the kyoube login role and one kyoube_c_<hex> role per company."
  echo "-- Filtered from pg_dumpall --roles-only --no-role-passwords; no password is stored here."
  echo "-- Applied by scripts/restore.sh with ON_ERROR_STOP=0 before the database dumps."
  docker compose exec -T db pg_dumpall -U kyoubeai --roles-only --no-role-passwords | awk '
    { sub(/\r$/, "") }
    /^(CREATE|ALTER) ROLE "?(kyoube|kyoube_c_[0-9a-f]+)"?[ ;]/ { print; next }
    /^GRANT "?(kyoube|kyoube_c_[0-9a-f]+)"? TO "?(kyoube|kyoube_c_[0-9a-f]+)"?[ ;]/ { print; next }
  '
} > "$OUT/roles.sql"

# The three header lines above mean roles.sql is never zero-length, so the
# non-empty gate further down cannot speak for it. Assert the filter actually
# matched something instead: `kyoube` exists in every working deployment, so its
# absence means pg_dumpall's output changed shape under us — which does happen
# on the floating postgres:17-alpine tag, where the \restrict/\unrestrict
# wrapper this filter already skips arrived in a patch bump — and the company
# roles ruling P4-R6 depends on would be silently missing from the backup.
grep -qE '^CREATE ROLE "?kyoube"?;' "$OUT/roles.sql" || {
  echo "backup: roles.sql carries no kyoube role — the pg_dumpall filter did not match" >&2
  exit 1
}

# Streamed rather than bind-mounted: `docker run -v "$OUT:/backup"` would need
# the host path to be shareable with the daemon and gets mangled by MSYS path
# conversion on Git Bash. stdout works the same everywhere. The tar command goes
# through `sh -c` for the same reason: a bare `-C /kyoubeai` argument is a
# lone POSIX path, which MSYS rewrites to a Windows path before docker sees it. It runs as root through the image's
# /bin/sh (not its ENTRYPOINT, which in the app image would start KyoubeAI), with TAR_SYSTEM_PATH (scripts/lib/host.sh):
# nothing in the volume's .local/bin runs.
#
# The app keeps running, so a file can change, or be removed, while tar reads it. GNU tar (the app image's) then
# exits 1, saying "file changed as we read it" or "File removed before we read it": the file is archived as tar read
# it, or left out, and the backup goes on (ARCHIVE_SCRIPT turns that exit 1 into 0), ending with a line that says it
# was archived live and how many files did that. Exit 1 with any other line fails it, as it did under BusyBox tar
# (alpine's, which says "short read"): above all "File shrank by N bytes; padding with zeros", a file tar filled out
# with zeros. "socket ignored" is not a problem (tar never archives a socket, and it does not change the exit status).
# tar's own lines are shown either way, after the archive is written.
#
# The archiving container has a name of its own, so an interrupt can stop it: its PID 1 (sh, or tar) ignores the INT
# or TERM the docker CLI passes on, and a killed CLI leaves the container running. On INT, TERM or HUP
# (update.sh sends TERM to stop a backup) stop_archive kills the container by name, removes the partial archive and
# exits 130, 143 or 129. The run is in the background and waited for, so the trap runs as soon as the signal arrives.
TAR_NAME="${PROJECT:-kyoubeai}-backup-$STAMP"
TAR_ERR="$(mktemp)"
# What the archive container runs: tar's archive goes to stdout, its own lines are held back and printed after it, and
# its exit 1 counts as 0 only when every line is one of a file that changed or was removed while it was read (at least
# one) or a socket left out.
ARCHIVE_SCRIPT="$(cat <<'SH'
exec 3>&1
out=$(tar czf - -C /kyoubeai --exclude=./.cache --exclude=./.npm . 2>&1 >&3 3>&-; echo "$?")
exec 3>&-
s=$(printf '%s\n' "$out" | tail -n 1)
said=$(printf '%s\n' "$out" | sed '$d')
[ -z "$said" ] || printf '%s\n' "$said" >&2
if [ "$s" = 1 ]; then
  printf '%s\n' "$said" | grep -Eq ': (file changed as we read it|File removed before we read it)$' || exit 1
  if printf '%s\n' "$said" | grep -Evq ': (file changed as we read it|File removed before we read it|socket ignored)$'; then exit 1; fi
  exit 0
fi
exit "$s"
SH
)"
stop_archive() { # exit status
  local tries=0
  trap - INT TERM HUP
  echo "backup: interrupted; stopping the archive container $TAR_NAME" >&2
  # The container may not exist yet when the signal arrives just after the start: try again while the CLI is alive.
  until docker kill "$TAR_NAME" >/dev/null 2>&1; do
    tries=$((tries + 1))
    { [ "$tries" -lt 10 ] && kill -0 "$TAR_PID" 2>/dev/null; } || break
    sleep 1
  done
  [ -z "$TAR_PID" ] || wait "$TAR_PID" 2>/dev/null || true
  rm -f "$OUT/kyoubeai-home.tgz" "$TAR_ERR"
  echo "backup: removed the partial $OUT/kyoubeai-home.tgz; $OUT is not a usable backup" >&2
  exit "$1"
}
echo "backup: archiving the kyoubeai-home volume"
TAR_PID=""
trap 'stop_archive 130' INT
trap 'stop_archive 143' TERM
trap 'stop_archive 129' HUP
MSYS_NO_PATHCONV=1 docker run --rm --volumes-from "$APP_CID:ro" --name "$TAR_NAME" \
  -e "PATH=$TAR_SYSTEM_PATH" --entrypoint /bin/sh --user 0:0 "$TAR_IMAGE" \
  -c "$ARCHIVE_SCRIPT" > "$OUT/kyoubeai-home.tgz" 2> "$TAR_ERR" &
TAR_PID=$!
TAR_STATUS=0
wait "$TAR_PID" || TAR_STATUS=$?
trap - INT TERM HUP
cat "$TAR_ERR" >&2
LIVE_CHANGES="$(grep -cE ': (file changed as we read it|File removed before we read it)$' "$TAR_ERR" || true)"
rm -f "$TAR_ERR"
if [[ "$TAR_STATUS" != 0 ]]; then
  echo "backup: archiving the kyoubeai-home volume failed (tar's lines are above); $OUT is not a usable backup" >&2
  exit "$TAR_STATUS"
fi

for file in kyoubeai.dump kyoube.dump roles.sql kyoubeai-home.tgz; do
  if [[ ! -s "$OUT/$file" ]]; then
    echo "backup: $OUT/$file is empty — the backup is not usable" >&2
    exit 1
  fi
done

# MANIFEST: what produced this backup, so restore.sh can refuse to put data a newer release migrated under an older
# image. Both versions are read from the app container's environment (the image's own ENV: KYOUBE_VERSION, and the
# core's PAPERCLIP_BUILD_VERSION, e.g. v2026.1023.0-0-g1b4c80381), which works while the app is stopped.
KYOUBE_VER="$(container_env "$APP_CID" KYOUBE_VERSION)"
CORE_VER="$(container_env "$APP_CID" PAPERCLIP_BUILD_VERSION)"; CORE_VER="${CORE_VER#v}"; CORE_VER="${CORE_VER%%-*}"
{
  printf 'kyoubeai_version=%s\n' "${KYOUBE_VER:-unknown}"
  printf 'core_version=%s\n' "${CORE_VER:-unknown}"
  printf 'created_utc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$OUT/MANIFEST"

# Relative names so `sha256sum -c` (or `shasum -a 256 -c`) still works after the directory is copied
# off-site. The five payload files are named explicitly rather than globbed, so
# the manifest can never silently gain or lose an entry. SHA256SUMS itself is
# not one of them: a manifest cannot vouch for its own contents.
(cd "$OUT" && sha256_sums kyoubeai.dump kyoube.dump roles.sql kyoubeai-home.tgz MANIFEST > SHA256SUMS)

echo "backup written to $OUT"
if [[ "$LIVE_CHANGES" != 0 ]]; then
  echo "backup: the home volume was archived while the app was running; files or folders that changed or were removed while tar read them: $LIVE_CHANGES. Stop the app first (docker compose stop app) for a point-in-time copy."
fi
