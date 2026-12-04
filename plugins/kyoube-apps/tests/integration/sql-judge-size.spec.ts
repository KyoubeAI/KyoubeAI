import { writeFileSync } from "node:fs";
import { parse } from "pgsql-ast-parser";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { collectReferences } from "../../src/data/sql-judge.js";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { MAX_LISTED_COLUMNS, statementShape } from "../../src/data/sql-shape.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { ANALYSIS_TIMEOUT_MS, MAX_TREE_BYTES } from "../../src/db/sql-probe.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";
import { within } from "../slower.js";
import { JUDGE_TABLES, REALISTIC } from "./sql-judge-statements.js";

/**
 * How large a statement's analysed tree may be, and what the check of a statement may cost
 * (1.19.0, fix round 1 of the judge). Postgres writes out, for every JOIN, every column of
 * everything it joins, so the tree it stores grows with the square of a chain of joins: 650
 * tables, 16 kB of text, were 513 MB of tree, which the plugin read whole and walked in one go
 * (ten seconds in which no other company's call moved). Three bounds, each held here to a live
 * server of either version:
 * - layer one bounds the statement's shape (src/data/sql-shape.ts), before a session is opened;
 * - the probe asks Postgres how large the stored tree is and reads only one within MAX_TREE_BYTES;
 * - Postgres's own analysis of a statement is given ANALYSIS_TIMEOUT_MS, not the statement's five seconds.
 * And the judge's own time over the largest tree it reads stays under EVENT_LOOP_STALL_MS.
 */
const A = "8a8a8a8a-8a8a-4a8a-8a8a-8a8a8a8a8a8a";
const B = "8b8b8b8b-8b8b-4b8b-8b8b-8b8b8b8b8b8b";
/** The longest the check of one statement may hold the plugin's event loop: what MAX_TREE_BYTES is sized for. */
const EVENT_LOOP_STALL_MS = 50;

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let b: CompanyScope;
let schema: SchemaService;
let reader: SqlReader;
let records: RecordsService;
let alone: RecordsService;
let admin: pg.Client;
let major: number;
let columns: Map<string, string[]>;
const logged: Array<{ message: string; meta?: Record<string, unknown> }> = [];

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-judge-size.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  // These tests send company A's largest statements, and larger ones with the validator off, again
  // and again: they measure the size bounds, so the budget of what A's checks may write in a minute
  // (src/db/sql-probe-budget.ts, which answers A busy after 16 MB; tests/integration/sql-probe-budget.spec.ts)
  // is set out of their reach. The flood below meets it after about 117 calls with the default.
  reader = new SqlReader(db.pool, { connectionString: db.url, log: (message, meta) => logged.push({ message, meta }), probeBudget: { bytes: Number.MAX_SAFE_INTEGER } });
  records = new RecordsService(db.pool, schema, reader);
  alone = new RecordsService(db.pool, schema, reader, { withoutValidator: true });
  a = await ensureCompany(db.pool, A);
  b = await ensureCompany(db.pool, B);
  const by = { kind: "user", id: "u1" };
  for (const [name, fields] of Object.entries(JUDGE_TABLES)) await schema.createTable(a, { name, fields: fields as never }, by);
  // A table of a hundred columns: ninety-five fields and the five every table has.
  await schema.createTable(a, { name: "wide", fields: Array.from({ length: 95 }, (_, i) => ({ name: `f${i}`, kind: "text" })) as never }, by);
  await schema.createTable(b, { name: "notes", fields: [{ name: "body", kind: "text" }] }, by);
  await records.insert(b, "notes", [{ body: "x" }], by);
  const [customer] = await records.insert(a, "customers", [{ name: "Ada", email: "ada@example.com", tier: "pro", active: true, joined: "2023-05-01", notes: "n" }], by);
  await records.insert(a, "orders", [{ customer: customer!.id, ref: "a-1", qty: 2, total: 150.5, paid: true, due: "2024-02-01", placed: "2024-01-02T10:00:00Z", meta: { channel: "web" }, tags: ["rush"], site: null }], by);
  await records.insert(a, "wide", [{ f0: "x" }], by);
  admin = new pg.Client({ connectionString: (() => { const url = new URL(process.env.KYOUBE_TEST_DATABASE_URL!); url.pathname = new URL(db.url).pathname; return url.toString(); })() });
  await admin.connect();
  major = Math.floor(Number((await admin.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num) / 10000);
  columns = new Map((await schema.listTableColumns(a)) as Map<string, string[]>);
  for (const scope of [a, b]) await reader.select(scope, "SELECT 1 AS one", [], { timeoutMs: 5000 });
}, 120_000);
afterAll(async () => {
  await admin?.end();
  await db.close();
});

