import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";
import { JUDGE_TABLES } from "./sql-judge-statements.js";
import { seeded } from "./sql-scoping-gen.js";

/**
 * The review of fix round 3 of 1.19.0 (its copies3 spec, made part of the suite in fix round 4):
 * Postgres copies the left operand of BETWEEN, and of IN once for each item that holds a column, before
 * it analyses it, so nesting them doubles what it builds at every level, and its analysis does not stop
 * at statement_timeout while it expands. Through the tool as shipped, an admitted statement must not
 * have Postgres write over 400 kB of WAL, and a statement layer one cannot bound must be answered, and
 * Postgres done with it, within 2 s.
 *
 * The review's second expectation for BETWEEN, that the company be charged over the minute's budget
 * for it, is the alternative this round does not take: layer one refuses the statement (`invalid`,
 * naming BETWEEN) before a session is opened, so Postgres is never asked and nothing is charged. The
 * test asserts that instead: the answer, and that the reader was not called.
 */
const IDS = ["9c9c9c9c-9c9c-4c9c-8c9c-9c9c9c9c9c9c", "9d9d9d9d-9d9d-4d9d-8d9d-9d9d9d9d9d9d", "9e9e9e9e-9e9e-4e9e-8e9e-9e9e9e9e9e9e"];
const scopes: CompanyScope[] = [];
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let admin: pg.Client;
let records: RecordsService;
let reader: SqlReader;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-copies.spec.ts", "src/db/migrate.ts")));
  const schema = new SchemaService(db.pool);
  for (const id of IDS) {
    const scope = await ensureCompany(db.pool, id);
    scopes.push(scope);
    for (const [name, fields] of Object.entries(JUDGE_TABLES)) await schema.createTable(scope, { name, fields: fields as never }, { kind: "user", id: "u1" });
  }
  reader = new SqlReader(db.pool, { connectionString: db.url });
  records = new RecordsService(db.pool, schema, reader);
  admin = new pg.Client({ connectionString: (() => { const url = new URL(process.env.KYOUBE_TEST_DATABASE_URL!); url.pathname = new URL(db.url).pathname; return url.toString(); })() });
  await admin.connect();
  for (const scope of scopes) await reader.select(scope, "SELECT 1 AS one", [], { timeoutMs: 5000 });
}, 300_000);
afterAll(async () => {
  await admin?.end();
  await db.close();
});

const lsn = async (): Promise<string> => (await admin.query<{ l: string }>("SELECT pg_current_wal_insert_lsn()::text AS l")).rows[0]!.l;
const walSince = async (from: string): Promise<number> => Number((await admin.query<{ d: string }>(`SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '${from}')::text AS d`)).rows[0]!.d);
const nest = (inner: string, depth: number): string => {
  let x = inner;
  for (let i = 0; i < depth; i += 1) x = `(${x} between false and true)`;
  return `select 1 as one from orders a where ${x}`;
};
/** The review's gen-bigconst.mjs: an 18,000-character constant no compression window spans, copied by BETWEEN nested 9 deep. */
const bigConstant = (): string => {
  const random = seeded(9);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const text = Array.from({ length: 18_000 }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
  return nest(`(a.ref = '${text}')`, 9);
};
const answerOf = (promise: Promise<unknown>): Promise<string> => promise.then(() => "accepted", (error: Error) => error.message);

describe("statements whose tree Postgres multiplies", () => {
  it("a long constant copied 2^9 times (18 kB): at most 400 kB of WAL", async () => {
    const from = await lsn();
    const answer = await answerOf(records.sqlSelect(scopes[0]!, bigConstant(), [], { caller: "tool" }));
    // Measured 13.3 MB on 16.15 and 17.11 before fix round 4; refused by layer one since.
    expect(await walSince(from)).toBeLessThanOrEqual(400 * 1024);
    expect(answer).toMatch(/^invalid: the statement is too large for sql_select: the database would build about ([\d.]+ MB|[\d.]+ GB|more than a petabyte) to analyse and plan it, and 1\.5 MB is allowed\. BETWEEN analyses/);
  }, 60_000);
  for (const [i, depth] of [[1, 20], [2, 21]] as const) {
    it(`BETWEEN nested ${depth} deep (0.6 kB): answered, and Postgres done, within 2 s; refused by layer one, so Postgres is never asked`, async () => {
      const sent = vi.spyOn(reader, "select");
      const started = performance.now();
      const answer = await answerOf(records.sqlSelect(scopes[i]!, nest("a.paid", depth), [], { caller: "tool" }));
      // Measured 3.2 s (20) and 6.1 s (21) before; 22 held a backend 10.5 s and 8.9 GB.
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(answer).toMatch(/^invalid: the statement is too large for sql_select: the database would build about ([\d.]+ MB|[\d.]+ GB|more than a petabyte) to analyse and plan it, and 1\.5 MB is allowed\. BETWEEN analyses the expression on its left twice/);
      expect(sent).not.toHaveBeenCalled();
      expect(reader.probeBudget.spentBy(IDS[i]!)).toBe(0);
      sent.mockRestore();
    }, 60_000);
  }
});
