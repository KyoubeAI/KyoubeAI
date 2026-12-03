import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { SqlReader, readerRoleFor } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";
import { JUDGE_TABLES } from "./sql-judge-statements.js";

/**
 * What Postgres does with a statement after its analysis: it plans it, and planning is not stopped by
 * statement_timeout, by a cancel or by pg_terminate_backend until it is done (1.19.0, fix round 5).
 *
 * - The review of fix round 4 found the planner multiplying a pulled-up subquery's columns: `select
 *   t.x + t.x as x from (…) t`, 20 deep, 836 bytes, planned for 15 to 19 s at 8.5 to 9.0 GB on 16.15 and
 *   17.11, past the call's 9 s; and folding `length(''::char(10485760))` 200 times peaked a backend at
 *   1.98 GB. Layer one now counts both, and refuses these (src/data/sql-shape.ts).
 * - And a call whose deadline passed while Postgres planned or ran its statement closed its session but
 *   left the backend running, untracked: one company held 8 backends at once. The call's session slot,
 *   and its company's turn, are now kept until the backend has ended (src/db/sql-reader.ts).
 */
const A = "9f5f9f5f-9f5f-4f5f-8f5f-9f5f9f5f9f5f";
const B = "9f6f9f6f-9f6f-4f6f-8f6f-9f6f9f6f9f6f";
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let admin: pg.Client; let records: RecordsService; let reader: SqlReader; let a: CompanyScope; let b: CompanyScope; let schema: SchemaService;

beforeAll(async () => {
  db = await createTestDatabase(); resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-planner.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  a = await ensureCompany(db.pool, A);
  b = await ensureCompany(db.pool, B);
  for (const scope of [a, b]) for (const [name, fields] of Object.entries(JUDGE_TABLES)) await schema.createTable(scope, { name, fields: fields as never }, { kind: "user", id: "u1" });
  reader = new SqlReader(db.pool, { connectionString: db.url });
  records = new RecordsService(db.pool, schema, reader);
  admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  for (const scope of [a, b]) await reader.select(scope, "SELECT 1 AS one", [], { timeoutMs: 5000 });
}, 300_000);
afterAll(async () => {
  // A backend that plans does not stop for DROP DATABASE … WITH (FORCE): wait for every reader to be gone first.
  for (let i = 0; i < 120 && admin; i += 1) {
    const r = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND usename LIKE 'kyoube_r_%'");
    if (r.rowCount === 0) break;
    await new Promise((res) => setTimeout(res, 500));
  }
  await admin?.end(); await db?.close();
}, 120_000);

/** The superuser, in this spec's database. */
const adminUrl = (): string => { const url = new URL(process.env.KYOUBE_TEST_DATABASE_URL!); url.pathname = new URL(db.url).pathname; return url.toString(); };

const pullup = (depth: number, form: "sub" | "cte"): string => {
  if (form === "cte") {
    const parts = ["q0 as (select a.qty as x from orders a)"];
    for (let i = 1; i <= depth; i += 1) parts.push(`q${i} as (select q${i - 1}.x + q${i - 1}.x as x from q${i - 1})`);
    return `with ${parts.join(", ")} select q${depth}.x from q${depth}`;
  }
  let s = "select a.qty as x0 from orders a";
  for (let i = 1; i <= depth; i += 1) s = `select t${i}.x${i - 1} + t${i}.x${i - 1} as x${i} from (${s}) t${i}`;
  return s;
};
const WRAP = (sql: string): string => `SELECT * FROM (\n${sql}\n) AS kyoube_q LIMIT 1001`;

/**
 * Samples every reader backend of this database every 25 ms until stopped: the most of them at once, in all
 * and per company, and the largest resident memory any of them reached (VmHWM, read by the superuser).
 */
