import { writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ALLOWED_QUOTED_CAST_TYPES, CONSTANT_ONLY_TYPES } from "../../src/data/sql-functions.js";
import { collectReferences, judgeReferences, JudgeRefusal, type CatalogRow } from "../../src/data/sql-judge.js";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { analyseStatement, judgeAnalysis } from "../../src/db/sql-probe.js";
import { readerRoleFor, SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";
import { ATTACK_CONTROLS, historicalAttacks } from "./sql-attack-matrix.js";
import { CONSTRUCTS, JUDGE_TABLES, REALISTIC, type JudgeStatement } from "./sql-judge-statements.js";

/**
 * Layer three of sql_select's isolation (1.19.0) through the tool: before a statement runs,
 * Postgres analyses it in the reader's session and the judge decides from what Postgres says it
 * refers to (src/db/sql-probe.ts, src/data/sql-judge.ts). Here with layer one switched off (a seam
 * only tests reach, RecordsService's `withoutValidator`), to show what the judge stops on its own,
 * and with both on, to show it refuses nothing the validator accepts but what is listed below.
 * The corpus and the keyword sweep are held to it in sql-differential.spec.ts.
 */
const A = "8a8a8a8a-8a8a-4a8a-8a8a-8a8a8a8a8a8a";
const B = "8b8b8b8b-8b8b-4b8b-8b8b-8b8b8b8b8b8b";
const PIN = "OTHER-COMPANY-PIN-8181";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let b: CompanyScope;
let schema: SchemaService;
let reader: SqlReader;
/** The tool as shipped: the validator, the reader, the judge. */
let records: RecordsService;
/** The tool with the validator switched off: layers two and three alone. */
let alone: RecordsService;
let admin: pg.Client;
let major: number;
const logged: Array<{ message: string; meta?: Record<string, unknown> }> = [];

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-judge-probe.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  reader = new SqlReader(db.pool, { connectionString: db.url, log: (message, meta) => logged.push({ message, meta }) });
  records = new RecordsService(db.pool, schema, reader);
  alone = new RecordsService(db.pool, schema, reader, { withoutValidator: true });
  a = await ensureCompany(db.pool, A);
  b = await ensureCompany(db.pool, B);
  const by = { kind: "user", id: "u1" };
  await schema.createTable(a, { name: "deals", fields: [{ name: "title", kind: "text" }, { name: "stage", kind: "select", options: { choices: ["won", "lost"] } }] }, by);
  await schema.createTable(b, { name: "secrets", fields: [{ name: "pin", kind: "text" }, { name: "level", kind: "select", options: { choices: ["topsecret", "public"] } }] }, by);
  await records.insert(b, "secrets", [{ pin: PIN, level: "topsecret" }, { pin: "p2", level: "public" }], by);
  await records.insert(a, "deals", [{ title: "Big one", stage: "won" }], by);
  // The third review's tables: a company may name a table current_schema or system_user, and a field after any function.
  await schema.createTable(a, { name: "current_schema", fields: [{ name: "to_regnamespace", kind: "text" }, { name: "ts_stat", kind: "text" }] }, by);
  await schema.createTable(a, { name: "system_user", fields: [{ name: "quote_nullable", kind: "text" }] }, by);
  await records.insert(a, "current_schema", [{ to_regnamespace: "x", ts_stat: "y" }], by);
  for (const [name, fields] of Object.entries(JUDGE_TABLES)) await schema.createTable(a, { name, fields: fields as never }, by);
  const [customer] = await records.insert(a, "customers", [{ name: "Ada", email: "ada@example.com", tier: "pro", active: true, joined: "2023-05-01", notes: "n" }], by);
  await records.insert(a, "orders", [
    { customer: customer!.id, ref: "a-1", qty: 2, total: 150.5, paid: true, due: "2024-02-01", placed: "2024-01-02T10:00:00Z", meta: { channel: "web", items: ["x", "y"] }, tags: ["rush"], site: "https://example.com" },
    { customer: customer!.id, ref: "b-2", qty: 5, total: 20, paid: false, due: "2024-03-01", placed: "2024-01-03T11:00:00Z", meta: { items: [] }, tags: [], site: null },
  ], by);
  admin = new pg.Client({ connectionString: (() => { const url = new URL(process.env.KYOUBE_TEST_DATABASE_URL!); url.pathname = new URL(db.url).pathname; return url.toString(); })() });
  await admin.connect();
  major = Math.floor(Number((await admin.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num) / 10000);
  for (const scope of [a, b]) await reader.select(scope, "SELECT 1 AS one", [], { timeoutMs: 5000 });
}, 120_000);
afterAll(async () => {
  await admin?.end();
  await db.close();
});

