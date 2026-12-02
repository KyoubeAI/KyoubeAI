#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

setup() {
  # shellcheck source=../lib/host.sh
  . "$BATS_TEST_DIRNAME/../lib/host.sh"
  cd "$BATS_TEST_TMPDIR"
}

@test "version_ge compares dotted versions numerically" {
  version_ge 1.1.0 1.1.0
  version_ge 1.10.0 1.9.9
  version_ge 2 1.99.99
  ! version_ge 1.0.9 1.1.0 || false
  ! version_ge 1.1 1.1.1 || false
}

@test "is_release_version accepts exactly three dot-separated numbers" {
  is_release_version 1.2.3
  is_release_version 10.0.1
  ! is_release_version 1.2 || false
  ! is_release_version v1.2.3 || false
  ! is_release_version 1.2.3-rc1 || false
  ! is_release_version 1.2.3.4 || false
  ! is_release_version abc || false
  ! is_release_version "" || false
}

@test "latest_release picks the newest vX.Y.Z at or above the minimum, ignoring pre-releases and junk" {
  run latest_release 1.1.0 <<< $'v1.0.0\nv1.1.0\nv1.2.0-beta.1\nv1.10.0\nv1.9.3\nnightly\nv1.2.3.4\r'
  [ "$output" = "v1.10.0" ]
  run latest_release 1.1.0 <<< $'v1.0.0\nv1.0.1'
  [ -z "$output" ]
}

@test "env_get reads the last uncommented value, keeps '=' in values and drops CR" {
  printf 'A=1\r\n# B=commented\nC=x=y==\nA=2\r\n' > .env
  [ "$(env_get .env A)" = "2" ]
  [ "$(env_get .env B)" = "" ]
  [ "$(env_get .env C)" = "x=y==" ]
  [ "$(env_get missing.env A)" = "" ]
}

@test "env_set replaces the first line, drops later duplicates, keeps comments, appends when absent, normalises CRLF" {
  printf '# KYOUBE_VERSION=1.0.0\r\nKYOUBE_VERSION=dev\r\nOTHER=1\r\nKYOUBE_VERSION=stale\r\n' > .env
  env_set .env KYOUBE_VERSION 1.1.0
  env_set .env NEW 'a=b c'
  [ "$(cat .env)" = "$(printf '# KYOUBE_VERSION=1.0.0\nKYOUBE_VERSION=1.1.0\nOTHER=1\nNEW=a=b c')" ]
  [ "$(stat -c %a .env 2>/dev/null || stat -f %Lp .env)" = "600" ]
}

@test "env_set on a missing file fails and leaves no temp file behind" {
  run env_set nope.env A 1
  [ "$status" -ne 0 ]
  [ ! -e nope.env ]
  [ -z "$(ls -A)" ]
}

@test "env_keys lists keys, commented or not" {
  printf 'A=1\n# B=2\n  #  C=3\n# prose line, not a key\nlower=4\n' > f
  [ "$(env_keys f)" = "$(printf 'A\nB\nC')" ]
}

@test "env_merge appends only missing keys, each paragraph's comments once, and is idempotent" {
  cat > example <<'EXAMPLE'
# ---- Secrets ----
A=
B=

# Trusted host: explained here.
KYOUBE_TRUSTED_RUNTIME_HOST=auto

# ---- Optional ----
# OPT=value
EXAMPLE
  printf 'A=secret\nB=secret\n' > .env
  run env_merge example .env 1.1.0
  [ "$output" = "$(printf 'KYOUBE_TRUSTED_RUNTIME_HOST\nOPT')" ]
  [ "$(env_get .env KYOUBE_TRUSTED_RUNTIME_HOST)" = "auto" ]
  grep -qx '# Added by update to 1.1.0' .env
  [ "$(grep -c '# Trusted host: explained here.' .env)" -eq 1 ]
  grep -qx '# OPT=value' .env
  [ "$(env_get .env A)" = "secret" ]
  run env_merge example .env 1.1.0
  [ -z "$output" ]
  [ "$(grep -c 'Added by update' .env)" -eq 1 ]
}