function watchReaders(): { stop(): Promise<{ most: number; mostBy: Record<string, number>; peakBytes: number }> } {
  let most = 0; let peakBytes = 0; let running = true;
  const mostBy: Record<string, number> = {};
  const loop = (async () => {
    const watcher = new pg.Client({ connectionString: adminUrl() });
    await watcher.connect();
    try {
      while (running) {
        const rows = (await watcher.query<{ usename: string; hwm: string | null }>(
          "SELECT usename::text, (SELECT substring(pg_read_file('/proc/' || pid || '/status', true) from 'VmHWM:\\s+(\\d+)'))::int8 * 1024 AS hwm " +
            "FROM pg_stat_activity WHERE datname = current_database() AND usename LIKE 'kyoube_r_%'",
        )).rows;
        most = Math.max(most, rows.length);
        const by: Record<string, number> = {};
        for (const row of rows) {
          by[row.usename] = (by[row.usename] ?? 0) + 1;
          peakBytes = Math.max(peakBytes, Number(row.hwm ?? 0));
        }
        for (const [name, n] of Object.entries(by)) mostBy[name] = Math.max(mostBy[name] ?? 0, n);
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      await watcher.end().catch(() => {});
    }
  })();
  return { stop: async () => { running = false; await loop; return { most, mostBy, peakBytes }; } };
}

async function readersGone(withinMs: number): Promise<number> {
  const started = performance.now();
  while (performance.now() - started < withinMs) {
    const r = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND usename LIKE 'kyoube_r_%' AND pid <> pg_backend_pid()");
    if (r.rowCount === 0) return performance.now() - started;
    await new Promise((res) => setTimeout(res, 50));
  }
  return Number.POSITIVE_INFINITY;
}

describe("a subquery's column named twice at each level: the planner doubles the plan (review of fix round 4, pullup4)", () => {
  for (const [depth, form] of [[20, "sub"], [20, "cte"]] as const) {
    it(`${form} ${depth} deep: refused, or answered with Postgres done, within 2 s`, async () => {
      const started = performance.now();
      const answer = await records.sqlSelect(a, pullup(depth, form), [], { caller: "tool" }).then(() => "accepted", (e: Error) => e.message);
      const answeredMs = performance.now() - started;
      const doneMs = answeredMs + (await readersGone(60_000));
      process.stderr.write(`# ${form} ${depth}: ${answer.slice(0, 120)} answered ${Math.round(answeredMs)} ms, backend done ${Math.round(doneMs)} ms\n`);
      expect(doneMs).toBeLessThan(2_000);
    }, 120_000);
  }
});

describe("the constants the planner folds", () => {
  it("fold200 (length(''::char(10485760)) two hundred times): refused, or planned with the backend under 100 MB", async () => {
    const sql = `select ${Array.from({ length: 200 }, (_, i) => `length(''::char(10485760)) as c${i}`).join(", ")}`;
    const watch = watchReaders();
    const started = performance.now();
    const answer = await records.sqlSelect(a, sql, [], { caller: "tool" }).then(() => "accepted", (e: Error) => e.message);
    const answeredMs = performance.now() - started;
    await readersGone(60_000);
    const seen = await watch.stop();
    process.stderr.write(`# fold200: ${answer.slice(0, 160)}; answered ${Math.round(answeredMs)} ms; reader backend peak ${Math.round(seen.peakBytes / 1048576)} MB\n`);
    expect(/^invalid: /.test(answer) || seen.peakBytes < 100 * 1048576).toBe(true);
  }, 120_000);
});

describe("a call past its deadline leaves nothing running untracked", () => {
  it("companies flooding statements that outlive their calls hold at most 3 backends each, and 4 in all", async () => {
    // A statement Postgres plans for over a second (the pull-up above, 20 deep, sent past layer one as a construct
    // the count missed would be; JIT off, as the reader sets it), with calls given 0.7 s: every call's deadline
    // passes while its backend plans, and neither statement_timeout nor a cancel stops planning.
    await admin.query(`ALTER DATABASE "${new URL(db.url).pathname.slice(1)}" SET jit = off`);
    const slow = new SqlReader(db.pool, { connectionString: db.url, callBudgetMs: 700, queueDeadlineMs: 300 });
    const built = async (session: { lockTables(names: string[]): Promise<unknown> }) => {
      await session.lockTables(["orders"]);
      return { text: pullup(20, "sub"), expandedBytes: 50_000 };
    };
    const watch = watchReaders();
    const until = performance.now() + 10_000;
    const answers: Record<string, number> = {};
    const caller = async (scope: CompanyScope): Promise<void> => {
      while (performance.now() < until) {
        const answer = await slow.select(scope, built, [], { timeoutMs: 5_000, caller: "tool" }).then(() => "accepted", (e: Error) => e.message.slice(0, 70));
        answers[answer] = (answers[answer] ?? 0) + 1;
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await Promise.all([caller(a), caller(a), caller(a), caller(a), caller(a), caller(b), caller(b)]);
    const goneMs = await readersGone(90_000);
    const seen = await watch.stop();
    process.stderr.write(`# orphans: most at once ${seen.most}, by company ${JSON.stringify(seen.mostBy)}, peak ${Math.round(seen.peakBytes / 1048576)} MB; all gone ${Math.round(goneMs)} ms after the last answer; answers ${JSON.stringify(answers)}\n`);
    expect(seen.mostBy[readerRoleFor(A)] ?? 0).toBeLessThanOrEqual(3);
    expect(seen.mostBy[readerRoleFor(B)] ?? 0).toBeLessThanOrEqual(3);
    expect(seen.most).toBeLessThanOrEqual(4);
    expect(answers["accepted"] ?? 0).toBe(0);
  }, 180_000);
});

describe("the database's cap on each process's private memory (docker-compose.yml), where the server has one", () => {
  it("a statement the count missed ends with out of memory, answered as too large, and the server carries on", async (ctx) => {
    // The cap is the db service's (ulimits: data:); a test server without one skips this.
    const limits = String((await admin.query<{ l: string }>("SELECT pg_read_file('/proc/' || pg_backend_pid() || '/limits') AS l")).rows[0]!.l);
    const cap = /^Max data size\s+(\S+)/m.exec(limits)?.[1];
    if (cap === undefined || cap === "unlimited") ctx.skip();
    const startedAt = (await admin.query<{ t: string }>("SELECT pg_postmaster_start_time()::text AS t")).rows[0]!.t;
    // The pull-up 21 deep, sent past layer one as a construct the count missed would be: 17.3 GB uncapped. (20 deep,
    // with the reader's JIT off, plans and runs within the 2 GiB cap in under 2 s, answered with its rows.)
    const built = async (session: { lockTables(names: string[]): Promise<unknown> }) => {
      await session.lockTables(["orders"]);
      return { text: pullup(21, "sub"), expandedBytes: 50_000 };
    };
    const started = performance.now();
    const answer = await reader.select(a, built, [], { timeoutMs: 5_000, caller: "tool" }).then(() => "accepted", (e: Error) => e.message);
    const answeredMs = performance.now() - started;
    process.stderr.write(`# capped at ${cap} bytes: ${answer.slice(0, 140)}; answered ${Math.round(answeredMs)} ms\n`);
    expect(answer).toMatch(/^invalid: the statement is too large for sql_select: the database ran out of the memory one of its processes may hold/);
    expect((await admin.query<{ t: string }>("SELECT pg_postmaster_start_time()::text AS t")).rows[0]!.t).toBe(startedAt);
    // The other company's next call is answered as usual.
    await expect(reader.select(b, "SELECT 1 AS one", [], { timeoutMs: 5_000 })).resolves.toBeDefined();
  }, 120_000);
});
