import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { SqlParsePool, PARSE_TIME_LIMIT_MS } from "../../src/data/sql-parse-pool.js";
import { validateOffLoop } from "../../src/data/sql-select.js";
import { MAX_EXPRESSION_SUBQUERY_COMMAS, MAX_LIST_ITEMS, MAX_NESTING, MAX_SET_OPERATIONS, MAX_TOKENS, statementStructure } from "../../src/data/sql-structure.js";
import { nestingSweep } from "./sql-nesting.js";

/**
 * What layer one costs the plugin's event loop for a statement, whatever the statement (1.19.0,
 * fix rounds 2 and 3): the pre-lexer, the structure count and the trims, handing the text to the
 * validator's thread, and taking its answer back, as RecordsService.sqlSelect does. The parse and
 * every rule over the tree (the shape count among them) are in the thread since round 3 and are
 * timed apart, as the thread's time.
 *
 * Here: a short sweep, statements at each bound of sql-structure.ts and the ones the parser is
 * slowest on, held to LOOP_MS. With KYOUBE_SQL_SWEEP_IN=<file of { shape, n, sql }> it runs a
 * generated sweep instead and writes every measurement to KYOUBE_SQL_SWEEP_OUT (the report's
 * tables are made of that).
 */
/** The longest layer one may hold the event loop for one statement. */
const LOOP_MS = 50;

const columns = (n: number): string[] => ["id", "created_at", "updated_at", "created_by_kind", "created_by_id", ...Array.from({ length: n - 5 }, (_, i) => `f${i}`)];
const TABLES = new Map<string, readonly string[]>([
  ["orders", ["id", "created_at", "updated_at", "created_by_kind", "created_by_id", "customer", "ref", "qty", "total", "paid", "due", "placed", "meta", "tags", "site"]],
  ["customers", ["id", "created_at", "updated_at", "created_by_kind", "created_by_id", "name", "email", "tier", "active", "joined", "notes"]],
  ["wide", columns(100)],
]);
const OPTIONS = { allowedTables: [...TABLES.keys()], tableColumns: TABLES };
const pool = new SqlParsePool();
afterAll(async () => { await pool.close(); });

interface Measured { answer: string; loopMs: number; parseMs: number; callMs: number; heapMB: number }

/** Layer one for `sql` as the tool runs it, with the longest this thread stood still, the parse's own time and the heap this thread added at its peak. */
async function layerOne(sql: string): Promise<Measured> {
  let last = performance.now();
  let loopMs = 0;
  const heapBefore = process.memoryUsage().heapUsed;
  let heapPeak = heapBefore;
  const look = (): void => {
    const now = performance.now();
    loopMs = Math.max(loopMs, now - last);
    last = now;
  };
  const tick = setInterval(() => { look(); heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed); }, 1);
  const started = performance.now();
  let parseMs = 0;
  let answer = "accepted";
  try {
    const validate = pool.validate.bind(pool);
    const timed = { validate: async (...args: Parameters<SqlParsePool["validate"]>) => { const at = performance.now(); try { return await validate(...args); } finally { parseMs += performance.now() - at; } } } as unknown as SqlParsePool;
    await validateOffLoop(sql, OPTIONS, timed, "sweep");
  } catch (error) {
    answer = (error as Error).message.replace(/\d[\d,]*/g, "N").slice(0, 90);
  }
  // The synchronous work since the last look counts too.
  look();
  heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
  clearInterval(tick);
  return { answer, loopMs, parseMs, callMs: performance.now() - started, heapMB: (heapPeak - heapBefore) / 1e6 };
}

const rep = (item: string, n: number, sep = ", "): string => Array.from({ length: n }, () => item).join(sep);

