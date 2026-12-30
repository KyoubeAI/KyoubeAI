#!/bin/sh
# KyoubeAI container entrypoint. Prepares Kyoube state, starts the plugin
# bootstrap watcher, then hands over to the core image's own entrypoint unchanged.
set -e

BOOTSTRAP=/opt/kyoube/bootstrap/dist/kyoube.mjs
home_dir="${PAPERCLIP_HOME:-/kyoubeai}"
MARKER="$home_dir/.migrated-from-paperclip-home"

# The image's PATH puts /kyoubeai/.local/bin, where people install their own
# programs, first. Nothing before the server starts may run one of those: a
# node, chown or gosu installed there would otherwise run here (as root, until
# the core's entrypoint drops to node) and could stop the container starting.
# This script and the core's entrypoint use the core image's own PATH; the
# server gets the full one back, for its agents.
SERVER_PATH="$PATH"
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
NODE=/usr/local/bin/node

mkdir -p "$home_dir/kyoube" "$home_dir/.hermes"
if [ "$(id -u)" -eq 0 ]; then
  chown node:node "$home_dir" "$home_dir/kyoube" "$home_dir/.hermes" 2>/dev/null || true
  # System packages people installed with apt live in the container's own
  # filesystem, which a recreate throws away. apt-record kept their names on
  # the volume; this puts them back before the server or any agent runs, and
  # never fails the start (docker/system/apt-restore).
  /usr/local/lib/kyoube/apt-restore || true
  # An install migrated from 0.1.x (home at /paperclip) can still hold absolute
  # /paperclip/... paths in the core database, adapter configs and harness
  # state. scripts/migrate-from-0.1.sh leaves a marker; while it exists the old
  # path stays resolvable. Deleting the marker removes the link at the next
  # start (`kyoube doctor` says when that is safe).
  if [ -f "$MARKER" ]; then
    [ -e /paperclip ] || ln -s "$home_dir" /paperclip
  elif [ -L /paperclip ]; then
    rm -f /paperclip
  fi
  run_as_node() { /usr/sbin/gosu node "$@"; }
else
  run_as_node() { "$@"; }
fi

# Whether the core treats this container as a trusted runtime host
# (KYOUBE_TRUSTED_RUNTIME_HOST, docker-compose.yml). A public instance needs it
# for subscription sign-in from Connections and for local MCP tools. `auto`
# trusts it under its own hostname, which the core already uses as the runtime
# supervisor's host id, so nothing but the trust changes. Empty turns it off,
# and a value set directly by an override wins.
# The hostname is read from the environment Docker gives the container, as the
# core reads it (process.env.HOSTNAME), not from a shell variable.
if [ -z "${PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST+set}" ]; then
  case "${KYOUBE_TRUSTED_RUNTIME_HOST-auto}" in
    auto)
      host_id="$(printenv HOSTNAME || true)"
      export PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST="${host_id:-local-host}"
      ;;
    "") ;;
    *) export PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST="$KYOUBE_TRUSTED_RUNTIME_HOST" ;;
  esac
fi

# Retire the old user CLI before any agent starts. Keep the home and logins.
run_as_node "$NODE" /usr/local/lib/kyoube/retire-codex.mjs
run_as_node "$NODE" "$BOOTSTRAP" write-config
( run_as_node /usr/bin/flock -n /opt/kyoube/harnesses/codex/watch.lock "$NODE" "$BOOTSTRAP" harness watch & )

# KyoubeAI's default for the core's native agent runner (docs/operations.md): on.
# Where KyoubeAI 1.19 to 1.22 turned it off, this turns it back on once and
# records that, so an admin's later choice stands; new agents keep the CLI
# adapters through a standing core patch. The core reads adapter-settings.json
# once, when the server starts, so this runs before it, in the foreground.
# It never stops the start: on a failure it logs one line and the server starts.
run_as_node "$NODE" "$BOOTSTRAP" runner-default || true

# sql_select's isolation at the database (SECURITY.md, "Read-only SQL"): revokes
# from PUBLIC, in the Apps database only, the built-in functions a company's
# statement must not reach, with the core's superuser DATABASE_URL, which the
# plugin does not have. At every start, before the server; idempotent. It never
# stops the start: on a failure it logs one line, and `kyoube doctor` fails its
# "apps sql isolation" line until a start succeeds.
run_as_node "$NODE" "$BOOTSTRAP" harden-apps-db || true

if [ "${KYOUBE_BOOTSTRAP_DISABLED:-0}" != "1" ]; then
  # Double-fork through a subshell so the watcher is re-parented to PID 1 (tini)
  # and reaped there. Backgrounding it directly would make it a child of this
  # shell, whose PID the `exec` below hands to the core server — leaving a
  # long-lived node process the server never waits on.
  ( run_as_node "$NODE" "$BOOTSTRAP" ensure-plugins --watch & )
fi

# Keeps the agent working rules in force (docs/agent-rules.md): one pass a
# minute for the life of the container, as node, whatever
# KYOUBE_BOOTSTRAP_DISABLED is set to (that stops only the plugin watcher). With
# KYOUBE_AGENT_RULES=off it syncs only user groups (docs/groups.md). It waits
# for a board key.
# Double-forked for the same reason as the watcher above.
( run_as_node "$NODE" "$BOOTSTRAP" agent-rules --watch & )

# Keeps the user list the Licence page shows fresh (docs/licensing.md): one read
# of the core's users a minute, as node, written to
# /kyoubeai/kyoube/license-users.json. Enforcement doesn't depend on it; the
# core's sign-up hook counts live. Double-forked like the loops above.
( run_as_node "$NODE" "$BOOTSTRAP" license --watch & )

# Puts each person on the Classic layout once, the first time it sees them
# (docs/operations.md): one pass a minute, as node. A person's own later choice
# stays. KYOUBE_CLASSIC_LAYOUT=off ends it at start. Double-forked like the loops above.
( run_as_node "$NODE" "$BOOTSTRAP" layout --watch & )

# KyoubeAI is never a cloud tenant. The core's cloud-tenant path creates `user`
# rows directly, without the licensing hook (docs/licensing.md), so clear it.
unset PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN

# The core's entrypoint (root: remaps and chowns, then gosu to node) runs on the
# image's PATH like everything above; `env` hands the server the full one.
exec /usr/local/bin/docker-entrypoint.sh /usr/bin/env PATH="$SERVER_PATH" "$@"
