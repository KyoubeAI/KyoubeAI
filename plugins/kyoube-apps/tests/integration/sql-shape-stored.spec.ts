import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { sharedSqlParsePool } from "../../src/data/sql-parse-pool.js";
import { parseSelectHere, validateOffLoop } from "../../src/data/sql-select.js";
import { MAX_EXPANDED_BYTES, MAX_LISTED_COLUMNS, statementShape } from "../../src/data/sql-shape.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { MAX_TREE_BYTES } from "../../src/db/sql-probe.js";
import { probeCharge, probeReservation } from "../../src/db/sql-probe-budget.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";
import { ORDINARY } from "./sql-corpus.js";
import { CONSTRUCTS, JUDGE_TABLES, REALISTIC } from "./sql-judge-statements.js";
import { FORMS, rep, SIZES, TABLE_NAMES } from "./sql-shape-forms.js";
import { scopingStatement, seeded } from "./sql-scoping-gen.js";

/**
 * The shape bound of layer one (src/data/sql-shape.ts) as a property, on a live server: whatever
 * statement it admits, the tree Postgres stores for it is within STORED_BOUND.
 *
 * A review found three forms the count missed (a recursive WITH query, `alias.*` of an outer level,
 * `alias.*` in an expression), each admitted and stored at 16 to 88 MB: nothing reached the plugin
 * (the probe reads no tree over 1 MB), but Postgres wrote it, 20 to 27 MB of WAL and catalog growth
 * a second from one company. So this does not test examples of the bound: it generates the ways a
 * statement can make Postgres write columns out (WITH queries referenced many times, recursive and
 * plain; LATERAL subqueries and subqueries in conditions with stars of the levels around them;
 * stars in ROW(), comparisons and function arguments; set operations; nesting; joins), over
 * tables of 6, 15, 100 and 1,000 columns and at every size up to where the bound refuses, asks
 * layer one, and for everything it admits asks Postgres how large the tree is.
 */
const A = "8a8a8a8a-8a8a-4a8a-8a8a-8a8a8a8a8a8a";
/** The largest tree, in bytes of its text, that Postgres may store for a statement layer one admits: what its expanded size may be (sql-shape.ts). */
const STORED_BOUND = MAX_EXPANDED_BYTES;
/** The most write-ahead log one admitted statement may make Postgres write, in bytes. */
const WAL_BOUND = Number(process.env.KYOUBE_SQL_WAL_BOUND ?? 1_200_000);
/** The longest Postgres may take to analyse an admitted statement, both of the probe's steps together, in ms, and the most its backend may grow meanwhile (R-1 of fix round 4). */
const ANALYSIS_MS_BOUND = 500;
const ANALYSIS_MEMORY_BOUND = 100 * 1024 * 1024;
/** A sweep's time: KYOUBE_SQL_SWEEP_TIMEOUT_MS gives a larger sweep (KYOUBE_SQL_SCOPING_N) the time it needs. */
const SWEEP_TIMEOUT_MS = Number(process.env.KYOUBE_SQL_SWEEP_TIMEOUT_MS ?? 900_000);
/**
 * Whether what Postgres did with an admitted statement is outside the bounds: it stored more than the
 * expanded size layer one counted for it (which must be an upper bound) or than STORED_BOUND, wrote
 * more WAL than WAL_BOUND or than it was charged, was charged more than the reservation made from the
 * expanded size before the probe (sql-probe-budget.ts probeReservation), or took longer or grew its
 * backend more than the analysis bounds.
 */
const outside = (size: Stored, expanded: number): string | undefined => {
  if (size.bytes > expanded) return `stored ${size.bytes} over its expanded size ${expanded}`;
  if (size.bytes > STORED_BOUND) return `stored ${size.bytes}`;
  if (size.wal > WAL_BOUND || size.wal > size.charge) return `WAL ${size.wal}, charged ${size.charge}`;
  if (size.charge > probeReservation(expanded)) return `charged ${size.charge} over its reservation ${probeReservation(expanded)}`;
  if (size.analysisMs > ANALYSIS_MS_BOUND) return `analysed in ${Math.round(size.analysisMs)} ms`;
  if (size.analysisMemory > ANALYSIS_MEMORY_BOUND) return `analysis grew the backend ${size.analysisMemory} bytes`;
  if (size.planMs > ANALYSIS_MS_BOUND) return `planned in ${Math.round(size.planMs)} ms`;
  if (size.planMemory > ANALYSIS_MEMORY_BOUND) return `planning grew the backend ${size.planMemory} bytes`;
  return undefined;
};

