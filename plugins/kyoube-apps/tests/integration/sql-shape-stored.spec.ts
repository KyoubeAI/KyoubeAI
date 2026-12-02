import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { sharedSqlParsePool } from "../../src/data/sql-parse-pool.js";
import { parseSelectHere, validateOffLoop } from "../../src/data/sql-select.js";
import { MAX_LISTED_COLUMNS, statementShape } from "../../src/data/sql-shape.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { MAX_TREE_BYTES } from "../../src/db/sql-probe.js";
import { probeCharge } from "../../src/db/sql-probe-budget.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";
import { ORDINARY } from "./sql-corpus.js";
import { CONSTRUCTS, JUDGE_TABLES, REALISTIC } from "./sql-judge-statements.js";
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
/** The largest tree, in bytes of its text, that Postgres may store for a statement layer one admits. */
const STORED_BOUND = 1.5 * MAX_TREE_BYTES;
/** The most write-ahead log one admitted statement may make Postgres write, in bytes. */
const WAL_BOUND = 400_000;
/** The most the probe is charged for one statement layer one admits (sql-probe-budget.ts probeCharge), in bytes: 456 kB is the most measured. */
const CHARGE_BOUND = 512 * 1024;
/** Whether what Postgres stored for an admitted statement is outside the bounds: too large, too much WAL, charged less than it wrote, or charged more than an admitted statement may be. */
const outside = (size: Stored): boolean => size.bytes > STORED_BOUND || size.wal > WAL_BOUND || size.wal > size.charge || size.charge > CHARGE_BOUND;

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
interface Stored { bytes: number; packed: number; dependencies: number; wal: number; charge: number }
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
async function stored(sql: string): Promise<Stored | string> {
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
      found = { bytes: row.bytes, packed: row.packed, dependencies: row.dependencies, wal, charge: probeCharge(row.packed, row.dependencies) };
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
const rep = (n: number, make: (i: number) => string, sep: string): string => Array.from({ length: n }, (_, i) => make(i)).join(sep);

/** Each way a statement makes Postgres write columns out, as a function of a table and a size. */
const FORMS: Record<string, (table: string, n: number) => string> = {
  "recursive WITH query, referenced n times in a join": (t, n) => `with recursive r(x) as (select * from ${t} union all select * from r where false) select 1 as one from ${rep(n, (i) => `${i ? "join " : ""}r r${i}${i ? " on true" : ""}`, " ")}`,
  "recursive WITH query, n references, select *": (t, n) => `with recursive r(x) as (select * from ${t} union all select * from r where false) select * from ${rep(n, (i) => `r r${i}`, ", ")}`,
  "plain WITH query, referenced n times in a join": (t, n) => `with w as (select * from ${t}) select 1 as one from ${rep(n, (i) => `${i ? "join " : ""}w w${i}${i ? " on true" : ""}`, " ")}`,
  "WITH query of a join, referenced n times in a join": (t, n) => `with w as (select x.*, y.* from ${t} x join ${t} y on true) select 1 as one from ${rep(n, (i) => `${i ? "join " : ""}w w${i}${i ? " on true" : ""}`, " ")}`,
  "n WITH queries, each select * of the one before": (t, n) => `with w0 as (select * from ${t})${rep(n, (i) => `, w${i + 1} as (select * from w${i})`, "")} select * from w${n}`,
  "LATERAL (select a.*), n times": (t, n) => `select 1 as one from ${t} a ${rep(n, (i) => `join lateral (select a.*) b${i} on true`, " ")}`,
  "LATERAL (select a.*, b.* of the one before), n times": (t, n) => `select 1 as one from ${t} a join lateral (select a.*) b0 on true ${rep(n, (i) => `join lateral (select b${i}.*) b${i + 1} on true`, " ")}`,
  "LATERAL (select a.* from another table), n times": (t, n) => `select 1 as one from ${t} a ${rep(n, (i) => `join lateral (select a.* from narrow z) b${i} on true`, " ")}`,
  "EXISTS (select a.*), n times": (t, n) => `select 1 as one from ${t} a where ${rep(n, () => "exists (select a.*)", " and ")}`,
  "EXISTS (select * from the table), n times": (t, n) => `select 1 as one from narrow a where ${rep(n, () => `exists (select * from ${t} z where z.id = a.id)`, " and ")}`,
  "IN (select a.id from a subquery of *), n times": (t, n) => `select 1 as one from narrow a where ${rep(n, () => `a.id in (select q.id from (select * from ${t}) q)`, " and ")}`,
  "ROW(a.*) in the select list, n times": (t, n) => `select ${rep(n, (i) => `row(a.*) as c${i}`, ", ")} from ${t} a`,
  "ROW(a.*) = ROW(a.*) in WHERE, n times": (t, n) => `select 1 as one from ${t} a where ${rep(n, () => "row(a.*) = row(a.*)", " and ")}`,
  "ROW(a.*) IS NOT NULL in a join condition, n joins": (t, n) => `select 1 as one from ${t} a ${rep(n, (i) => `join narrow b${i} on row(a.*) is not null`, " ")}`,
  "a.* as a function's arguments, n times": (t, n) => `select ${rep(n, (i) => `num_nulls(a.*) as c${i}`, ", ")} from ${t} a`,
  "a.*, n times in the select list": (t, n) => `select ${rep(n, () => "a.*", ", ")} from ${t} a`,
  "scalar subquery of ROW(z.*), n times": (t, n) => `select ${rep(n, (i) => `(select row(z.*) from ${t} z limit 1) as c${i}`, ", ")}`,
  "UNION ALL of select *, n branches": (t, n) => rep(n + 1, () => `select * from ${t}`, " union all "),
  "UNION of select *, n branches": (t, n) => rep(n + 1, () => `select * from ${t}`, " union "),
  "select distinct * nested n deep": (t, n) => `${"select distinct * from (".repeat(n)}select distinct * from ${t}${rep(n, (i) => `) q${i}`, "")}`,
  "select * nested n deep": (t, n) => `${"select * from (".repeat(n)}select * from ${t}${rep(n, (i) => `) q${i}`, "")}`,
  "JOIN chain of n": (t, n) => `select 1 as one from ${rep(n + 1, (i) => `${i ? "join " : ""}${t} a${i}${i ? " on true" : ""}`, " ")}`,
  "FULL JOIN USING chain of n": (t, n) => `select 1 as one from ${rep(n + 1, (i) => `${i ? "full join " : ""}${t} a${i}${i ? " using (id)" : ""}`, " ")}`,
  "JOIN chain of n subqueries of *": (t, n) => `select 1 as one from ${rep(n + 1, (i) => `${i ? "join " : ""}(select * from ${t}) a${i}${i ? " on true" : ""}`, " ")}`,
  "JOIN chain of n, select *": (t, n) => `select * from ${rep(n + 1, (i) => `${i ? "join " : ""}${t} a${i}${i ? " on true" : ""}`, " ")}`,
  "comma list of n, WHERE ROW(a0.*) = ROW(a1.*)": (t, n) => `select 1 as one from ${rep(n + 1, (i) => `${t} a${i}`, ", ")} where row(a0.*) = row(a1.*)`,
  "GROUP BY and ORDER BY ROW(a.*), n times": (t, n) => `select count(*) as n from ${t} a group by ${rep(n, () => "row(a.*)", ", ")} order by ${rep(n, () => "row(a.*)", ", ")}`,
  "window PARTITION BY ROW(a.*), n windows": (t, n) => `select ${rep(n, (i) => `count(*) over (partition by row(a.*)) as w${i}`, ", ")} from ${t} a`,
  "CASE of ROW(a.*) comparisons, n arms": (t, n) => `select case ${rep(n, () => "when row(a.*) is null then 1", " ")} end as c from ${t} a`,
  "subquery in FROM of EXISTS (select o.*) of the outer level, n times": (t, n) => `select 1 as one from ${t} o where exists (select 1 from narrow z where ${rep(n, () => "exists (select o.*)", " and ")})`,
};
const TABLE_NAMES = ["narrow", "orders", "wide", "huge"];
const SIZES = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64];

