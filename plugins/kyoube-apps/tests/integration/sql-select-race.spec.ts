import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DataError } from "../../src/data/errors.js";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";

/**
 * sql_select's column rule against a schema change made while the call runs (fix round 2 of 1.19.0).
 *
 * The validator accepts `o.quote_nullable` because `quote_nullable` is a column of `orders`; if the
 * field is removed before Postgres analyses the statement, Postgres reads the same text as the call
 * `quote_nullable(o)`, a function off the list (harmless itself, but any one-argument function would
 * do). Until this round the columns were read and the statement validated before the reader's
 * session was opened, so the field could go in between: the second review won that race in 99 of
 * 100 tries with the field dropped 0 to 3 ms after the call began, and every time by filling the
 * four sessions first. Now the reader's transaction locks the tables the statement names, reads
 * their columns and validates again before it runs the statement, and a schema change waits for it.
 */
const A = "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a";
const FN = "quote_nullable";
const SQL = `select o.${FN} as r from orders o`;
const SLOW = "select count(*) as n from generate_series(1, 30000000) as g(n)";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let records: RecordsService;
let schema: SchemaService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-select-race.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  records = new RecordsService(db.pool, schema);
  a = await ensureCompany(db.pool, A);
  await schema.createTable(a, { name: "orders", fields: [{ name: "ref", kind: "text" }] }, { kind: "user", id: "u1" });
  await records.insert(a, "orders", [{ ref: "r1" }], { kind: "user", id: "u1" });
  // Provision the reader once, so no try below pays for it.
  await records.sqlSelect(a, "select count(*) as n from orders", []);
}, 60_000);
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await db.close();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The field's value (null in the one row), the function's output (the row, quoted), or the call's error. */
async function outcome(call: Promise<{ rows: Array<Record<string, unknown>> }>): Promise<string> {
  try {
    const value = (await call).rows[0]?.r;
    return value === null ? "column" : `FUNCTION CALLED: ${String(value).slice(0, 40)}`;
  } catch (error) {
    // A DataError's message starts with its code.
    return `refused: ${(error as Error).message}`;
  }
}

async function addTheField(): Promise<void> {
  await schema.addField(a, "orders", { name: FN, kind: "text" });
}

async function removeTheField(hard = true): Promise<void> {
  await schema.removeField(a, "orders", FN, hard).catch(() => {});
}

