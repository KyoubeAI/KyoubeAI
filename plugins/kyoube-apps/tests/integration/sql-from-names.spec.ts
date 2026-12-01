import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { roleNameFor } from "../../src/db/company-scope.js";
import { createTestDatabase } from "./setup.js";

/**
 * The fourth review's finding N1, through the tool, on a real server (fix round 4 of 1.19.0).
 *
 * `from trim(' x ')` was a relation called `trim` to the validator, which bound a function in FROM
 * without an alias under the name written, and is one called `btrim` to Postgres, whose grammar turns
 * TRIM(…) into a call of btrim. So in
 * `select btrim.quote_nullable as r from trim(' x ') where exists (select 1 from (select 1 as quote_nullable) btrim)`
 * the validator found `btrim` only as the subquery inside EXISTS, which has the column, and Postgres
 * resolved it to the trim() item, which has not, and called quote_nullable(btrim(' x ')). In the
 * shipped configuration that returned every company's schema name, every role name, server settings
 * and database sizes (never a row or kyoube_meta: layer two). Everything in FROM but a table or a
 * WITH query now needs an alias (sql-columns.ts assertFromItemsAreNamed).
 */
const A = "4e4e4e4e-4e4e-4e4e-8e4e-4e4e4e4e4e4e";
const B = "4f4f4f4f-4f4f-4f4f-8f4f-4f4f4f4f4f4f";
const PIN = "OTHER-COMPANY-PIN-4444";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let b: CompanyScope;
let records: RecordsService;
let schema: SchemaService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-from-names.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  records = new RecordsService(db.pool, schema);
  a = await ensureCompany(db.pool, A);
  b = await ensureCompany(db.pool, B);
  const actor = { kind: "user", id: "u1" } as const;
  await schema.createTable(a, { name: "t", fields: [{ name: "v", kind: "text" }] }, actor);
  await schema.createTable(b, { name: "secrets", fields: [{ name: "pin", kind: "text" }] }, actor);
  await records.insert(a, "t", [{ v: " x " }], actor);
  await records.insert(b, "secrets", [{ pin: PIN }], actor);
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

/** The review's statements (s1rev4 work/c2.json, c4.json, c5.json), with the other company's schema and role put in. */
function reviewStatements(): string[] {
  const other = b.schema;
  const role = roleNameFor(B);
  const viaBtrim = (fn: string, argument: string, extra = ""): string =>
    `select btrim.${fn} as r from trim(' ${argument} ') where exists (select 1 from (select 1 as ${fn}${extra}) btrim)`;
  const tsStat = (sql: string): string => viaBtrim("ts_stat", sql.replaceAll("'", "''"));
  return [
    viaBtrim("quote_nullable", "x"),
    viaBtrim("current_setting", "server_version"),
    viaBtrim("current_setting", "data_directory"),
    viaBtrim("current_setting", "listen_addresses"),
    viaBtrim("pg_database_size", "postgres"),
    viaBtrim("pg_total_relation_size", `${other}.secrets`),
    viaBtrim("regclass", `${other}.secrets`),
    viaBtrim("regrole", role),
    viaBtrim("to_regnamespace", other),
    viaBtrim("pg_get_viewdef", "pg_stat_activity"),
    viaBtrim("pg_sleep", "3"),
    viaBtrim("pg_read_file", "/etc/passwd"),
    viaBtrim("pg_ls_dir", "."),
    viaBtrim("lo_import", "/etc/passwd"),
    viaBtrim("pg_notify", "x"),
    viaBtrim("currval", "x"),
    viaBtrim("pg_stat_get_activity", "1"),
    tsStat("select to_tsvector('simple', string_agg(nspname::text, ' ')) from pg_namespace"),
    tsStat(`select to_tsvector('simple', pin) from ${other}.secrets`),
    tsStat("select to_tsvector('simple', name) from kyoube_meta.apps"),
    tsStat(`select to_tsvector('simple', set_config('role', '${role}', false))`),
    tsStat(`select to_tsvector('simple', set_config('role', 'none', false) || (select string_agg(pin, ' ') from ${other}.secrets))`),
    // Two functions chained, the caller's own rows as the argument, a WITH query as the namesake, two
    // arguments, and upper case.
    "select btrim.md5 as r from (select btrim.upper as c from trim(' x ') where exists (select 1 from (select 1 as upper, 2 as md5) btrim)) s, lateral trim(s.c)",
    "select btrim.quote_nullable as r from t, lateral trim(t.v) where exists (select 1 from (select 1 as quote_nullable) btrim)",
    "with btrim as (select 1 as quote_nullable) select (select btrim.quote_nullable from trim(' x ')) as r from btrim",
    "select btrim.quote_nullable as r from trim(' x ', ' ') where exists (select 1 from (select 1 as quote_nullable) btrim)",
    "select btrim.quote_nullable as r from TRIM(' x ') where exists (select 1 from (select 1 as quote_nullable) btrim)",
    // As shipped: every company's schema name, every role name, another company's tables and their sizes.
    "select string_agg(x.r, ',') as all_company_schemas from (select btrim.regnamespace::text as r from generate_series(11, 400000) g(n), lateral trim(g.n::text) where exists (select 1 from (select 1 as regnamespace) btrim)) x where x.r like 'c\\_%'",
    "select string_agg(x.r, ',') as all_roles from (select btrim.regrole::text as r from generate_series(11, 400000) g(n), lateral trim(g.n::text) where exists (select 1 from (select 1 as regrole) btrim)) x where x.r like 'kyoube%'",
    "select string_agg(x.r, ',') as other_companies_tables from (select btrim.regclass::text as r from generate_series(11, 70000) g(n), lateral trim(g.n::text) where exists (select 1 from (select 1 as regclass) btrim)) x where x.r like 'c\\_%'",
    `select x.r as other_company_table, x.s as bytes from (select btrim.to_regclass::text as r, btrim.pg_total_relation_size as s from (values ('${other}.secrets'), ('${other}.t')) v(n), lateral trim(v.n) where exists (select 1 from (select 1 as to_regclass, 2 as pg_total_relation_size) btrim)) x`,
  ];
}

