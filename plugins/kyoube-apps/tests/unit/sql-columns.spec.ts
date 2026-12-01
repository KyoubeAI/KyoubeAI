import { describe, expect, it } from "vitest";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";

/**
 * sql_select's column rule (1.19.0, src/data/sql-columns.ts): Postgres reads `q.name` as the call
 * `name(q)` when `q` has no column `name`, and the parser gives it as a column reference, so a
 * qualified name is accepted only when it is a column the validator can show.
 * tests/integration/sql-differential.spec.ts asks Postgres about the same forms.
 */
const SYSTEM = ["id", "created_at", "updated_at", "created_by_kind", "created_by_id"];
const COLUMNS = new Map<string, string[]>([
  ["deals", [...SYSTEM, "title", "amount", "contact", "data"]],
  ["contacts", [...SYSTEM, "name", "email"]],
]);
const check = (sql: string): string => assertReadOnlySelect(sql, { allowedTables: [...COLUMNS.keys()], tableColumns: COLUMNS });

describe("sql_select's rule for qualified names (function-call notation)", () => {
  it("refuses the reviewer's statements, each of which Postgres runs as a call", () => {
    for (const sql of [
      "select g.pg_sleep from generate_series(1, 1) g",
      "select s.ts_stat from unnest(array['select 1']) s",
      "select s.current_setting from unnest(array['role']) s",
      "select g.pg_terminate_backend from generate_series(1, 1) g",
      "select g.pg_advisory_lock from generate_series(1, 1) g",
      "select x.regclass from unnest(array['pg_class']) x",
      "select x.regrole from unnest(array['kyoube']) x",
      "select x.regnamespace from unnest(array['kyoube_meta']) x",
      "select c.pg_relation_size from (select 1) c",
      "select g.pg_stat_get_live_tuples from generate_series(1, 1) g",
    ]) {
      expect(() => check(sql), sql).toThrow(/is not a column sql_select can confirm/);
    }
  });

  it("refuses a name that is not a column of a company table, wherever it is", () => {
    expect(() => check("select d.lower from deals d")).toThrow(/"d.lower" is not a column.*the table has no column "lower".*function call lower\(d\)/);
    expect(() => check("select deals.text from deals")).toThrow("function call text(deals)");
    expect(() => check("select d.title from deals d where d.nextval > 0")).toThrow("d.nextval");
    expect(() => check("select count(*) from deals d group by d.md5")).toThrow("d.md5");
    expect(() => check("select title from deals d order by d.to_jsonb")).toThrow("d.to_jsonb");
    expect(() => check("select title from deals d where exists (select 1 from contacts c where c.ts_stat = 'x')")).toThrow("c.ts_stat");
    expect(() => check("select row_number() over (partition by d.version) from deals d")).toThrow("d.version");
    expect(() => check("select distinct on (d.xmin) title from deals d")).toThrow("d.xmin");
  });

  it("refuses a qualifier that names nothing in FROM, and a three-part name", () => {
    expect(() => check("select x.title from deals")).toThrow(/nothing in FROM is called "x"/);
    expect(() => check("select d.title from deals")).toThrow(/nothing in FROM is called "d"/);
    expect(() => check("select c_00.deals.title from deals")).toThrow("remove the schema prefix");
  });

  it("refuses a column of a derived relation that the statement does not name", () => {
    // Postgres names these (`?column?`, `count`, `btrim`, …); the validator does not claim to know how.
    expect(() => check("select t.count from (select count(*) from deals) t")).toThrow(/"t.count".*explicit column names/);
    expect(() => check("select t.x from (select 1) t")).toThrow("t.x");
    // A function in FROM whose columns are not known: unnest returns its array's element type, which may be a row.
    expect(() => check("select u.u from unnest(array[1]) u")).toThrow("u.u");
    expect(() => check("select l.l from lower('x') l")).toThrow("l.l");
    // An alias column list renames the first columns: the old name is no longer a column.
    expect(() => check("select q.pg_sleep from (select 1 as pg_sleep) q(a)")).toThrow("q.pg_sleep");
    expect(() => check("select v.column1 from (values (1)) v(a)")).toThrow("v.column1");
    // A name used twice: every relation it names must have the column.
    expect(() => check("select (select q.title from (select 1 as a) q) from deals q")).toThrow("q.title");
  });

  it("accepts columns of company tables, by table name or alias, anywhere in the statement", () => {
    expect(check("select d.title, c.name from deals d join contacts c on c.id = d.contact where d.amount > 1 order by d.created_at")).toContain("join contacts c");
    expect(check("select deals.title from deals")).toBe("select deals.title from deals");
    expect(check("select d.title from deals d where exists (select 1 from contacts c where c.id = d.contact)")).toContain("exists");
    expect(check("select a.title from deals a join deals b using (id)")).toContain("using");
    expect(check("select row_number() over (partition by d.contact order by d.amount) from deals d")).toContain("partition by");
    expect(check("select distinct on (d.contact) d.title from deals d")).toContain("distinct on");
    // A table alias column list renames the first columns, in Postgres's physical order.
    expect(check("select x.a, x.title from deals as x(a)")).toContain("x(a)");
    expect(() => check("select x.id from deals as x(a)")).toThrow("x.id");
  });

  it("accepts whole-row references, which are never a call", () => {
    expect(check("select row_to_json(d), to_jsonb(d.*), count(d.*) from deals d group by d.id")).toContain("row_to_json(d)");
    expect(check("select d.* from deals d")).toBe("select d.* from deals d");
  });

  it("accepts the columns a statement names for subqueries, CTEs, VALUES and LATERAL", () => {
    expect(check("select q.n, q.title from (select count(*) as n, title from deals group by title) q")).toContain("q.n");
    expect(check("select q.title from (select d.title from deals d) q")).toContain("q.title");
    expect(check("select q.title, q.amount from (select * from deals) q")).toContain("q.amount");
    expect(check("select q.a, q.b from (select 1, 2) q(a, b)")).toContain("q(a, b)");
    expect(check("with c as (select title, amount as total from deals) select c.title, c.total from c")).toContain("c.total");
    expect(check("with recursive r(n) as (select 1 union all select r.n + 1 from r where r.n < 5) select r.n from r")).toContain("r.n");
    expect(check("select v.column1, v.column2 from (values (1, 'a')) v")).toContain("v.column2");
    expect(check("select v.n, v.s from (values (1, 'a')) v(n, s)")).toContain("v(n, s)");
    expect(check("select u.x from (select 1 as x union all select 2) u")).toContain("u.x");
    expect(check("select d.title, l.n from deals d, lateral (select d.amount * 2 as n) l")).toContain("l.n");
    // A column named like a function is a column: Postgres tries the column first.
    expect(check("select q.pg_sleep from (select 1 as pg_sleep) q")).toContain("q.pg_sleep");
  });

  it("accepts the documented columns of the set-returning functions in FROM, and alias column lists", () => {
    expect(check("select g.g from generate_series(1, 3) g")).toContain("g.g");
    // Without an alias the relation has no name the statement gave it (sql-from-names.spec.ts).
    expect(() => check("select generate_series.generate_series from generate_series(1, 3)")).toThrow("needs an alias");
    expect(check("select g.n from generate_series(1, 3) as g(n)")).toContain("g(n)");
    expect(check("select g.n, g.i from generate_series(1, 3) with ordinality as g(n, i)")).toContain("ordinality");
    expect(check("select g.g, g.ordinality from generate_series(1, 3) with ordinality g")).toContain("g.ordinality");
    expect(check("select e.key, e.value from deals d, jsonb_each(d.data) e")).toContain("e.value");
    expect(check("select e.k from jsonb_each('{}') as e(k)")).toContain("e.k");
    expect(check("select e.value from jsonb_array_elements('[1]') e")).toContain("e.value");
    expect(check("select k.k from jsonb_object_keys('{}') k")).toContain("k.k");
    expect(check("select u.x from unnest(array[1, 2]) as u(x)")).toContain("u(x)");
    expect(() => check("select e.e from jsonb_array_elements('[1]') e")).toThrow("e.e");
  });
});

describe("sql_select's rule for bare words Postgres reads as a function call", () => {
  it("refuses system_user, which is a call to the function system_user() and which the parser gives as a name", () => {
    expect(() => check("select system_user")).toThrow("system_user is not allowed in sql_select");
    expect(() => check("select title from deals where system_user is not null")).toThrow("system_user");
  });
  it("accepts the keywords Postgres evaluates itself: the date and time, and the session's own names", () => {
    for (const word of ["current_date", "current_time", "current_timestamp", "localtime", "localtimestamp", "current_user", "session_user", "user", "current_role", "current_schema", "current_catalog"]) {
      expect(check(`select ${word} as x`)).toBe(`select ${word} as x`);
    }
  });
  it("accepts bare column names, which Postgres never reads as a call", () => {
    expect(check("select title, amount from deals")).toBe("select title, amount from deals");
    expect(check("select g from generate_series(1, 3) g")).toContain("select g");
    expect(check("select pg_sleep from generate_series(1, 3) pg_sleep")).toContain("pg_sleep");
  });
});