interface Settled { ok?: { columns: string[]; rows: Array<Record<string, unknown>> }; error?: { code?: string; message?: string }; ms: number }
async function settle(promise: Promise<unknown>): Promise<Settled> {
  const started = performance.now();
  try {
    return { ok: (await promise) as Settled["ok"], ms: performance.now() - started };
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return { error: { code: e.code, message: e.message }, ms: performance.now() - started };
  }
}
const WRAP = (sql: string): string => `SELECT * FROM (\n${sql}\n) AS kyoube_q LIMIT 1001`;
const chain = (n: number, table = "orders", on = "on true"): string => `select 1 as one from ${table} a1 ${Array.from({ length: n - 1 }, (_, i) => `join ${table} a${i + 2} ${on}`).join(" ")} limit 1`;
const nested = (n: number, table: string): string => `${"select * from (".repeat(n)}select * from ${table}${Array.from({ length: n }, (_, i) => `) q${i}`).join("")}`;
const shapeOf = (sql: string) => statementShape(parse(sql)[0]!, columns);

/** What Postgres stores for a statement in the plugin's wrapper, asked as the superuser in company A's schema: its size, the WAL it wrote and how long Postgres took. */
async function stored(sql: string, read = false): Promise<{ bytes: number; wal: number; ms: number; body?: string }> {
  await admin.query(`BEGIN; SET LOCAL search_path TO "${a.schema}", pg_temp`);
  try {
    const lsn = (await admin.query<{ l: string }>("SELECT pg_current_wal_insert_lsn()::text AS l")).rows[0]!.l;
    const started = performance.now();
    await admin.query({ text: `CREATE FUNCTION pg_temp.kyoube_size() RETURNS void LANGUAGE sql BEGIN ATOMIC ${WRAP(sql)}\n; END`, queryMode: "extended" } as pg.QueryConfig);
    const ms = performance.now() - started;
    const row = (await admin.query<{ bytes: number; wal: string; body: string | null }>(
      `SELECT octet_length(prosqlbody::text) AS bytes, pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '${lsn}')::text AS wal, ${read ? "prosqlbody::text" : "NULL"} AS body FROM pg_proc WHERE proname = 'kyoube_size' AND pronamespace = pg_my_temp_schema()`,
    )).rows[0]!;
    return { bytes: row.bytes, wal: Number(row.wal), ms, ...(row.body === null ? {} : { body: row.body }) };
  } finally {
    await admin.query("ROLLBACK");
  }
}

/** The widest statements layer one lets through, one for each way a tree grows. */
const AT_THE_SHAPE_BOUND: Record<string, string> = {
  "27 tables of 15 columns joined": chain(27),
  "10 tables of 100 columns joined": chain(10, "wide"),
  // Eight: USING (id) makes a chain of equalities, and a longer one is refused (MAX_EQUIVALENT_ITEMS, fix round 5).
  "8 tables of 100 columns joined FULL … USING": chain(8, "wide", "using (id)").replaceAll(" join ", " full join "),
  "25 levels of select * over 100 columns": nested(25, "wide"),
  "26 branches of select * over 100 columns": Array.from({ length: 26 }, () => "select * from wide").join(" union all "),
  "50 tables of 100 columns in a comma list": `select 1 as one from ${Array.from({ length: 50 }, (_, i) => `wide a${i}`).join(", ")}`,
  "the longest list of expressions the bound on the text's structure holds": `select ${Array.from({ length: 410 }, (_, i) => `ref || '${i}' as c${i}`).join(", ")} from orders`,
};

