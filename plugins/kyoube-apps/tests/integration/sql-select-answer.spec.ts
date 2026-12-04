import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataError } from "../../src/data/errors.js";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { createTestDatabase } from "./setup.js";

/**
 * What sql_select answers: at most 1,000 rows, with `truncated` when there were more; the columns'
 * names, order and values as the statement gives them; a failing statement as the author's mistake;
 * and a statement too wide to check refused before it reaches Postgres.
 */
const C = "5c5c5c5c-5c5c-4c5c-8c5c-5c5c5c5c5c5c";
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let scope: CompanyScope;
let schema: SchemaService;
let records: RecordsService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-select-answer.spec.ts", "src/db/migrate.ts")));
  scope = await ensureCompany(db.pool, C);
  schema = new SchemaService(db.pool);
  records = new RecordsService(db.pool, schema);
  await schema.createTable(scope, { name: "deals", fields: [{ name: "title", kind: "text" }, { name: "amount", kind: "decimal" }] }, { kind: "user", id: "u1" });
  await records.insert(scope, "deals", [{ title: "Big one", amount: 1200.5 }, { title: "Small", amount: 10 }], { kind: "user", id: "u1" });
});
afterAll(async () => { await db.close(); });

const summary = (result: { columns: string[]; rows: unknown[]; truncated: boolean }) => ({ columns: result.columns, rows: result.rows.length, truncated: result.truncated });

describe("sql_select's answer", () => {
  it("answers an empty result, and at most 1,000 rows, the first in the statement's order", async () => {
    expect(summary(await records.sqlSelect(scope, "select 1 as a where false"))).toEqual({ columns: ["a"], rows: 0, truncated: false });
    expect(summary(await records.sqlSelect(scope, "select n from generate_series(1, 1000) as n"))).toEqual({ columns: ["n"], rows: 1000, truncated: false });
    const longer = await records.sqlSelect(scope, "select n from generate_series(1, 1500) as n order by n desc");
    expect(summary(longer)).toEqual({ columns: ["n"], rows: 1000, truncated: true });
    expect(longer.rows.map((row) => row.n)).toEqual(Array.from({ length: 1000 }, (_, index) => 1500 - index));
  });

  it("keeps the columns' names, order and types, whatever the statement calls them", async () => {
    const typed = `select 1 as a, 2 as a, 1 + 1, 9007199254740993::bigint as big, 12.50::numeric as amount, true as yes,
      date '2026-11-26' as day, timestamptz '2026-11-26 10:00:00+00' as at, '{"k": [1, "two"]}'::jsonb as doc, array['x', 'y'] as tags,
      'a1b2c3d4-0000-4000-8000-000000000000'::uuid as uid, null::text as nothing, row(1, 'a') as pair,
      'mine' as kept, 'mine' as r, 'mine' as kyoube_q, 'mine' as kyoube_k, 'mine' as bytes, 'mine' as stored, 'mine' as past, 'mine' as size`;
    const result = await records.sqlSelect(scope, typed);
    expect(result.truncated).toBe(false);
    expect(result.columns).toEqual(["a", "a", "?column?", "big", "amount", "yes", "day", "at", "doc", "tags", "uid", "nothing", "pair", "kept", "r", "kyoube_q", "kyoube_k", "bytes", "stored", "past", "size"]);
    expect(result.rows).toEqual([{
      a: 2, "?column?": 2, big: "9007199254740993", amount: 12.5, yes: true, day: "2026-11-26", at: "2026-11-26T10:00:00.000Z", doc: { k: [1, "two"] }, tags: ["x", "y"],
      uid: "a1b2c3d4-0000-4000-8000-000000000000", nothing: null, pair: "(1,a)", kept: "mine", r: "mine", kyoube_q: "mine", kyoube_k: "mine", bytes: "mine", stored: "mine", past: "mine", size: "mine",
    }]);
  });

  it("answers a failing statement as the author's mistake", async () => {
    const code = async (promise: Promise<unknown>) => promise.then(() => "resolved", (error: unknown) => error as { code?: string; message?: string });
    expect(await code(records.sqlSelect(scope, "select 1 / 0 as n"))).toMatchObject({ code: "invalid", message: "invalid: invalid value" });
    const grouping = await code(records.sqlSelect(scope, "select title, count(*) from deals"));
    expect(grouping).toMatchObject({ code: "invalid" });
    expect((grouping as Error).message).toContain('column "deals.title" must appear in the GROUP BY clause');
    // A placeholder with no value given: refused as the author's mistake.
    expect(await code(records.sqlSelect(scope, "select $1 as a"))).toMatchObject({ code: "invalid" });
    // A statement with a trailing line comment is refused before it runs.
    expect(await code(records.sqlSelect(scope, "select title from deals where amount > $1 order by title -- a trailing comment", [5]))).toMatchObject({ code: "invalid" });
    expect(await code(records.sqlSelect(scope, "delete from deals"))).toMatchObject({ code: "invalid" });
  });

  it("refuses a statement too wide to check before it reaches Postgres", async () => {
    // 1,663 columns never reach Postgres through the tool: the validator takes at most 2,500 words and symbols.
    const columns = (count: number) => `select ${Array.from({ length: count }, () => "'x'").join(", ")}`;
    const refused = await records.sqlSelect(scope, columns(1663)).then(() => "resolved", (error: unknown) => error);
    expect(refused).toBeInstanceOf(DataError);
    expect((refused as DataError).message).toMatch(/^invalid: the statement is too long for sql_select: it has 3,326 words and symbols, and 2,500 are allowed/);
  });
});
