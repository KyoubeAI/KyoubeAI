import esbuild from "esbuild";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { WORKER_EXTERNAL, writeGuardedBundle } from "./manifest-guard.mjs";
import { buildSqlThread, checkSqlThread } from "./sql-thread-build.mjs";

await rm("dist", { recursive: true, force: true });

// The browser SDK text the runner injects into every app's srcdoc. It is read
// as a *string* and handed to esbuild's `define` (below) rather than imported:
// the code runs inside the sandboxed iframe, never in the host page. The
// plugin's `build`/`typecheck` scripts build @kyoube/app-sdk first (ruling
// P3-R6), so a missing bundle means that build was skipped — say so instead of
// failing later with an unresolved `__KYOUBE_APP_SDK__`.
const sdkPath = fileURLToPath(new URL("../../packages/kyoube-app-sdk/dist/kyoube-app-sdk.js", import.meta.url));
const sdkJs = await readFile(sdkPath, "utf8").catch((error) => {
  throw new Error(`Cannot read the app SDK bundle at ${sdkPath} — run "pnpm --filter @kyoube/app-sdk build" first (${error.message})`);
});

// Manifest bundle: the host imports `dist/manifest.js` directly (e.g. before
// this plugin's own node_modules are necessarily on disk), so it must carry
// zod and the inlined skill markdown with it rather than resolving either at
// runtime. So it must not reach the worker's runtime code either: the build fails, naming the
// module and the imports that reached it, when it holds a module of a package the worker loads
// from node_modules (manifest-guard.mjs; pg did, at d6666b3, and could not load there). It is
// written to dist only once that check has passed, so a failed build leaves no manifest behind.
const manifest = await esbuild.build({
  entryPoints: { manifest: "src/manifest.ts" },
  outdir: "dist",
  bundle: true,
  packages: "bundle",
  platform: "node",
  format: "esm",
  target: ["node24"],
  loader: { ".md": "text" },
  sourcemap: true,
  metafile: true,
  write: false,
  logLevel: "info",
});
await mkdir("dist", { recursive: true });
await writeGuardedBundle(manifest, writeFile);

// Worker bundle: the runtime dependencies stay external (shipped via pnpm
// deploy); @kyoube/license, @kyoube/visibility and @kyoube/plugin-kit are
// workspace devDependencies, bundled in so `pnpm deploy --prod` needs no copy
// of them. dist/manifest.js may reach the kit's worker entry too: its modules
// import only Node's built-ins, so the manifest guard has nothing to refuse
// there. It still needs the `.md` loader: the worker imports the manifest
// module, which inlines the skill markdown.
await esbuild.build({
  entryPoints: { worker: "src/worker.ts" },
  outdir: "dist",
  bundle: true,
  external: WORKER_EXTERNAL,
  platform: "node",
  format: "esm",
  target: ["node24"],
  loader: { ".md": "text" },
  sourcemap: true,
  logLevel: "info",
});

// The thread sql_select's validator runs in (src/data/sql-parse-pool.ts, sql-thread-build.mjs). The
// worker bundle starts it from the file beside itself, `new URL("./sql-parse-thread.mjs",
// import.meta.url)`; it is bundled from src/data/sql-thread.ts with the same packages external as the
// worker, and may reach nothing but the validator and the parser. The build then starts it for real
// from dist and has it validate a statement: an image without the file, or one where it cannot load,
// would refuse every sql_select call.
await buildSqlThread("dist/sql-parse-thread.mjs");
if (!(await readFile("dist/worker.js", "utf8")).includes('"./sql-parse-thread.mjs"')) throw new Error("dist/worker.js does not start the validator's thread from ./sql-parse-thread.mjs: build.mjs ships it under that name");
await checkSqlThread(new URL("./dist/sql-parse-thread.mjs", import.meta.url));

// Browser bundle: everything bundled except what the Paperclip host provides. Identifiers and
// syntax are minified (every browser that opens a page downloads it); whitespace is not, because
// esbuild then drops its `// src/ui/<file>` module markers, which scripts/plugin-css-check.mjs
// reads to name the source file of a Tailwind class the core's stylesheet lacks. The exports the
// manifest's slots name keep their names, and nothing in the UI reads a function's or a class's
// own name at run time. The source map still ships beside the bundle.
await esbuild.build({
  entryPoints: { "ui/index": "src/ui/index.tsx" },
  outdir: "dist",
  bundle: true,
  platform: "browser",
  format: "esm",
  target: ["es2022"],
  external: ["react", "react-dom", "react/jsx-runtime", "@paperclipai/plugin-sdk/ui"],
  loader: { ".css": "text" },
  define: { __KYOUBE_APP_SDK__: JSON.stringify(sdkJs) },
  minifyIdentifiers: true,
  minifySyntax: true,
  sourcemap: true,
  logLevel: "info",
});
