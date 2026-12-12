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

@test "the database caps each process's private memory at 2 GiB (RLIMIT_DATA), on the db service only" {
  # The db service's block, from its name to the next service.
  db="$(sed -n '/^  db:$/,/^  [a-z]*:$/p' "$ROOT/docker-compose.yml")"
  printf '%s\n' "$db" | grep -Fx '    ulimits:'
  printf '%s\n' "$db" | grep -Fx '      data:'
  printf '%s\n' "$db" | grep -Fx '        soft: 2147483648'
  printf '%s\n' "$db" | grep -Fx '        hard: 2147483648'
  [ "$(grep -c '^    ulimits:$' "$ROOT/docker-compose.yml")" -eq 1 ]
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

# service_key SERVICE KEY: the value of a two-level key (`    KEY: value`) inside a compose service.
service_key() {
  awk -v svc="$1" -v key="$2" '
    /^  [a-z]+:$/ { in_svc = ($1 == svc ":") }
    in_svc && index($0, "    " key ": ") == 1 { print substr($0, length(key) + 7); exit }
  ' "$ROOT/docker-compose.yml"
}

@test "the app restarts after any exit, which the core 2026.1117.0 relies on when it loses its instance lease" {
  # The core exits with code 1 when it loses its lease while holding work; only a supervisor brings it back.
  # `no` and `on-failure:N` (a cap) would leave the instance down.
  [ "$(service_key app restart)" = "unless-stopped" ]
  [ "$(service_key db restart)" = "unless-stopped" ]
}

# The compose `environment` block is an allowlist: a core setting that is not in it cannot be set from .env.
# name=default as the core reads them (core 2026.1117.0, server/dist/config.js and the services that read process.env).
CORE_PASSTHROUGHS="PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS=1 PAPERCLIP_WORKSPACE_COMPACTION_ENABLED=true PAPERCLIP_WORKSPACE_COMPACTION_DELAY_HOURS=1 PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED=true PAPERCLIP_CONTROLLER_INSTANCE_LEASE=on"

@test "each core 2026.1117.0 setting an operator may need is passed through empty (the core's default), shown commented with its default in .env.example, and listed in docs/operations.md" {
  for pair in $CORE_PASSTHROUGHS; do
    name="${pair%%=*}"; default="${pair#*=}"
    grep -Fx "      $name: \${$name:-}" "$ROOT/docker-compose.yml" || { echo "compose: $name"; return 1; }
    grep -Fx "# $name=$default" "$ROOT/.env.example" || { echo ".env.example: $name"; return 1; }
    grep -F "\`$name\`" "$ROOT/docs/operations.md" >/dev/null || { echo "operations.md: $name"; return 1; }
  done
}

@test "the core's settings that .env.example only shows commented are not set to a value there" {
  for pair in $CORE_PASSTHROUGHS; do
    ! grep -E "^${pair%%=*}=" "$ROOT/.env.example" || { echo "${pair%%=*} is active in .env.example"; return 1; }
  done
}

@test "KYOUBE_CLASSIC_LAYOUT reaches the app's environment, unset meaning on, and .env.example shows it" {
  grep -Fx '      KYOUBE_CLASSIC_LAYOUT: ${KYOUBE_CLASSIC_LAYOUT:-on}' "$ROOT/docker-compose.yml"
  grep -Fx 'KYOUBE_CLASSIC_LAYOUT=on' "$ROOT/.env.example"
  grep -F '`KYOUBE_CLASSIC_LAYOUT`' "$ROOT/docs/operations.md" >/dev/null
}

@test "KYOUBE_NATIVE_RUNNER is retired: the compose file no longer passes it, .env.example no longer sets it, and docs/operations.md says so" {
  ! grep -F 'KYOUBE_NATIVE_RUNNER' "$ROOT/docker-compose.yml" || { echo "docker-compose.yml still passes KYOUBE_NATIVE_RUNNER"; return 1; }
  ! grep -F 'KYOUBE_NATIVE_RUNNER' "$ROOT/.env.example" || { echo ".env.example still names KYOUBE_NATIVE_RUNNER"; return 1; }
  grep -F '`KYOUBE_NATIVE_RUNNER` is retired' "$ROOT/docs/operations.md" >/dev/null
}

@test "the entrypoint applies the agent runner default after write-config and before the server, and its failure never stops the start" {
  e="$ROOT/docker/entrypoint.sh"
  line="$(grep -n 'run_as_node "$NODE" "$BOOTSTRAP" runner-default || true$' "$e" | cut -d: -f1)"
  config="$(grep -n 'run_as_node "$NODE" "$BOOTSTRAP" write-config$' "$e" | cut -d: -f1)"
  server="$(grep -n '^exec /usr/local/bin/docker-entrypoint.sh' "$e" | cut -d: -f1)"
  [ -n "$line" ] && [ -n "$config" ] && [ -n "$server" ] || { echo "line=$line config=$config server=$server"; return 1; }
  [ "$line" -gt "$config" ] && [ "$line" -lt "$server" ]
  # Not in a background loop: it finishes before the server reads the file.
  ! grep -E 'runner-default.*&' "$e"
}

@test "the entrypoint revokes sql_select's functions from PUBLIC in the Apps database before the server, at every start, and its failure never stops the start" {
  e="$ROOT/docker/entrypoint.sh"
  line="$(grep -n 'run_as_node "$NODE" "$BOOTSTRAP" harden-apps-db || true$' "$e" | cut -d: -f1)"
  server="$(grep -n '^exec /usr/local/bin/docker-entrypoint.sh' "$e" | cut -d: -f1)"
  [ -n "$line" ] && [ -n "$server" ] || { echo "line=$line server=$server"; return 1; }
  [ "$line" -lt "$server" ]
  # Not behind a marker or a flag: it runs on every start, so a restored or upgraded database gets it.
  ! grep -E 'harden-apps-db.*&' "$e"
  [ "$(grep -c 'harden-apps-db' "$e")" -eq 1 ]
}
