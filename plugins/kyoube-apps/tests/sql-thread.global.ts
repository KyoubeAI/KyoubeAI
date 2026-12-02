import { mkdir, rm } from "node:fs/promises";
import type { TestProject } from "vitest/node";
import { buildSqlThread } from "../sql-thread-build.mjs";

/**
 * The tests run the plugin from source, but sql_select's validator runs in a thread started from a
 * bundled file (src/data/sql-parse-pool.ts). It is bundled here once before the tests, with
 * build.mjs's own function, into node_modules/.cache (where the parser it imports resolves as it
 * does beside dist/worker.js), and every test file is pointed at it (tests/sql-thread.setup.ts).
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const directory = new URL("../node_modules/.cache/kyoube-sql-thread/", import.meta.url);
  await mkdir(directory, { recursive: true });
  const file = new URL(`sql-parse-thread-${process.pid}.mjs`, directory);
  await buildSqlThread(file.pathname);
  project.provide("sqlThreadEntry", file.href);
  // One file for each run, so that runs side by side do not write over each other's; removed after it.
  return async () => {
    await rm(file, { force: true });
    await rm(new URL(`${file.href}.map`), { force: true });
  };
}

declare module "vitest" {
  export interface ProvidedContext { sqlThreadEntry: string }
}