@test "env_merge never re-adds a key the user only has commented out" {
  printf '# ---- x ----\nFOO=1\n' > example
  printf '# FOO=my note\n' > .env
  run env_merge example .env 1.1.0
  [ -z "$output" ]
}

@test "env_unused lists keys the new example no longer mentions" {
  printf 'A=\n# B=\n' > example
  printf 'A=1\nB=2\nOLD=3\n' > .env
  [ "$(env_unused example .env)" = "OLD" ]
}

@test "normalize_project_name follows compose's rules" {
  [ "$(normalize_project_name 'KyoubeAI')" = "kyoubeai" ]
  [ "$(normalize_project_name 'My-AI-Stack')" = "my-ai-stack" ]
  [ "$(normalize_project_name '_My App.v2')" = "myappv2" ]
}

# fake_docker SCRIPT: a docker on PATH that runs SCRIPT (sh) with its arguments.
fake_docker() {
  mkdir -p "$BATS_TEST_TMPDIR/bin"
  printf '#!/bin/sh\n%s\n' "$1" > "$BATS_TEST_TMPDIR/bin/docker"
  chmod +x "$BATS_TEST_TMPDIR/bin/docker"
  PATH="$BATS_TEST_TMPDIR/bin:$PATH"
}

@test "resolve_project_name without a docker that answers: shell variable, then .env, then the folder name" {
  fake_docker 'exit 1'
  mkdir -p "My-Stack"; printf 'X=1\n' > My-Stack/.env
  [ "$(COMPOSE_PROJECT_NAME= resolve_project_name "$PWD/My-Stack")" = "my-stack" ]
  printf 'COMPOSE_PROJECT_NAME=pinned\n' >> My-Stack/.env
  [ "$(COMPOSE_PROJECT_NAME= resolve_project_name "$PWD/My-Stack")" = "pinned" ]
  [ "$(COMPOSE_PROJECT_NAME=fromshell resolve_project_name "$PWD/My-Stack")" = "fromshell" ]
}

@test "resolve_project_name takes the name docker compose config resolves, a top-level name: included" {
  # compose prints the resolved project first; a `name:` in an override file is part of what it resolves
  fake_docker '[ "$*" = "compose config" ] || exit 1; printf "name: from-override\r\nservices:\n  app:\n    image: x\n"'
  mkdir -p "My-Stack"; printf 'X=1\n' > My-Stack/.env
  [ "$(COMPOSE_PROJECT_NAME= resolve_project_name "$PWD/My-Stack")" = "from-override" ]
}

@test "env helpers read and write export KEY=value lines, keeping the export" {
  printf 'export KYOUBE_PORT=3200\nexport  A=1\n# export B=2\n' > .env
  [ "$(env_get .env KYOUBE_PORT)" = "3200" ]
  [ "$(env_get .env A)" = "1" ]
  [ "$(env_get .env B)" = "" ]
  [ "$(env_keys .env)" = "$(printf 'A\nB\nKYOUBE_PORT')" ]
  env_set .env KYOUBE_PORT 3300
  [ "$(cat .env)" = "$(printf 'export KYOUBE_PORT=3300\nexport  A=1\n# export B=2')" ]
  # env_merge sees the exported key as present, so it never appends the example's default after it
  printf 'KYOUBE_PORT=3100\nNEW=1\n' > example
  run env_merge example .env 1.1.0
  [ "$output" = "NEW" ]
  [ "$(env_get .env KYOUBE_PORT)" = "3300" ]
  [ -z "$(env_unused example .env | grep -x KYOUBE_PORT || true)" ]
}