describe("whatever the shape check admits, Postgres stores within STORED_BOUND", () => {
  it("over every form, table and size generated: recursive and plain WITH queries, stars of outer levels, stars in expressions, set operations, nesting and joins", async () => {
    const out: Array<Record<string, unknown>> = [];
    const over: string[] = [];
    let admittedCount = 0;
    let most = { bytes: 0, wal: 0, packed: 0, perListed: 0, form: "" };
    let mostWal = 0;
    let mostCharge = 0;
    const statements: Array<{ form: string; table: string; n: number; sql: string }> = [];
    for (const [form, make] of Object.entries(FORMS)) for (const table of TABLE_NAMES) for (const n of SIZES) statements.push({ form, table, n, sql: make(table, n) });
    // A review's own statements, given as a file of { name, sql }, are held to the same.
    for (const file of (process.env.KYOUBE_SQL_SHAPE_IN ?? "").split(",").filter(Boolean)) {
      for (const each of JSON.parse(readFileSync(file, "utf8")) as Array<{ name: string; sql: string }>) statements.push({ form: `review: ${each.name}`, table: "", n: 0, sql: each.sql });
    }
    for (const each of statements) {
      const { admitted: admits, shape } = await layerOne(each.sql);
      const record: Record<string, unknown> = { form: each.form, table: each.table, n: each.n, chars: each.sql.length, admitted: admits, listed: shape?.listedColumns };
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
          if (outside(size)) over.push(`${each.form} over ${each.table}, n = ${each.n}: counted ${shape!.listedColumns}, stored ${size.bytes} bytes, ${size.wal} of WAL, charged ${size.charge}`);
        }
      }
      out.push(record);
    }
    if (process.env.KYOUBE_SQL_SHAPE_OUT) writeFileSync(process.env.KYOUBE_SQL_SHAPE_OUT, JSON.stringify({ major, statements: statements.length, admitted: admittedCount, most, mostWal, mostCharge, over, out }, null, 1));
    expect(over).toEqual([]);
    // Not vacuous: hundreds are admitted and stored, some of them near the bound of the count; and every form is refused somewhere.
    expect(admittedCount).toBeGreaterThan(300);
    expect(out.filter((each) => each.admitted && typeof each.bytes === "number").length).toBeGreaterThan(250);
    expect(out.some((each) => each.admitted && Number(each.listed) > 0.8 * MAX_LISTED_COLUMNS)).toBe(true);
    for (const form of Object.keys(FORMS)) expect(out.some((each) => each.form === form && !each.admitted), form).toBe(true);
    expect(most.bytes).toBeGreaterThan(0.5 * MAX_TREE_BYTES);
  }, 900_000);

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
    const out: Array<Record<string, unknown>> = [];
    for (let i = 0; i < total; i += 1) {
      const sql = scopingStatement(random, { depth: 1 + Math.floor(random() * 4), repeat: [4, 8, 16, 32, 48][Math.floor(random() * 5)]! });
      if (sql.length > 20_000) continue;
      const { admitted: admits, shape } = await layerOne(sql);
      const record: Record<string, unknown> = { chars: sql.length, admitted: admits, listed: shape?.listedColumns };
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
          if (outside(size)) over.push(`counted ${shape!.listedColumns}, stored ${size.bytes} bytes, ${size.wal} of WAL, charged ${size.charge}: ${sql}`);
        }
      }
      out.push(record);
    }
    if (process.env.KYOUBE_SQL_SCOPING_OUT) writeFileSync(process.env.KYOUBE_SQL_SCOPING_OUT, JSON.stringify({ major, total, admitted: admittedCount, stored: storedCount, refusedByPostgres, most, mostWal, mostCharge, over, out }));
    expect(over).toEqual([]);
    // Not vacuous: a good part is admitted and stored, and the count is met near its bound by some.
    expect(storedCount).toBeGreaterThan(total / 5);
    expect(out.some((each) => each.admitted && Number(each.listed) > 0.5 * MAX_LISTED_COLUMNS)).toBe(true);
  }, 900_000);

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
