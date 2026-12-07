import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { within } from "../slower.js";
import { createTestDatabase } from "./setup.js";
import { JUDGE_TABLES } from "./sql-judge-statements.js";

/**
 * What a statement can cost the plugin before Postgres sees it (1.19.0, fix round 2), through the
 * tool as shipped, on a live server, with another company calling meanwhile.
 *
 * Up to this fix the validator's parser ran on the plugin's event loop, five times a call, and it
 * is not linear: a review's 1.7 kB statement held every company's calls for 13 to 17 seconds and
 * took its own call to 21 to 27 seconds against a deadline of 9; 3.2 kB exhausted a 2 GB heap. Now
 * the text's structure is bounded before anything is parsed (src/data/sql-structure.ts), the
 * statement is parsed once, in a thread with a time and a memory limit
 * (src/data/sql-parse-pool.ts), and the call's deadline counts from before that.
 * tests/unit/sql-parse-cost.spec.ts sweeps the shapes; here are the review's own statements.
 */
const A = "8a8a8a8a-8a8a-4a8a-8a8a-8a8a8a8a8a8a";
const B = "8b8b8b8b-8b8b-4b8b-8b8b-8b8b8b8b8b8b";
/**
 * The longest layer one may hold the event loop for one statement: 50 ms, three times as long on a CI
 * runner (tests/slower.ts), as sql-judge-size.spec.ts allows its own 50 ms. A parse on the loop would
 * hold it for the parser's whole second, so 150 ms still tells the two apart.
 */
const LOOP_MS = within(50);
/** The longest another company's ordinary call may take while such statements arrive. */
const OTHER_COMPANY_MS = 250;

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let b: CompanyScope;
let schema: SchemaService;
let reader: SqlReader;
let records: RecordsService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-parse-limits.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  reader = new SqlReader(db.pool, { connectionString: db.url });
  records = new RecordsService(db.pool, schema, reader);
  a = await ensureCompany(db.pool, A);
  b = await ensureCompany(db.pool, B);
  const by = { kind: "user", id: "u1" };
  for (const [name, fields] of Object.entries(JUDGE_TABLES)) await schema.createTable(a, { name, fields: fields as never }, by);
  await schema.createTable(b, { name: "secrets", fields: [{ name: "pin", kind: "text" }] }, by);
  await records.insert(b, "secrets", [{ pin: "p1" }], by);
  const [customer] = await records.insert(a, "customers", [{ name: "Ada", email: "ada@example.com", tier: "pro", active: true, joined: "2023-05-01", notes: "n" }], by);
  await records.insert(a, "orders", [{ customer: customer!.id, ref: "a-1", qty: 2, total: 150.5, paid: true, due: "2024-02-01", placed: "2024-01-02T10:00:00Z", meta: { channel: "web" }, tags: ["rush"], site: null }], by);
  for (const scope of [a, b]) await reader.select(scope, "SELECT 1 AS one", [], { timeoutMs: 5000 });
  // Once through the tool for each, so that the parser's thread is up.
  await records.sqlSelect(a, "select 1 as one", []);
  await records.sqlSelect(b, "select pin from secrets limit 1", []);
}, 120_000);
afterAll(async () => {
  await db.close();
});

const ones = (n: number, item = "1"): string => Array.from({ length: n }, () => item).join(",");
const chain = (n: number, item: string, sep: string): string => Array.from({ length: n }, () => item).join(sep);

interface Watched { answer: string; ms: number; loopMs: number; otherCompanyMs: number; otherCompanyCalls: number; memoryMB: number }

