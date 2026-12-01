import { parse } from "pgsql-ast-parser";
import { describe, expect, it } from "vitest";
import { describeFromItems, FROM_FUNCTION_COLUMNS } from "../../src/data/sql-columns.js";
import { ALLOWED_SQL_FUNCTIONS, SQL_CALL_CONSTRUCTS } from "../../src/data/sql-functions.js";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";

/**
 * The name of a FROM item (fix round 4 of 1.19.0, src/data/sql-columns.ts assertFromItemsAreNamed).
 * The fourth review found `from trim(' x ')` bound under the name written, `trim`, by the validator
 * and named `btrim` by Postgres, whose grammar turns TRIM(…) into a call of btrim: with a subquery
 * aliased `btrim` elsewhere in the statement, `btrim.quote_nullable` was a column of that subquery
 * here and the call quote_nullable(btrim(' x ')) in Postgres. So the validator no longer has a view
 * on what Postgres calls a FROM item: everything in FROM but a table or a WITH query must be given an
 * alias, which is then its name to both. tests/integration/sql-from-names.spec.ts runs the review's
 * statements through the tool, and sql-differential.spec.ts asks Postgres what it calls every FROM
 * item of every statement the validator accepts.
 */
const SYSTEM = ["id", "created_at", "updated_at", "created_by_kind", "created_by_id"];
const COLUMNS = new Map<string, string[]>([["t", [...SYSTEM, "v", "data"]]]);
const check = (sql: string): string => assertReadOnlySelect(sql, { allowedTables: [...COLUMNS.keys()], tableColumns: COLUMNS });
const RULE = /needs an alias in sql_select/;

/** Arguments each function takes in FROM, for the ones whose default (one text argument) Postgres would not take; the validator does not look at them. */
const ARGS: Record<string, string> = { generate_series: "1, 3", jsonb_each: "'{}'", jsonb_object_keys: "'{}'", position: "'a' in 'abc'" };

