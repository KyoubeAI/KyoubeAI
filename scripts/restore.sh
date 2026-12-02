#!/usr/bin/env bash
# Restores a backup directory produced by scripts/backup.sh.
#
#   bash scripts/restore.sh [--force-version] backups/20260906T101500Z
#
# STOPS the app for the duration and replaces both databases and the /kyoubeai
# home volume wholesale. Every docker command is a plain `docker compose`, so
# COMPOSE_PROJECT_NAME and COMPOSE_ENV_FILES from the environment select which
# stack is overwritten (see docs/operations.md).
#
# The order is load-bearing:
#   1. verify checksums, stop the app
#   2. roles first — ownership cannot be reassigned to roles that do not exist —
#      then re-apply the `kyoube` password from the db container's environment,
#      then assert every role the backup declares is really there
#   3. kyoubeai database, --no-owner (everything in it belongs to the superuser)
#   4. kyoube database *with* owners, so each c_<hex> schema returns to its
#      kyoube_c_<hex> role, then hand the database itself back to `kyoube`
#   5. re-apply the database ACLs docker/postgres-init/01-kyoube.sh sets, which
#      live outside both per-database dumps
#   6. home volume, then start the app
#
# Each database is restored into a temporary database and only swapped in once
# pg_restore has succeeded, so a failed restore leaves that database untouched.
# The swap is per database, not across both: if the kyoube restore fails after
# kyoubeai has been swapped in, re-run this script with the same directory.
set -euo pipefail

FORCE_VERSION=0
SRC=""
for arg in "$@"; do
  case "$arg" in
    --force-version) FORCE_VERSION=1 ;;
    *) [[ -z "$SRC" ]] || { echo "usage: restore.sh [--force-version] <backup-dir>" >&2; exit 2; }; SRC="$arg" ;;
  esac
done
[[ -n "$SRC" ]] || { echo "usage: restore.sh [--force-version] <backup-dir>" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$(cd "$SRC" && pwd)"
cd "$ROOT"
# sha256_check: sha256sum -c, or shasum -a 256 -c on a Mac, which has no sha256sum. require_db and container_id (the
# app container is stopped below). backup_tar_image and require_tar_image.
# shellcheck source=scripts/lib/host.sh
. "$ROOT/scripts/lib/host.sh"

# Backups from 0.1.x carry the core dump and home archive under their old names;
# both restore into the 0.2.x layout, and a legacy backup also gets the
# migration marker so the entrypoint keeps /paperclip resolvable for the
# absolute paths that database still holds (see docs/upgrading.md).
CORE_DUMP=kyoubeai.dump; [[ -f "$SRC/$CORE_DUMP" ]] || CORE_DUMP=paperclip.dump
HOME_TGZ=kyoubeai-home.tgz; [[ -f "$SRC/$HOME_TGZ" ]] || HOME_TGZ=paperclip-home.tgz
LEGACY_BACKUP=0
[[ "$CORE_DUMP" == paperclip.dump || "$HOME_TGZ" == paperclip-home.tgz ]] && LEGACY_BACKUP=1
for file in "$CORE_DUMP" kyoube.dump roles.sql "$HOME_TGZ" SHA256SUMS; do
  if [[ ! -f "$SRC/$file" ]]; then
    echo "restore: $SRC/$file is missing — not a backup directory from scripts/backup.sh" >&2
    exit 1
  fi
done

# Admin SQL against the maintenance database, as the compose superuser over the
# container's trusted unix socket. Output is dropped; errors are fatal.
psql_admin() { docker compose exec -T db psql -U kyoubeai -d postgres -v ON_ERROR_STOP=1 -Atqc "$1" >/dev/null </dev/null; }

restore_db() { # database dump-file [extra pg_restore flags...]
  local db="$1" dump="$2"; shift 2
  echo "restore: rebuilding the $db database from $dump"
  # WITH (FORCE) (PostgreSQL 13+) terminates any remaining backend and drops the
  # database in one statement. A separate pg_terminate_backend followed by DROP
  # leaves a window in which something can reconnect between the two and turn
  # the drop into "database is being accessed by other users".
  psql_admin "DROP DATABASE IF EXISTS ${db}_restore_tmp WITH (FORCE)"
  psql_admin "CREATE DATABASE ${db}_restore_tmp"
  docker compose exec -T db pg_restore -U kyoubeai -d "${db}_restore_tmp" --exit-on-error "$@" < "$SRC/$dump"
  psql_admin "DROP DATABASE IF EXISTS ${db} WITH (FORCE)"
  psql_admin "ALTER DATABASE ${db}_restore_tmp RENAME TO ${db}"
}

require_db "restore: the 'db' service is not running; start it before restoring"
APP_CID="$(container_id app)" || { echo "restore: no 'app' container in this compose project — bring the stack up first" >&2; exit 1; }
PROJECT="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$APP_CID" | tr -d '\r')"
# The image tar runs in: the app container's own (the image this restore will start; on a fresh host, the one
# `docker compose up` created it from), or KYOUBE_BACKUP_IMAGE, downloaded when it is not on this machine. Either way it
# must run tar and gzip before the app is stopped.
TAR_IMAGE="$(backup_tar_image "$APP_CID")"
[[ -z "${KYOUBE_BACKUP_IMAGE:-}" ]] || docker image inspect "$TAR_IMAGE" >/dev/null 2>&1 || docker pull "$TAR_IMAGE" >&2
require_tar_image restore "$TAR_IMAGE"

