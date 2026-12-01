// scripts/tests/plugin-manifests-load.test.mjs
//
// Every plugin's dist/manifest.js must load on its own. The host and `kyoube ensure-plugins`
// import it before the plugin's node_modules are necessarily on disk, so each manifest is built
// here, copied alone into an empty temporary directory with no node_modules above it, and
// imported from a real ES module (load.mjs) with an empty NODE_PATH.
//
// Not with `node -e "import(...)"`: in eval mode `require` is a global, and esbuild's shim for a
// CommonJS dependency inlined into an ESM bundle uses it, so a bundle that fails as a module
// (`Dynamic require of "events" is not supported`, the Apps manifest at d6666b3) passes there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGINS = readdirSync(path.join(ROOT, "plugins"))
  .filter((dir) => existsSync(path.join(ROOT, "plugins", dir, "build.mjs")))
  .sort();

// What the bootstrap's readManifest (docker/bootstrap/src/plugins.ts) requires of the module.
const LOADER = `const m = await import("./manifest.js");
const manifest = m.default;
if (!manifest || typeof manifest.id !== "string" || manifest.id === "" || typeof manifest.version !== "string") {
  console.error("no default export with an id and a version");
  process.exit(2);
}
console.log(JSON.stringify({ id: manifest.id, version: manifest.version }));
`;

/** The first node_modules directory in `dir` or above it, if any. */
function nodeModulesAbove(dir) {
  for (let at = dir; ; at = path.dirname(at)) {
    if (existsSync(path.join(at, "node_modules"))) return path.join(at, "node_modules");
    if (path.dirname(at) === at) return null;
  }
}

test("finds the plugins", () => {
  assert.ok(PLUGINS.length >= 7, PLUGINS.join(", "));
});

for (const dir of PLUGINS) {
  test(`${dir}: dist/manifest.js loads alone, from an ES module, with no node_modules`, () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "plugins", dir, "package.json"), "utf8"));
    // `<name>...` builds the workspace packages the plugin uses first (their dist is what it imports),
    // so the test does not depend on an earlier `pnpm typecheck` or `pnpm build` having made them.
    const build = spawnSync("pnpm", ["--filter", `${pkg.name}...`, "build"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(build.status, 0, `pnpm --filter ${pkg.name}... build failed:\n${build.stdout}\n${build.stderr}`);

    const temp = mkdtempSync(path.join(tmpdir(), "kyoube-manifest-"));
    try {
      assert.equal(nodeModulesAbove(temp), null, `the temporary directory ${temp} has a node_modules above it`);
      copyFileSync(path.join(ROOT, "plugins", dir, "dist", "manifest.js"), path.join(temp, "manifest.js"));
      // The plugin's own package.json makes dist/*.js an ES module; so does this one, and nothing else.
      writeFileSync(path.join(temp, "package.json"), JSON.stringify({ type: pkg.type ?? "commonjs" }));
      writeFileSync(path.join(temp, "load.mjs"), LOADER);
      const run = spawnSync(process.execPath, ["load.mjs"], {
        cwd: temp,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: temp, NODE_PATH: "" },
      });
      assert.equal(run.status, 0, `${dir}/dist/manifest.js did not load:\n${run.stderr}`);
      const loaded = JSON.parse(run.stdout.trim());
      assert.equal(typeof loaded.id, "string");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
}
