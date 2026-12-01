import esbuild from "esbuild";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MANIFEST_ALLOWED_PACKAGES, WORKER_EXTERNAL, assertManifestKeepsOutWorkerPackages, packageOf, writeGuardedBundle } from "../../manifest-guard.mjs";

/**
 * build.mjs's guard: the manifest bundle is built whole and imported with no node_modules beside
 * it, so it must hold no module of a package the worker loads from node_modules (WORKER_EXTERNAL),
 * other than the ones it has always carried (MANIFEST_ALLOWED_PACKAGES). At d6666b3 it held pg.
 */
const PLUGIN = fileURLToPath(new URL("../..", import.meta.url));

async function bundleOf(contents: string) {
  return esbuild.build({
    absWorkingDir: PLUGIN,
    stdin: { contents, resolveDir: PLUGIN, sourcefile: "entry.ts", loader: "ts" },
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
}
const graphOf = async (contents: string) => (await bundleOf(contents)).metafile;

describe("the manifest bundle's guard", () => {
  it("names a package's own name from any node_modules layout", () => {
    expect(packageOf("../../node_modules/.pnpm/pg@8.23.0/node_modules/pg/lib/index.js")).toBe("pg");
    expect(packageOf("../../node_modules/.pnpm/@paperclipai+plugin-sdk@2026.1117.0/node_modules/@paperclipai/plugin-sdk/dist/index.js")).toBe("@paperclipai/plugin-sdk");
    expect(packageOf("node_modules/zod/index.js")).toBe("zod");
    expect(packageOf("src/manifest.ts")).toBeNull();
  });

  it("allows exactly what the manifest carries among the worker's external packages", () => {
    expect([...MANIFEST_ALLOWED_PACKAGES].sort()).toEqual(["@paperclipai/plugin-sdk", "zod"]);
    expect(WORKER_EXTERNAL).toContain("pg");
    expect(WORKER_EXTERNAL).toContain("pgsql-ast-parser");
  });

  it("fails on a graph that reaches the SQL parser, which the manifest has no use for and no longer carries", async () => {
    const metafile = await graphOf('import { referencedTables } from "./src/data/sql-select.ts"; export default { tables: referencedTables };');
    expect(() => assertManifestKeepsOutWorkerPackages(metafile)).toThrow(/package "pgsql-ast-parser"/);
  });

  it("writes the bundle only once the guard has passed: a failed build leaves no manifest that cannot load", async () => {
    const written: string[] = [];
    const write = async (path: string): Promise<void> => { written.push(path); };
    const broken = await bundleOf('import { SqlReader } from "./src/db/sql-reader.ts"; export default { reader: SqlReader };');
    expect(broken.outputFiles.length).toBeGreaterThan(0);
    await expect(writeGuardedBundle(broken, write)).rejects.toThrow(/package "pg"/);
    expect(written).toEqual([]);
    const clean = await bundleOf('import { z } from "zod"; export default { schema: z.string() };');
    await writeGuardedBundle(clean, write);
    expect(written.length).toBe(clean.outputFiles.length);
    expect(written.some((path) => path.endsWith(".js"))).toBe(true);
  });

  it("fails on a graph that reaches pg, naming the module and the imports that reached it", async () => {
    const metafile = await graphOf('import { SqlReader } from "./src/db/sql-reader.ts"; export default { reader: SqlReader };');
    let message = "";
    try {
      assertManifestKeepsOutWorkerPackages(metafile);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/package "pg"/);
    expect(message).toMatch(/node_modules\/pg\//);
    expect(message).toContain("entry.ts -> src/db/sql-reader.ts -> ");
  });

  it("passes a graph that holds only allowed packages", async () => {
    const metafile = await graphOf('import { z } from "zod"; export default { schema: z.string() };');
    expect(() => assertManifestKeepsOutWorkerPackages(metafile)).not.toThrow();
  });

  it("passes the manifest as it is", async () => {
    const metafile = await graphOf('export { default } from "./src/manifest.ts";');
    expect(() => assertManifestKeepsOutWorkerPackages(metafile)).not.toThrow();
  });
});