describe("sql_select and a schema change made during the call", () => {
  it("does not call the function when the field goes after the call is validated and before its session opens", async () => {
    // The widest window there was: removed exactly when the call reaches the reader.
    const select = SqlReader.prototype.select;
    vi.spyOn(SqlReader.prototype, "select").mockImplementation(async function (this: SqlReader, ...args: Parameters<SqlReader["select"]>) {
      await removeTheField();
      return select.apply(this, args);
    });
    for (let index = 0; index < 10; index += 1) {
      await addTheField();
      const result = await outcome(records.sqlSelect(a, SQL, []));
      expect(result).toMatch(/^refused: invalid: "o\.quote_nullable" is not a column/);
    }
  });

  it("does not call the function when the call waits for a session and the field goes meanwhile", async () => {
    // The second review's deterministic form: four slow statements take the process's four sessions,
    // the call is validated and queues for a session, and the field is removed while it waits.
    await addTheField();
    let entered = 0;
    let queued!: () => void;
    const reached = new Promise<void>((resolve) => { queued = resolve; });
    const select = SqlReader.prototype.select;
    vi.spyOn(SqlReader.prototype, "select").mockImplementation(async function (this: SqlReader, ...args: Parameters<SqlReader["select"]>) {
      entered += 1;
      if (entered === 5) queued();
      return select.apply(this, args);
    });
    // On a slow machine a blocker may run into the statement's 5 s; it held its session while the call queued either way.
    const blockers = [0, 1, 2, 3].map(() => records.sqlSelect(a, SLOW, []).then(() => "ran", (error: Error) => error.message));
    await sleep(50);
    const call = outcome(records.sqlSelect(a, SQL, []));
    await reached;
    await removeTheField();
    expect(await call).toMatch(/^refused: invalid: "o\.quote_nullable" is not a column/);
    for (const blocker of await Promise.all(blockers)) expect(blocker).toMatch(/^ran$|exceeded its time limit/);
  }, 30_000);

  it("does not call the function in any try of the second review's timing loop", async () => {
    const tally: Record<string, number> = {};
    for (const delay of [0, 1, 2, 3, 5, 8]) {
      for (let index = 0; index < 10; index += 1) {
        await addTheField();
        const call = outcome(records.sqlSelect(a, SQL, []));
        if (delay > 0) await sleep(delay);
        await removeTheField();
        const result = await call;
        const key = result.startsWith("FUNCTION CALLED") ? "FUNCTION CALLED" : result.startsWith("refused") ? "refused" : result;
        tally[key] = (tally[key] ?? 0) + 1;
      }
    }
    // Moving the field to the trash renames it instead; the trash name has a one-second stamp.
    for (const delay of [0, 1]) {
      for (let index = 0; index < 2; index += 1) {
        await addTheField();
        const call = outcome(records.sqlSelect(a, SQL, []));
        if (delay > 0) await sleep(delay);
        await removeTheField(false);
        const result = await call;
        const key = result.startsWith("FUNCTION CALLED") ? "FUNCTION CALLED" : result.startsWith("refused") ? "refused" : result;
        tally[key] = (tally[key] ?? 0) + 1;
        await sleep(1100);
      }
    }
    expect(tally["FUNCTION CALLED"] ?? 0, JSON.stringify(tally)).toBe(0);
  }, 120_000);

  it("makes a schema change wait for a running statement, which reads the columns it was validated against", async () => {
    await addTheField();
    const running = records.sqlSelect(a, `select o.${FN} as r, (select count(*) from generate_series(1, 20000000) as g(n)) as n from orders o`, []);
    await sleep(100);
    const started = Date.now();
    await removeTheField();
    const waited = Date.now() - started;
    expect(await outcome(running)).toBe("column");
    expect(waited).toBeGreaterThan(100);
  }, 30_000);

  it("answers a retryable error when a schema change holds a table it names for longer than the lock timeout", async () => {
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      // As a schema change does it: as the company's role, which owns the table.
      await holder.query(`SET LOCAL ROLE "${a.role}"`);
      await holder.query(`LOCK TABLE "${a.schema}"."orders" IN ACCESS EXCLUSIVE MODE`);
      const started = Date.now();
      const error = await records.sqlSelect(a, "select o.ref from orders o", []).then(() => null, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(DataError);
      expect((error as DataError).code).toBe("provider_unavailable");
      expect((error as DataError).message).toContain("being changed");
      // The lock timeout, well short of the 5 s statement timeout.
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    // And once the change is done, the next call runs.
    expect((await records.sqlSelect(a, "select o.ref from orders o", [])).rows).toEqual([{ ref: "r1" }]);
  }, 30_000);

  it("answers a retryable error when Postgres ends a deadlock with a schema change by cancelling the call", async () => {
    // The call locks orders, then waits for other, which a schema change holds; the schema change
    // then wants orders. Postgres finds the cycle after deadlock_timeout (1 s) in the session that
    // has waited longest, the call's, and cancels it.
    await schema.createTable(a, { name: "other", fields: [{ name: "x", kind: "text" }] }, { kind: "user", id: "u1" });
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SET LOCAL ROLE "${a.role}"`);
      await holder.query(`LOCK TABLE "${a.schema}"."other" IN ACCESS EXCLUSIVE MODE`);
      const call = records.sqlSelect(a, "select o.ref, x.x from orders o, other x", []).then(() => null, (caught: unknown) => caught);
      await sleep(300);
      const second = holder.query(`LOCK TABLE "${a.schema}"."orders" IN ACCESS EXCLUSIVE MODE`).then(() => "locked", (caught: Error) => caught.message);
      const error = await call;
      expect(error).toBeInstanceOf(DataError);
      expect((error as DataError).code).toBe("provider_unavailable");
      expect(await second).toBe("locked");
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
  }, 30_000);

  it("fails with the ordinary error when the table itself goes before the session opens", async () => {
    await schema.createTable(a, { name: "gone", fields: [{ name: FN, kind: "text" }] }, { kind: "user", id: "u1" });
    const select = SqlReader.prototype.select;
    vi.spyOn(SqlReader.prototype, "select").mockImplementation(async function (this: SqlReader, ...args: Parameters<SqlReader["select"]>) {
      await schema.dropTable(a, "gone", true);
      return select.apply(this, args);
    });
    const result = await outcome(records.sqlSelect(a, `select g.${FN} as r from gone g`, []));
    expect(result).toMatch(/^refused: (invalid|not_found): .*gone/);
  });
});