describe("what layer one costs the event loop", () => {
  if (process.env.KYOUBE_SQL_SWEEP_IN) {
    it("over a generated sweep (measurements written to KYOUBE_SQL_SWEEP_OUT)", async () => {
      const statements = JSON.parse(readFileSync(process.env.KYOUBE_SQL_SWEEP_IN!, "utf8")) as Array<{ shape: string; n: number; sql: string }>;
      await layerOne("select 1 as one");
      const out = [];
      for (const each of statements) {
        const structure = each.sql.length <= 20_000 ? statementStructure(each.sql) : undefined;
        // The best of two for an accepted statement: a collection of garbage in one run is not the statement's cost.
        let measured = await layerOne(each.sql);
        if (measured.answer === "accepted") {
          const again = await layerOne(each.sql);
          if (again.loopMs < measured.loopMs) measured = { ...again, heapMB: Math.max(again.heapMB, measured.heapMB) };
        }
        out.push({ shape: each.shape, n: each.n, chars: each.sql.length, ...structure, ...measured });
      }
      writeFileSync(process.env.KYOUBE_SQL_SWEEP_OUT!, JSON.stringify({ limits: { MAX_TOKENS, MAX_NESTING, MAX_LIST_ITEMS, MAX_EXPRESSION_SUBQUERY_COMMAS, MAX_SET_OPERATIONS, PARSE_TIME_LIMIT_MS }, counters: pool.counters, out }));
      expect(out.length).toBe(statements.length);
    }, 3_600_000);
    return;
  }

  /** Statements at a bound, each the most that bound admits of a shape the parser is slow on; and statements past the parser's limits. */
  const AT_THE_BOUNDS: Record<string, string> = {
    "the most tokens: a select list of columns with aliases": `select ${Array.from({ length: 415 }, (_, i) => `o.ref as c${i}`).join(", ")} from orders o`,
    "the most tokens: a chain of comparisons": `select 1 as one from orders where ${rep("qty = 1", 623, " and ")}`,
    "the longest list: an IN list of integers": `select 1 as one from orders where qty in (${rep("1", MAX_LIST_ITEMS)})`,
    "the longest list: a function's arguments": `select coalesce(${rep("1", MAX_LIST_ITEMS)}) as c`,
    "the most commas in a subquery in an expression: a GROUP BY list": `select 1 as one where (select 1 from orders group by ${rep("1", MAX_EXPRESSION_SUBQUERY_COMMAS + 1)} limit 1) = 1`,
    "the same, in an IN subquery's select list": `select 1 as one where 1 in (select ${rep("qty", MAX_EXPRESSION_SUBQUERY_COMMAS + 1)} from orders)`,
    "the most set operations": rep("select 1 as x", MAX_SET_OPERATIONS + 1, " union all "),
    "the deepest nesting: scalar subqueries": `select ${"(select ".repeat(MAX_NESTING)}1${")".repeat(MAX_NESTING)} as c`,
    "a table subquery with a long select list": `select 1 as one from (select ${rep("qty", MAX_LIST_ITEMS)} from orders) q`,
  };

  it("holds it under LOOP_MS for a statement at each bound, and the parser's thread reads each well inside its limit", async () => {
    await layerOne("select 1 as one");
    for (const [name, sql] of Object.entries(AT_THE_BOUNDS)) {
      const first = await layerOne(sql);
      const second = await layerOne(sql);
      const best = first.loopMs < second.loopMs ? first : second;
      expect(best.answer, name).toBe("accepted");
      expect(best.loopMs, name).toBeLessThan(LOOP_MS);
      expect(best.parseMs, name).toBeLessThan(PARSE_TIME_LIMIT_MS / 2);
      expect(best.heapMB, name).toBeLessThan(50);
    }
  }, 120_000);

  it("holds it under LOOP_MS for a statement the parser cannot read in its time: the thread is ended, the loop never waited", async () => {
    const hard: Record<string, string> = {
      "64 copies of a subquery the parser reads two ways": `select 1 as one where ${rep("exists (select 1, 1)", 64, " and ")}`,
      "30 copies of another": `select 1 as one where ${rep("exists (select 1 from orders order by 1)", 30, " and ")}`,
    };
    for (const [name, sql] of Object.entries(hard)) {
      const got = await layerOne(sql);
      expect(got.answer, name).toMatch(/^provider_unavailable: sql_select (could not read the statement within N ms|ran out of memory reading the statement)/);
      expect(got.loopMs, name).toBeLessThan(LOOP_MS);
      expect(got.callMs, name).toBeLessThan(PARSE_TIME_LIMIT_MS + 600);
      expect(got.heapMB, name).toBeLessThan(50);
    }
    expect((await layerOne("select ref from orders where qty > 1")).answer).toBe("accepted");
  }, 120_000);

  it("holds it under LOOP_MS for every construct that can nest, alone and two by two, to past every bound; the thread reads each inside its limit", async () => {
    await layerOne("select 1 as one");
    const statements = nestingSweep([1, 2, 3, 5, 8, 13, 21, 32, 48, 64]);
    let most = { loopMs: 0, parseMs: 0, shape: "", depth: 0 };
    const answers = new Map<string, number>();
    for (const each of statements) {
      const got = await layerOne(each.sql);
      // A collection of garbage in one run is not the statement's cost: the best of two when it is close.
      const best = got.loopMs > LOOP_MS / 2 ? await layerOne(each.sql).then((again) => (again.loopMs < got.loopMs ? again : got)) : got;
      const answer = best.answer.slice(0, 40);
      answers.set(answer, (answers.get(answer) ?? 0) + 1);
      if (best.loopMs > most.loopMs) most = { ...most, loopMs: best.loopMs, shape: each.shape, depth: each.depth };
      most.parseMs = Math.max(most.parseMs, best.parseMs);
      expect(best.loopMs, `${each.shape}, ${each.depth} deep`).toBeLessThan(LOOP_MS);
      expect(best.answer, `${each.shape}, ${each.depth} deep`).not.toMatch(/could not read the statement within|ran out of memory|too involved/);
    }
    if (process.env.KYOUBE_SQL_NESTING_OUT) writeFileSync(process.env.KYOUBE_SQL_NESTING_OUT, JSON.stringify({ statements: statements.length, most, answers: Object.fromEntries(answers) }, null, 1));
    expect(statements.length).toBeGreaterThan(1_000);
  }, 600_000);
});