describe("the shape bound of layer one, against what Postgres stores", () => {
  it("counts a joined column at about 160 bytes of tree and a returned one at about 300, on this server", async () => {
    const joined = await stored(chain(20));
    const perJoined = joined.bytes / shapeOf(chain(20)).joinColumns;
    expect(perJoined).toBeGreaterThan(140);
    expect(perJoined).toBeLessThan(180);
    const returned = await stored(nested(10, "wide"));
    const perReturned = returned.bytes / shapeOf(nested(10, "wide")).outputColumns;
    expect(perReturned).toBeGreaterThan(240);
    expect(perReturned).toBeLessThan(330);
  });

  it("lets nothing through that makes Postgres store more than two megabytes, and Postgres takes milliseconds over the largest", async () => {
    const report: Record<string, unknown> = {};
    for (const [name, sql] of Object.entries(AT_THE_SHAPE_BOUND)) {
      // Layer one accepts each, and each is near a bound.
      expect(assertReadOnlySelect(sql, { allowedTables: [...columns.keys()], tableColumns: columns }), name).toBe(sql);
      const shape = shapeOf(sql);
      const tree = await stored(sql);
      report[name] = { ...shape, chars: sql.length, treeBytes: tree.bytes, walBytes: tree.wal, postgresMs: Math.round(tree.ms) };
      expect(tree.bytes, name).toBeLessThan(2 * MAX_TREE_BYTES);
      expect(tree.wal, name).toBeLessThan(400_000);
      expect(tree.ms, name).toBeLessThan(within(ANALYSIS_TIMEOUT_MS / 4, ANALYSIS_TIMEOUT_MS / 2));
    }
    if (process.env.KYOUBE_SQL_SIZE_OUT) writeFileSync(process.env.KYOUBE_SQL_SIZE_OUT, JSON.stringify({ major, report }, null, 1));
    // The estimate stays on the safe side for the two shapes that grow fastest: a tree at the byte bound is one layer one refuses or nearly so.
    for (const sql of [chain(27), chain(10, "wide")]) expect((await stored(sql)).bytes / shapeOf(sql).listedColumns).toBeLessThan((1.1 * MAX_TREE_BYTES) / MAX_LISTED_COLUMNS);
  }, 120_000);

  it("refuses the 300- and 650-table joins before a session is opened, in milliseconds, saying what to do", async () => {
    const sent = vi.spyOn(reader, "select");
    for (const n of [300, 650]) {
      const result = await settle(records.sqlSelect(a, chain(n), [], { caller: "tool" }));
      // 300 tables by their number; 650 (16 kB) by the text's length, which is counted before anything is parsed (fix round 2).
      expect(result.error?.message, String(n)).toBe(n === 300
        ? "invalid: the statement reads from 300 tables, subqueries and functions in all; sql_select allows 50 in one statement. Split it into several statements"
        : "invalid: the statement is too long for sql_select: it has 3,254 words and symbols, and 2,500 are allowed. Split it into several statements, and pass a long list of values as one array parameter (x = any($1::text[]))");
      expect(result.ms, String(n)).toBeLessThan(within(250));
    }
    // Under the FROM bound, by the columns: 40 tables of 15, 15 tables of 100.
    for (const sql of [chain(40), chain(15, "wide")]) {
      const result = await settle(records.sqlSelect(a, sql, [], { caller: "tool" }));
      expect(result.error?.message).toMatch(/^invalid: the statement is too large for sql_select: its joins and select lists spread over about [\d,]+ columns, and 6,000 are allowed/);
      expect(result.ms).toBeLessThan(within(250));
    }
    expect(sent).not.toHaveBeenCalled();
    sent.mockRestore();
  });

  it("accepts every realistic statement far under the bounds: a tenth of the columns, a tenth of the tree", async () => {
    const most = Math.max(...REALISTIC.map((each) => shapeOf(each.sql).listedColumns));
    expect(most).toBeLessThan(MAX_LISTED_COLUMNS / 10);
    const fresh = new SqlReader(db.pool, { connectionString: db.url });
    const tool = new RecordsService(db.pool, schema, fresh);
    const trees: number[] = [];
    for (const each of REALISTIC) {
      fresh.counters.largestTree = 0;
      await tool.sqlSelect(a, each.sql, [...(each.params ?? [])]);
      trees.push(fresh.counters.largestTree);
    }
    if (process.env.KYOUBE_SQL_SIZE_OUT) writeFileSync(`${process.env.KYOUBE_SQL_SIZE_OUT}.realistic`, JSON.stringify({ major, mostListedColumns: most, treeBytes: { least: Math.min(...trees), most: Math.max(...trees) } }));
    expect(Math.min(...trees)).toBeGreaterThan(1000);
    expect(Math.max(...trees)).toBeLessThan(MAX_TREE_BYTES / 10);
  });
});