/** The form of sql-shape-forms.ts nested in an operand Postgres analyses once: it grows by a constant at each level, and is admitted at every size. */
const NOT_COPIED_FORM = "CASE x WHEN nested n deep";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let schema: SchemaService;
let reader: SqlReader;
let records: RecordsService;
let admin: pg.Client;
let major: number;
let columns: Map<string, string[]>;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-shape-stored.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  reader = new SqlReader(db.pool, { connectionString: db.url });
  records = new RecordsService(db.pool, schema, reader);
  a = await ensureCompany(db.pool, A);
  const by = { kind: "user", id: "u1" };
  for (const [name, fields] of Object.entries(JUDGE_TABLES)) await schema.createTable(a, { name, fields: fields as never }, by);
  const texts = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `f${i}`, kind: "text" })) as never;
  // Six columns (one field and the five every table has), a hundred, and a thousand.
  await schema.createTable(a, { name: "narrow", fields: texts(1) }, by);
  await schema.createTable(a, { name: "wide", fields: texts(95) }, by);
  await schema.createTable(a, { name: "huge", fields: texts(995) }, by);
  admin = new pg.Client({ connectionString: (() => { const url = new URL(process.env.KYOUBE_TEST_DATABASE_URL!); url.pathname = new URL(db.url).pathname; return url.toString(); })() });
  await admin.connect();
  major = Math.floor(Number((await admin.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num) / 10000);
  columns = new Map((await schema.listTableColumns(a)) as Map<string, string[]>);
  await reader.select(a, "SELECT 1 AS one", [], { timeoutMs: 5000 });
}, 300_000);
afterAll(async () => {
  await admin?.end();
  await db.close();
});

const WRAP = (sql: string): string => `SELECT * FROM (\n${sql}\n) AS kyoube_q LIMIT 1001`;
interface Stored { bytes: number; packed: number; dependencies: number; wal: number; charge: number; analysisMs: number; analysisMemory: number; planMs: number; planMemory: number }
/**
 * What Postgres stores for a statement in the plugin's wrapper, asked as the superuser in company A's
 * schema: the tree's text, its size as stored, the dependencies recorded, the WAL written, and what
 * the probe is charged for it (sql-probe-budget.ts); or why Postgres would not analyse it.
 *
 * The WAL is read from the server's log position, which everything on the server moves: the first
 * write after a checkpoint also writes the full images of the catalog pages it changes (up to 150 kB,
 * once per page per checkpoint), and autovacuum cleans the catalog rows the sweep leaves behind
 * while it runs (a pass over `pg_depend` writes tens of kB for some milliseconds). Neither is the
 * statement's, and both only add. So the statement is stored again in the same transaction, up to
 * five times, after pauses that grow to 3.2 s for a pass to end, and the least WAL seen is taken,
 * stopping as soon as it is within the bounds: the statement's own WAL is at most that. (Measured
 * alone, the statements a 3,000-statement sweep first flagged this way wrote 5 to 11 kB.)
 */
const STORE_PAUSES_MS = [0, 0, 100, 400, 3200];
/** With an output file, a line to `<file>.progress` every 50 statements of a sweep (they run for minutes). */
function progressTo(out: string | undefined): () => void {
  let n = 0;
  const started = performance.now();
  return () => {
    n += 1;
    if (out && n % 50 === 0) writeFileSync(`${out}.progress`, `${n} statements, ${Math.round((performance.now() - started) / 1000)} s\n`, { flag: "a" });
  };
}
/** The backend's resident memory now, and its peak since the last reset (Linux /proc/self/status, read by the backend itself). */
const MEMORY_SQL = "SELECT substring(s from 'VmHWM:\\s+(\\d+)')::int8 * 1024 AS peak, substring(s from 'VmRSS:\\s+(\\d+)')::int8 * 1024 AS now FROM pg_catalog.pg_read_file('/proc/self/status') s";
/** Sets the backend's peak memory to what it holds now (Linux: writing 5 to /proc/self/clear_refs), and says what that is. */
async function resetPeak(): Promise<number> {
  await admin.query("COPY (SELECT 5) TO '/proc/self/clear_refs'");
  return Number((await admin.query<{ now: string }>(MEMORY_SQL)).rows[0]!.now);
}
const peak = async (): Promise<number> => Number((await admin.query<{ peak: string }>(MEMORY_SQL)).rows[0]!.peak);
/**
 * What Postgres's analysis of a statement costs, as the probe has it made: PREPARE alone, then the
 * function in the wrapper. Both timed together, and the most the backend grew in either. And what
 * planning it costs (fix round 5), as the reader runs it: EXPLAIN of the wrapped statement with JIT off,
 * its Planning Time and the backend's growth (EXPLAIN's text included).
 */
