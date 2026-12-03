import { parentPort } from "node:worker_threads";
import { DataError } from "./errors.js";
import { validatePrepared } from "./sql-select.js";

/**
 * The thread sql_select's validator runs in (sql-parse-pool.ts starts it, says why, and holds it to
 * its limits). build.mjs bundles this file to dist/sql-parse-thread.mjs, beside the worker bundle
 * that starts it (sql-thread-build.mjs); the tests bundle it the same way before they run
 * (tests/sql-thread.global.ts).
 *
 * It is given a statement's prepared text (sql-select.ts prepareSelect, one pass over the text on
 * the event loop) and the company's tables with their columns, and does everything else: the
 * parse, the checks that the parse is one read-only statement, every rule over the tree (what it
 * may reference, the spelling of its names, its shape, that each qualified name is a column) and
 * the tables it names. It answers with where the statement to run lies in the prepared text and
 * the tables to lock, or with the validator's refusal. It keeps nothing between two statements.
 */
const port = parentPort;
if (!port) throw new Error("sql-thread.ts is a worker thread's entry and was loaded as something else");

/** A request: its id, the prepared text, the company's table names, their columns, and how long each parameter is. */
interface Request { id: number; text: string; allowedTables: string[]; tableColumns: Array<[string, string[]]>; parameterBytes?: number[] }

// Once before the first statement, so that no statement is timed against the parser's start-up.
try {
  validatePrepared("select a.x, count(*) as n from t a join u b on a.id = b.id where a.x in (1, 2) and exists (select 1 from v) group by a.x order by 2 limit 10", { allowedTables: ["t", "u", "v"], tableColumns: new Map([["t", ["id", "x"]], ["u", ["id"]], ["v", ["id"]]]) });
} catch {
  // Nothing to do: a statement's own validation will say what is wrong.
}

port.on("message", (request: Request) => {
  try {
    const answer = validatePrepared(request.text, { allowedTables: request.allowedTables, tableColumns: new Map(request.tableColumns), parameterBytes: request.parameterBytes ?? [] });
    port.postMessage({ id: request.id, start: answer.start, end: answer.end, tables: answer.tables, expandedBytes: answer.expandedBytes });
  } catch (error) {
    // The validator's own refusals (all of them `invalid`) cross as their message; anything else is a fault, and is said to be one.
    if (error instanceof DataError && error.code === "invalid") port.postMessage({ id: request.id, refused: error.message.slice("invalid: ".length) });
    else port.postMessage({ id: request.id, failed: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
  }
});
port.postMessage({ ready: true });
