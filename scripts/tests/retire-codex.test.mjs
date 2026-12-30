import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { retireCodex } from "../../docker/system/retire-codex.mjs";

async function setup(t) {
  const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(home + "/.local/bin", { recursive: true });
  await mkdir(home + "/.codex");
  await writeFile(home + "/.codex/auth.json", "preserve");
  return home;
}

for (const [pkg, target] of [
  [".codex/packages/standalone", "current/bin/codex"],
  [".local/lib/node_modules/@openai/codex", "bin/codex.js"],
]) {
  test("retires " + pkg + " once and preserves credentials", async t => {
    const home = await setup(t);
    const dir = path.join(home, pkg);
    await mkdir(dir, { recursive: true });
    await symlink(path.join(dir, target), home + "/.local/bin/codex");
    await retireCodex(home);
    await retireCodex(home);
    await assert.rejects(lstat(dir), { code: "ENOENT" });
    await assert.rejects(lstat(home + "/.local/bin/codex"), { code: "ENOENT" });
    assert.equal(await readFile(home + "/.codex/auth.json", "utf8"), "preserve");
  });
}

test("a custom command is saved and a symlinked package cannot redirect deletion", async t => {
  const home = await setup(t);
  const bin = home + "/.local/bin/codex";
  await writeFile(bin, "custom");
  await retireCodex(home);
  assert.equal(await readFile(bin + ".before-core", "utf8"), "custom");
  await mkdir(home + "/.codex/packages");
  await symlink(home + "/.codex", home + "/.codex/packages/standalone");
  await symlink(home + "/.codex/packages/standalone/current/bin/codex", bin);
  await retireCodex(home);
  assert.equal(await readFile(home + "/.codex/auth.json", "utf8"), "preserve");
});