@test "sha256_sums and sha256_check work with shasum alone, as on macOS" {
  command -v shasum >/dev/null || skip "shasum needed"
  mkdir -p only bk
  for tool in shasum perl; do ln -s "$(command -v "$tool")" "only/$tool"; done
  printf 'data\n' > bk/a.dump
  (cd bk && PATH="$BATS_TEST_TMPDIR/only" sha256_sums a.dump > SHA256SUMS)
  [ "$(cut -d' ' -f1 bk/SHA256SUMS)" = "$(sha256sum bk/a.dump | cut -d' ' -f1)" ]
  PATH="$BATS_TEST_TMPDIR/only" sha256_check bk
  # sha256sum checks what shasum wrote, and a changed file fails both
  sha256_check bk
  echo more >> bk/a.dump
  ! PATH="$BATS_TEST_TMPDIR/only" sha256_check bk || false
  ! sha256_check bk || false
}

@test "gen_secret is 64 lowercase hex characters" {
  [[ "$(gen_secret)" =~ ^[0-9a-f]{64}$ ]]
}

@test "url helpers" {
  [ "$(url_set_port http://localhost:3100 3198)" = "http://localhost:3198" ]
  [ "$(url_set_port http://localhost/app 3198)" = "http://localhost:3198/app" ]
  [ "$(url_origin https://kyoube.example.com:8443/x/y)" = "https://kyoube.example.com:8443" ]
  is_loopback_url http://localhost:3100
  is_loopback_url http://127.0.0.1
  ! is_loopback_url https://kyoube.example.com || false
}

@test "valid_url accepts http(s) addresses and refuses a bare port or host" {
  valid_url http://localhost:3300
  valid_url http://127.0.0.1
  valid_url https://kyoube.example.com
  valid_url https://kyoube.example.com:8443/app
  ! valid_url 3300 || false
  ! valid_url localhost:3300 || false
  ! valid_url kyoube.example.com || false
  ! valid_url ftp://kyoube.example.com || false
  ! valid_url http:// || false
  ! valid_url http://:3300 || false
  ! valid_url http://localhost:99999 || false
  ! valid_url http://localhost:abc || false
  ! valid_url "http://local host" || false
  ! valid_url "" || false
}

@test "split_image_ref splits at the tag, not a registry port" {
  [ "$(split_image_ref kyoubeai:smoke)" = "kyoubeai smoke" ]
  [ "$(split_image_ref localhost:5000/kyoube/app:9.9.0)" = "localhost:5000/kyoube/app 9.9.0" ]
}

@test "port_in_use sees a listening port" {
  command -v python3 >/dev/null || skip "python3 needed to open a port"
  python3 -c 'import socket,time; s=socket.socket(); s.bind(("127.0.0.1",0)); s.listen(); print(s.getsockname()[1], flush=True); time.sleep(5)' > port.txt &
  sleep 1
  port_in_use "$(cat port.txt)"
  kill $!
}

@test "confirm says yes under YES=1 without reading" {
  YES=1 confirm "Proceed?"
}

@test "record_source_build notes the commit and the image id of a source build, and survives a missing docker" {
  git init -q repo && cd repo
  git -c user.name=t -c user.email=t@t commit -q --allow-empty -m one
  mkdir -p "$BATS_TEST_TMPDIR/bin"
  printf '#!/bin/sh\necho "sha256:built"\n' > "$BATS_TEST_TMPDIR/bin/docker"
  chmod +x "$BATS_TEST_TMPDIR/bin/docker"
  PATH="$BATS_TEST_TMPDIR/bin:$PATH" record_source_build kyoubeai:dev
  [ "$(env_get "$KYOUBE_BUILT" commit)" = "$(git rev-parse HEAD)" ]
  [ "$(env_get "$KYOUBE_BUILT" image)" = "sha256:built" ]
  # a second build replaces the record
  git -c user.name=t -c user.email=t@t commit -q --allow-empty -m two
  PATH="$BATS_TEST_TMPDIR/bin:$PATH" record_source_build kyoubeai:dev
  [ "$(env_get "$KYOUBE_BUILT" commit)" = "$(git rev-parse HEAD)" ]
  [ "$(grep -c '^commit=' "$KYOUBE_BUILT")" = 1 ]
  # no docker answer: the commit is still recorded, the image id is empty (update.sh then compares times)
  printf '#!/bin/sh\nexit 1\n' > "$BATS_TEST_TMPDIR/bin/docker"
  PATH="$BATS_TEST_TMPDIR/bin:$PATH" record_source_build kyoubeai:dev
  [ "$(env_get "$KYOUBE_BUILT" commit)" = "$(git rev-parse HEAD)" ]
  [ -z "$(env_get "$KYOUBE_BUILT" image)" ]
}