# 1. Verify, then stop the app so nothing writes while the state is replaced.
echo "restore: verifying $SRC"
sha256_check "$SRC"
# Databases only migrate forward: data a newer release wrote must not be put under an older image. The image is the
# one the app container was created from (update.sh --rollback recreates it on the old image before it calls this).
if [[ -f "$SRC/MANIFEST" ]]; then
  BACKUP_VER="$(env_get "$SRC/MANIFEST" kyoubeai_version)"
  IMAGE_VER="$(container_env "$APP_CID" KYOUBE_VERSION)"
  rc=0; version_newer "$BACKUP_VER" "$IMAGE_VER" || rc=$?
  # On data from 1.19.0 on, an older image finds the skill versions that did not come with the core without their
  # files: the core moved those files out of the database.
  FLOOR_NOTE=""
  if below_floor "$IMAGE_VER" && data_past_floor "$SRC"; then FLOOR_NOTE=" $KYOUBE_FLOOR_WHY (the skill contents are in the core's file storage, which the older image does not open)."; fi
  case "$rc" in
    0)
      if [[ "$FORCE_VERSION" == 1 ]]; then
        echo "restore: warning: the backup is from KyoubeAI $BACKUP_VER, newer than the image here ($IMAGE_VER); going on because of --force-version.$FLOOR_NOTE" >&2
      else
        echo "restore: the backup is from KyoubeAI $BACKUP_VER, but the image that would be started is $IMAGE_VER." >&2
        echo "restore: its databases were migrated by the newer release and an older image cannot read them.$FLOOR_NOTE Update the image first (./update.sh), or pass --force-version to restore anyway." >&2
        exit 1
      fi ;;
    2) echo "restore: warning: cannot compare the backup's version (${BACKUP_VER:-none}) with the image's (${IMAGE_VER:-none}); going on" >&2 ;;
  esac
else
  echo "restore: warning: this backup has no MANIFEST (it was made by an older backup.sh), so its version is not checked" >&2
fi
echo "restore: overwriting project '$PROJECT' from $SRC"
docker compose stop app

# 2. Roles before databases. A role that already exists (the `kyoube` login role
#    on a same-cluster restore, or on a fresh cluster where postgres-init has
#    just created it) reports "already exists" and is skipped, which is why this
#    one file runs with ON_ERROR_STOP=0.
echo "restore: restoring the kyoube cluster roles"
docker compose exec -T db psql -U kyoubeai -d postgres -v ON_ERROR_STOP=0 -f - < "$SRC/roles.sql"
# roles.sql carries no password (backup.sh dumps with --no-role-passwords), so
# re-apply the one this deployment is configured with. The value is read inside
# the container from the db service's own KYOUBE_DB_PASSWORD, by psql itself
# (\getenv), exactly as docker/postgres-init/01-kyoube.sh does, so it is on
# no command line and never reaches the host's process list or this script's output.
echo "restore: re-applying the kyoube role password from the db container environment"
docker compose exec -T db sh -c \
  ': "${KYOUBE_DB_PASSWORD:?KYOUBE_DB_PASSWORD is not set in the db container}"; exec psql -U kyoubeai -d postgres -q -v ON_ERROR_STOP=1 -f -' <<'SQL'
\getenv pw KYOUBE_DB_PASSWORD
ALTER ROLE kyoube PASSWORD :'pw';
SQL

