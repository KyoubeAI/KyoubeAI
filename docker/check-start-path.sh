#!/bin/sh
# Build-time check of where the container starts the server (Decision 1 of the
# core 2026.1117 bump plan: keep starting server/dist/index.js; every
# server-side patch targets server/dist, never server/dist-runtime).
# Usage: check-start-path.sh <Dockerfile> <entrypoint.sh> <docker-compose.yml>
# Used by a RUN in docker/Dockerfile and by scripts/tests/start-path.bats, so
# the logic lives only here.
set -eu
dockerfile=$1 entrypoint=$2 compose=$3
fail() { echo "start-path check: $1" >&2; exit 1; }

[ "$(grep -ci '^CMD ' "$dockerfile")" = 1 ] || fail "the Dockerfile must have exactly one CMD"
cmd=$(grep -i '^CMD ' "$dockerfile")
# Exec-form JSON array naming the entry literally: a shell-form or
# variable-expanded CMD is refused rather than passed unread.
printf '%s\n' "$cmd" | grep -Eq '^CMD \[("[^"$]*", *)*"[^"$]*"\]$' || fail "the CMD must be an exec-form JSON array without variables"
printf '%s\n' "$cmd" | grep -Eq '"server/dist/index\.js"' || fail "the CMD must name server/dist/index.js"
grep -Ei '^(ENTRYPOINT|CMD) ' "$dockerfile" | grep -q 'dist-runtime' && fail "an ENTRYPOINT or CMD names dist-runtime"
grep -q 'dist-runtime' "$entrypoint" && fail "docker/entrypoint.sh names dist-runtime"
grep -q 'dist-runtime' "$compose" && fail "docker-compose.yml names dist-runtime"
exit 0