describe("sql_select's rule that a FROM item is called what the statement calls it", () => {
  it("refuses the fourth review's statements", () => {
    for (const sql of [
      // The smallest: quote_nullable(btrim(' x ')).
      "select btrim.quote_nullable as r from trim(' x ') where exists (select 1 from (select 1 as quote_nullable) btrim)",
      // As shipped: every company's schema name, one OID at a time.
      "select string_agg(x.r, ',') as all_company_schemas from (select btrim.regnamespace::text as r from generate_series(11, 400000) g(n), lateral trim(g.n::text) where exists (select 1 from (select 1 as regnamespace) btrim)) x where x.r like 'c\\_%'",
      // The same with every role name, a server setting, and a function chained on another.
      "select btrim.regrole::text as r from generate_series(10, 20000) g(n), lateral trim(g.n::text) where exists (select 1 from (select 1 as regrole) btrim)",
      "select btrim.current_setting as r from trim(' server_version ') where exists (select 1 from (select 1 as current_setting) btrim)",
      "select btrim.pg_database_size as r from trim(' postgres ') where exists (select 1 from (select 1 as pg_database_size) btrim)",
      "select btrim.md5 as r from trim(' x ', ' ') where exists (select 1 from (select 1 as md5) btrim)",
    ]) {
      expect(() => check(sql), sql).toThrow(RULE);
    }
  });

  it("refuses every function in FROM without an alias, whatever it is called and however it is spelled", () => {
    const names = [...new Set([...ALLOWED_SQL_FUNCTIONS, ...SQL_CALL_CONSTRUCTS])];
    expect(names.length).toBeGreaterThan(100);
    for (const name of names) {
      const call = `${name}(${ARGS[name] ?? "'x'"})`;
      for (const from of [
        call, `"${name}"(${ARGS[name] ?? "'x'"})`, call.toUpperCase().replace("'X'", "'x'"), `${call} with ordinality`, `t, ${call}`, `t, lateral ${call}`, `t join ${call} on true`,
        `t left join lateral ${call} on true`, `${call}, t`,
      ]) {
        const sql = `select 1 as r from ${from}`;
        // A few spellings the parser cannot read at all (a quoted key word as a function name): refused for that.
        expect(() => check(sql), sql).toThrow(/needs an alias in sql_select|could not be parsed|is not allowed in sql_select/);
      }
      expect(() => check(`select 1 as r from ${call}`), call).toThrow(RULE);
    }
  });

  it("refuses the set-returning functions whose columns it knows, without an alias, too", () => {
    for (const name of FROM_FUNCTION_COLUMNS.keys()) {
      expect(() => check(`select * from ${name}(${ARGS[name] ?? "'[1]'"})`), name).toThrow(RULE);
      expect(() => check(`select ${name}.${name} from ${name}(${ARGS[name] ?? "'[1]'"})`), name).toThrow(RULE);
    }
  });

  it("says how to mend the statement", () => {
    expect(() => check("select * from generate_series(1, 3)")).toThrow(/generate_series\(…\) in FROM needs an alias in sql_select.*from generate_series\(…\) as g/);
    expect(() => check("select * from t, lateral trim(t.v)")).toThrow(/trim\(…\) in FROM needs an alias/);
  });

  it("accepts the same functions with an alias, which is then the name of the relation", () => {
    expect(check("select * from generate_series(1, 3) as g")).toBe("select * from generate_series(1, 3) as g");
    expect(check("select g.g from generate_series(1, 3) g")).toContain("g.g");
    expect(check("select g.n from generate_series(1, 3) as g(n)")).toContain("g(n)");
    expect(check("select g.g, g.ordinality from generate_series(1, 3) with ordinality as g")).toContain("with ordinality");
    expect(check("select e.key, e.value from t, lateral jsonb_each(t.data) as e")).toContain("e.value");
    expect(check("select b.x from trim(' x ') as b(x)")).toContain("b(x)");
    expect(check("select b from trim(' x ') as b")).toContain("as b");
    // A name the statement gives is the only name: the function's own is not one.
    expect(() => check("select generate_series.generate_series from generate_series(1, 3) as g")).toThrow(/nothing in FROM is called "generate_series"/);
    expect(() => check("select btrim.x from trim(' x ') as b(x)")).toThrow(/nothing in FROM is called "btrim"/);
    expect(() => check("select trim.x from trim(' x ') as b(x)")).toThrow(/nothing in FROM is called "trim"/);
  });

  it("holds no name and no column for a function the statement did not name, and the alias alone for one it did", () => {
    const items = (sql: string) => describeFromItems(parse(sql)[0]!, COLUMNS);
    expect(items("select 1 from generate_series(1, 3)")).toEqual([{ name: undefined, certain: [], ordered: null }]);
    expect(items("select 1 from jsonb_each('{}')")).toEqual([{ name: undefined, certain: [], ordered: null }]);
    expect(items("select 1 from trim(' x ')")).toEqual([{ name: undefined, certain: [], ordered: null }]);
    expect(items("select 1 from generate_series(1, 3) as g")).toEqual([{ name: "g", certain: ["g"], ordered: ["g"] }]);
    expect(items("select 1 from jsonb_each('{}') with ordinality as e(k)")).toEqual([{ name: "e", certain: ["k", "value", "ordinality"], ordered: ["k", "value", "ordinality"] }]);
    expect(items("select 1 from trim(' x ') as b")).toEqual([{ name: "b", certain: [], ordered: null }]);
    // Every FROM item at every depth: the outer three, then the subquery's own table.
    expect(items("select 1 from t, (select v, 1 from t) q, (values (1)) as w(n)").map((item) => item.name)).toEqual(["t", "q", "w", "t"]);
  });

  it("accepts a table and a WITH query without an alias: Postgres calls each what the statement wrote", () => {
    expect(check("select t.v from t")).toBe("select t.v from t");
    expect(check("with big as (select v from t) select big.v from big")).toContain("big.v");
    expect(check("select a.v from (t a join t b on a.v = b.v)")).toContain("a.v");
  });

  it("has no way to write a subquery or a VALUES list in FROM without an alias", () => {
    for (const sql of ["select * from (select 1 as x)", "select * from (values (1))", "select * from t, lateral (select t.v as w)"]) {
      expect(() => check(sql), sql).toThrow(/needs an alias in sql_select|could not be parsed/);
    }
    expect(check("select q.x from (select 1 as x) q")).toContain("q.x");
    expect(check("select q.column1 from (values (1)) q")).toContain("q.column1");
  });

  it("has no way to give a JOIN a name of its own, or to write a FROM item in a form Postgres names itself", () => {
    for (const sql of [
      "select j.v from (t a join t b on a.v = b.v) as j",
      "select x.v from t a join t b using (v) as x",
      "select * from t a natural join t b",
      "select * from rows from (generate_series(1, 2), generate_series(1, 3)) as r(a, b)",
      "select * from trim(both ' ' from ' x ') as g",
      "select * from substring('abc' from 2) as g",
      "select * from overlay('abc' placing 'x' from 1) as g",
      "select * from extract(year from now()) as g",
      "select * from cast(1 as int) as g",
      "select * from jsonb_to_record('{}') as x(a int, b text)",
      "select * from t tablesample system (10)",
      "select * from only t",
      "select * from current_date",
    ]) {
      expect(() => check(sql), sql).toThrow(/could not be parsed|is not allowed in sql_select|Postgres reads/);
    }
  });
});
