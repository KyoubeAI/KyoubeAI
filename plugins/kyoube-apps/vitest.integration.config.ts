import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vitest/config";

// The same `.md` loader as vitest.config.ts (and build.mjs): a spec that builds the whole plugin
// imports `src/manifest.ts`, which imports the skill markdown as a plain string.
function rawMarkdown(): Plugin {
  return {
    name: "kyoube-raw-markdown",
    transform(_code, id) {
      if (!id.endsWith(".md")) return null;
      return { code: `export default ${JSON.stringify(readFileSync(id, "utf8"))};`, map: null };
    },
  };
}

export default defineConfig({
  plugins: [rawMarkdown()],
  test: {
    include: ["tests/integration/**/*.spec.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // sql_select's validator runs in a thread started from a bundle: made once, and every test file pointed at it.
    globalSetup: ["tests/sql-thread.global.ts"],
    setupFiles: ["tests/sql-thread.setup.ts"],
  },
});