@test "check_start_timeout accepts a whole number of seconds and the default is 600" {
  [ "$KYOUBE_START_TIMEOUT" = 600 ]
  KYOUBE_START_TIMEOUT=900 check_start_timeout
}

@test "check_start_timeout takes the value from .env when the shell does not set it" {
  printf 'KYOUBE_START_TIMEOUT=1200\n' > .env
  run check_start_timeout
  [ "$status" -eq 0 ]
  [ -z "$output" ]
  check_start_timeout
  [ "$KYOUBE_START_TIMEOUT" = 1200 ]
  printf 'KYOUBE_START_TIMEOUT=0900\n' > .env
  check_start_timeout
  [ "$KYOUBE_START_TIMEOUT" = 900 ]
}

@test "check_start_timeout refuses a value from .env that is not a positive whole number, naming the variable" {
  printf 'KYOUBE_START_TIMEOUT=soon\n' > .env
  run check_start_timeout
  [ "$status" -ne 0 ]
  [[ "$output" == *"KYOUBE_START_TIMEOUT"* ]]
}

@test "check_start_timeout keeps the shell's value, and says in one line to put it in .env when .env differs" {
  for case in "1200|900|1200" "|900|the default 600" "0900|900|" "|600|" "1200|1200|"; do
    IFS='|' read -r saved shell named <<< "$case"
    if [ -n "$saved" ]; then printf 'KYOUBE_START_TIMEOUT=%s\n' "$saved" > .env; else rm -f .env; fi
    run bash -c 'KYOUBE_START_TIMEOUT="$2"; . "$1"; check_start_timeout; echo "waits $KYOUBE_START_TIMEOUT"' _ "$BATS_TEST_DIRNAME/../lib/host.sh" "$shell"
    [ "$status" -eq 0 ] || { echo "$case: $output"; return 1; }
    [ "${lines[${#lines[@]}-1]}" = "waits $shell" ] || { echo "$case: $output"; return 1; }
    if [ -n "$named" ]; then
      [ "${#lines[@]}" -eq 2 ] || { echo "$case: $output"; return 1; }
      [[ "${lines[0]}" == *"KYOUBE_START_TIMEOUT=$shell in .env"* && "${lines[0]}" == *"$named"* ]] || { echo "$case: $output"; return 1; }
    else
      [ "${#lines[@]}" -eq 1 ] || { echo "$case: $output"; return 1; }
    fi
  done
  [ "$(cat .env)" = "KYOUBE_START_TIMEOUT=1200" ]
}

@test "check_start_timeout refuses a value that is not a positive whole number, naming the variable" {
  for bad in abc 10s -5 0 "" 1.5 "6 00"; do
    KYOUBE_START_TIMEOUT="$bad" run check_start_timeout
    [ "$status" -ne 0 ] || { echo "accepted '$bad'"; return 1; }
    [[ "$output" == *"KYOUBE_START_TIMEOUT"* ]]
  done
}

@test "version_newer compares dotted versions field by field, as numbers" {
  version_newer 1.18.10 1.18.3
  version_newer 2.0.0 1.99.99
  version_newer 1.2.1 1.2
  ! version_newer 1.18.3 1.18.10 || false
  ! version_newer 1.2.0 1.2.0 || false
  ! version_newer 1.2 1.2.0 || false
}

@test "version_newer returns 2 when either version is missing or is not dotted numbers" {
  for pair in "1.2.3 dev" "dev 1.2.3" "1.2.3 " " 1.2.3" "1.2.x 1.2.3" "1.2.3-rc1 1.2.3" "unknown unknown" "1..3 1.2.3"; do
    set +e
    # shellcheck disable=SC2086
    version_newer ${pair% *} "${pair#* }"
    rc=$?
    set -e
    [ "$rc" = 2 ] || { echo "'$pair' gave $rc"; return 1; }
  done
}