# 2b. Prove the roles landed, while both databases are still untouched.
#     roles.sql runs with ON_ERROR_STOP=0, so psql exits 0 even if every one of
#     its statements failed; and a backup whose filter matched nothing is a file
#     with only the three header comments in it. Either way the failure would
#     otherwise surface much later and much more obscurely, as company schemas
#     restored under the kyoubeai superuser.
#
#     Checking only for `kyoube` would not be enough: postgres-init creates that
#     role on any fresh volume, so it is present whether or not roles.sql did
#     anything. Every role the file declares has to exist -- the kyoube_c_<hex>
#     company roles are the ones that carry schema ownership.
EXPECTED_ROLES="$(awk '/^CREATE ROLE "?[a-z0-9_]+"?;$/ { name = $3; gsub(/[";]/, "", name); print name }' "$SRC/roles.sql")"
if [[ -z "$EXPECTED_ROLES" ]]; then
  echo "restore: $SRC/roles.sql declares no roles — it was written before backup.sh gated on the filter, or the filter matched nothing." >&2
  echo "restore: restoring it would hand every company schema to the kyoubeai superuser; take a fresh backup instead." >&2
  exit 1
fi
# Passed as one psql variable rather than generated into the statement: psql
# quotes it as a literal, so nothing from the file is ever parsed as SQL. It is
# set outside the DO block on purpose -- psql does not interpolate variables
# inside a dollar-quoted string.
docker compose exec -T db psql -U kyoubeai -d postgres -q -v ON_ERROR_STOP=1 \
  -v roles="$(printf '%s' "$EXPECTED_ROLES" | tr '\n' ',')" -f - >/dev/null <<'SQL'
SELECT set_config('kyoube.expected_roles', :'roles', false);
DO $$
DECLARE missing text;
BEGIN
  SELECT string_agg(name, ', ') INTO missing
    FROM unnest(string_to_array(current_setting('kyoube.expected_roles'), ',')) AS t(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = t.name);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'roles.sql did not apply: missing role(s) %', missing;
  END IF;
END
$$;
SQL
echo "restore: $(printf '%s\n' "$EXPECTED_ROLES" | wc -l | tr -d ' ') cluster role(s) from roles.sql are present"

# 3. The core database: every object in it belongs to the `kyoubeai`
#    superuser, so --no-owner restores it unchanged and needs no roles.
restore_db kyoubeai "$CORE_DUMP" --no-owner

# 4. The Kyoube database *with* its owners: the superuser can hand each
#    c_<hex> schema and its tables back to the kyoube_c_<hex> role recreated in
#    step 2. Without this the plugin's `SET ROLE` DDL fails after a restore.
restore_db kyoube kyoube.dump
psql_admin "ALTER DATABASE kyoube OWNER TO kyoube"

# 5. CREATE DATABASE grants CONNECT to PUBLIC; docker/postgres-init/01-kyoube.sh
#    revokes it and that ACL is not part of either dump. Re-apply it here.
echo "restore: re-applying the database connect ACLs"
psql_admin "REVOKE CONNECT ON DATABASE kyoubeai FROM PUBLIC"
psql_admin "REVOKE CONNECT ON DATABASE kyoube FROM PUBLIC"

# 6. The home volume: board key, harness credentials, workspaces. Streamed on
#    stdin rather than bind-mounted so the host path needs no sharing with the
#    daemon and MSYS path conversion cannot mangle it on Git Bash. As root, through the image's /bin/sh (not its
#    ENTRYPOINT), so tar puts every owner and mode back, with TAR_SYSTEM_PATH (scripts/lib/host.sh): nothing in the
#    volume's .local/bin runs, least of all on the volume about to be replaced.
echo "restore: replacing the kyoubeai-home volume"
MSYS_NO_PATHCONV=1 docker run --rm -i --volumes-from "$APP_CID" \
  -e "PATH=$TAR_SYSTEM_PATH" --entrypoint /bin/sh --user 0:0 "$TAR_IMAGE" \
  -c 'rm -rf /kyoubeai/..?* /kyoubeai/.[!.]* /kyoubeai/* 2>/dev/null; exec tar xzf - -C /kyoubeai' \
  < "$SRC/$HOME_TGZ"
if [[ "$LEGACY_BACKUP" == "1" ]]; then
  echo "restore: 0.1.x backup — leaving the migration marker so /paperclip stays resolvable"
  MSYS_NO_PATHCONV=1 docker run --rm --volumes-from "$APP_CID" \
    -e "PATH=$TAR_SYSTEM_PATH" --entrypoint /bin/sh --user 0:0 "$TAR_IMAGE" \
    -c 'touch /kyoubeai/.migrated-from-paperclip-home && chown "$(stat -c %u:%g /kyoubeai)" /kyoubeai/.migrated-from-paperclip-home'
fi

docker compose start app
echo "restored from $SRC"
