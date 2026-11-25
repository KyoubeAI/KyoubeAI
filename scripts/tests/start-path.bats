#!/usr/bin/env bats
# docker/check-start-path.sh, the logic of the Dockerfile's start-path RUN, against fixture copies of the three files it reads.

ROOT="$BATS_TEST_DIRNAME/../.."

setup() {
  T="$BATS_TEST_TMPDIR"
  cp "$ROOT/docker/Dockerfile" "$T/Dockerfile"
  cp "$ROOT/docker/entrypoint.sh" "$T/entrypoint.sh"
  cp "$ROOT/docker-compose.yml" "$T/docker-compose.yml"
}

check() { sh "$ROOT/docker/check-start-path.sh" "$T/Dockerfile" "$T/entrypoint.sh" "$T/docker-compose.yml"; }

@test "the real files pass" {
  run check
  [ "$status" -eq 0 ]
}

@test "a CMD naming dist-runtime fails" {
  sed -i 's#"server/dist/index.js"\]#"server/dist-runtime/index.mjs"]#' "$T/Dockerfile"
  run check
  [ "$status" -ne 0 ]
}

@test "a shell-form CMD fails" {
  sed -i 's#^CMD .*#CMD node --import tsx server/dist/index.js#' "$T/Dockerfile"
  run check
  [ "$status" -ne 0 ]
}

@test "a variable-expanded CMD fails" {
  sed -i 's#^CMD .*#CMD ["/usr/local/bin/node", "$START", "server/dist/index.js"]#' "$T/Dockerfile"
  run check
  [ "$status" -ne 0 ]
}

@test "a lowercase cmd is still counted, so two CMDs fail" {
  echo 'cmd ["/usr/local/bin/node", "server/dist/index.js"]' >> "$T/Dockerfile"
  run check
  [ "$status" -ne 0 ]
}

@test "two CMDs fail" {
  echo 'CMD ["/usr/local/bin/node", "server/dist/index.js"]' >> "$T/Dockerfile"
  run check
  [ "$status" -ne 0 ]
}

@test "no CMD fails" {
  sed -i '/^CMD /d' "$T/Dockerfile"
  run check
  [ "$status" -ne 0 ]
}

@test "an ENTRYPOINT naming dist-runtime fails" {
  sed -i 's#^ENTRYPOINT \[#ENTRYPOINT ["server/dist-runtime/index.mjs", #' "$T/Dockerfile"
  run check
  [ "$status" -ne 0 ]
}

@test "an entrypoint.sh that execs dist-runtime fails" {
  echo 'exec node server/dist-runtime/index.mjs' >> "$T/entrypoint.sh"
  run check
  [ "$status" -ne 0 ]
}

@test "a compose command naming dist-runtime fails" {
  printf '    command: ["node", "server/dist-runtime/index.mjs"]\n' >> "$T/docker-compose.yml"
  run check
  [ "$status" -ne 0 ]
}
