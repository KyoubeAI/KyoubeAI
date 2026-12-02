// The thread sql_select's parser runs in (src/data/sql-parse-pool.ts says why and holds it to its
// limits). Plain JavaScript, so that Node loads this one file as it is, from src/ under the tests
// and from dist/ in the image (build.mjs copies it there); its one import is a package the plugin's
// worker loads from node_modules too.
import { parentPort } from "node:worker_threads";
import { parseWithComments } from "pgsql-ast-parser";

// Once before the first statement, so that no statement is timed against the grammar's start-up.
try {
  parseWithComments("select a.x, count(*) as n from t a join u b on a.id = b.id where a.x in (1, 2) and exists (select 1 from v) group by a.x order by 2 limit 10", { locationTracking: true });
} catch {
  // Nothing to do: a statement's own parse will say what is wrong.
}

parentPort.on("message", ({ id, sql }) => {
  try {
    const parsed = parseWithComments(sql, { locationTracking: true });
    parentPort.postMessage({ id, ast: parsed.ast, comments: parsed.comments });
  } catch (error) {
    // The parser's own message (a syntax error), or that it ran out of stack on a statement nested or chained too deep.
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error), tooDeep: error instanceof RangeError });
  }
});
parentPort.postMessage({ ready: true });