describe("the size of the tree the probe reads", () => {
  it("is asked of Postgres first: a tree over MAX_TREE_BYTES is refused unread, as invalid, saying what to reduce, and not as a gap in the validator", async () => {
    expect(MAX_TREE_BYTES).toBe(1_048_576);
    // Layer one off (a seam only tests reach): 40 tables of 15 columns are about two megabytes of tree.
    const sql = chain(40);
    expect((await stored(sql)).bytes).toBeGreaterThan(1.5 * MAX_TREE_BYTES);
    const before = { ...reader.counters, refusedBy: { ...reader.counters.refusedBy } };
    logged.length = 0;
    const result = await settle(alone.sqlSelect(a, sql, [], { caller: "tool" }));
    expect(result.error?.message).toBe(
      "invalid: the statement is too large for sql_select to check: what Postgres makes of it is over 1 MB (1,048,576 bytes). Join fewer tables, join subqueries that select only the columns needed, and name columns instead of *",
    );
    expect(reader.counters.ran).toBe(before.ran);
    expect(reader.counters.refusedBy.size).toBe((before.refusedBy.size ?? 0) + 1);
    // Never read: the largest tree the reader has taken from Postgres is still within the bound.
    expect(reader.counters.largestTree).toBeLessThanOrEqual(MAX_TREE_BYTES);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.message).toBe("sql_select refused a statement because what Postgres makes of it is larger than it reads; it did not run");
    expect(logged[0]!.message).not.toMatch(/gap|report/);
    expect(logged[0]!.meta).toMatchObject({ kind: "size", reference: "tree" });
    // And a second one logs nothing more.
    await settle(alone.sqlSelect(a, sql, [], { caller: "tool" }));
    expect(logged).toHaveLength(1);
    // Much larger trees too: Postgres is asked for the stored size, and does not unpack one that is over the bound even so.
    for (const large of [chain(100), nested(300, "wide")]) {
      const big = await settle(alone.sqlSelect(a, large, [], { caller: "tool" }));
      expect(big.error?.message).toMatch(/^invalid: the statement is too large for sql_select to check: what Postgres makes of it is over 1 MB/);
      expect(big.ms).toBeLessThan(within(1500));
    }
    expect(reader.counters.largestTree).toBeLessThanOrEqual(MAX_TREE_BYTES);
    expect((await admin.query("SELECT 1 FROM pg_proc WHERE proname = 'kyoube_probe'")).rowCount).toBe(0);
  }, 60_000);

  it("reads and judges a tree just under the bound, through the tool as shipped", async () => {
    const sql = chain(27);
    const tree = await stored(sql);
    expect(tree.bytes).toBeGreaterThan(0.8 * MAX_TREE_BYTES);
    expect(tree.bytes).toBeLessThan(MAX_TREE_BYTES);
    const result = await settle(records.sqlSelect(a, sql, [], { caller: "tool" }));
    expect(result.ok?.rows).toEqual([{ one: 1 }]);
    expect(reader.counters.largestTree).toBe(tree.bytes);
    expect(result.ms).toBeLessThan(within(1000));
    // How long such a call takes, and an ordinary one beside it.
    const timed = async (statement: string): Promise<number> => {
      const times: number[] = [];
      for (let i = 0; i < 21; i += 1) times.push((await settle(records.sqlSelect(a, statement, [], { caller: "tool" }))).ms);
      return times.sort((x, y) => x - y)[10]!;
    };
    const largest = await timed(sql);
    const ordinary = await timed("select c.name, count(*) as n from orders o join customers c on c.id = o.customer group by c.name");
    if (process.env.KYOUBE_SQL_SIZE_OUT) writeFileSync(`${process.env.KYOUBE_SQL_SIZE_OUT}.largest`, JSON.stringify({ major, treeBytes: tree.bytes, medianMs: { largest, ordinary } }));
    // Well inside a tool call's nine seconds.
    expect(largest).toBeLessThan(within(500, 9_000));
  });

  it("holds the plugin's event loop under EVENT_LOOP_STALL_MS for the largest tree it reads", async () => {
    // The largest tree a join chain stores within the bound: 28 tables of 15 columns.
    const tree = await stored(chain(28), true);
    expect(tree.bytes).toBeGreaterThan(0.9 * MAX_TREE_BYTES);
    expect(tree.bytes).toBeLessThanOrEqual(MAX_TREE_BYTES);
    const times: number[] = [];
    for (let i = 0; i < 9; i += 1) {
      const started = performance.now();
      collectReferences(tree.body!, major);
      times.push(performance.now() - started);
    }
    times.sort((x, y) => x - y);
    if (process.env.KYOUBE_SQL_SIZE_OUT) writeFileSync(`${process.env.KYOUBE_SQL_SIZE_OUT}.walk`, JSON.stringify({ major, treeBytes: tree.bytes, medianMs: times[4], maxMs: times[8] }));
    // The median, so that a collection of garbage in one run does not decide it.
    expect(times[4]!).toBeLessThan(within(EVENT_LOOP_STALL_MS));
  });
});