@test "container_env reads one variable of a container's environment, and nothing when it is not set" {
  docker() { printf 'PATH=/usr/bin\nKYOUBE_VERSION=1.18.2\nPAPERCLIP_BUILD_VERSION=v2026.1023.0-0-gabc\nEMPTY=\n'; }
  [ "$(container_env cid KYOUBE_VERSION)" = "1.18.2" ]
  [ "$(container_env cid PAPERCLIP_BUILD_VERSION)" = "v2026.1023.0-0-gabc" ]
  [ -z "$(container_env cid KYOUBE_VER)" ]
  [ -z "$(container_env cid MISSING)" ]
}

@test "check_start_timeout makes the value plain decimal: a leading zero is not octal" {
  for pair in "09 9" "0600 600" "45 45" "600 600" "0012 12"; do
    KYOUBE_START_TIMEOUT="${pair% *}"
    check_start_timeout
    [ "$KYOUBE_START_TIMEOUT" = "${pair#* }" ] || { echo "'${pair% *}' became '$KYOUBE_START_TIMEOUT'"; return 1; }
    [ $((KYOUBE_START_TIMEOUT / 60)) -ge 0 ]
  done
}

# docker_log_stub SCRIPT: a docker on PATH that logs each call to $BATS_TEST_TMPDIR/calls, then runs SCRIPT (sh) with
# its arguments; and a sleep that only logs.
docker_log_stub() {
  fake_docker "echo \"\$*\" >> \"$BATS_TEST_TMPDIR/calls\"; $1"
  printf '#!/bin/sh\necho "sleep $*" >> "%s/calls"\n' "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/bin/sleep"
  chmod +x "$BATS_TEST_TMPDIR/bin/sleep"
}

@test "pull_image announces each try with its number, waits five seconds between tries, and dies with the failure after the third" {
  docker_log_stub 'exit 1'
  run pull_image reg.example/kyoubeai:1.2.0 "==> downloading reg.example/kyoubeai:1.2.0 (attempt %s of 3)" "could not download it"
  [ "$status" -eq 1 ]
  [ "${lines[0]}" = "==> downloading reg.example/kyoubeai:1.2.0 (attempt 1 of 3)" ]
  [ "${lines[1]}" = "==> downloading reg.example/kyoubeai:1.2.0 (attempt 2 of 3)" ]
  [ "${lines[2]}" = "==> downloading reg.example/kyoubeai:1.2.0 (attempt 3 of 3)" ]
  [ "${lines[3]}" = "error: could not download it" ]
  [ "$(cat "$BATS_TEST_TMPDIR/calls")" = "$(printf 'pull reg.example/kyoubeai:1.2.0\nsleep 5\npull reg.example/kyoubeai:1.2.0\nsleep 5\npull reg.example/kyoubeai:1.2.0')" ]
}

@test "pull_image stops at the first try that works, and says its line as it is apart from the %s" {
  docker_log_stub '[ "$(grep -c "^pull" "'"$BATS_TEST_TMPDIR"'/calls")" -ge 2 ]'
  run pull_image x:1 'try %s: 100%d \n' "never said"
  [ "$status" -eq 0 ]
  [ "$output" = "$(printf '%s\n' 'try 1: 100%d \n' 'try 2: 100%d \n')" ]
  [ "$(grep -c '^pull x:1$' "$BATS_TEST_TMPDIR/calls")" = 2 ]
  [ "$(grep -c '^sleep 5$' "$BATS_TEST_TMPDIR/calls")" = 1 ]
}

