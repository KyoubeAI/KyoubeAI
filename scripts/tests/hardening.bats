#!/usr/bin/env bats
# Small hardening of the files the stack starts from: what they must contain is checked in the files themselves.

ROOT="$BATS_TEST_DIRNAME/../.."

@test "no script hands the database password to psql on its command line" {
  ! grep -nE -- '-v +pw=' "$ROOT/docker/postgres-init/01-kyoube.sh" "$ROOT/scripts/restore.sh" "$ROOT/scripts/migrate-from-0.1.sh" || false
}

@test "the three scripts that set a database password read it with \\getenv" {
  grep -qF '\getenv pw KYOUBE_DB_PASSWORD' "$ROOT/docker/postgres-init/01-kyoube.sh"
  grep -qF '\getenv pw KYOUBE_DB_PASSWORD' "$ROOT/scripts/restore.sh"
  grep -qF '\getenv pw POSTGRES_PASSWORD' "$ROOT/scripts/migrate-from-0.1.sh"
}

@test "the database image is PostgreSQL 15 or later, which has psql's \\getenv" {
  v="$(sed -n 's/^    image: postgres:\([0-9][0-9]*\).*/\1/p' "$ROOT/docker-compose.yml" | head -1)"
  [ -n "$v" ] && [ "$v" -ge 15 ]
}

@test "the app's healthcheck calls curl by absolute path" {
  grep -F 'test: ["CMD-SHELL", "/usr/bin/curl -fsS http://127.0.0.1:3100/api/health' "$ROOT/docker-compose.yml"
}

@test "the app's healthcheck allows a start as long as KYOUBE_START_TIMEOUT, with the scripts' default, documented in .env.example" {
  grep -Fx '      start_period: "${KYOUBE_START_TIMEOUT:-600}s"' "$ROOT/docker-compose.yml"
  grep -Fx 'KYOUBE_START_TIMEOUT="${KYOUBE_START_TIMEOUT:-600}"' "$ROOT/scripts/lib/host.sh"
  grep -Fx '# KYOUBE_START_TIMEOUT=600' "$ROOT/.env.example"
}

@test "the Dockerfile asserts at build time that everything the container starts by path is there" {
  line="$(grep -F 'test -x /usr/bin/curl' "$ROOT/docker/Dockerfile")"
  for p in /usr/bin/tini /usr/sbin/gosu /usr/local/bin/docker-entrypoint.sh /usr/local/bin/node; do
    [[ "$line" == *"test -x $p"* ]] || { echo "missing test -x $p"; return 1; }
  done
  for p in /app/server/dist/index.js /app/server/node_modules/tsx/dist/loader.mjs; do
    [[ "$line" == *"test -f $p"* ]] || { echo "missing test -f $p"; return 1; }
  done
}