describe("Postgres's own time to analyse a statement", () => {
  it("is ANALYSIS_TIMEOUT_MS at most: a statement Postgres is slow to analyse is refused as too large, well within the call's deadline, and leaves nothing", async () => {
    expect(ANALYSIS_TIMEOUT_MS).toBe(1000);
    // Layer one off: 650 tables joined, 16 kB of text. Postgres needs seconds to store its half gigabyte of tree.
    const before = reader.counters.ran;
    const result = await settle(alone.sqlSelect(a, chain(650), [], { caller: "tool" }));
    const timedOut = "invalid: the statement is too large for sql_select to check: Postgres had not finished analysing it after 1 s. Join fewer tables, join subqueries that select only the columns needed, and name columns instead of *";
    // A server with the database's cap on each process's memory (docker-compose.yml, fix round 5) may stop it at
    // the cap before the second is up: answered as too large as well.
    const limits = String((await admin.query<{ l: string }>("SELECT pg_read_file('/proc/' || pg_backend_pid() || '/limits') AS l")).rows[0]!.l);
    const capped = !/^Max data size\s+unlimited/m.test(limits);
    const answer = result.error?.message ?? "";
    if (capped) expect(answer === timedOut || /^invalid: the statement is too large for sql_select: the database ran out of the memory one of its processes may hold/.test(answer), answer).toBe(true);
    else expect(answer).toBe(timedOut);
    // PREPARE and the function's creation each within the limit, and the rest of the call: far inside a tool call's nine seconds.
    expect(result.ms).toBeLessThan(within(3500, 9_000));
    expect(reader.counters.ran).toBe(before);
    expect(reader.counters.largestTree).toBeLessThanOrEqual(MAX_TREE_BYTES);
    expect((await admin.query("SELECT 1 FROM pg_proc WHERE proname = 'kyoube_probe'")).rowCount).toBe(0);
    // 300 tables (7.4 kB): Postgres stores its hundred megabytes in about a second, so it is refused by one bound or the other, as too large either way.
    const three = await settle(alone.sqlSelect(a, chain(300), [], { caller: "tool" }));
    expect(three.error?.message).toMatch(/^invalid: the statement is too large for sql_select to check: (what Postgres makes of it is over 1 MB|Postgres had not finished analysing it after 1 s)/);
    expect(three.ms).toBeLessThan(within(3500, 9_000));
    expect(reader.counters.ran).toBe(before);
    expect(reader.counters.largestTree).toBeLessThanOrEqual(MAX_TREE_BYTES);
    // The session is given back and works.
    expect((await settle(records.sqlSelect(a, "select count(*)::int as n from orders", []))).ok?.rows).toEqual([{ n: 1 }]);
  }, 60_000);
});