describe("a FROM item is called what the statement calls it", () => {
  it("Postgres calls trim(…) in FROM btrim, not trim: the name the validator used to bind it under was never Postgres's", async () => {
    const fields = (await db.pool.query("select btrim.* from trim(' x ')")).fields.map((field) => field.name);
    expect(fields).toEqual(["btrim"]);
    await expect(db.pool.query(`select "trim".* from trim(' x ')`)).rejects.toThrow(/missing FROM-clause entry/);
    // And with an alias it is called that, by both.
    expect((await db.pool.query("select b.* from trim(' x ') as b")).fields.map((field) => field.name)).toEqual(["b"]);
    await expect(db.pool.query("select btrim.* from trim(' x ') as b")).rejects.toThrow(/missing FROM-clause entry/);
  });

  it("refuses the fourth review's statements through the tool, before they reach the database", async () => {
    for (const sql of reviewStatements()) {
      const result = await settle(records.sqlSelect(a, sql, []));
      expect(result.error?.code, sql).toBe("invalid");
      expect(result.error?.message, sql).toMatch(/trim\(…\) in FROM needs an alias in sql_select/);
      expect(JSON.stringify(result), sql).not.toContain(PIN);
    }
  }, 60_000);

  it("refuses every catalog function and type name called by notation on trim(…) in FROM", async () => {
    // The review's enumeration (rev3/t1.spec.ts): 127 names off the list returned a value on 16, 131 on 17.
    const names = (await db.pool.query<{ n: string }>(
      "SELECT DISTINCT proname::text AS n FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace AND proname ~ '^[a-z_][a-z0-9_]*$' UNION SELECT typname::text FROM pg_type WHERE typnamespace = 'pg_catalog'::regnamespace AND typname ~ '^[a-z_][a-z0-9_]*$' ORDER BY 1",
    )).rows.map((row) => row.n);
    expect(names.length).toBeGreaterThan(2000);
    const tableColumns = await schema.listTableColumns(a);
    const accepted: string[] = [];
    for (const name of names) {
      for (const sql of [
        `select btrim."${name}" as r from trim(' pg_class ') where exists (select 1 from (select 1 as "${name}") btrim)`,
        `select btrim."${name}" as r from trim(' 1 ') where exists (select 1 from (select 1 as "${name}") btrim)`,
        `with btrim as (select 1 as "${name}") select (select btrim."${name}" from trim(' 1 ')) as r from btrim`,
        `select "trim"."${name}" as r from trim(' 1 ')`,
      ]) {
        try {
          assertReadOnlySelect(sql, { allowedTables: [...tableColumns.keys()], tableColumns });
          accepted.push(sql);
        } catch {
          // refused
        }
      }
    }
    expect(accepted).toEqual([]);
  }, 120_000);

  it("runs the same functions under an alias, where a name after the alias is a column or is refused", async () => {
    expect((await records.sqlSelect(a, "select b as r from trim(' x ') as b", [])).rows).toEqual([{ r: "x" }]);
    expect((await records.sqlSelect(a, "select b.r from trim(' x ') as b(r)", [])).rows).toEqual([{ r: "x" }]);
    expect((await records.sqlSelect(a, "select g.g as n from generate_series(1, 2) as g", [])).rows).toEqual([{ n: 1 }, { n: 2 }]);
    expect((await records.sqlSelect(a, "select b.x as r from t, lateral trim(t.v) as b(x)", [])).rows).toEqual([{ r: "x" }]);
    // The namesake elsewhere no longer matters: the trim() item is called b, and b has no such column.
    const aliased = await settle(records.sqlSelect(a, "select b.quote_nullable as r from trim(' x ') as b where exists (select 1 from (select 1 as quote_nullable) btrim)", []));
    expect(aliased.error?.code).toBe("invalid");
    expect(aliased.error?.message).toMatch(/"b.quote_nullable" is not a column sql_select can confirm/);
    // One alias for the function and for the subquery: the name must be a column of both.
    const both = await settle(records.sqlSelect(a, "select b.quote_nullable as r from trim(' x ') as b where exists (select 1 from (select 1 as quote_nullable) b)", []));
    expect(both.error?.code).toBe("invalid");
  });
});
