import { writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { PROBE_BUDGET_BYTES, probeReservation, unknownProbeCharge } from "../../src/db/sql-probe-budget.js";
import { SqlReader, readerRoleFor } from "../../src/db/sql-reader.js";
import { assertSelectAllowedShape, parseSelectHere } from "../../src/data/sql-select.js";
import { SLOWER } from "../slower.js";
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
const C = "7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c";
/** The most WAL one probe was measured to write: 13.5 MB, an analysis cancelled at its 1 s limit while it stored the tree (sql-probe-budget.ts). */
const MOST_ONE_PROBE_WRITES = 13.5 * 1024 * 1024;
/** No company runs more than this many calls at once (sql-reader.ts MAX_CONCURRENT - 1). */
const IN_FLIGHT = 3;
/** And no more than one of them has Postgres analyse its statement at a time (sql-reader.ts ProbeTurns; fix round 4). */
const PROBES_AT_ONCE = 1;

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let b: CompanyScope;
let c: CompanyScope;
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
  c = await ensureCompany(db.pool, C);
  for (const scope of [b, c]) await schema.createTable(scope, { name: "huge", fields: texts(995) }, by);
  await schema.createTable(c, { name: "notes", fields: [{ name: "body", kind: "text" }] }, by);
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
  it("holds a company flooding with a statement the count got wrong to 16 MB a minute and the one probe under way; another company is not held", async () => {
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
    // The bound: the budget, and what the probe under way when it ran out could write (three of them before fix round 4).
    expect(wal).toBeLessThanOrEqual(PROBE_BUDGET_BYTES + PROBES_AT_ONCE * MOST_ONE_PROBE_WRITES);
    const spent = reader.probeBudget.spentBy(a.companyId);
    // Every probe was charged at least what it wrote.
    expect(spent).toBeGreaterThanOrEqual(wal);
    // A probe the count got wrong is charged for its time, so how many fit the budget depends on the machine:
    // two or more on a fast workstation, one on a GitHub runner (tests/slower.ts).
    expect(tooLarge).toBeGreaterThanOrEqual(SLOWER > 1 ? 1 : 2);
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

const nest = (inner: string, depth: number, wrap: (x: string) => string): string => {
  let x = inner;
  for (let i = 0; i < depth; i += 1) x = wrap(x);
  return x;
};
/** BETWEEN nested `depth` deep: what layer one refuses since fix round 4, sent here with the validator off. Postgres analyses it in time that doubles with each level. */
const BETWEEN = (table: string, column: string, depth: number): string => `select 1 as one from ${table} a where ${nest(`(a.${column} is null)`, depth, (x) => `(${x} between false and true)`)}`;
/**
 * Of what layer one admits, the statement whose probe was charged the most in the shape bound's sweep
 * of forms (sql-shape-stored.spec.ts, fix round 4): 376 kB, for 275 to 282 kB of WAL and 0.82 MB of
 * stored tree, on 16 and 17. Its expanded size is 1.1 MB, so it is reserved 4.3 MB.
 */
const LARGEST_ADMITTED = "with recursive r(x) as (select * from huge union all select * from r where false) select 1 as one from r r0";
/** The company's backends analysing a probe now, by reader role. */
const probing = async (): Promise<Map<string, number>> => {
  const rows = (await admin.query<{ role: string; n: number }>("SELECT usename::text AS role, count(*)::int AS n FROM pg_stat_activity WHERE state = 'active' AND query ~ 'kyoube_probe' GROUP BY usename")).rows;
  return new Map(rows.map((row) => [row.role, row.n]));
};

describe("one probe of a company at a time (fix round 4)", () => {
  it("a company's calls take turns at Postgres's analysis; another company's do not wait for them", async () => {
    const reader = new SqlReader(db.pool, { connectionString: db.url, probeBudget: { bytes: 1024 ** 4 } });
    const blind = new RecordsService(db.pool, schema, reader, { withoutValidator: true });
    const roles = new Map([[readerRoleFor(A), "a"], [readerRoleFor(B), "b"]]);
    const most = { a: 0, b: 0, both: 0 };
    let running = true;
    const sampler = (async () => {
      while (running) {
        const now = await probing();
        const counts = { a: 0, b: 0 };
        for (const [role, n] of now) { const who = roles.get(role); if (who === "a" || who === "b") counts[who] += n; }
        most.a = Math.max(most.a, counts.a);
        most.b = Math.max(most.b, counts.b);
        most.both = Math.max(most.both, counts.a + counts.b);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();
    const calls = [
      ...Array.from({ length: IN_FLIGHT }, () => answerOf(blind.sqlSelect(a, BETWEEN("orders", "ref", 14), [], { caller: "tool" }))),
      ...Array.from({ length: IN_FLIGHT }, () => answerOf(blind.sqlSelect(b, BETWEEN("notes", "body", 14), [], { caller: "tool" }))),
    ];
    const answers = await Promise.all(calls);
    running = false;
    await sampler;
    // Each is a tree over 1 MB, refused unread; what matters here is when Postgres analysed it.
    expect(answers.every((answer) => /too large for sql_select to check/.test(answer)), answers.join("\n")).toBe(true);
    expect(most).toEqual({ a: 1, b: 1, both: 2 });
  }, 120_000);

  it("a probe cut at the call's deadline keeps its company's turn until Postgres has finished with it, and is charged at the unknown rate for all of that time", async () => {
    const reader = new SqlReader(db.pool, { connectionString: db.url, probeBudget: { bytes: 1024 ** 4 } });
    // The call's 9 s are nearly gone when it starts: its deadline passes while Postgres expands the statement.
    const started = performance.now();
    const cut = reader.select(c, async (session) => { await session.lockTables(["notes"]); return BETWEEN("notes", "body", 15); }, [], { timeoutMs: 5000, caller: "tool", startedAt: started - 9_000 + 150 });
    const role = readerRoleFor(C);
    // Until the probe is under way.
    while ((await probing()).get(role) === undefined && performance.now() - started < 5_000) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(await answerOf(cut)).toMatch(/^provider_unavailable: sql_select ran out of time/);
    const answeredAt = performance.now();
    // The company's next call waits for its turn, which the cut probe holds until its backend is gone.
    const next = reader.select(c, async (session) => { await session.lockTables(["notes"]); return "select body from notes"; }, [], { timeoutMs: 5000, caller: "tool" });
    let backendGoneAt = answeredAt;
    while ((await probing()).get(role) !== undefined) {
      backendGoneAt = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await next;
    const nextDoneAt = performance.now();
    expect(reader.counters.cutProbes).toBe(1);
    // Postgres went on after the call had answered, and the next call ran after it. Since fix round 5 the
    // deadline also sends a cancel, which ends the backend at Postgres's next check for one: 54 to 87 ms
    // after the answer here, where it ran on for 108 to 164 ms before. On a CI runner the cancel can end the
    // backend before the answer reaches this test (it did once, 2026-12-07), so there the backend is only
    // held to have gone by the time the next call ran (tests/slower.ts).
    if (SLOWER > 1) expect(backendGoneAt).toBeGreaterThanOrEqual(answeredAt);
    else expect(backendGoneAt).toBeGreaterThan(answeredAt);
    expect(nextDoneAt).toBeGreaterThanOrEqual(backendGoneAt);
    // Charged for all the time it ran at the unknown rate, the 150 ms before the cut and the rest after. On a slow
    // machine part of those 150 ms goes on the call's own steps before the probe starts, so a CI runner holds it
    // only to the time after the answer (tests/slower.ts).
    expect(reader.probeBudget.spentBy(C)).toBeGreaterThanOrEqual(unknownProbeCharge(backendGoneAt - answeredAt + (SLOWER > 1 ? 0 : 150)));
    if (process.env.KYOUBE_SQL_BUDGET_OUT) writeFileSync(process.env.KYOUBE_SQL_BUDGET_OUT, `${JSON.stringify({ test: "cut", afterAnswerMs: Math.round(backendGoneAt - answeredAt), spentMB: MB(reader.probeBudget.spentBy(C)) })}\n`, { flag: "a" });
  }, 60_000);

  /**
   * The budget's property on a live server, with the validator on: one company, and three, sending the
   * statement that cost Postgres the most WAL of those layer one admits, back to back from three calls
   * each. The window is made 10 s, so that windows pass within the test, and the budget four of the
   * statement's reservations (sql-probe-budget.ts probeReservation, 4.3 MB each); the WAL of any
   * 10 s stays within the budget for each company sending, and the server's own.
   */
  for (const companies of [1, 3]) {
    it(`holds the WAL of any window to the budget, ${companies === 1 ? "one company" : "three companies"} sending the largest admitted statement back to back`, async () => {
      const sql = LARGEST_ADMITTED;
      const columns = (await schema.listTableColumns(a)) as Map<string, string[]>;
      const expandedBytes = assertSelectAllowedShape(parseSelectHere(sql), { allowedTables: [...columns.keys()], tableColumns: columns }).expandedBytes;
      // Room for four of its reservations in a window of 10 s.
      const budget = { bytes: 4 * probeReservation(expandedBytes), windowMs: 10_000 };
      const reader = new SqlReader(db.pool, { connectionString: db.url, probeBudget: budget });
      const records = new RecordsService(db.pool, schema, reader);
      const scopes = [a, b, c].slice(0, companies);
      const samples: Array<{ at: number; lsn: string }> = [];
      let running = true;
      const sampler = (async () => {
        while (running) {
          samples.push({ at: performance.now(), lsn: await lsn() });
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      })();
      const until = performance.now() + 25_000;
      const answers: string[] = [];
      await Promise.all(scopes.flatMap((scope) => Array.from({ length: IN_FLIGHT }, async () => {
        while (performance.now() < until) answers.push(await answerOf(records.sqlSelect(scope, sql, [], { caller: "tool" })));
      })));
      running = false;
      await sampler;
      // The most WAL written in any window, from the samples (an LSN is two hexadecimal halves of a 64-bit position).
      const position = (lsn: string): bigint => {
        const [high, low] = lsn.split("/");
        return (BigInt(`0x${high}`) << 32n) + BigInt(`0x${low}`);
      };
      let worst = 0;
      for (let i = 0; i < samples.length; i += 1) {
        for (let j = i + 1; j < samples.length && samples[j]!.at - samples[i]!.at <= budget.windowMs; j += 1) {
          worst = Math.max(worst, Number(position(samples[j]!.lsn) - position(samples[i]!.lsn)));
        }
      }
      const accepted = answers.filter((answer) => answer === "accepted").length;
      const busy = answers.filter((answer) => /^provider_unavailable: sql_select has checked as many statements/.test(answer)).length;
      if (process.env.KYOUBE_SQL_BUDGET_OUT) writeFileSync(process.env.KYOUBE_SQL_BUDGET_OUT, `${JSON.stringify({ test: "window", companies, calls: answers.length, accepted, busy, worstWindowKB: Math.round(worst / 1024), expandedKB: Math.round(expandedBytes / 1024), reservationKB: Math.round(probeReservation(expandedBytes) / 1024) })}\n`, { flag: "a" });
      expect(answers.every((answer) => answer === "accepted" || /^provider_unavailable: sql_select has checked as many statements/.test(answer))).toBe(true);
      expect(busy).toBeGreaterThan(0);
      expect(accepted).toBeGreaterThan(companies);
      // The budget for each company sending, and 256 kB for what the server writes by itself meanwhile.
      expect(worst).toBeLessThanOrEqual(companies * budget.bytes + 256 * 1024);
    }, 120_000);
  }
});