async function analysis(sql: string): Promise<{ ms: number; memory: number; planMs: number; planMemory: number }> {
  await admin.query(`BEGIN; SET LOCAL search_path TO "${a.schema}", pg_temp; SET LOCAL statement_timeout = 20000`);
  try {
    let base = await resetPeak();
    let started = performance.now();
    await admin.query({ text: `PREPARE kyoube_size AS ${sql}`, queryMode: "extended" } as pg.QueryConfig);
    let ms = performance.now() - started;
    let memory = (await peak()) - base;
    await admin.query("DEALLOCATE kyoube_size");
    base = await resetPeak();
    started = performance.now();
    await admin.query({ text: `CREATE FUNCTION pg_temp.kyoube_size() RETURNS void LANGUAGE sql BEGIN ATOMIC ${WRAP(sql)}\n; END`, queryMode: "extended" } as pg.QueryConfig);
    ms += performance.now() - started;
    memory = Math.max(memory, (await peak()) - base);
    await admin.query("ROLLBACK; BEGIN; SET LOCAL jit = off; SET LOCAL enable_mergejoin = off; SET LOCAL geqo_threshold = 8; SET LOCAL geqo_effort = 1");
    await admin.query(`SET LOCAL search_path TO "${a.schema}", pg_temp; SET LOCAL statement_timeout = 20000`);
    base = await resetPeak();
    const plan = await admin.query<{ "QUERY PLAN": string }>({ text: `EXPLAIN (SUMMARY ON, COSTS OFF) ${WRAP(sql)}`, queryMode: "extended" } as pg.QueryConfig);
    const planMemory = (await peak()) - base;
    const line = plan.rows.map((row) => row["QUERY PLAN"]).find((text) => text.startsWith("Planning Time:")) ?? "";
    return { ms, memory, planMs: Number(/([\d.]+) ms/.exec(line)?.[1] ?? 0), planMemory };
  } finally {
    await admin.query("ROLLBACK");
  }
}
async function stored(sql: string): Promise<Stored | string> {
  let cost: { ms: number; memory: number; planMs: number; planMemory: number };
  try {
    cost = await analysis(sql);
  } catch (error) {
    return (error as Error).message.slice(0, 80);
  }
  await admin.query(`BEGIN; SET LOCAL search_path TO "${a.schema}", pg_temp; SET LOCAL statement_timeout = 20000; SAVEPOINT kyoube_size`);
  try {
    let found: Stored | undefined;
    for (let attempt = 0; attempt < STORE_PAUSES_MS.length && (!found || found.wal > Math.min(found.charge, WAL_BOUND)); attempt += 1) {
      if (STORE_PAUSES_MS[attempt]! > 0) await new Promise((resolve) => setTimeout(resolve, STORE_PAUSES_MS[attempt]));
      const lsn = (await admin.query<{ l: string }>("SELECT pg_current_wal_insert_lsn()::text AS l")).rows[0]!.l;
      await admin.query({ text: `CREATE FUNCTION pg_temp.kyoube_size() RETURNS void LANGUAGE sql BEGIN ATOMIC ${WRAP(sql)}\n; END`, queryMode: "extended" } as pg.QueryConfig);
      const row = (await admin.query<{ bytes: number; packed: number; dependencies: number; wal: string }>(
        "SELECT octet_length(p.prosqlbody::text) AS bytes, pg_column_size(p.prosqlbody) AS packed, " +
          "(SELECT count(*) FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid)::int AS dependencies, " +
          `pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '${lsn}')::text AS wal FROM pg_proc p WHERE p.proname = 'kyoube_size' AND p.pronamespace = pg_my_temp_schema()`,
      )).rows[0]!;
      await admin.query("ROLLBACK TO SAVEPOINT kyoube_size");
      const wal = Math.min(Number(row.wal), found?.wal ?? Number.POSITIVE_INFINITY);
      found = { bytes: row.bytes, packed: row.packed, dependencies: row.dependencies, wal, charge: probeCharge(row.packed, row.dependencies), analysisMs: cost.ms, analysisMemory: cost.memory, planMs: cost.planMs, planMemory: cost.planMemory };
    }
    return found!;
  } catch (error) {
    return (error as Error).message.slice(0, 80);
  } finally {
    await admin.query("ROLLBACK");
  }
}
/** Layer one's answer for a statement, as the tool asks it (the parse in the parser's thread, under its limits), and what the shape check counted where the statement got that far. */
async function layerOne(sql: string): Promise<{ admitted: boolean; shape?: ReturnType<typeof statementShape> }> {
  let shape: ReturnType<typeof statementShape> | undefined;
  try {
    await validateOffLoop(sql, { allowedTables: [...columns.keys()], tableColumns: columns }, sharedSqlParsePool(), a.companyId);
    // What the count made of it, read here (a statement the validator admitted parses in milliseconds).
    shape = statementShape(parseSelectHere(sql).statement, columns);
    return { admitted: true, shape };
  } catch {
    return { admitted: false, shape };
  }
}
const admitted = async (sql: string): Promise<boolean> => (await layerOne(sql)).admitted;