/** `sql` through the tool as an agent's tool call, while company B calls its own ordinary statement over and over: the answer, the call's time, the longest this event loop stood still, B's slowest call and the memory the process added. */
async function watched(sql: string): Promise<Watched> {
  let last = performance.now();
  let loopMs = 0;
  const memoryBefore = process.memoryUsage().rss;
  let memoryPeak = memoryBefore;
  const tick = setInterval(() => {
    const now = performance.now();
    loopMs = Math.max(loopMs, now - last - 2);
    last = now;
    memoryPeak = Math.max(memoryPeak, process.memoryUsage().rss);
  }, 2);
  let calling = true;
  let otherCompanyMs = 0;
  let otherCompanyCalls = 0;
  const other = (async () => {
    while (calling) {
      const started = performance.now();
      const rows = (await records.sqlSelect(b, "select pin from secrets limit 1", [], { caller: "tool" })).rows;
      expect(rows).toEqual([{ pin: "p1" }]);
      otherCompanyMs = Math.max(otherCompanyMs, performance.now() - started);
      otherCompanyCalls += 1;
    }
  })();
  const started = performance.now();
  let answer: string;
  try {
    answer = `rows: ${(await records.sqlSelect(a, sql, [], { caller: "tool" })).rows.length}`;
  } catch (error) {
    const e = error as { code?: unknown; message?: string };
    // Every answer is one of the tool's own: an error with no code would be a raw one.
    answer = typeof e.code === "string" && /^[a-z_]+$/.test(e.code) ? String(e.message) : `RAW ERROR: ${String(e.message)}`;
  }
  const ms = performance.now() - started;
  // B gets two more calls in after the statement is answered.
  await new Promise((resolve) => setTimeout(resolve, 60));
  calling = false;
  await other;
  clearInterval(tick);
  return { answer, ms, loopMs, otherCompanyMs, otherCompanyCalls, memoryMB: (memoryPeak - memoryBefore) / 1e6 };
}

const report: Record<string, unknown> = {};
afterAll(() => {
  if (process.env.KYOUBE_SQL_PARSE_OUT) writeFileSync(process.env.KYOUBE_SQL_PARSE_OUT, JSON.stringify(report, null, 1));
});

