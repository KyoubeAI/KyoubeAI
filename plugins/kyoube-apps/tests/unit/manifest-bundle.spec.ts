import esbuild from "esbuild";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * `dist/manifest.js` is bundled whole (build.mjs, `packages: "bundle"`), since the host and
 * `kyoube ensure-plugins` import it before the plugin's node_modules are necessarily on disk.
 * `pg` is CommonJS: inlined into that ES module it calls `require("events")` at load and throws
 * (`Dynamic require of "events" is not supported`), so no Apps plugin could be installed from the
 * image built at d6666b3, where the manifest reached it through
 * apps/service.ts -> data/records-service.ts -> db/sql-reader.ts -> pg.
 */
const PLUGIN = fileURLToPath(new URL("../..", import.meta.url));

describe("the manifest bundle", () => {
  it("carries no module of pg, which the worker loads from node_modules", async () => {
    const result = await esbuild.build({
      absWorkingDir: PLUGIN,
      entryPoints: { manifest: "src/manifest.ts" },
      outdir: "dist",
      write: false,
      metafile: true,
      bundle: true,
      packages: "bundle",
      platform: "node",
      format: "esm",
      target: ["node24"],
      loader: { ".md": "text" },
      logLevel: "silent",
    });
    const pg = Object.keys(result.metafile.inputs).filter((input) => /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?pg\//.test(input));
    expect(pg).toEqual([]);
  });
});