@test "start_and_wait waits KYOUBE_START_TIMEOUT for a healthy stack, and on failure prints the app's last log lines on stderr and dies" {
  docker_log_stub 'exit 0'
  KYOUBE_START_TIMEOUT=900 start_and_wait "never said"
  [ "$(cat "$BATS_TEST_TMPDIR/calls")" = "compose up -d --no-build --wait --wait-timeout 900" ]
  : > "$BATS_TEST_TMPDIR/calls"
  docker_log_stub 'case "$*" in "compose up "*) exit 1 ;; "compose logs "*) echo "app log line" ;; esac'
  run --separate-stderr start_and_wait "it did not come up"
  [ "$status" -eq 1 ]
  [ -z "$output" ]
  [ "$stderr" = "$(printf 'app log line\nerror: it did not come up')" ]
  [ "$(cat "$BATS_TEST_TMPDIR/calls")" = "$(printf 'compose up -d --no-build --wait --wait-timeout 600\ncompose logs --tail 50 app')" ]
}

@test "post_start_check runs a quiet agent-rules pass, then doctor as node, and returns doctor's status" {
  docker_log_stub 'case "$*" in *"agent-rules --once") echo "pass output"; exit 1 ;; *" doctor") echo "FAIL something"; exit 3 ;; esac'
  run post_start_check
  [ "$status" -eq 3 ]
  [ "$output" = "FAIL something" ]
  [ "$(cat "$BATS_TEST_TMPDIR/calls")" = "$(printf 'compose exec -T -u node app kyoube agent-rules --once\ncompose exec -T -u node app kyoube doctor')" ]
}

@test "head_release_tag names the newest release tag on HEAD, and nothing for a pre-release, no tag or no repository" {
  head_release_tag > none.txt
  [ ! -s none.txt ]
  git init -q repo && cd repo
  git -c user.name=t -c user.email=t@t commit -q --allow-empty -m one
  [ -z "$(head_release_tag)" ]
  git tag v1.2.0-rc1
  git tag v1.0.0
  [ -z "$(head_release_tag)" ]
  git tag v1.2.0
  git tag v1.10.0
  [ "$(head_release_tag)" = v1.10.0 ]
  git -c user.name=t -c user.email=t@t commit -q --allow-empty -m two
  [ -z "$(head_release_tag)" ]
}

@test "container_id prints a service's container, stopped too, and fails quietly when there is none" {
  docker_log_stub '[ "$*" = "compose ps -aq app" ] && printf "abc123\r\ndef456\r\n"; exit 0'
  [ "$(container_id app)" = abc123 ]
  run container_id db
  [ "$status" -eq 1 ]
  [ -z "$output" ]
}

@test "require_db exits 1 with the caller's line on stderr unless db is running" {
  docker_log_stub 'exit 0'
  run --separate-stderr require_db "backup: the 'db' service is not running; start it before backing up"
  [ "$status" -eq 1 ]
  [ "$stderr" = "backup: the 'db' service is not running; start it before backing up" ]
  [ "$(cat "$BATS_TEST_TMPDIR/calls")" = "compose ps -q db" ]
  docker_log_stub '[ "$*" = "compose ps -q db" ] && printf "db123\r\n"; exit 0'
  run require_db "never said"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "require_tar_image checks the image with an absolute shell and a fixed PATH, without MSYS path rewriting, and names it when it cannot" {
  fake_docker "echo \"MSYS_NO_PATHCONV=\${MSYS_NO_PATHCONV:-unset} \$*\" >> \"$BATS_TEST_TMPDIR/calls\"; exit \${STUB_STATUS:-0}"
  require_tar_image backup sha256:appimage
  [ "$(cat "$BATS_TEST_TMPDIR/calls")" = "MSYS_NO_PATHCONV=1 run --rm -e PATH=/usr/sbin:/usr/bin:/sbin:/bin --entrypoint /bin/sh --user 0:0 sha256:appimage -c command -v tar && command -v gzip" ]
  STUB_STATUS=127 run --separate-stderr require_tar_image restore sha256:appimage
  [ "$status" -eq 1 ]
  [[ "$stderr" == "restore: cannot run tar and gzip in the app container's image (sha256:appimage); nothing was changed."* ]]
}
