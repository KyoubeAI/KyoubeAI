import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { KEYWORDS_READ_AS_VALUES, SQL_FUNCTION_KEYWORDS } from "../../src/data/sql-functions.js";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { createTestDatabase } from "./setup.js";

/**
 * The words Postgres reads as a value of its own where a name could stand, asked of Postgres itself
 * (fix round 3 of 1.19.0), and the third review's finding A1 refused through the tool.
 *
 * A1: pgsql-ast-parser read `from current_schema` as the WITH query named "current_schema" in
 * `with "current_schema" as (select 1 as to_regnamespace) select "current_schema".to_regnamespace
 * from current_schema`, and Postgres read it as the value current_schema, so the qualified name was
 * a column to the validator and the call to_regnamespace(current_schema) to Postgres: 80 functions
 * off the list on Postgres 16 and 84 on 17, each with that fixed argument. The validator now refuses
 * every name a statement declares that is one of these words, and every FROM item spelled as one
 * without quotes (sql-columns.ts, assertNoValueKeywordNames).
 */
const A = "5d5d5d5d-5d5d-4d5d-8d5d-5d5d5d5d5d5d";
const SENTINEL = "kyoube-sentinel";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let records: RecordsService;
let schema: SchemaService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-value-keywords.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  records = new RecordsService(db.pool, schema);
  a = await ensureCompany(db.pool, A);
  const actor = { kind: "user", id: "u1" } as const;
  await schema.createTable(a, { name: "t", fields: [{ name: "v", kind: "text" }] }, actor);
  // A company may name a table current_schema, current_catalog or system_user, and a field after any function.
  await schema.createTable(a, { name: "current_schema", fields: [{ name: "to_regnamespace", kind: "text" }] }, actor);
  await schema.createTable(a, { name: "system_user", fields: [{ name: "quote_nullable", kind: "text" }] }, actor);
  await records.insert(a, "current_schema", [{ to_regnamespace: "a value" }], actor);
  // And a field of any table: current_schema, current_catalog and system_user are open to fields too.
  await schema.createTable(a, { name: "f2", fields: [{ name: "current_schema", kind: "text" }, { name: "current_catalog", kind: "text" }, { name: "system_user", kind: "text" }] }, actor);
  await records.insert(a, "f2", [{ current_schema: "the field", current_catalog: "a catalog field", system_user: "a user field" }], actor);
}, 60_000);
afterAll(async () => { await db.close(); });

async function settle(promise: Promise<unknown>): Promise<{ ok?: unknown; error?: { code?: string; message?: string } }> {
  try {
    return { ok: await promise };
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return { error: { code: e.code, message: e.message } };
  }
}

/** Runs `sql` in a transaction that is rolled back: its rows, or null when Postgres refuses it. */
async function attempt(sql: string): Promise<{ fields: string[]; rows: Array<Record<string, unknown>> } | null> {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await client.query(sql);
      return { fields: result.fields.map((field) => field.name), rows: result.rows };
    } catch {
      return null;
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    client.release();
  }
}

