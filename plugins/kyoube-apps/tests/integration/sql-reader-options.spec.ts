import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WRAPPER_COLUMNS } from "../../src/data/sql-wrapper.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { readerRoleFor, SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";

/**
 * What a caller may ask of the reader's session beyond the statement (src/db/sql-reader.ts): its rows
 * as arrays, and a least work_mem for its transaction. sql_select's byte cap needs both
 * (records-service.ts): it reads the wrapper's own columns by position, after the statement's, and
 * its running sums keep their rows in memory only with enough work_mem.
 */
const E = "6e6e6e6e-6e6e-4e6e-8e6e-6e6e6e6e6e6e";
const F = "7f7f7f7f-7f7f-4f7f-8f7f-7f7f7f7f7f7f";
const MiB = 1024 * 1024;

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let e: CompanyScope;
let f: CompanyScope;
let reader: SqlReader;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-reader-options.spec.ts", "src/db/migrate.ts")));
  reader = new SqlReader(db.pool, { connectionString: db.url });
  e = await ensureCompany(db.pool, E);
  f = await ensureCompany(db.pool, F);
}, 60_000);
afterAll(async () => { await db.close(); });

/** A superuser session on the test database: only a superuser can take a built-in function from PUBLIC. */
async function asSuperuser<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const url = new URL(process.env.KYOUBE_TEST_DATABASE_URL!);
  url.pathname = new URL(db.url).pathname;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

describe("SqlReader: what a caller may ask of the statement's session", () => {
  it("hands back the rows as arrays when asked, in column order, a repeated name kept by position", async () => {
    const sql = "SELECT 1 AS x, 2 AS x, 'three' AS y";
    const arrays = await reader.select(e, sql, [], { timeoutMs: 5000, rowMode: "array" });
    expect(arrays.fields.map((field) => field.name)).toEqual(["x", "x", "y"]);
    expect(arrays.rows).toEqual([[1, 2, "three"]]);
    // So does a statement built in the session, which is how sql_select runs: it runs inside the byte
    // cap's wrapper (sql-wrapper.ts), whose own WRAPPER_COLUMNS come last, after the statement's.
    const built = await reader.select(e, async () => sql, [], { timeoutMs: 5000, rowMode: "array" });
    expect(built.fields.slice(0, -WRAPPER_COLUMNS).map((field) => field.name)).toEqual(["x", "x", "y"]);
    expect(built.rows.map((row: unknown[]) => row.slice(0, -WRAPPER_COLUMNS))).toEqual([[1, 2, "three"]]);
    // Without it, objects as before: the last of a repeated name wins.
    expect((await reader.select(e, sql, [], { timeoutMs: 5000 })).rows).toEqual([{ x: 2, y: "three" }]);
  });

  it("runs the statement with at least the work_mem asked for, in its transaction only", async () => {
    const workMem = "SELECT current_setting('work_mem') AS w";
    expect((await reader.select(e, workMem, [], { timeoutMs: 5000 })).rows).toEqual([{ w: "4MB" }]);
    expect((await reader.select(e, workMem, [], { timeoutMs: 5000, minWorkMemBytes: 16 * MiB })).rows).toEqual([{ w: "16MB" }]);
    // A statement built in the session takes the same path (the option is read before it is built), but
    // goes through the judge, which refuses current_setting (off the caller's list): its work_mem is
    // seen on the reader's connection instead (sql-select-session.spec.ts, the order of its commands).
    const seen: string[] = [];
    const built = await reader.select(e, async () => { seen.push("built"); return "SELECT 1 AS one"; }, [], { timeoutMs: 5000, minWorkMemBytes: 16 * MiB });
    expect(seen).toEqual(["built"]);
    expect(built.rows.map((row: { one: number }) => row.one)).toEqual([1]);
    // SET LOCAL: the next call of the same company starts from the server's value again.
    expect((await reader.select(e, workMem, [], { timeoutMs: 5000 })).rows).toEqual([{ w: "4MB" }]);
  });

  it("never lowers a work_mem the server gives the reader already", async () => {
    await reader.select(f, "SELECT 1 AS one", [], { timeoutMs: 5000 });
    await db.pool.query(`ALTER ROLE "${readerRoleFor(F)}" SET work_mem = '64MB'`);
    try {
      expect((await reader.select(f, "SELECT current_setting('work_mem') AS w", [], { timeoutMs: 5000, minWorkMemBytes: 16 * MiB })).rows).toEqual([{ w: "64MB" }]);
    } finally {
      await db.pool.query(`ALTER ROLE "${readerRoleFor(F)}" RESET work_mem`);
    }
  });

  it("needs no set_config, which kyoube harden-apps-db takes from PUBLIC at every start", async () => {
    await asSuperuser((client) => client.query("REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC"));
    try {
      const refused = await reader.select(e, "SELECT set_config('work_mem', '32MB', true) AS w", [], { timeoutMs: 5000 }).then(() => "ran", (error: Error) => error.message);
      expect(refused).toMatch("permission denied for function set_config");
      expect((await reader.select(e, "SELECT current_setting('work_mem') AS w", [], { timeoutMs: 5000, minWorkMemBytes: 16 * MiB })).rows).toEqual([{ w: "16MB" }]);
    } finally {
      await asSuperuser((client) => client.query("GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO PUBLIC"));
    }
  });
});