describe("one company's largest statements and another company's calls", () => {
  it("leave the other company's calls quick: no call waits on the check of another's statement for longer than the stall bound allows", async () => {
    const worst = chain(27);
    // Company B's ordinary call with nothing else going on, for comparison.
    const quiet: number[] = [];
    for (let i = 0; i < 50; i += 1) quiet.push((await settle(records.sqlSelect(b, "select body from notes", [], { caller: "tool" }))).ms);
    quiet.sort((x, y) => x - y);
    let flooding = true;
    let floods = 0;
    const memoryBefore = process.memoryUsage().rss;
    let memoryPeak = memoryBefore;
    // Company A: three of its largest admitted statements at a time, one after another.
    const flood = Promise.all(Array.from({ length: 3 }, async () => {
      while (flooding) {
        const result = await settle(records.sqlSelect(a, worst, [], { caller: "tool" }));
        expect(result.ok?.rows ?? result.error?.message).toEqual([{ one: 1 }]);
        floods += 1;
      }
    }));
    let last = performance.now();
    let stall = 0;
    const tick = setInterval(() => {
      const now = performance.now();
      stall = Math.max(stall, now - last - 5);
      last = now;
      memoryPeak = Math.max(memoryPeak, process.memoryUsage().rss);
    }, 5);
    // Company B meanwhile: an ordinary call, a hundred times.
    const times: number[] = [];
    for (let i = 0; i < 100; i += 1) {
      const result = await settle(records.sqlSelect(b, "select body from notes", [], { caller: "tool" }));
      expect(result.ok?.rows).toEqual([{ body: "x" }]);
      times.push(result.ms);
    }
    flooding = false;
    await flood;
    clearInterval(tick);
    times.sort((x, y) => x - y);
    if (process.env.KYOUBE_SQL_SIZE_OUT) writeFileSync(`${process.env.KYOUBE_SQL_SIZE_OUT}.flood`, JSON.stringify({ major, floods, quietMs: { median: quiet[25], max: quiet[49] }, otherCompanyMs: { median: times[50], p95: times[95], max: times[99] }, longestStallMs: stall, memoryGrowthMB: (memoryPeak - memoryBefore) / 1e6 }));
    expect(floods).toBeGreaterThan(20);
    // The loop was never held for longer than the stall bound: one tree is read at a time, with a turn of the loop between two.
    expect(stall).toBeLessThan(within(EVENT_LOOP_STALL_MS));
    // An ordinary call makes some ten round trips, each of which may wait behind one check: 250 ms is the bound stated for it, and the median is far under that.
    expect(times[99]!).toBeLessThan(within(250));
    expect(times[50]!).toBeLessThan(within(100));
    // Three megabyte trees at a time, read and dropped: the process grows by tens of megabytes, not by more with every call. 250 MB is the bound stated.
    expect(memoryPeak - memoryBefore).toBeLessThan(250e6);
  }, 120_000);
});