describe("the words Postgres reads as a value of its own", () => {
  it("are, by Postgres's own reading of every key word it has, the validator's lists", async () => {
    // Each word written without quotes where a name could stand, with a name of exactly that spelling
    // in scope: a FROM item beside a WITH query of that name, and a bare expression beside a column of
    // that name. Postgres either reads the name, refuses the statement, or reads a meaning of its own.
    const words = (await db.pool.query<{ word: string }>("SELECT word FROM pg_get_keywords() ORDER BY word")).rows.map((row) => row.word);
    expect(words.length).toBeGreaterThan(400);
    const fromItem: string[] = [];
    const bare: string[] = [];
    for (const word of words) {
      const from = await attempt(`with "${word}" as (select '${SENTINEL}'::text as kyoube_col) select * from ${word}`);
      if (from && from.rows[0]?.kyoube_col !== SENTINEL) fromItem.push(word);
      const expression = await attempt(`select ${word} as kyoube_v from (select '${SENTINEL}'::text as "${word}") q`);
      if (expression && expression.rows[0]?.kyoube_v !== SENTINEL) bare.push(word);
    }
    // As a FROM item: exactly the value functions (gram.y func_table -> func_expr_common_subexpr).
    expect(fromItem).toEqual([...SQL_FUNCTION_KEYWORDS].sort());
    // As a bare expression: the same, and the constants true, false and null (gram.y AexprConst).
    expect(bare).toEqual([...KEYWORDS_READ_AS_VALUES].sort());
  }, 120_000);

  it("refuses the third review's two statements through the tool, before they reach the database", async () => {
    for (const sql of [
      `with "system_user" as (select 1 as quote_nullable) select "system_user".quote_nullable as r from system_user`,
      `with "current_schema" as (select 1 as to_regnamespace) select string_agg("current_schema".to_regnamespace::text, ',') as all_company_schemas from current_schema, generate_series(11,70000) g(n) where "current_schema".to_regnamespace is not null`,
    ]) {
      const result = await settle(records.sqlSelect(a, sql, []));
      expect(result.error?.code, sql).toBe("invalid");
      expect(result.error?.message, sql).toMatch(/Postgres reads .* as a value of its own/);
    }
  });

  it("refuses every catalog function and type name called by notation on a FROM item spelled as a value function", async () => {
    // The third review's enumeration (rev3/a1.spec.ts), on the validator with this company's tables:
    // a WITH query of the word's name, and the company's own table of that name, unquoted in FROM.
    const names = (await db.pool.query<{ n: string }>(
      "SELECT DISTINCT proname::text AS n FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace AND proname ~ '^[a-z_][a-z0-9_]*$' UNION SELECT typname::text FROM pg_type WHERE typnamespace = 'pg_catalog'::regnamespace AND typname ~ '^[a-z_][a-z0-9_]*$' ORDER BY 1",
    )).rows.map((row) => row.n);
    expect(names.length).toBeGreaterThan(2000);
    const tableColumns = await schema.listTableColumns(a);
    const accepted: string[] = [];
    for (const word of SQL_FUNCTION_KEYWORDS) {
      for (const name of names) {
        for (const sql of [
          `with "${word}" as (select 1 as "${name}") select "${word}"."${name}" as r from ${word}`,
          `select "${word}"."${name}" as r from ${word}`,
          `select w."${name}" as r from ${word} w`,
        ]) {
          try {
            assertReadOnlySelect(sql, { allowedTables: [...tableColumns.keys()], tableColumns });
            accepted.push(sql);
          } catch {
            // refused
          }
        }
      }
    }
    expect(accepted).toEqual([]);
  }, 120_000);

  it("reads the company's table of that name when it is written in double quotes", async () => {
    const result = await records.sqlSelect(a, `select c.to_regnamespace as v from "current_schema" c`, []);
    expect(result.rows).toEqual([{ v: "a value" }]);
    const unquoted = await settle(records.sqlSelect(a, `select c.to_regnamespace as v from current_schema c`, []));
    expect(unquoted.error?.code).toBe("invalid");
    expect(unquoted.error?.message).toMatch(/Postgres reads current_schema .* as a value of its own/);
  });

  it("reads the company's field of that name when it is written in double quotes, and the value when it is not", async () => {
    // The fourth review: the quoted form was refused as "a function call", which it is not.
    expect((await records.sqlSelect(a, `select "current_schema" as s, "current_catalog" as c, "system_user" as u from f2`, [])).rows).toEqual([{ s: "the field", c: "a catalog field", u: "a user field" }]);
    expect((await records.sqlSelect(a, `select q."current_schema" as s from (select "current_schema" from f2) q where q."current_schema" is not null`, [])).rows).toEqual([{ s: "the field" }]);
    expect((await records.sqlSelect(a, "select f2.system_user as u from f2", [])).rows).toEqual([{ u: "a user field" }]);
    // Without quotes Postgres reads the value: the schema's name, not the field.
    expect((await records.sqlSelect(a, "select current_schema as s from f2", [])).rows).toEqual([{ s: a.schema }]);
    // Both spellings in one statement, or system_user without quotes: refused, with the reason.
    const both = await settle(records.sqlSelect(a, `select "current_schema" as s, current_schema as v from f2`, []));
    expect(both.error?.code).toBe("invalid");
    expect(both.error?.message).toMatch(/current_schema is not allowed in sql_select without quotes: Postgres reads it as a value of its own.*write it in double quotes/);
    const call = await settle(records.sqlSelect(a, "select system_user as u from f2", []));
    expect(call.error?.message).toMatch(/Postgres reads it as a call to the function system_user\(\), which is not on the list/);
  });
});
