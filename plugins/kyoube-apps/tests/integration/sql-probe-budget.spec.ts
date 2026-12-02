import { writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { PROBE_BUDGET_BYTES } from "../../src/db/sql-probe-budget.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";
import { JUDGE_TABLES, REALISTIC } from "./sql-judge-statements.js";

/**
 * The per-company budget of what sql_select's probe makes Postgres write (src/db/sql-probe-budget.ts;
 * 1.19.0, fix round 3), on a live server. A review found a 0.9 kB statement the shape count got wrong
 * that had Postgres store 73 to 93 MB and write 7.5 to 9.5 MB of WAL a call; sent three at a time by
 * one company, it had Postgres write WAL as fast as it could analyse. Here the validator is switched
 * off (RecordsService's test seam), which is what a count that is wrong somewhere looks like to the
 * probe, and the flood is held to the budget and the calls under way.
 */
const A = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const B = "7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b";
/** The most WAL one probe was measured to write: 13.5 MB, an analysis cancelled at its 1 s limit while it stored the tree (sql-probe-budget.ts). */
const MOST_ONE_PROBE_WRITES = 13.5 * 1024 * 1024;
/** No company runs more than this many calls at once (sql-reader.ts MAX_CONCURRENT - 1). */
const IN_FLIGHT = 3;

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let b: CompanyScope;
let schema: SchemaService;
let admin: pg.Client;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-probe-budget.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  a = await ensureCompany(db.pool, A);
  b = await ensureCompany(db.pool, B);
  const by = { kind: "user", id: "u1" };
  for (const [name, fields] of Object.entries(JUDGE_TABLES)) await schema.createTable(a, { name, fields: fields as never }, by);
  const texts = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `f${i}`, kind: "text" })) as never;
  await schema.createTable(a, { name: "wide", fields: texts(95) }, by);
  await schema.createTable(a, { name: "huge", fields: texts(995) }, by);
  await schema.createTable(b, { name: "notes", fields: [{ name: "body", kind: "text" }] }, by);
  admin = new pg.Client({ connectionString: (() => { const url = new URL(process.env.KYOUBE_TEST_DATABASE_URL!); url.pathname = new URL(db.url).pathname; return url.toString(); })() });
  await admin.connect();
}, 300_000);
afterAll(async () => {
  await admin?.end();
  await db.close();
});

const rep = (n: number, make: (i: number) => string, sep = " "): string => Array.from({ length: n }, (_, i) => make(i)).join(sep);
/** The review's form II: `a.*` in a subquery in FROM that is not LATERAL is the outer table, though a narrow item beside it is called `a` too. */
const FORM_II = (table: string, n: number): string => `select 1 as one from ${table} a where exists (select 1 as y from (select 1 as x) a ${rep(n, (i) => `join (select a.*) q${i} on true`)})`;
const lsn = async (): Promise<string> => (await admin.query<{ l: string }>("SELECT pg_current_wal_insert_lsn()::text AS l")).rows[0]!.l;
const walSince = async (from: string): Promise<number> => Number((await admin.query<{ d: string }>(`SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '${from}')::text AS d`)).rows[0]!.d);
const answerOf = (promise: Promise<unknown>): Promise<string> => promise.then(() => "accepted", (error: Error) => error.message);
const MB = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10;

