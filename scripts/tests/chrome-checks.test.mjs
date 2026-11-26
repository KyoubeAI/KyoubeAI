// scripts/tests/chrome-checks.test.mjs
// The three browser checks CI's unit job runs: without Chrome they skip on a developer's machine, and
// fail on a CI runner, where a check that quietly skips is a check that has stopped running.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHECKS = ["browser-check.mjs", "terminal-fit-check.mjs", "app-frame-check.mjs"];

/** Runs a check with a CHROME_PATH that does not exist, which findChrome() reads as no Chrome. */
function runWithoutChrome(script, ci) {
  const env = { ...process.env, CHROME_PATH: path.join(SCRIPTS, "no-such-chrome") };
  delete env.CI;
  if (ci !== undefined) env.CI = ci;
  return spawnSync(process.execPath, [path.join(SCRIPTS, script)], { env, encoding: "utf8", timeout: 60_000 });
}

for (const script of CHECKS) {
  test(`${script} fails with exit 2 when CI=true and there is no Chrome`, () => {
    const result = runWithoutChrome(script, "true");
    assert.equal(result.status, 2, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /^FAIL: no Chrome found on a CI runner \(CI=true\)/m);
    assert.doesNotMatch(result.stdout, /SKIPPED/);
  });

  test(`${script} skips with exit 0 off CI when there is no Chrome`, () => {
    const result = runWithoutChrome(script);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /^SKIPPED: no Chrome found/m);
  });
}
