#!/usr/bin/env bats
# scripts/check-pins.sh against copies of the files it reads. scripts/bump-core.sh ends with it, and CI runs it.

setup() {
  repo="$BATS_TEST_DIRNAME/../.."
  root="$BATS_TEST_TMPDIR/repo"
  mkdir -p "$root/docker/core-patches" "$root/scripts/lib"
  cp "$repo/docker/Dockerfile" "$root/docker/"
  cp "$repo/docker/core-patches/patches.mjs" "$root/docker/core-patches/"
  cp "$repo/scripts/check-pins.sh" "$repo/scripts/smoke.env" "$root/scripts/"
  cp "$repo/scripts/lib/host.sh" "$root/scripts/lib/"
  cp "$repo/.env.example" "$repo/docker-compose.yml" "$repo/pnpm-lock.yaml" "$root/"
  for pkg in "$repo"/plugins/*/package.json; do
    dir="$root/plugins/$(basename "$(dirname "$pkg")")"
    mkdir -p "$dir"
    cp "$pkg" "$dir/"
  done
}

@test "the repository's own pins pass" {
  run bash "$root/scripts/check-pins.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"pins consistent"* ]]
}

@test "a plugin SDK behind the core fails" {
  jq '.dependencies["@paperclipai/plugin-sdk"] = "2026.1.0"' "$root/plugins/kyoube-apps/package.json" > "$root/new.json"
  mv "$root/new.json" "$root/plugins/kyoube-apps/package.json"
  run bash "$root/scripts/check-pins.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"PIN MISMATCH"*"kyoube-apps"* ]]
}

@test "a zod from before 4.6.6 fails, also when a new core's plugin SDK brings it" {
  for old in 4.6.5 4.5.4 3.25.76 4.6.6-beta.1; do
    cp "$BATS_TEST_DIRNAME/../../pnpm-lock.yaml" "$root/pnpm-lock.yaml"
    printf '\n  zod@%s: {}\n' "$old" >> "$root/pnpm-lock.yaml"
    run bash "$root/scripts/check-pins.sh"
    [ "$status" -eq 1 ] || { echo "$old passed"; return 1; }
    [[ "$output" == *"zod $old"* ]]
  done
}

@test "a later zod passes" {
  sed -i.bak -E 's/zod@4\.[0-9.]+/zod@4.10.0/' "$root/pnpm-lock.yaml"
  run bash "$root/scripts/check-pins.sh"
  [ "$status" -eq 0 ]
}

@test "a lockfile with no zod fails rather than passing unread" {
  sed -i.bak '/zod@/d' "$root/pnpm-lock.yaml"
  run bash "$root/scripts/check-pins.sh"
  [ "$status" -eq 1 ]
}