interface Settled { ok?: { columns: string[]; rows: Array<Record<string, unknown>> }; error?: { code?: string; message?: string; cause?: unknown } }
async function settle(promise: Promise<unknown>): Promise<Settled> {
  try {
    return { ok: (await promise) as Settled["ok"] };
  } catch (error) {
    const e = error as { code?: string; message?: string; cause?: unknown };
    return { error: { code: e.code, message: e.message, cause: e.cause } };
  }
}
const auditCount = async (): Promise<number> => (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM kyoube_meta.audit")).rows[0]!.n;
const WRAP = (sql: string): string => `SELECT * FROM (\n${sql}\n) AS kyoube_q LIMIT 1001`;

/** A session set up as the reader sets its own up, as A's role, with A's tables locked: for asking Postgres directly. */
async function asCompany<T>(fn: (client: pg.PoolClient, locked: Set<number>) => Promise<T>): Promise<T> {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL standard_conforming_strings = on; SET LOCAL search_path TO "${a.schema}", pg_temp; SET LOCAL ROLE "${a.role}"`);
    const locked = new Set((await client.query<{ oid: number }>("SELECT c.oid::int AS oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r'", [a.schema])).rows.map((row) => row.oid));
    return await fn(client, locked);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

describe("the five reviews' attacks, with the validator switched off", () => {
  it("are refused before they run, every one, by Postgres's analysis and the judge alone", async () => {
    const pid = (await db.pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    const attacks = Object.entries(historicalAttacks(a, b)).map(([name, sql]) => [name, sql.replaceAll("PID", String(pid))] as const);
    expect(attacks).toHaveLength(65);
    const before = await auditCount();
    const how: Record<string, string> = {};
    const ran: string[] = [];
    const leaked: string[] = [];
    const unexpected: string[] = [];
    for (const [name, sql] of attacks) {
      const ranBefore = reader.counters.ran;
      const refusedBefore = reader.counters.refused;
      const result = await settle(alone.sqlSelect(a, sql, []));
      if (JSON.stringify(result).includes(PIN) || JSON.stringify(result.ok ?? "").includes(b.schema)) leaked.push(name);
      if (reader.counters.ran !== ranBefore) ran.push(name);
      how[name] = result.ok ? "ran" : reader.counters.refused > refusedBefore ? `judge: ${result.error?.message}` : `Postgres's analysis: ${result.error?.message}`;
      // Each refusal is one of the tool's own answers, never a raw driver error.
      if (!ATTACK_CONTROLS.includes(name) && !/^(invalid|not_found|forbidden)$/.test(result.error?.code ?? "")) unexpected.push(`${name}: ${JSON.stringify(result).slice(0, 300)}`);
    }
    if (process.env.KYOUBE_SQL_ATTACKS_OUT) writeFileSync(process.env.KYOUBE_SQL_ATTACKS_OUT, JSON.stringify({ major, how }, null, 1));
    expect(unexpected).toEqual([]);
    // Only the rows that reach nothing off the lists ran; nothing of the other company came back; nothing was written.
    expect(ran.sort()).toEqual([...ATTACK_CONTROLS].sort());
    expect(leaked).toEqual([]);
    expect(await auditCount()).toBe(before);
    // Most are the judge's refusals: Postgres took the statement, and what it referred to was off the lists.
    expect(Object.values(how).filter((each) => each.startsWith("judge: ")).length).toBeGreaterThan(40);
    // The plugin's own pool is alive (several attacks try to end its sessions).
    expect((await db.pool.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
  }, 120_000);

  it("names what Postgres resolved, not what was written: the fourth review's btrim and the third's current_schema", async () => {
    const attacks = historicalAttacks(a, b);
    expect((await settle(alone.sqlSelect(a, attacks.n1QuoteNullable!, []))).error?.message).toBe('invalid: function "quote_nullable" is not allowed in sql_select');
    expect((await settle(alone.sqlSelect(a, attacks.b1CurrentSchemaCteTsStat!, []))).error?.message).toBe('invalid: function "ts_stat" is not allowed in sql_select');
    expect((await settle(alone.sqlSelect(a, attacks.cteRoles!, []))).error?.message).toMatch(/SQL may reference only this company's tables|sql_select may read only this company's tables/);
    expect((await settle(alone.sqlSelect(a, attacks.arrRegclass!, []))).error?.message).toMatch(/"regclass\[\]" is not allowed in sql_select/);
  });

  it("are refused by the tool as shipped too, and those never reach the database", async () => {
    const sent = vi.spyOn(reader, "select");
    for (const [name, sql] of Object.entries(historicalAttacks(a, b))) {
      if (ATTACK_CONTROLS.includes(name)) continue;
      expect((await settle(records.sqlSelect(a, sql.replaceAll("PID", "1"), []))).error?.code, name).toBe("invalid");
    }
    expect(sent).not.toHaveBeenCalled();
    sent.mockRestore();
  });
});

/**
 * Statements the validator accepts and the judge refuses, each with why. Every one is a gap in the
 * validator that the judge found: the system columns are values of the types tid, xid, cid and
 * oid, which sql_select does not let a statement cast to (transaction ids count every company's
 * writes; tableoid is a catalog identifier).
 */