describe("what one company's probes may make Postgres write", () => {
  it("holds a company flooding with a statement the count got wrong to 16 MB a minute and the three calls under way; another company is not held", async () => {
    const reader = new SqlReader(db.pool, { connectionString: db.url });
    const blind = new RecordsService(db.pool, schema, reader, { withoutValidator: true });
    const records = new RecordsService(db.pool, schema, reader);
    // Stores 72 MB, writes about 7.5 MB of WAL, and is refused as too large to check: the review's own.
    const sql = FORM_II("huge", 28);
    await reader.select(a, "SELECT 1 AS one", [], { timeoutMs: 5000 });
    const from = await lsn();
    const answers: string[] = [];
    const until = performance.now() + 10_000;
    await Promise.all(Array.from({ length: IN_FLIGHT }, async () => {
      while (performance.now() < until) answers.push(await answerOf(blind.sqlSelect(a, sql, [], { caller: "tool" })));
    }));
    const wal = await walSince(from);
    const tooLarge = answers.filter((answer) => /too large for sql_select to check/.test(answer)).length;
    const busy = answers.filter((answer) => /^provider_unavailable: sql_select has checked as many statements for this company/.test(answer)).length;
    if (process.env.KYOUBE_SQL_BUDGET_OUT) writeFileSync(process.env.KYOUBE_SQL_BUDGET_OUT, `${JSON.stringify({ test: "flood", calls: answers.length, tooLarge, busy, walMB: MB(wal) })}\n`, { flag: "a" });
    // The bound: the budget, and what the calls under way when it ran out could write.
    expect(wal).toBeLessThanOrEqual(PROBE_BUDGET_BYTES + IN_FLIGHT * MOST_ONE_PROBE_WRITES);
    const spent = reader.probeBudget.spentBy(a.companyId);
    // Every probe was charged at least what it wrote.
    expect(spent).toBeGreaterThanOrEqual(wal);
    expect(tooLarge).toBeGreaterThanOrEqual(2);
    expect(busy).toBeGreaterThan(10);
    expect(answers.every((answer) => /too large for sql_select to check|^provider_unavailable: sql_select has checked as many/.test(answer))).toBe(true);
    expect(reader.counters.overBudget).toBe(busy);
    // Another company's call is checked and runs.
    expect(await answerOf(records.sqlSelect(b, "select body from notes", [], { caller: "tool" }))).toBe("accepted");
  }, 120_000);

  it("charges a statement whose analysis runs into the 1 s limit the whole minute", async () => {
    const reader = new SqlReader(db.pool, { connectionString: db.url });
    const blind = new RecordsService(db.pool, schema, reader, { withoutValidator: true });
    // About 1.1 to 1.2 s of analysis over a hundred columns: cancelled at the limit, after it has written 10 MB or so.
    const sql = `select 1 as one from wide a ${rep(140, (i) => `join lateral (values (a.*)) as v${i} on true`)}`;
    const from = await lsn();
    const first = await answerOf(blind.sqlSelect(a, sql, [], { caller: "tool" }));
    const wal = await walSince(from);
    expect(first).toMatch(/Postgres had not finished analysing it after 1 s/);
    expect(reader.probeBudget.spentBy(a.companyId)).toBeGreaterThanOrEqual(Math.max(wal, PROBE_BUDGET_BYTES));
    expect(await answerOf(blind.sqlSelect(a, "select ref from orders", [], { caller: "tool" }))).toMatch(/^provider_unavailable: sql_select has checked as many statements/);
    if (process.env.KYOUBE_SQL_BUDGET_OUT) writeFileSync(process.env.KYOUBE_SQL_BUDGET_OUT, `${JSON.stringify({ test: "timeout", walMB: MB(wal), spentMB: MB(reader.probeBudget.spentBy(a.companyId)) })}\n`, { flag: "a" });
  }, 60_000);

  it("is far from a realistic workload: each realistic statement is charged little, and calls of them at ten a second for a minute stay within it", async () => {
    const reader = new SqlReader(db.pool, { connectionString: db.url });
    const records = new RecordsService(db.pool, schema, reader);
    const charges: Array<{ charged: number; wal: number }> = [];
    for (const each of REALISTIC) {
      const before = reader.probeBudget.spentBy(a.companyId);
      const from = await lsn();
      expect(await answerOf(records.sqlSelect(a, each.sql, [...(each.params ?? [])], { caller: "tool" })), each.sql).toBe("accepted");
      charges.push({ charged: reader.probeBudget.spentBy(a.companyId) - before, wal: await walSince(from) });
    }
    const most = Math.max(...charges.map((each) => each.charged));
    if (process.env.KYOUBE_SQL_BUDGET_OUT) writeFileSync(process.env.KYOUBE_SQL_BUDGET_OUT, `${JSON.stringify({ test: "realistic", statements: charges.length, mostKB: Math.round(most / 1024), leastKB: Math.round(Math.min(...charges.map((each) => each.charged)) / 1024), mostWalKB: Math.round(Math.max(...charges.map((each) => each.wal)) / 1024) })}\n`, { flag: "a" });
    expect(charges.length).toBe(REALISTIC.length);
    expect(most * 600).toBeLessThan(PROBE_BUDGET_BYTES);
    expect(reader.counters.overBudget).toBe(0);
  }, 120_000);
});