describe("whatever the shape check admits, Postgres stores within STORED_BOUND", () => {
  it("over every form, table and size generated: recursive and plain WITH queries, stars of outer levels, stars in expressions, set operations, nesting and joins", async () => {
    const out: Array<Record<string, unknown>> = [];
    const over: string[] = [];
    let admittedCount = 0;
    let most = { bytes: 0, wal: 0, packed: 0, perListed: 0, form: "" };
    let mostWal = 0;
    let mostCharge = 0;
    let mostMs = 0;
    let mostMemory = 0;
    let mostPlanMs = 0;
    let mostPlanMemory = 0;
    const statements: Array<{ form: string; table: string; n: number; sql: string }> = [];
    for (const [form, make] of Object.entries(FORMS)) for (const table of TABLE_NAMES) for (const n of SIZES) statements.push({ form, table, n, sql: make(table, n) });
    // A review's own statements, given as a file of { name, sql }, are held to the same.
    for (const file of (process.env.KYOUBE_SQL_SHAPE_IN ?? "").split(",").filter(Boolean)) {
      for (const each of JSON.parse(readFileSync(file, "utf8")) as Array<{ name: string; sql: string }>) statements.push({ form: `review: ${each.name}`, table: "", n: 0, sql: each.sql });
    }
    const progress = progressTo(process.env.KYOUBE_SQL_SHAPE_OUT);
    for (const each of statements) {
      progress();
      const { admitted: admits, shape } = await layerOne(each.sql);
      const record: Record<string, unknown> = { form: each.form, table: each.table, n: each.n, chars: each.sql.length, admitted: admits, listed: shape?.listedColumns, expanded: shape?.expandedBytes };
      if (admits) {
        admittedCount += 1;
        const size = await stored(each.sql);
        if (typeof size === "string") record.postgres = size;
        else {
          Object.assign(record, size);
          const perListed = size.bytes / Math.max(1, shape!.listedColumns);
          if (size.bytes > most.bytes) most = { ...size, perListed, form: `${each.form} over ${each.table}, n = ${each.n}` };
          mostWal = Math.max(mostWal, size.wal);
          mostCharge = Math.max(mostCharge, size.charge);
          mostMs = Math.max(mostMs, size.analysisMs);
          mostMemory = Math.max(mostMemory, size.analysisMemory);
          mostPlanMs = Math.max(mostPlanMs, size.planMs);
          mostPlanMemory = Math.max(mostPlanMemory, size.planMemory);
          const why = outside(size, shape!.expandedBytes);
          if (why) over.push(`${each.form} over ${each.table}, n = ${each.n}: ${why}; counted ${shape!.listedColumns} columns, ${shape!.expandedBytes} bytes`);
        }
      }
      out.push(record);
    }
    if (process.env.KYOUBE_SQL_SHAPE_OUT) writeFileSync(process.env.KYOUBE_SQL_SHAPE_OUT, JSON.stringify({ major, statements: statements.length, admitted: admittedCount, most, mostWal, mostCharge, mostMs, mostMemory, mostPlanMs, mostPlanMemory, over, out }, null, 1));
    expect(over).toEqual([]);
    // Not vacuous: hundreds are admitted and stored, some of them near the bound of the count; and every form is refused somewhere.
    expect(admittedCount).toBeGreaterThan(300);
    expect(out.filter((each) => each.admitted && typeof each.bytes === "number").length).toBeGreaterThan(250);
    expect(out.some((each) => each.admitted && Number(each.listed) > 0.8 * MAX_LISTED_COLUMNS)).toBe(true);
    // Every form is refused somewhere, but the one whose operand Postgres does not copy (CASE x WHEN: x is analysed once), admitted at every size.
    for (const form of Object.keys(FORMS)) expect(out.some((each) => each.form === form && !each.admitted), form).toBe(form !== NOT_COPIED_FORM);
    expect(most.bytes).toBeGreaterThan(0.5 * MAX_TREE_BYTES);
  }, SWEEP_TIMEOUT_MS);

  it("over statements generated at random over Postgres's scoping rules: stars, reused aliases, VALUES, ROW, LATERAL and plain subqueries in FROM, recursive and plain WITH queries, at random depth", async () => {
    // KYOUBE_SQL_SCOPING_N and _SEED run a larger sweep, as the report's was; the suite runs this many.
    const total = Number(process.env.KYOUBE_SQL_SCOPING_N ?? "300");
    const random = seeded(Number(process.env.KYOUBE_SQL_SCOPING_SEED ?? "20261202"));
    const over: string[] = [];
    let admittedCount = 0;
    let storedCount = 0;
    let refusedByPostgres = 0;
    let most = { bytes: 0, wal: 0, packed: 0, listed: 0, sql: "" };
    let mostWal = 0;
    let mostCharge = 0;
    let mostMs = 0;
    let mostMemory = 0;
    let mostPlanMs = 0;
    let mostPlanMemory = 0;
    const out: Array<Record<string, unknown>> = [];
    const progress = progressTo(process.env.KYOUBE_SQL_SCOPING_OUT);
    for (let i = 0; i < total; i += 1) {
      progress();
      // Half of them with expressions of every form the validator admits, composed at random depth (fix round 4).
      const expressions = random() < 0.5 ? undefined : 1 + Math.floor(random() * 6);
      const sql = scopingStatement(random, { depth: 1 + Math.floor(random() * 4), repeat: [4, 8, 16, 32, 48][Math.floor(random() * 5)]!, expressions });
      if (sql.length > 20_000) continue;
      const { admitted: admits, shape } = await layerOne(sql);
      const record: Record<string, unknown> = { chars: sql.length, admitted: admits, listed: shape?.listedColumns, expanded: shape?.expandedBytes, copies: shape?.copies };
      if (admits) {
        admittedCount += 1;
        const size = await stored(sql);
        if (typeof size === "string") {
          refusedByPostgres += 1;
          record.postgres = size;
        } else {
          storedCount += 1;
          Object.assign(record, size);
          if (size.bytes > most.bytes) most = { ...size, listed: shape!.listedColumns, sql };
          mostWal = Math.max(mostWal, size.wal);
          mostCharge = Math.max(mostCharge, size.charge);
          mostMs = Math.max(mostMs, size.analysisMs);
          mostMemory = Math.max(mostMemory, size.analysisMemory);
          mostPlanMs = Math.max(mostPlanMs, size.planMs);
          mostPlanMemory = Math.max(mostPlanMemory, size.planMemory);
          const why = outside(size, shape!.expandedBytes);
          if (why) over.push(`${why}; counted ${shape!.listedColumns} columns, ${shape!.expandedBytes} bytes: ${sql}`);
        }
      }
      out.push(record);
    }
    if (process.env.KYOUBE_SQL_SCOPING_OUT) writeFileSync(process.env.KYOUBE_SQL_SCOPING_OUT, JSON.stringify({ major, total, admitted: admittedCount, stored: storedCount, refusedByPostgres, most, mostWal, mostCharge, mostMs, mostMemory, mostPlanMs, mostPlanMemory, over, out }));
    expect(over).toEqual([]);
    // Not vacuous: a good part is admitted and stored, and the count is met near its bound by some.
    expect(storedCount).toBeGreaterThan(total / 5);
    expect(out.some((each) => each.admitted && Number(each.listed) > 0.5 * MAX_LISTED_COLUMNS)).toBe(true);
  }, SWEEP_TIMEOUT_MS);

  it("over statements generated with every clause (windows, FILTER, aggregate ORDER BY, GROUP BY, HAVING, ORDER BY, DISTINCT ON, LIMIT, OFFSET) and subqueries and WITH queries whose columns are named several times, at random depth: refused, or analysed and planned within the bounds", async () => {
    // Fix round 5: the planner's copies. KYOUBE_SQL_CLAUSES_N and _SEED run a larger sweep, as the report's was.
    const total = Number(process.env.KYOUBE_SQL_CLAUSES_N ?? "300");
    const random = seeded(Number(process.env.KYOUBE_SQL_CLAUSES_SEED ?? "20261203"));
    const over: string[] = [];
    let admittedCount = 0;
    let storedCount = 0;
    let refusedByPostgres = 0;
    let copied = 0;
    const most = { bytes: 0, wal: 0, charge: 0, analysisMs: 0, analysisMemory: 0, planMs: 0, planMemory: 0 };
    const out: Array<Record<string, unknown>> = [];
    const progress = progressTo(process.env.KYOUBE_SQL_CLAUSES_OUT);
    for (let i = 0; i < total; i += 1) {
      progress();
      const sql = scopingStatement(random, { depth: 1 + Math.floor(random() * 4), repeat: [2, 4, 8, 16][Math.floor(random() * 4)]!, expressions: 1 + Math.floor(random() * 4), clauses: true });
      if (sql.length > 20_000) continue;
      const { admitted: admits, shape } = await layerOne(sql);
      const record: Record<string, unknown> = { chars: sql.length, admitted: admits, expanded: shape?.expandedBytes, copiedBy: shape?.copiedBy };
      if (admits) {
        admittedCount += 1;
        if (shape!.copiedBy.includes("subquery")) copied += 1;
        const size = await stored(sql);
        if (typeof size === "string") {
          refusedByPostgres += 1;
          record.postgres = size;
        } else {
          storedCount += 1;
          Object.assign(record, size);
          for (const key of Object.keys(most) as Array<keyof typeof most>) most[key] = Math.max(most[key], size[key]);
          const why = outside(size, shape!.expandedBytes);
          if (why) over.push(`${why}; counted ${shape!.expandedBytes} bytes: ${sql}`);
        }
      }
      out.push(record);
    }
    if (process.env.KYOUBE_SQL_CLAUSES_OUT) writeFileSync(process.env.KYOUBE_SQL_CLAUSES_OUT, JSON.stringify({ major, total, admitted: admittedCount, stored: storedCount, refusedByPostgres, copied, most, over, out }));
    expect(over).toEqual([]);
    // Not vacuous: a good part is admitted and planned, many of them with pulled-up columns named several times.
    expect(storedCount).toBeGreaterThan(total / 5);
    expect(copied).toBeGreaterThan(total / 10);
  }, SWEEP_TIMEOUT_MS);

  it("and over the statements of the test suite: the realistic, the constructs and the ordinary ones", async () => {
    let largest = 0;
    for (const sql of [...REALISTIC.map((each) => each.sql), ...CONSTRUCTS.map((each) => each.sql), ...ORDINARY]) {
      if (/\$\d/.test(sql) || !(await admitted(sql))) continue;
      const size = await stored(sql);
      if (typeof size === "string") continue;
      largest = Math.max(largest, size.bytes);
      expect(size.bytes, sql).toBeLessThan(STORED_BOUND);
    }
    expect(largest).toBeGreaterThan(5000);
    expect(largest).toBeLessThan(MAX_TREE_BYTES / 10);
  }, 120_000);
});