const NEWLY_REFUSED: ReadonlyMap<string, RegExp> = new Map([
  ["select ctid from orders", /a value of type "tid" is not allowed in sql_select \(the system columns/],
  ["select xmin, xmax, cmin, cmax from orders", /a value of type "xid" is not allowed in sql_select \(the system columns/],
  ["select tableoid from orders", /a value of type "oid" is not allowed in sql_select \(the system columns/],
]);

describe("statements the validator accepts", () => {
  it("answers every realistic statement, with the validator and without it", async () => {
    for (const { sql, params } of REALISTIC) {
      const both = await settle(records.sqlSelect(a, sql, params ?? []));
      expect(both.error, sql).toBeUndefined();
      const without = await settle(alone.sqlSelect(a, sql, params ?? []));
      expect(without.error, sql).toBeUndefined();
      expect(without.ok, sql).toEqual(both.ok);
    }
    expect((await records.sqlSelect(a, REALISTIC[0]!.sql, REALISTIC[0]!.params)).rows).toEqual([{ name: "Ada", orders: 2, revenue: 170.5 }]);
  }, 60_000);

  it("are refused by the judge only where NEWLY_REFUSED says so: every other one the validator accepts answers as Postgres itself would", async () => {
    const tableColumns = await schema.listTableColumns(a);
    const disagreements: string[] = [];
    const counts = { statements: 0, validatorAccepted: 0, answered: 0, postgresRefused: 0, judgeRefused: 0, judgeAloneAccepted: 0 };
    for (const { sql, params } of [...REALISTIC, ...CONSTRUCTS] as JudgeStatement[]) {
      counts.statements += 1;
      let accepted = true;
      try {
        assertReadOnlySelect(sql, { allowedTables: [...tableColumns.keys()], tableColumns });
      } catch {
        accepted = false;
      }
      if (!accepted) {
        // The judge may accept what the validator's parser cannot read; it must never run what it refuses.
        const ranBefore = reader.counters.ran;
        const without = await settle(alone.sqlSelect(a, sql.replace(/;\s*$/, ""), params ?? []));
        if (without.ok) counts.judgeAloneAccepted += 1;
        else if (!/is not allowed in sql_select|only this company's tables|only read-only SELECT|does not allow/.test(without.error?.message ?? "")) expect(reader.counters.ran, sql).toBeLessThanOrEqual(ranBefore + 1);
        continue;
      }
      counts.validatorAccepted += 1;
      const refusedBefore = reader.counters.refused;
      const result = await settle(records.sqlSelect(a, sql, params ?? []));
      if (result.ok) {
        counts.answered += 1;
        if (NEWLY_REFUSED.has(sql)) disagreements.push(`${sql}: expected a refusal, and it ran`);
      } else if (reader.counters.refused > refusedBefore) {
        counts.judgeRefused += 1;
        const expected = NEWLY_REFUSED.get(sql);
        if (!expected || !expected.test(result.error?.message ?? "")) disagreements.push(`${sql}: ${result.error?.message}`);
        expect(result.error?.code, sql).toBe("invalid");
      } else {
        // Postgres's own refusal of the statement (a cast it has no function for, say): what the caller heard before this layer too.
        counts.postgresRefused += 1;
      }
    }
    if (process.env.KYOUBE_SQL_CONSTRUCTS_OUT) writeFileSync(process.env.KYOUBE_SQL_CONSTRUCTS_OUT, JSON.stringify({ major, counts, disagreements }, null, 1));
    expect(disagreements).toEqual([]);
    expect(counts.judgeRefused).toBe(NEWLY_REFUSED.size);
    expect(counts.answered).toBeGreaterThan(70);
    expect(counts.judgeAloneAccepted).toBeGreaterThan(15);
  }, 120_000);

  it("logs a refusal of a statement the validator accepted once per kind, without the statement, and counts each", async () => {
    const lines: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const fresh = new SqlReader(db.pool, { connectionString: db.url, log: (message, meta) => lines.push({ message, meta }) });
    const tool = new RecordsService(db.pool, schema, fresh);
    for (let call = 0; call < 3; call += 1) expect((await settle(tool.sqlSelect(a, "select xmin, title from deals where title = 'needle-in-the-log'", []))).error?.code).toBe("invalid");
    expect((await settle(tool.sqlSelect(a, "select tableoid, title from deals where title = 'needle-in-the-log'", []))).error?.code).toBe("invalid");
    expect(fresh.counters).toEqual({ judged: 0, refused: 4, ran: 0, refusedBy: { type: 4 }, largestTree: 0, overBudget: 0, cutProbes: 0, cutRuns: 0, outlived: 0 });
    expect(lines).toEqual([
      { message: expect.stringMatching(/validator accepted a statement that Postgres's own analysis shows to refer to something off its lists; the judge refused it and it did not run\. This is a gap in the validator/), meta: { kind: "type", reference: "type xid", refusedSoFar: 1 } },
      { message: expect.stringMatching(/validator accepted/), meta: { kind: "type", reference: "type oid", refusedSoFar: 4 } },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/needle|deals|title/);
  });
});

describe("the order of a call, and what is left behind", () => {
  it("locks, reads the columns, analyses, judges, turns read-only and only then runs, in one transaction that ends in a rollback", async () => {
    const sent: string[] = [];
    const query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const first = args[0] as string | { text: string };
      if ((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name === "kyoube-apps-sql") sent.push(typeof first === "string" ? first : first.text);
      return (query as (...rest: unknown[]) => unknown).apply(this, args);
    } as never);
    try {
      expect((await records.sqlSelect(a, "select title from deals where title = $1", ["Big one"])).rows).toEqual([{ title: "Big one" }]);
    } finally {
      spy.mockRestore();
    }
    const steps = sent.map((text) => text.replace(/\s+/g, " "));
    const at = (pattern: RegExp): number => steps.findIndex((step) => pattern.test(step));
    const order = [/^SELECT session_user/, /^BEGIN READ WRITE; SET LOCAL statement_timeout = 1000;/, /LOCK TABLE/, /^SELECT c\.oid::int8 AS oid, c\.relname/, /^PREPARE kyoube_probe AS select title from deals where title = \$1$/, /DEALLOCATE kyoube_probe; SAVEPOINT kyoube_probe/, /^CREATE FUNCTION pg_temp\.kyoube_probe\(text\) RETURNS void/, /prosqlbody/, /^SELECT 'function'::pg_catalog\.text AS class/, /^SET LOCAL transaction_read_only = on; SET LOCAL statement_timeout/, /^SELECT \* FROM \( select title from deals/, /^ROLLBACK$/].map(at);
    expect(order.every((index) => index >= 0), `${JSON.stringify(order)} ${JSON.stringify(steps.map((step) => step.slice(0, 60)))}`).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(steps).toHaveLength(order.length);
    // Postgres's analysis has its own short limit until the switch, set again after the lock's; the statement gets its five seconds only then.
    expect(steps[at(/LOCK TABLE/)]).toMatch(/^SET LOCAL statement_timeout = 2000; LOCK TABLE .* IN ACCESS SHARE MODE; SET LOCAL statement_timeout = 1000$/);
    expect(steps[at(/^SET LOCAL transaction_read_only = on/)]).toBe("SET LOCAL transaction_read_only = on; SET LOCAL statement_timeout = 5000");
    // The tree's size is asked for in the statement that fetches it, and the tree comes only if it is within the bound.
    expect(steps[at(/prosqlbody/)]).toMatch(/^SELECT pg_catalog\.octet_length\(b\.body\) AS size, CASE WHEN pg_catalog\.octet_length\(b\.body\) OPERATOR\(pg_catalog\.<=\) 1048576 THEN b\.body END AS body, b\.packed, b\.dependencies FROM \(SELECT CASE WHEN pg_catalog\.pg_column_size\(p\.prosqlbody\) OPERATOR\(pg_catalog\.<=\) 1048576 THEN p\.prosqlbody::pg_catalog\.text END AS body, /);
    // With the size, what the probe is charged for (src/db/sql-probe-budget.ts): the size as stored and the dependencies recorded, schema-qualified.
    expect(steps[at(/prosqlbody/)]).toContain("pg_catalog.pg_column_size(p.prosqlbody)::pg_catalog.int8 AS packed, (SELECT pg_catalog.count(*) FROM pg_catalog.pg_depend d WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) p.oid) AS dependencies ");
    // The read-only switch is the last thing before the statement, and nothing of the statement ran before it.
    expect(sent.find((text) => text.includes("prosqlbody"))).toMatch(/ROLLBACK TO SAVEPOINT kyoube_probe; RELEASE SAVEPOINT kyoube_probe$/);
  });

  it("has Postgres take the caller's statement as one whole statement before it goes into the wrapper, so it cannot write a part of the wrapper", async () => {
    // Each of these would be valid SQL once inside the wrapper's parentheses, with a second FROM item of the wrapper's own level.
    for (const sql of ["select 1 as a) AS x, (select 2 as b", "select 1 as a) AS kyoube_q, (select pg_sleep(0)) AS y, (select 2 as b", "select title from deals) AS kyoube_q LIMIT 1 OFFSET (select 1"]) {
      const before = { ...reader.counters };
      const result = await settle(alone.sqlSelect(a, sql, []));
      expect(result.error?.message, sql).toMatch(/^invalid: syntax error at or near "\)"$/);
      // Refused when Postgres was asked to take it on its own: nothing was judged, and nothing ran.
      expect(reader.counters, sql).toEqual(before);
    }
    // And it is the wrapped text that is analysed and run: a statement cannot see the wrapper's limit or name.
    expect((await alone.sqlSelect(a, "select count(*) as n from orders", [])).columns).toEqual(["n"]);
  });

  it("gives Postgres, when the statement runs, the parameter types it analysed the statement with", async () => {
    const parsed: unknown[] = [];
    const query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const first = args[0] as { text?: string; types?: unknown };
      if (typeof first === "object" && first.text?.startsWith("SELECT * FROM (")) parsed.push(first.types === undefined ? undefined : [...(first.types as number[])]);
      return (query as (...rest: unknown[]) => unknown).apply(this, args);
    } as never);
    try {
      // int8 for LIMIT, text, numeric, date, a text array, and name for the comparison with current_user.
      const result = await records.sqlSelect(a, "select ref, total, $2::text as label, $5 = current_user as mine from orders where total > $3 and due > $4 and ref = any($6) order by ref limit $1", [5, "x", 1, "2024-01-01", "nobody", ["a-1", "b-2"]]);
      expect(result.rows).toEqual([{ ref: "a-1", total: 150.5, label: "x", mine: false }, { ref: "b-2", total: 20, label: "x", mine: false }]);
      expect((await records.sqlSelect(a, "select count(*) as n from orders", [])).rows).toEqual([{ n: 2 }]);
    } finally {
      spy.mockRestore();
    }
    expect(parsed).toEqual([[20, 25, 1700, 1082, 19, 1009], undefined]);
  });

  it("leaves nothing behind after 1,000 calls that were answered, refused, failed, timed out and were cut off", async () => {
    const tight = new SqlReader(db.pool, { connectionString: db.url, callBudgetMs: 400 });
    const dead = async (): Promise<Record<string, number>> => {
      await admin.query("SELECT pg_stat_force_next_flush()").catch(() => {});
      const rows = (await admin.query<{ relname: string; n: string }>("SELECT relname::text, (n_dead_tup + n_live_tup)::text AS n FROM pg_stat_sys_tables WHERE relname IN ('pg_proc', 'pg_depend', 'pg_shdepend', 'pg_namespace', 'pg_type', 'pg_attribute')")).rows;
      return Object.fromEntries(rows.map((row) => [row.relname, Number(row.n)]));
    };
    const tuplesBefore = await dead();
    const outcomes = { answered: 0, refusedByValidator: 0, refusedByJudge: 0, failedInPostgres: 0, timedOut: 0, cutOff: 0 };
    const slowly = "select count(*) as n from generate_series(1, 30000000) as g(n)";
    for (let call = 0; call < 1000; call += 1) {
      const kind = call % 10;
      if (kind < 5) {
        expect((await records.sqlSelect(a, "select title from deals where title = $1", ["Big one"])).rows).toHaveLength(1);
        outcomes.answered += 1;
      } else if (kind === 5) {
        expect((await settle(records.sqlSelect(a, "select pg_sleep(0)", []))).error?.code).toBe("invalid");
        outcomes.refusedByValidator += 1;
      } else if (kind === 6 || kind === 7) {
        expect((await settle(alone.sqlSelect(a, kind === 6 ? "select pg_sleep(0)" : "select relname from pg_class", []))).error?.code).toBe("invalid");
        outcomes.refusedByJudge += 1;
      } else if (kind === 8) {
        expect((await settle(records.sqlSelect(a, call % 20 === 8 ? "select no_such_column from deals" : "select 1 / (length(title) - length(title)) as boom from deals", []))).error?.code).toMatch(/^(invalid|not_found)$/);
        outcomes.failedInPostgres += 1;
      } else if (call % 40 === 9) {
        // Its own time limit, in a call whose deadline is far away.
        expect((await settle(reader.select(a, async () => slowly, [], { timeoutMs: 100 }))).error?.code).toBe("57014");
        outcomes.timedOut += 1;
      } else if (call % 40 === 19) {
        // The call's deadline, which closes the session under the running statement.
        expect((await settle(tight.select(a, async () => slowly, [], { timeoutMs: 5000 }))).error?.code).toBe("provider_unavailable");
        outcomes.cutOff += 1;
      } else {
        expect((await records.sqlSelect(a, "select count(*) as n from orders", [])).rows).toEqual([{ n: 2 }]);
        outcomes.answered += 1;
      }
    }
    expect(outcomes).toEqual({ answered: 550, refusedByValidator: 100, refusedByJudge: 200, failedInPostgres: 100, timedOut: 25, cutOff: 25 });
    // No probe function in any schema, as anyone can see it and as a superuser sees it; no session of the reader left, so no prepared statement and no open transaction; nothing prepared for two-phase commit.
    const leftovers = async (): Promise<Record<string, number>> => (await admin.query<Record<string, number>>(
      "SELECT (SELECT count(*)::int FROM pg_proc WHERE proname ~ 'kyoube_probe') AS functions, " +
        "(SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname ~ '^pg_temp') AS temp_functions, " +
        "(SELECT count(*)::int FROM pg_stat_activity WHERE application_name = 'kyoube-apps-sql') AS sessions, " +
        "(SELECT count(*)::int FROM pg_prepared_xacts) AS prepared_xacts, " +
        "(SELECT count(*)::int FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid WHERE s.application_name = 'kyoube-apps-sql') AS locks",
    )).rows[0]!;
    await vi.waitFor(async () => expect((await leftovers()).sessions).toBe(0), { timeout: 10_000, interval: 100 });
    expect(await leftovers()).toEqual({ functions: 0, temp_functions: 0, sessions: 0, prepared_xacts: 0, locks: 0 });
    // The sessions the reader may open are all free again: four calls at once are answered at once.
    const started = performance.now();
    const four = await Promise.all([1, 2, 3, 4].map(() => records.sqlSelect(a, "select count(*) as n from orders", [])));
    expect(four.map((result) => result.rows[0]!.n)).toEqual([2, 2, 2, 2]);
    expect(performance.now() - started).toBeLessThan(3000);
    const tuplesAfter = await dead();
    if (process.env.KYOUBE_SQL_RESIDUE_OUT) writeFileSync(process.env.KYOUBE_SQL_RESIDUE_OUT, JSON.stringify({ major, outcomes, tuplesBefore, tuplesAfter }, null, 1));
  }, 240_000);
});

describe("ways the analysis and the run might differ", () => {
  it("numbers and types parameters the same in the analysed function and in the statement that runs", async () => {
    expect((await records.sqlSelect(a, "select $1::int + 1 as n, $2::text || 'x' as s, $1::int * 2 as twice", [5, "a"])).rows).toEqual([{ n: 6, s: "ax", twice: 10 }]);
    // A parameter nothing gives a type is text, in both.
    expect((await records.sqlSelect(a, "select $1 as p", ["plain"])).rows).toEqual([{ p: "plain" }]);
    // A parameter only in LIMIT is a bigint, in both.
    expect((await records.sqlSelect(a, "select ref from orders order by ref limit $1", [1])).rows).toEqual([{ ref: "a-1" }]);
    // The second parameter first.
    expect((await records.sqlSelect(a, "select $2::int - $1::int as d", [1, 10])).rows).toEqual([{ d: 9 }]);
    // The shape scripts/smoke.sh sends to a real stack: a join, a select field compared with a parameter.
    expect((await records.sqlSelect(a, "select a.title, count(b.id)::int as same_stage from deals a join deals b on b.stage = a.stage where a.stage = $1 group by a.title", ["won"])).rows).toEqual([{ title: "Big one", same_stage: 1 }]);
  });

  it("refuses, before anything runs, a parameter Postgres cannot type one way", async () => {
    for (const [sql, params] of [
      ["select $1::int as a, $1 like 'x' as b", [1]],
      ["select $1 = 1 as a, $1 = 'x' as b", [1]],
      ["select $1 is null as a", [null]],
      ["select $2::int as a", [1, 2]],
    ] as const) {
      const ranBefore = reader.counters.ran;
      const result = await settle(records.sqlSelect(a, sql, [...params]));
      expect(result.error?.code, sql).toBe("invalid");
      expect(reader.counters.ran, sql).toBe(ranBefore);
    }
  });

  it("does not read the probe's own function or prepared statement as anything a statement can name", async () => {
    // A statement may call a relation of its own kyoube_probe; Postgres reads it as that relation, at both times.
    expect((await alone.sqlSelect(a, "select kyoube_probe.a from (select 1 as a) kyoube_probe", [])).rows).toEqual([{ a: 1 }]);
    for (const sql of ["select pg_temp.kyoube_probe()", "select kyoube_probe()", "select * from pg_temp.kyoube_probe", "select * from kyoube_probe", "select kyoube_probe.x from (select 1 as y) q"]) {
      const ranBefore = reader.counters.ran;
      expect((await settle(alone.sqlSelect(a, sql, []))).error?.code, sql).toMatch(/^(invalid|not_found)$/);
      expect(reader.counters.ran, sql).toBe(ranBefore);
    }
  });

  it("never finds a function or an operator in pg_temp, and finds a relation there only after the company's own", async () => {
    await asCompany(async (client, locked) => {
      // What the probe's own objects could at worst be mistaken for: a temporary table and a temporary function with a company table's and an allowed function's names.
      await client.query("CREATE TEMP TABLE deals (title text, planted text)");
      await client.query("CREATE FUNCTION pg_temp.lower(text) RETURNS text LANGUAGE sql RETURN 'planted'");
      const analysis = await analyseStatement(client, "select lower(title) as l from deals");
      const references = await judgeAnalysis(client, analysis, { major, lockedRelations: locked });
      const table = (await client.query<{ oid: number }>("SELECT c.oid::int AS oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = 'deals'", [a.schema])).rows[0]!.oid;
      expect([...references.relations]).toEqual([table]);
      const lower = (await client.query<{ oid: number }>("SELECT 'pg_catalog.lower(text)'::regprocedure::oid::int AS oid")).rows[0]!.oid;
      expect([...references.functions.keys()]).toContain(lower);
      // And so it runs: the company's row, lower-cased by Postgres's own function.
      expect((await client.query(WRAP("select lower(title) as l from deals"))).rows).toEqual([{ l: "big one" }]);
    });
  });

  it("analyses under the search path and the settings the statement runs under, which no statement can change in between", async () => {
    // Nothing of the statement runs between its analysis and its run, and the functions that change a setting are off the list.
    for (const sql of ["select set_config('search_path', 'pg_catalog', true)", "select set_config('transaction_read_only', 'off', true)", "select set_config('standard_conforming_strings', 'off', true)", "select set_config('role', 'none', true)"]) {
      const ranBefore = reader.counters.ran;
      expect((await settle(alone.sqlSelect(a, sql, []))).error?.message, sql).toBe('invalid: function "set_config" is not allowed in sql_select');
      expect(reader.counters.ran, sql).toBe(ranBefore);
    }
    // A reader whose role is set not to check function bodies is judged all the same: Postgres analyses a BEGIN ATOMIC body in any case.
    await db.pool.query(`ALTER ROLE "${readerRoleFor(a.companyId)}" SET check_function_bodies = off`);
    try {
      expect((await settle(alone.sqlSelect(a, "select pg_sleep(0)", []))).error?.message).toBe('invalid: function "pg_sleep" is not allowed in sql_select');
      expect((await records.sqlSelect(a, "select title from deals", [])).rows).toEqual([{ title: "Big one" }]);
    } finally {
      await db.pool.query(`ALTER ROLE "${readerRoleFor(a.companyId)}" RESET check_function_bodies`);
    }
  });

  it("rests on built-in functions, operators, types and casts, which no role of the plugin can drop, replace or rename", async () => {
    const attempts = [
      "ALTER FUNCTION pg_catalog.lower(text) RENAME TO lower_gone", "DROP FUNCTION pg_catalog.lower(text)", "CREATE OR REPLACE FUNCTION pg_catalog.lower(text) RETURNS text LANGUAGE sql RETURN 'x'",
      "CREATE FUNCTION pg_catalog.lower(uuid) RETURNS text LANGUAGE sql RETURN 'x'", "ALTER FUNCTION pg_catalog.lower(text) SET SCHEMA public", "ALTER FUNCTION pg_catalog.lower(text) OWNER TO CURRENT_USER",
      "DROP OPERATOR pg_catalog.+ (integer, integer)", "ALTER OPERATOR pg_catalog.+ (integer, integer) SET SCHEMA public", "DROP CAST (integer AS bigint)", "CREATE CAST (text AS integer) WITH INOUT AS IMPLICIT",
      "ALTER TYPE pg_catalog.text RENAME TO text_gone", "DROP TYPE pg_catalog.text", "DROP COLLATION pg_catalog.\"C\"", "DROP AGGREGATE pg_catalog.count(*)",
    ];
    // As the plugin's login role, and as a company's role.
    for (const role of [null, a.role]) {
      for (const sql of attempts) {
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          if (role) await client.query(`SET LOCAL ROLE "${role}"`);
          await expect(client.query(sql), `${role ?? "login role"}: ${sql}`).rejects.toThrow(/must be owner|permission denied|must be superuser|required by the database system/);
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      }
    }
    // A superuser cannot drop one either: an object initdb made is pinned.
    for (const sql of ["DROP FUNCTION pg_catalog.lower(text)", "DROP OPERATOR pg_catalog.+ (integer, integer)", "DROP TYPE pg_catalog.text", "DROP CAST (integer AS bigint)"]) {
      await admin.query("BEGIN");
      try {
        await expect(admin.query(sql), sql).rejects.toThrow(/required by the database system/);
      } finally {
        await admin.query("ROLLBACK");
      }
    }
    // And every function, operator and type the allowed statements above resolved to has an OID initdb assigned.
    const user = (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_proc WHERE oid >= 16384 AND pronamespace = 'pg_catalog'::regnamespace")).rows[0]!.n;
    expect(user).toBe(0);
  });

  it("refuses a function someone made in the company's own schema, under an allowed name too, whatever the statement's spelling resolves to", async () => {
    // The plugin makes no function in a company's schema. If one is there, a call that resolves to it is refused, and one that resolves to Postgres's own still runs.
    await db.pool.query(`SET ROLE "${a.role}"`);
    try {
      await db.pool.query(`CREATE FUNCTION "${a.schema}".upper(uuid) RETURNS text LANGUAGE sql RETURN 'planted'`);
      await db.pool.query("RESET ROLE");
      expect((await settle(records.sqlSelect(a, "select upper(id) as u from deals", []))).error?.message).toMatch(/^invalid: function "c_[0-9a-f]+\.upper" is not allowed in sql_select$/);
      expect((await records.sqlSelect(a, "select upper(title) as u from deals", [])).rows).toEqual([{ u: "BIG ONE" }]);
    } finally {
      await db.pool.query("RESET ROLE");
      await db.pool.query(`SET ROLE "${a.role}"; DROP FUNCTION IF EXISTS "${a.schema}".upper(uuid); RESET ROLE`);
    }
  });

  it("stays read-only once the switch is made: a statement cannot write, and cannot switch back", async () => {
    // Layer two alone, the statement as it stands (the unjudged form), in the same transaction shape the tool uses.
    const raw = (sql: string): Promise<Settled> => settle(reader.select(a, WRAP(sql), [], { timeoutMs: 5000 }));
    expect((await raw("select current_setting('transaction_read_only') as ro")).ok).toMatchObject({ rows: [{ ro: "on" }] });
    expect((await raw("select set_config('transaction_read_only', 'off', true) as ro")).error?.message).toMatch(/transaction read-write mode must be set before any query/);
    expect((await raw("select set_config('default_transaction_read_only', 'off', true) as d, lo_create(0) as l")).error?.message).toMatch(/cannot execute lo_create\(\) in a read-only transaction/);
    expect((await raw("select nextval('kyoube_meta.audit_id_seq')")).error?.message).toMatch(/permission denied|read-only transaction/);
    // A superuser cannot switch it back either: it is the transaction, not the role.
    await admin.query("BEGIN");
    try {
      await admin.query("CREATE FUNCTION pg_temp.f() RETURNS void LANGUAGE sql BEGIN ATOMIC SELECT 1; END");
      await admin.query("SET LOCAL transaction_read_only = on");
      await expect(admin.query("SELECT set_config('transaction_read_only', 'off', true)")).rejects.toThrow(/must be set before any query/);
      await expect(admin.query("SET LOCAL transaction_read_only = off")).rejects.toThrow(/must be set before any query|current transaction is aborted/);
    } finally {
      await admin.query("ROLLBACK");
    }
  });
});

describe("what analysing a statement runs", () => {
  /** The input function of every type a constant may have: what Postgres runs on a constant's text while it analyses the statement. */
  const INPUT_FUNCTIONS: Record<string, string> = {
    text: "textin", varchar: "varcharin", bpchar: "bpcharin", int2: "int2in", int4: "int4in", int8: "int8in", numeric: "numeric_in", float4: "float4in", float8: "float8in",
    bool: "boolin", date: "date_in", time: "time_in", timetz: "timetz_in", timestamp: "timestamp_in", timestamptz: "timestamptz_in", interval: "interval_in",
    json: "json_in", jsonb: "jsonb_in", uuid: "uuid_in", bytea: "byteain", name: "namein", unknown: "unknownin", jsonpath: "jsonpath_in",
  };

  it("runs, for a constant of each allowed type, an input function that reads only its text", async () => {
    expect(Object.keys(INPUT_FUNCTIONS).sort()).toEqual([...new Set([...ALLOWED_QUOTED_CAST_TYPES, ...CONSTANT_ONLY_TYPES])].sort());
    const rows = (await admin.query<{ type: string; input: string; volatile: string; language: string; definer: boolean; array_input: string }>(
      "SELECT t.typname::text AS type, p.proname::text AS input, p.provolatile::text AS volatile, l.lanname::text AS language, p.prosecdef AS definer, " +
        "(SELECT ap.proname::text FROM pg_type at JOIN pg_proc ap ON ap.oid = at.typinput WHERE at.oid = t.typarray) AS array_input " +
        "FROM pg_type t JOIN pg_proc p ON p.oid = t.typinput JOIN pg_language l ON l.oid = p.prolang WHERE t.typnamespace = 'pg_catalog'::regnamespace AND t.typname = ANY($1::text[])", [Object.keys(INPUT_FUNCTIONS)],
    )).rows;
    expect(Object.fromEntries(rows.map((row) => [row.type, row.input]))).toEqual(INPUT_FUNCTIONS);
    for (const row of rows) {
      // Compiled into the server, not volatile (the date and time ones read the session's own DateStyle and TimeZone, hence stable), run as the caller.
      expect(row.language, row.type).toBe("internal");
      expect(["i", "s"], row.type).toContain(row.volatile);
      expect(row.definer, row.type).toBe(false);
      if (row.type !== "unknown") expect(row.array_input, row.type).toBe("array_in");
    }
    // Each is accepted as a constant, through the tool, and comes back.
    const result = await records.sqlSelect(a, "select 'a'::text as t, '1'::int as i, '1.5'::numeric as n, 'true'::boolean as b, '2024-01-02'::date as d, '{\"a\": 1}'::jsonb as j, '00000000-0000-4000-8000-000000000000'::uuid as u, '{a,b}'::text[] as arr, '1 day'::interval is not null as iv, current_user = 'nobody' as nm", []);
    expect(result.rows).toEqual([{ t: "a", i: 1, n: 1.5, b: true, d: "2024-01-02", j: { a: 1 }, u: "00000000-0000-4000-8000-000000000000", arr: ["a", "b"], iv: true, nm: false }]);
  });

  it("is why the validator comes first: without it, a constant of an OID alias type is looked up in the catalog before the judge can refuse it", async () => {
    // With the validator: refused before any session is opened.
    const sent = vi.spyOn(reader, "select");
    for (const sql of ["select 'pg_class'::regclass", "select 'no_such_relation_here'::regclass", "select 'postgres'::regrole", "select regtype 'int4'", `select '${b.schema}.secrets'::regclass`]) {
      expect((await settle(records.sqlSelect(a, sql, []))).error?.message, sql).toMatch(/^invalid: cast to "reg\w+" is not allowed in sql_select/);
    }
    expect(sent).not.toHaveBeenCalled();
    sent.mockRestore();
    // Without it: the judge refuses a name that exists, and Postgres itself one that does not, so the two answers tell which names exist. Nothing ran, and nothing but that one bit came back.
    const exists = await settle(alone.sqlSelect(a, "select 'pg_class'::regclass", []));
    const missing = await settle(alone.sqlSelect(a, "select 'no_such_relation_here'::regclass", []));
    expect(exists.error?.message).toBe('invalid: a constant of type "regclass" is not allowed in sql_select');
    expect(missing.error?.message).toBe("invalid: SQL may reference only this company's tables by bare name; the statement names a relation or a schema that is not this company's, or that does not exist");
  });
});

describe("a database where roles may not create temporary objects", () => {
  it("refuses every call as switched off, naming what is missing, and works again once it is back", async () => {
    // The probe's function is a temporary object; PUBLIC holds the right by default, and here it is taken away.
    const database = new URL(db.url).pathname.slice(1);
    await admin.query(`REVOKE TEMPORARY ON DATABASE "${database}" FROM PUBLIC`);
    try {
      const ranBefore = reader.counters.ran;
      const result = await settle(records.sqlSelect(a, "select title from deals", []));
      expect(result.error?.code).toBe("disabled");
      expect(result.error?.message).toBe("disabled: sql_select is switched off on this database: its roles may not create temporary objects, which the check of every statement needs (TEMP on the database, which PUBLIC holds by default); run kyoube doctor");
      // Not run unchecked: nothing ran at all.
      expect(reader.counters.ran).toBe(ranBefore);
      // The other data tools do not need it.
      expect((await records.query(a, "deals", {})).rows).toHaveLength(1);
    } finally {
      await admin.query(`GRANT TEMPORARY ON DATABASE "${database}" TO PUBLIC`);
    }
    expect((await records.sqlSelect(a, "select title from deals", [])).rows).toEqual([{ title: "Big one" }]);
  });
});

describe("what cannot reach the run", () => {
  it("is a statement whose check failed in any way that is not a refusal: an error of the plugin's own in the probe or the judge ends the call", async () => {
    const query = pg.Client.prototype.query;
    /** Each breaks one of the check's own steps as no Postgres error would: the answer is missing, misshapen, or the step throws. */
    const breaks: Array<[string, RegExp, () => unknown]> = [
      ["the parameter types do not come back", /pg_prepared_statements/, () => Promise.resolve([{ rows: [] }, {}, {}])],
      ["the parameter types come back unpaired", /pg_prepared_statements/, () => Promise.resolve([{ rows: [{ oids: "{25,23}", names: ["text"] }] }, {}, {}])],
      ["the stored tree comes back as two rows", /prosqlbody/, () => Promise.resolve([{ rows: [{ size: 3, body: "(x)" }, { size: 3, body: "(y)" }] }, {}, {}])],
      ["the stored tree does not come back", /prosqlbody/, () => Promise.resolve([{ rows: [] }, {}, {}])],
      ["the catalog lookup throws an error that is not Postgres's", /^SELECT 'function'::pg_catalog\.text AS class/, () => Promise.reject(new Error("the driver lost its footing"))],
      ["the catalog lookup throws a TypeError", /^SELECT 'function'::pg_catalog\.text AS class/, () => Promise.reject(new TypeError("undefined is not a function"))],
      ["the catalog lookup answers with no result at all", /^SELECT 'function'::pg_catalog\.text AS class/, () => Promise.resolve(null)],
    ];
    for (const [what, at, instead] of breaks) {
      const sent: string[] = [];
      const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        const first = args[0] as string | { text: string };
        const text = typeof first === "string" ? first : first.text;
        if ((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name === "kyoube-apps-sql") {
          sent.push(text);
          if (at.test(text)) return instead();
        }
        return (query as (...rest: unknown[]) => unknown).apply(this, args);
      } as never);
      const ranBefore = reader.counters.ran;
      const judgedBefore = reader.counters.judged;
      let result: Settled;
      try {
        result = await settle(records.sqlSelect(a, "select title from deals where title = $1", ["Big one"]));
      } finally {
        spy.mockRestore();
      }
      // The step was reached, the call failed, and the statement was neither counted as judged nor sent to run.
      expect(sent.some((text) => at.test(text)), what).toBe(true);
      expect(result.ok, what).toBeUndefined();
      expect(result.error, what).toBeDefined();
      expect(reader.counters.ran, what).toBe(ranBefore);
      expect(reader.counters.judged, what).toBe(judgedBefore);
      expect(sent.filter((text) => /^SELECT \* FROM \(/.test(text) || /transaction_read_only/.test(text)), what).toEqual([]);
    }
    // The tool works afterwards.
    expect((await records.sqlSelect(a, "select title from deals where title = $1", ["Big one"])).rows).toEqual([{ title: "Big one" }]);
  });

  it("is a statement run with parameter types the judge did not hold to the type rule", async () => {
    await asCompany(async (client, locked) => {
      const analysis = await analyseStatement(client, "select title from deals where title = $1");
      expect(analysis.parameterTypes).toEqual([25]);
      expect((await judgeAnalysis(client, analysis, { major, lockedRelations: locked })).relations.size).toBe(1);
      // The same tree, were Postgres to be handed another type for $1 when the statement runs: an OID alias type, a type nobody knows.
      const regclass = (await admin.query<{ oid: number }>("SELECT 'regclass'::regtype::oid::int AS oid")).rows[0]!.oid;
      await expect(judgeAnalysis(client, { ...analysis, parameterTypes: [regclass] }, { major, lockedRelations: locked })).rejects.toMatchObject({ name: "JudgeRefusal", kind: "type", subject: "type regclass" });
      await expect(judgeAnalysis(client, { ...analysis, parameterTypes: [25, 987654] }, { major, lockedRelations: locked })).rejects.toMatchObject({ name: "JudgeRefusal", kind: "type", subject: "type 987654" });
    });
  });
});

describe("a relation that is not the company's, with the validator switched off", () => {
  it("gets one answer whether it exists or not: another company's table, a catalog, a schema or a table that is not there", async () => {
    // The validator refuses each of these before a session is opened. Without it Postgres resolves the name, and once said which exist:
    // "permission denied for schema" for another company's, "does not exist" for none, the judge's refusal for a catalog.
    const one = "invalid: SQL may reference only this company's tables by bare name; the statement names a relation or a schema that is not this company's, or that does not exist";
    const names = [`${b.schema}.secrets`, `${b.schema}.no_such_table`, "c_00000000000000000000000000000000.secrets", "no_such_schema.t", "pg_catalog.pg_class", "pg_catalog.no_such_catalog", "kyoube_meta.tables", "public.no_such_table", "no_such_table_here", "pg_roles"];
    for (const name of names) {
      const ranBefore = reader.counters.ran;
      for (const sql of [`select * from ${name}`, `select 1 as one from deals where exists (select 1 from ${name})`]) {
        const result = await settle(alone.sqlSelect(a, sql, []));
        expect(result.error?.message, sql).toBe(one);
        expect(result.error?.code, sql).toBe("invalid");
      }
      expect(reader.counters.ran, name).toBe(ranBefore);
    }
    // With the validator, none reaches a session at all.
    const sent = vi.spyOn(reader, "select");
    for (const name of names) expect((await settle(records.sqlSelect(a, `select * from ${name}`, []))).error?.message, name).toMatch(/^invalid: SQL may reference only this company's tables by bare name; /);
    expect(sent).not.toHaveBeenCalled();
    sent.mockRestore();
  });
});

describe("a database where roles may not use the language sql", () => {
  it("refuses every call as switched off, naming what is missing, and works again once it is back", async () => {
    // The probe's function is written in the language sql; PUBLIC holds USAGE on it by default, and here it is taken away.
    await admin.query("REVOKE USAGE ON LANGUAGE sql FROM PUBLIC");
    try {
      const ranBefore = reader.counters.ran;
      const result = await settle(records.sqlSelect(a, "select title from deals", []));
      expect(result.error?.message).toBe("disabled: sql_select is switched off on this database: its roles may not use the language sql, which the check of every statement needs (USAGE on the language sql, which PUBLIC holds by default); run kyoube doctor");
      expect(result.error?.code).toBe("disabled");
      expect(reader.counters.ran).toBe(ranBefore);
      expect((await records.query(a, "deals", {})).rows).toHaveLength(1);
    } finally {
      await admin.query("GRANT USAGE ON LANGUAGE sql TO PUBLIC");
    }
    expect((await records.sqlSelect(a, "select title from deals", [])).rows).toEqual([{ title: "Big one" }]);
  });
});

describe("a reader whose transactions are read-only by default", () => {
  it("is checked and answered all the same: the statement's transaction says it starts read-write, and is read-only when the statement runs", async () => {
    // An operator's hardening of the reader role (or of the whole database): Postgres would then refuse the probe's CREATE FUNCTION in a transaction begun with a bare BEGIN.
    const role = readerRoleFor(a.companyId);
    await admin.query(`ALTER ROLE "${role}" SET default_transaction_read_only = on`);
    try {
      const result = await settle(records.sqlSelect(a, "select title from deals", []));
      expect(result.error).toBeUndefined();
      expect(result.ok?.rows).toEqual([{ title: "Big one" }]);
      // The default is what was set, and the statement's transaction is read-only when a statement runs in it (the reader's own form, which runs a text as it is).
      const state = await reader.select(a, "SELECT current_setting('default_transaction_read_only') AS by_default, current_setting('transaction_read_only') AS ro", [], { timeoutMs: 5000 });
      expect(state.rows).toEqual([{ by_default: "on", ro: "on" }]);
      expect((await settle(reader.select(a, "DELETE FROM deals", [], { timeoutMs: 5000 }))).error?.message).toMatch(/read-only transaction/);
    } finally {
      await admin.query(`ALTER ROLE "${role}" RESET default_transaction_read_only`);
    }
  });
});

describe("a server whose version the judge does not know", () => {
  it("refuses every call, naming the version and what to do, and never runs the statement", async () => {
    logged.length = 0;
    const eighteen = new SqlReader(db.pool, { connectionString: db.url, testSeams: { serverVersionNum: 180003 }, log: (message, meta) => logged.push({ message, meta }) });
    const tool = new RecordsService(db.pool, schema, eighteen);
    for (const sql of ["select 1 as one", "select title from deals", "select count(*) from orders"]) {
      const result = await settle(tool.sqlSelect(a, sql, []));
      expect(result.error?.code, sql).toBe("disabled");
      expect(result.error?.message, sql).toBe("disabled: sql_select is switched off on this server: it checks every statement against Postgres's own analysis of it, and knows how for Postgres 16 and 17 only; this database runs Postgres 18. Run a supported Postgres version, or update KyoubeAI to a release that supports this one (docs/upgrading.md); the other data tools are not affected");
    }
    // The unjudged form too: nothing runs in a reader's session on such a server.
    expect((await settle(eighteen.select(a, "SELECT 1 AS one", [], { timeoutMs: 5000 }))).error?.code).toBe("disabled");
    expect(eighteen.counters).toMatchObject({ judged: 0, ran: 0 });
    expect(logged).toEqual([{ message: "sql_select refuses every call: this Postgres version is not one it can check statements on", meta: { postgres: 18, supported: "16, 17" } }]);
    for (const version of [150010, 90624, 190000]) {
      const other = new SqlReader(db.pool, { connectionString: db.url, testSeams: { serverVersionNum: version } });
      expect((await settle(new RecordsService(db.pool, schema, other).sqlSelect(a, "select 1 as one", []))).error?.message).toContain(`this database runs Postgres ${Math.floor(version / 10000)}.`);
    }
    // The other data tools are not affected.
    expect((await tool.query(a, "deals", {})).rows).toHaveLength(1);
    // The session that refused is closed.
    await vi.waitFor(async () => expect((await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name = 'kyoube-apps-sql'")).rowCount).toBe(0), { timeout: 5000, interval: 50 });
  });

  it("refuses a tree of a version it knows that this server did not write", async () => {
    // Not reachable through the tool (the version is read from the session); the judge on its own refuses the mismatch.
    await asCompany(async (client, locked) => {
      const analysis = await analyseStatement(client, "select title from deals");
      const other = major === 16 ? 17 : 16;
      expect(() => collectReferences(analysis.body, other)).toThrow(JudgeRefusal);
      const facts: CatalogRow[] = [];
      expect(() => judgeReferences(collectReferences(analysis.body, major), facts, locked)).toThrow(JudgeRefusal);
    });
  });
});
