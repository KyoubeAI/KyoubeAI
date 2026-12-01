import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { cappedSelect, wrapperTag, wrapStatement } from "../../src/data/sql-wrapper.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { readerWire, type ReaderWire } from "./reader-wire.js";
import { createTestDatabase } from "./setup.js";

/**
 * What sql_select sends on the reader's own session (src/db/sql-reader.ts), read off that session's
 * connection (reader-wire.ts): Postgres prepares the statement as the session validated it, alone;
 * it analyses, for the judge, that statement inside the byte cap's wrapper (sql-wrapper.ts), and the
 * text that runs is that same text and nothing more; the session raises work_mem after its
 * preamble, before the locks, the analysis and the run; and a statement the lexer refuses opens no
 * session at all.
 */
const C = "4b4b4b4b-4b4b-4b4b-8b4b-4b4b4b4b4b4b";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let scope: CompanyScope;
let schema: SchemaService;
let wire: ReaderWire;
let records: RecordsService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-select-session.spec.ts", "src/db/migrate.ts")));
  scope = await ensureCompany(db.pool, C);
  schema = new SchemaService(db.pool);
  wire = await readerWire(db.url);
  records = new RecordsService(db.pool, schema, new SqlReader(db.pool, { connectionString: wire.url }));
  await schema.createTable(scope, { name: "deals", fields: [{ name: "title", kind: "text" }, { name: "amount", kind: "decimal" }] }, { kind: "user", id: "u1" });
  await records.insert(scope, "deals", [{ title: "Big one", amount: 1200.5 }, { title: "Small", amount: 10 }], { kind: "user", id: "u1" });
}, 60_000);
afterAll(async () => { await wire.close(); await db.close(); });

/** The statement as the session validates it, against the tables' columns there. */
async function validated(sql: string): Promise<string> {
  const tableColumns = await schema.listTableColumns(scope);
  return assertReadOnlySelect(sql, { allowedTables: [...tableColumns.keys()], tableColumns });
}

describe("sql_select on the reader's own session", () => {
  it("prepares exactly the statement the session validated, alone, then analyses and runs it inside the byte cap's wrapper, the same text, under names made from it", async () => {
    const tags: string[] = [];
    for (const [sql, params] of [
      ["select title, amount from deals where amount > $1 order by title", [5]],
      ["select ';' as s, ') AS kyoube_q LIMIT 1' as t, 1 as kyoube_k;  ", []],
      ["with won as (select title from deals) select * from won union all select 'x'", []],
    ] as Array<[string, unknown[]]>) {
      wire.reset();
      await records.sqlSelect(scope, sql, params);
      // One session, and in it one statement sent with Parse besides the read of the locked columns.
      expect(wire.sessions(), sql).toBe(1);
      const statement = await validated(sql);
      const parsed = wire.sent().filter((message) => message.type === "P").map((message) => message.text);
      // Layer three: Postgres prepares the statement alone, as the validator accepted it, never the wrapper.
      expect(parsed.filter((text) => text.startsWith("PREPARE ")), sql).toEqual([`PREPARE kyoube_probe AS ${statement}`]);
      const created = parsed.filter((text) => text.startsWith("CREATE FUNCTION pg_temp.kyoube_probe("));
      expect(created, sql).toHaveLength(1);
      const run = parsed.at(-1)!;
      // What Postgres analysed for the judge is the text that runs: the statement in the plugin's wrapper.
      expect(created[0]!.endsWith(` RETURNS void LANGUAGE sql BEGIN ATOMIC ${run}\n; END`), created[0]).toBe(true);
      const tag = /^ {2}SELECT kyoube_c\.\*, .* AS kyoube_([0-9a-f]{16})_p FROM \($/m.exec(run)?.[1];
      expect(tag, run).toBe(wrapperTag(statement));
      tags.push(tag!);
      expect(run).toBe(cappedSelect(statement, tag!));
      expect(run).toBe(wrapStatement(statement));
      // The wrapper is the same text for any statement with the same tag: only the statement varies.
      expect(cappedSelect("STATEMENT", tag!).split("STATEMENT")).toEqual(run.split(statement));
    }
    expect(new Set(tags).size).toBe(tags.length);
  });

  it("raises work_mem in the statement's transaction, after the preamble and before the tables are locked, the statement analysed, the transaction made read-only and the statement run", async () => {
    wire.reset();
    await records.sqlSelect(scope, "select title from deals order by title");
    const sent = wire.sent();
    const at = (match: (text: string) => boolean) => sent.findIndex((message) => match(message.text));
    const preamble = at((text) => text.startsWith("BEGIN READ WRITE;"));
    const workMem = at((text) => text === "SET LOCAL work_mem = '16384kB'");
    const lock = at((text) => text.includes("LOCK TABLE "));
    const prepare = at((text) => text.startsWith("PREPARE kyoube_probe AS "));
    const readOnly = at((text) => text.startsWith("SET LOCAL transaction_read_only = on;"));
    const run = sent.findLastIndex((message) => message.type === "P");
    const end = at((text) => text === "ROLLBACK");
    expect([preamble, workMem, lock, prepare, readOnly, run, end].every((index) => index >= 0), JSON.stringify(sent)).toBe(true);
    expect(preamble < workMem && workMem < lock && lock < prepare && prepare < readOnly && readOnly < run && run < end, JSON.stringify(sent)).toBe(true);
    // Nothing is sent between the switch to read-only (with the statement's own time limit) and the run.
    expect(run - readOnly).toBe(1);
    // Through SET, a command: set_config, the function, is one kyoube harden-apps-db takes from PUBLIC.
    expect(sent.some((message) => message.text.includes("set_config"))).toBe(false);
  });

  it("refuses a comment, a dollar quote or an unclosed quote before any session opens, so Postgres never sees the text", async () => {
    for (const sql of [
      "select title from deals -- a trailing comment",
      "select title from deals /* unterminated",
      "select title /* a */ from deals",
      "select 'unclosed from deals",
      'select "unclosed from deals',
      "select $$dollar$$ as s",
      "select $q$dollar$q$ as s",
    ]) {
      wire.reset();
      const refused = await records.sqlSelect(scope, sql).then(() => "resolved", (error: unknown) => error);
      expect(refused, sql).toMatchObject({ code: "invalid" });
      expect(wire.sessions(), sql).toBe(0);
    }
  });
});