describe("the review's floods, through the tool as shipped", () => {
  const joined = (n: number): string => rep(n, (i) => `${i ? "join " : ""}r r${i}${i ? " on true" : ""}`, " ");
  /** Each stored 16 to 88 MB and was admitted. */
  const FLOODS: Record<string, string> = {
    "recursive r(x) referenced 28 times over the 1,000-column table (0.6 kB; 8.9 MB of WAL a call)": `with recursive r(x) as (select * from huge union all select * from r where false) select 1 as one from ${joined(28)}`,
    "recursive r(x) referenced 48 times over the 100-column table (18.7 MB stored)": `with recursive r(x) as (select * from wide union all select * from r where false) select 1 as one from ${joined(48)}`,
    "49 LATERAL (select a.*) over the 100-column table (21.4 MB)": `select 1 as one from wide a ${rep(49, (i) => `join lateral (select a.*) b${i} on true`, " ")}`,
    "200 EXISTS (select a.*) over the 100-column table": `select 1 as one from wide a where ${rep(200, () => "exists (select a.*)", " and ")}`,
    "100 ROW(a.*) = ROW(a.*) over the 100-column table": `select 1 as one from wide a where ${rep(100, () => "row(a.*) = row(a.*)", " and ")}`,
  };
  const state = async (): Promise<{ wal: number; proc: number }> => {
    const row = (await admin.query<{ wal: string; proc: string }>("SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::text AS wal, pg_total_relation_size('pg_proc')::text AS proc")).rows[0]!;
    return { wal: Number(row.wal), proc: Number(row.proc) };
  };

  it("are refused by the shape before a session is opened: Postgres writes nothing for them", async () => {
    const sent = vi.spyOn(reader, "select");
    const before = await state();
    for (const [name, sql] of Object.entries(FLOODS)) {
      for (let call = 0; call < 5; call += 1) {
        const answer = await records.sqlSelect(a, sql, [], { caller: "tool" }).then(() => "rows", (error: Error) => error.message);
        expect(answer, name).toMatch(/^invalid: the statement is too large for sql_select: its joins and select lists spread over about [\d,]+ columns, and 6,000 are allowed/);
      }
    }
    expect(sent).not.toHaveBeenCalled();
    sent.mockRestore();
    const after = await state();
    // 25 calls that between them stored some 900 MB before: now what the server writes by itself meanwhile (autovacuum, hint bits), and nothing in pg_proc.
    expect(after.wal - before.wal).toBeLessThan(1_000_000);
    expect(after.proc - before.proc).toBeLessThanOrEqual(0);
  }, 120_000);

  it("and the largest statements of those forms that are admitted cost Postgres under WAL_BOUND each, in WAL and in pg_proc", async () => {
    // The most references, laterals and stars the count lets through over the 100-column table.
    const most = async (make: (n: number) => string): Promise<string> => {
      let n = 1;
      while (await admitted(make(n + 1))) n += 1;
      return make(n);
    };
    const largest: Record<string, string> = {
      "recursive WITH query referenced in a join": await most((n) => `with recursive r(x) as (select * from wide union all select * from r where false) select 1 as one from ${joined(n)}`),
      "LATERAL (select a.*)": await most((n) => `select 1 as one from wide a ${rep(n, (i) => `join lateral (select a.*) b${i} on true`, " ")}`),
      "EXISTS (select a.*)": await most((n) => `select 1 as one from wide a where ${rep(n, () => "exists (select a.*)", " and ")}`),
      "ROW(a.*) = ROW(a.*)": await most((n) => `select 1 as one from wide a where ${rep(n, () => "row(a.*) = row(a.*)", " and ")}`),
    };
    const report: Record<string, unknown> = {};
    for (const [name, sql] of Object.entries(largest)) {
      await records.sqlSelect(a, sql, [], { caller: "tool" }).catch(() => {});
      const before = await state();
      const calls = 20;
      let answer = "";
      for (let call = 0; call < calls; call += 1) answer = await records.sqlSelect(a, sql, [], { caller: "tool" }).then((result) => `rows: ${result.rows.length}`, (error: Error) => error.message.slice(0, 70));
      const after = await state();
      report[name] = { chars: sql.length, answer, walPerCall: Math.round((after.wal - before.wal) / calls), procGrowthPerCall: Math.round((after.proc - before.proc) / calls) };
      expect((after.wal - before.wal) / calls, name).toBeLessThan(WAL_BOUND);
      expect((after.proc - before.proc) / calls, name).toBeLessThan(WAL_BOUND);
    }
    if (process.env.KYOUBE_SQL_SHAPE_OUT) writeFileSync(`${process.env.KYOUBE_SQL_SHAPE_OUT}.floods`, JSON.stringify({ major, report }, null, 1));
  }, 300_000);
});
