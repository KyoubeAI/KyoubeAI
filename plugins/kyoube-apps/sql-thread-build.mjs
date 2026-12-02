// The thread sql_select's validator runs in (src/data/sql-thread.ts; src/data/sql-parse-pool.ts
// says why). build.mjs bundles it to dist/sql-parse-thread.mjs, beside the worker bundle that starts
// it as `new URL("./sql-parse-thread.mjs", import.meta.url)`; the tests bundle it the same way, with
// this same function, before they run (tests/sql-thread.global.ts).
//
// The packages the worker loads from node_modules stay external here too, and the bundle may reach
// only the validator's own modules and the parser: never pg, the reader, the pool or anything else
// of the worker (the build fails, naming what reached it).
import esbuild from "esbuild";
import { Worker } from "node:worker_threads";
import { WORKER_EXTERNAL } from "./manifest-guard.mjs";

const ENTRY = new URL("./src/data/sql-thread.ts", import.meta.url);
/** What the thread may import from outside the bundle. */
const THREAD_IMPORTS = new Set(["node:worker_threads", "pgsql-ast-parser"]);
/** The plugin's modules the thread may hold: the validator and what it uses, nothing that talks to the database or starts threads. */
const THREAD_MODULES = /^src\/data\/(sql-thread|sql-select|sql-lexical|sql-structure|sql-shape|sql-columns|sql-functions|errors)\.ts$/;

/** Bundles the thread to `outfile` and fails if it reaches more than the validator. */
export async function buildSqlThread(outfile) {
  const result = await esbuild.build({
    entryPoints: [ENTRY.pathname],
    outfile,
    bundle: true,
    external: WORKER_EXTERNAL,
    platform: "node",
    format: "esm",
    target: ["node24"],
    sourcemap: true,
    metafile: true,
    logLevel: "warning",
    absWorkingDir: new URL(".", import.meta.url).pathname,
  });
  const reached = [];
  for (const input of Object.keys(result.metafile.inputs)) if (!THREAD_MODULES.test(input)) reached.push(input);
  for (const output of Object.values(result.metafile.outputs)) {
    for (const imported of output.imports ?? []) if (!THREAD_IMPORTS.has(imported.path)) reached.push(imported.path);
  }
  if (reached.length > 0) throw new Error(`the sql_select validator's thread reaches more than the validator: ${reached.join(", ")}`);
}

/** Starts the thread from `file` for real and has it validate a statement: a file that cannot load, or that does not answer as the pool expects, fails here. */
export function checkSqlThread(file) {
  return new Promise((resolve, reject) => {
    const thread = new Worker(file);
    const failed = (error) => { void thread.terminate(); reject(new Error(`${file} did not validate a statement: ${error instanceof Error ? error.message : String(error)}`)); };
    const timer = setTimeout(() => failed("no answer in 30 s"), 30_000);
    thread.on("error", failed);
    thread.on("message", (message) => {
      if (message.ready) return thread.postMessage({ id: 1, text: "select ref from orders", allowedTables: ["orders"], tableColumns: [["orders", ["id", "ref"]]] });
      clearTimeout(timer);
      void thread.terminate();
      if (message.id === 1 && message.start === 0 && message.end === 22 && Array.isArray(message.tables) && message.tables[0] === "orders") resolve(undefined);
      else reject(new Error(`${file} answered ${JSON.stringify(message).slice(0, 200)}`));
    });
  });
}