/** The review's statements, each of which the validator accepted and the parser took seconds and hundreds of megabytes over; and what each is answered now. */
const REVIEWED: Array<[string, string, RegExp]> = [
  ["a GROUP BY list of 800 in a subquery in a comparison, 1.7 kB (27 s and +947 MB)", `select 1 as one where (select 1 from orders group by ${ones(800)} limit 1) = 1`, /^invalid: the subqueries inside the statement's conditions and expressions hold 799 commas between them .* and 100 are allowed\. Shorten those lists, or move such a subquery into a WITH query and join it$/],
  ["the same with 400, 0.9 kB (3.4 s)", `select 1 as one where (select 1 from orders group by ${ones(400)} limit 1) = 1`, /^invalid: the subqueries inside the statement's conditions and expressions hold 399 commas/],
  ["a select list of 800 in an IN subquery, 1.7 kB (26 s)", `select 1 as one where 1 in (select ${ones(800)} from orders)`, /^invalid: the subqueries inside the statement's conditions and expressions hold 799 commas/],
  ["an IN list of 9,900 integers, 19.8 kB (16 s and +675 MB)", `select 1 as one from orders where qty in (${ones(9900)})`, /^invalid: the statement is too long for sql_select: it has 19,8\d\d words and symbols, and 2,500 are allowed\. Split it into several statements, and pass a long list of values as one array parameter \(x = any\(\$1::text\[\]\)\)$/],
  ["an ORDER BY list of 800 in an EXISTS subquery (5 s before the parser refused it)", `select 1 as one where exists (select 1 from orders order by ${ones(800)})`, /^invalid: the subqueries inside the statement's conditions and expressions hold 799 commas/],
  ["a select list of 1,600 in an EXISTS subquery, 3.2 kB (exhausted a 2 GB heap)", `select 1 as one where exists (select ${ones(1600)})`, /^invalid: the statement is too long for sql_select: it has 3,2\d\d words and symbols/],
  ["a list of 9,800 stars, 19.6 kB (exhausted a 4 GB heap)", `select ${ones(9800, "*")} from orders`, /^invalid: the statement is too long for sql_select/],
  ["an OR chain to the length limit (a raw 'Maximum call stack size exceeded')", `select 1 as one from orders where ${chain(1800, "paid", " or ")}`, /^invalid: the statement is too long for sql_select/],
  ["a chain of 1,500 additions (the same raw error)", `select ${chain(1500, "1", " + ")} as c`, /^invalid: the statement is too long for sql_select/],
  ["a chain of 3,900 casts (the same)", `select 1${"::int".repeat(3900)} as c`, /^invalid: the statement is too long for sql_select/],
];

describe("the review's statements, through the tool as shipped", () => {
  it("are each refused as invalid, saying what to shorten, in milliseconds, with the event loop free and another company's calls unhindered", async () => {
    const quiet = await watched("select ref from orders where qty > 1");
    expect(quiet.answer).toBe("rows: 1");
    report.quiet = quiet;
    const parsedBefore = (await import("../../src/data/sql-parse-pool.js")).sharedSqlParsePool().counters.read;
    for (const [name, sql, answer] of REVIEWED) {
      expect(sql.length, name).toBeLessThanOrEqual(20_000);
      const got = await watched(sql);
      report[name] = { chars: sql.length, ...got, answer: got.answer.slice(0, 120) };
      expect(got.answer, name).toMatch(answer);
      // Against a tool call's nine seconds: refused before anything is parsed.
      expect(got.ms, name).toBeLessThan(250);
      expect(got.loopMs, name).toBeLessThan(LOOP_MS);
      expect(got.otherCompanyMs, name).toBeLessThan(OTHER_COMPANY_MS);
      expect(got.otherCompanyCalls, name).toBeGreaterThan(0);
      expect(got.memoryMB, name).toBeLessThan(50);
    }
    // None of them reached the parser: only company B's calls were parsed meanwhile.
    const pool = (await import("../../src/data/sql-parse-pool.js")).sharedSqlParsePool();
    expect(pool.counters.overTime + pool.counters.overMemory).toBe(0);
    expect(pool.counters.read).toBeGreaterThan(parsedBefore);
  }, 120_000);

  it("and a statement the bounds admit that the parser cannot read within its limits is ended in its thread: invalid, inside the deadline, the loop free", async () => {
    // Both threads up first, so that company B's calls are not timed against a thread's start.
    await Promise.all([records.sqlSelect(a, "select 1 as one", []), records.sqlSelect(b, "select pin from secrets limit 1", [])]);
    const pool = (await import("../../src/data/sql-parse-pool.js")).sharedSqlParsePool();
    const cases: Record<string, string> = {
      "24 copies of a subquery the parser reads two ways, 0.6 kB": `select 1 as one where ${chain(24, "exists (select 1, 1)", " and ")}`,
      "40 copies of another, 1.8 kB": `select 1 as one where ${chain(40, "exists (select 1 from orders order by 1)", " and ")}`,
    };
    for (const [name, sql] of Object.entries(cases)) {
      const before = pool.counters.overTime + pool.counters.overMemory;
      const got = await watched(sql);
      report[name] = { chars: sql.length, ...got, answer: got.answer.slice(0, 120) };
      expect(got.answer, name).toMatch(/^invalid: sql_select could not read the statement within (1000 ms|96 MB of memory) and gave up\. It is too involved for sql_select: write fewer subqueries inside conditions, shorter lists inside them, and less nesting, or split it into several statements$/);
      expect(pool.counters.overTime + pool.counters.overMemory, name).toBe(before + 1);
      // The parser's second and the end of its thread: against a tool call's nine.
      expect(got.ms, name).toBeLessThan(2000);
      expect(got.loopMs, name).toBeLessThan(LOOP_MS);
      // Company B's calls did not wait for it: one company has one statement in a thread at a time, and there are two threads.
      expect(got.otherCompanyMs, name).toBeLessThan(OTHER_COMPANY_MS);
      expect(got.otherCompanyCalls, name).toBeGreaterThan(3);
      // What the process added is the thread, which is capped (96 MB and 16 more), and it is given back when the thread ends.
      expect(got.memoryMB, name).toBeLessThan(200);
    }
    // The tool works at once afterwards, in a new thread.
    expect((await watched("select ref from orders where qty > 1")).answer).toBe("rows: 1");
  }, 120_000);
});

describe("statements at the bounds", () => {
  it("are read once, answered inside the deadline, with the loop free: the longest lists, the most words, the deepest nesting", async () => {
    const pool = (await import("../../src/data/sql-parse-pool.js")).sharedSqlParsePool();
    // A chain of a thousand operators is a tree a thousand deep: it either answers, or one of the two layers that walk it says it is too deep.
    const cases: Record<string, [string, RegExp]> = {
      "an IN list of 1,000 integers": [`select count(*)::int as n from orders where qty in (${ones(1000)})`, /^rows: 1$/],
      "a chain of 600 comparisons": [`select count(*)::int as n from orders where ${chain(600, "qty = 2", " and ")}`, /^rows: 1$/],
      "a chain of 1,240 additions": [`select ${chain(1240, "1", " + ")} as c`, /^(rows: 1|invalid: the statement nests (or chains )?too deep for sql_select to (read|check))/],
      "a chain of 1,240 casts": [`select 1${"::int".repeat(1240)} as c`, /^(rows: 1|invalid: the statement nests (or chains )?too deep for sql_select to (read|check))/],
      "100 commas in a subquery in a condition": [`select count(*)::int as n from orders where (${ones(101, "qty")}) in (select ${ones(101, "qty")} from orders)`, /^rows: 1$/],
      "101 commas there": [`select count(*)::int as n from orders where (${ones(102, "qty")}) in (select ${ones(102, "qty")} from orders)`, /^invalid: the subqueries inside the statement's conditions and expressions hold 101 commas between them/],
      "64 scalar subqueries nested": [`select ${"(select ".repeat(64)}1${")".repeat(64)} as c`, /^rows: 1$/],
      "one statement past each bound: 1,001 in a list": [`select count(*)::int as n from orders where qty in (${ones(1001)})`, /^invalid: a list in the statement has 1,001 items, and 1,000 are allowed in one list\. Pass a list of values as one array parameter/],
      "65 nested": [`select ${"(select ".repeat(65)}1${")".repeat(65)} as c`, /^invalid: the statement nests brackets 65 deep, and 64 are allowed/],
    };
    for (const [name, [sql, answer]] of Object.entries(cases)) {
      const parsedBefore = pool.counters.read;
      const got = await watched(sql);
      report[name] = { chars: sql.length, ...got, answer: got.answer.slice(0, 120) };
      expect(got.answer, name).toMatch(answer);
      expect(got.answer, name).not.toMatch(/^RAW ERROR/);
      expect(got.ms, name).toBeLessThan(2000);
      expect(got.loopMs, name).toBeLessThan(LOOP_MS);
      expect(got.otherCompanyMs, name).toBeLessThan(OTHER_COMPANY_MS);
      // Parsed once for this call, if at all: every other parse counted meanwhile is one of company B's calls.
      expect(pool.counters.read - parsedBefore - got.otherCompanyCalls, name).toBeLessThanOrEqual(1 + 2);
    }
  }, 120_000);

  it("a call is read once, whatever it goes on to do", async () => {
    const { SqlParsePool } = await import("../../src/data/sql-parse-pool.js");
    const own = new SqlParsePool();
    const tool = new RecordsService(db.pool, schema, reader, { sqlParsePool: own });
    try {
      for (const [sql, parses] of [["select ref from orders where qty > 1", 1], ["select ref from orders where qty > 1;  ", 1], ["select c.name, count(*) from orders o join customers c on c.id = o.customer group by c.name", 1], ["select ctid from orders", 1], ["select * from nowhere", 1], ["select from", 1]] as const) {
        const before = own.counters.read;
        await tool.sqlSelect(a, sql, []).catch(() => {});
        expect(own.counters.read - before, sql).toBe(parses);
      }
    } finally {
      await own.close();
    }
  });
});

describe("the deadline", () => {
  it("counts from the call's start: time spent reading the statement is part of it, and a call that used it up there does not take a session", async () => {
    const { SqlParsePool } = await import("../../src/data/sql-parse-pool.js");
    const own = new SqlParsePool();
    // A parser's thread that is slow to answer, as on a busy machine: half a second, of a call that has 400 ms in all.
    const slow = { validate: async (...args: Parameters<InstanceType<typeof SqlParsePool>["validate"]>) => { await new Promise((resolve) => setTimeout(resolve, 500)); return own.validate(...args); }, counters: own.counters } as unknown as InstanceType<typeof SqlParsePool>;
    const short = new SqlReader(db.pool, { connectionString: db.url, callBudgetMs: 400 });
    const tool = new RecordsService(db.pool, schema, short, { sqlParsePool: slow });
    try {
      const started = performance.now();
      const answer = await tool.sqlSelect(a, "select ref from orders", []).then(() => "rows", (error: Error) => error.message);
      expect(answer).toMatch(/^provider_unavailable: sql_select ran out of time/);
      expect(performance.now() - started).toBeLessThan(900);
      expect(short.counters).toMatchObject({ judged: 0, ran: 0 });
    } finally {
      await own.close();
    }
  });
});
