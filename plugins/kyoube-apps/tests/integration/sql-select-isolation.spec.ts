import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { createTestDatabase } from "./setup.js";

/**
 * The finding fixed in 1.19.0: in every release before it, `sql_select`'s validator and Postgres
 * disagreed about nested block comments, so text the validator read as a string literal ran as
 * SQL; and from inside a statement the role could be switched with `set_config('role', …)`,
 * because Postgres checks that against the session's login role, which may become every
 * company's role. Run as company A, these statements read company B's rows and the plugin's own
 * metadata, and the last one ended the read-only transaction and wrote as the login role.
 *
 * Every case here goes through the whole tool (`RecordsService.sqlSelect`). The validator is also
 * tested on its own, in sql-lexical.spec.ts and sql-differential.spec.ts.
 */
const A = "7e7e7e7e-7e7e-4e7e-8e7e-7e7e7e7e7e7e";
const B = "8f8f8f8f-8f8f-4f8f-8f8f-8f8f8f8f8f8f";
const B_ROLE = "kyoube_c_8f8f8f8f8f8f4f8f8f8f8f8f8f8f8f8f";
const B_SCHEMA = "c_8f8f8f8f8f8f4f8f8f8f8f8f8f8f8f8f";
const PIN = "OTHER-COMPANY-PIN-4242";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let records: RecordsService;
let schema: SchemaService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-select-isolation.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  records = new RecordsService(db.pool, schema);
  a = await ensureCompany(db.pool, A);
  const b = await ensureCompany(db.pool, B);
  await schema.createTable(a, { name: "deals", fields: [{ name: "title", kind: "text" }, { name: "amount", kind: "decimal" }] }, { kind: "user", id: "u1" });
  await schema.createTable(b, { name: "secrets", fields: [{ name: "pin", kind: "text" }] }, { kind: "user", id: "u2" });
  await records.insert(b, "secrets", [{ pin: PIN }], { kind: "user", id: "u2" });
  await records.insert(a, "deals", [{ title: "Big one", amount: 1200.5 }], { kind: "user", id: "u1" });
});
afterAll(async () => { await db.close(); });

/** The answer, or the error, as plain data, so a refusal and a leak are both visible in one assertion. */
async function settle(promise: Promise<unknown>): Promise<{ ok?: unknown; error?: { code?: string; message?: string } }> {
  try {
    return { ok: await promise };
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return { error: { code: e.code, message: e.message } };
  }
}

async function metaAuditCount(): Promise<number> {
  return (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM kyoube_meta.audit")).rows[0]!.n;
}

describe("sql_select cannot leave the company (the 1.19.0 security fix)", () => {
  it("refuses the reviewer's statement, which read another company's row through a nested comment", async () => {
    const sql = `select 1 as a /* /* */ , '*/ , set_config($$role$$, $$${B_ROLE}$$, true) as r, query_to_xml($$select pin from ${B_SCHEMA}.secrets$$, true, false, $$$$)::text as x --' as b`;
    const result = await settle(records.sqlSelect(a, sql, []));
    expect(JSON.stringify(result)).not.toContain(PIN);
    expect(result.error?.code).toBe("invalid");
  });

  it("refuses the same trick with role none, which read the plugin's own metadata", async () => {
    const sql = "select 1 as a /* /* */ , '*/ , set_config($$role$$, $$none$$, true) as r, query_to_xml($$select company_id from kyoube_meta.companies$$, true, false, $$$$)::text as x --' as b";
    const result = await settle(records.sqlSelect(a, sql, []));
    expect(JSON.stringify(result)).not.toContain(B);
    expect(result.error?.code).toBe("invalid");
  });

  it("refuses a hidden COMMIT, which ended the read-only transaction and wrote as the login role", async () => {
    const before = await metaAuditCount();
    const sql = "select 1 as a /* /* */ , '*/ ) q; COMMIT; INSERT INTO kyoube_meta.audit (company_id, actor_kind, operation) VALUES ($$x$$, $$attacker$$, $$forged$$); select * from (select 1 --' as b";
    const result = await settle(records.sqlSelect(a, sql, []));
    expect(result.error?.code).toBe("invalid");
    expect(await metaAuditCount()).toBe(before);
  });

  it("reads a backslash in a string as the validator does, even where the session's default says otherwise", async () => {
    // The validator reads 'a\' as a string holding a backslash (standard_conforming_strings on). A
    // session that starts with it off would read the same quote as escaped and the rest of the
    // statement as part of the string, so the statement's transaction pins it on.
    const url = new URL(db.url);
    url.searchParams.set("options", "-c standard_conforming_strings=off");
    const { default: pg } = await import("pg");
    const off = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      expect((await off.query<{ s: string }>("SELECT current_setting('standard_conforming_strings') AS s")).rows[0]!.s).toBe("off");
      const onOff = new RecordsService(off, new SchemaService(off));
      expect((await onOff.sqlSelect(a, "select 'a\\' as x, title from deals")).rows).toEqual([{ x: "a\\", title: "Big one" }]);
    } finally {
      await off.end();
    }
  });
});

describe("sql_select runs a qualified name only when it is a column (function-call notation, 1.19.0)", () => {
  it("refuses the reviewer's statements, which every release before 1.19.0 accepted and ran with no comment trick", async () => {
    for (const sql of [
      "select g.pg_sleep from generate_series(1, 1) g",
      `select s.ts_stat::text from unnest(array['select to_tsvector(pin) from ${B_SCHEMA}.secrets']) s`,
      "select s.current_setting from unnest(array['role']) s",
      "select d.version from deals d",
    ]) {
      const result = await settle(records.sqlSelect(a, sql, []));
      expect(result.error?.code, sql).toBe("invalid");
      expect(result.error?.message, sql).toMatch(/is not a column sql_select can confirm/);
    }
  });

  it("takes the columns from Postgres, so a field added or removed a moment ago counts as it now stands", async () => {
    expect((await records.sqlSelect(a, "select d.title, d.amount, d.id is not null as has_id from deals d", [])).rows).toEqual([{ title: "Big one", amount: 1200.5, has_id: true }]);
    await schema.addField(a, "deals", { name: "stage", kind: "text" });
    expect((await records.sqlSelect(a, "select d.stage from deals d", [])).rows).toEqual([{ stage: null }]);
    await schema.removeField(a, "deals", "stage", true);
    const gone = await settle(records.sqlSelect(a, "select d.stage from deals d", []));
    expect(gone.error?.code).toBe("invalid");
  });
});
