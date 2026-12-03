import { describe, expect, it } from "vitest";
import { ALLOWED_SQL_FUNCTIONS, SQL_CALL_CONSTRUCTS } from "../../src/data/sql-functions.js";
import { prepareSelect, validatePrepared } from "../../src/data/sql-select.js";
import { parse } from "pgsql-ast-parser";
import { equivalentItems, FOLD_RULES, MAX_EQUIVALENT_ITEMS, MAX_JOIN_EQUALITIES } from "../../src/data/sql-shape.js";

/**
 * Review of fix round 4 (s2rr4): the planner pulls a subquery in FROM (or a WITH query named once) up into the
 * level above and puts a copy of the subquery's output expression wherever that level names the column. A level
 * that names its inner column k times multiplies the plan by k. Layer one counts each level once, so these are
 * admitted at about 100 kB of expanded size; Postgres 16.15 / 17.11 then planned them for 15 to 36 s at 8.5 to
 * 17.3 GB (20 and 21 deep), past the 5 s statement_timeout, the call's 9 s and pg_terminate_backend.
 * Fails now (all admitted); expected after a fix: refused `invalid`, while the ordinary nesting below passes.
 */
const opts = { allowedTables: ["orders"], tableColumns: new Map([["orders", ["id", "created_at", "updated_at", "created_by", "updated_by", "customer", "ref", "qty", "total", "paid"]]]) };
const sub = (depth: number, k = 2): string => {
  let s = "select a.qty as x0 from orders a";
  for (let i = 1; i <= depth; i += 1) s = `select ${Array.from({ length: k }, () => `t${i}.x${i - 1}`).join(" + ")} as x${i} from (${s}) t${i}`;
  return s;
};
const cte = (depth: number): string => {
  const parts = ["q0 as (select a.qty as x from orders a)"];
  for (let i = 1; i <= depth; i += 1) parts.push(`q${i} as (select q${i - 1}.x + q${i - 1}.x as x from q${i - 1})`);
  return `with ${parts.join(", ")} select q${depth}.x from q${depth}`;
};
// (One level named many times is polynomial and the 2,500-word bound keeps it small: 600 x 600 is refused for its length.)
const answer = (sql: string): string => {
  try { return `admitted ${validatePrepared(prepareSelect(sql), opts).expandedBytes}`; } catch (e) { return String((e as Error).message); }
};

describe("the planner's copies of a pulled-up subquery's columns", () => {
  for (const [name, sql] of [["subqueries 20 deep, each column named twice", sub(20)], ["subqueries 21 deep", sub(21)], ["WITH queries 20 deep, each named once", cte(20)], ["subqueries 12 deep, each column named three times (593 B: 9.3 s and 4.0 GB on 17.11)", sub(12, 3)]] as const) {
    it(`refuses ${name}`, () => {
      expect(answer(sql)).toMatch(/^invalid: /);
    });
  }
  it("admits ordinary nesting (3 deep, each column named twice)", () => {
    expect(answer(sub(3))).toMatch(/^admitted /);
  });
});

describe("the constants the planner folds", () => {
  // Review of fix round 4: Postgres folds an immutable call of constants while it plans and keeps each result until
  // planning ends. 200 of these (7.1 kB, 282 kB of expanded size) peaked a backend at 1.98 GB on 17.11.
  it("refuses length(''::char(10485760)) two hundred times (fold200)", () => {
    const sql = `select ${Array.from({ length: 200 }, (_, i) => `length(''::char(10485760)) as c${i}`).join(", ")}`;
    expect(answer(sql)).toMatch(/^invalid: /);
  });
});

describe("every function on the lists has a rule for what the planner folds of it (enumeration)", () => {
  it("FOLD_RULES names every function of ALLOWED_SQL_FUNCTIONS and every construct parsed as a call, and nothing else", () => {
    expect([...ALLOWED_SQL_FUNCTIONS, ...SQL_CALL_CONSTRUCTS].filter((name) => !FOLD_RULES[name]).sort()).toEqual([]);
    expect(Object.keys(FOLD_RULES).filter((name) => !ALLOWED_SQL_FUNCTIONS.has(name) && !SQL_CALL_CONSTRUCTS.has(name)).sort()).toEqual([]);
  });

  it("each function whose value grows with a constant argument is bounded by the number written, or refused when the constant is not written", () => {
    // The growing ones (FOLD_RULES kinds other than not folded, small and inputs), each with a large constant: refused for its constants.
    const growing = Object.entries(FOLD_RULES).filter(([, rule]) => !["not folded", "small", "inputs"].includes(rule.kind)).map(([name]) => name).sort();
    expect(growing).toEqual(["array_to_string", "concat_ws", "exp", "format", "lpad", "power", "regexp_match", "regexp_replace", "repeat", "replace", "rpad", "to_char"]);
    for (const sql of ["select repeat('ab', 1000000) as v", "select lpad('x', 1000000) as v", "select rpad('x', 1000000, 'y') as v", "select format('%2000000s', 'x') as v", "select length(''::char(2000000)) as v"]) {
      expect(answer(sql), sql).toMatch(/^invalid: the statement is too large for sql_select: the database would make about [\d.]+ MB of constants while it plans it/);
    }
    // A count or a length that is a parameter or an expression of constants: refused, as the planner works it out whatever it is.
    for (const sql of ["select repeat('ab', $1) as v", "select lpad('x', 10 * 10) as v", "select format('%*s', $1, 'x') as v"]) expect(answer(sql), sql).toMatch(/must be written in the statement as a number/);
    // And the same over a table's columns is the run's, not the planner's: admitted.
    for (const sql of ["select repeat('-', a.qty) as bar from orders a", "select lpad(a.ref, 10, '0') as r from orders a"]) expect(answer(sql), sql).toMatch(/^admitted/);
  });

  it("a chain of constant additions costs its length, not its square (1,240 of them and of casts: tests/integration/sql-parse-limits.spec.ts)", () => {
    expect(answer(`select ${Array.from({ length: 600 }, () => "1").join(" + ")} as c`)).toMatch(/^admitted/);
  });
});

describe("conditions the planner pushes down into subqueries and the branches of a UNION ALL", () => {
  const branches = (n: number): string => Array.from({ length: n }, (_, i) => `select a.qty + ${i} as x from orders a`).join(" union all ");
  const long = (x: string): string => `(${x}${" + 1".repeat(400)})`;
  it("count a copy for every branch and every subquery the condition can go into", () => {
    expect(answer(`select s.x from (${branches(1)}) s where ${long("s.x")} > 0`)).toMatch(/^admitted/);
    expect(answer(`select s.x from (${branches(10)}) s where ${long("s.x")} > 0`)).toMatch(/^invalid: the statement is too large for sql_select: the database would build about [\d.]+ MB to analyse and plan it.*a copy of a level's conditions into each subquery in its FROM/);
    const nested = (n: number): string => `select q.qty from ${"(select distinct * from ".repeat(n)}orders${Array.from({ length: n }, (_, i) => `) q${i === n - 1 ? "" : i}`).join("")} where ${long("q.qty")} > 0`;
    expect(answer(nested(1))).toMatch(/^admitted/);
    expect(answer(nested(10))).toMatch(/^invalid: .*a copy of a level's conditions/);
  });

  it("but not a join condition's copies into items it does not name, nor an ordinary statement's", () => {
    expect(answer(`select 1 as one from (select id, ref from orders) a1 ${Array.from({ length: 19 }, (_, i) => `join (select id, ref from orders) a${i + 2} on a${i + 2}.id = a${i + 1}.ref`).join(" ")}`)).toMatch(/^admitted/);
    expect(answer("select s.ref, s.n from (select o.ref, count(*) as n from orders o where o.paid group by o.ref) s where s.n > 2 order by s.n desc")).toMatch(/^admitted/);
  });
});

describe("chains of equalities, which make every set of the items they span a join the planner plans (MAX_EQUIVALENT_ITEMS)", () => {
  const rep = (n: number, f: (i: number) => string, s: string): string => Array.from({ length: n }, (_, i) => f(i)).join(s);
  const chain = /^invalid: the statement is too large for sql_select: it makes one chain of equalities over (\d+) tables, subqueries and WITH queries/;
  it("admits a chain over 8 items and refuses one over 9, however it is written", () => {
    expect(MAX_EQUIVALENT_ITEMS).toBe(8);
    expect(equivalentItems(parse(`select 1 as one from orders a1 ${rep(7, (i) => `join orders a${i + 2} on a${i + 2}.id = a1.id`, " ")}`)[0]!)).toBe(8);
    expect(answer(`select 1 as one from orders a1 ${rep(7, (i) => `join orders a${i + 2} on a${i + 2}.id = a1.id`, " ")}`)).toMatch(/^admitted/);
    for (const sql of [
      `select 1 as one from orders a1 ${rep(8, (i) => `join orders a${i + 2} on a${i + 2}.id = a1.id`, " ")}`,
      `select 1 as one from ${rep(9, (i) => `orders a${i}`, ", ")} where ${rep(8, (i) => `a${i + 1}.id = a${i}.id`, " and ")}`,
      `select 1 as one from orders a1 ${rep(8, (i) => `join orders a${i + 2} using (id)`, " ")}`,
      // Every EXISTS names the same alias: each is an item of its own.
      `select 1 as one from orders a where ${rep(8, () => "exists (select * from orders z where z.id = a.id)", " and ")}`,
      `select 1 as one from orders a where ${rep(8, (i) => `a.id in (select z${i}.id from orders z${i})`, " and ")}`,
      `select 1 as one from ${rep(9, (i) => `orders a${i}`, ", ")} where ${rep(8, (i) => `(a${i + 1}.id, a${i + 1}.ref) = (a${i}.id, a${i}.customer)`, " and ")}`,
    ]) expect(answer(sql), sql.slice(0, 80)).toMatch(chain);
  });
  it("but not joins that each compare two items, nor a chain broken by other columns", () => {
    expect(answer(`select 1 as one from ${rep(30, (i) => `orders a${i}`, ", ")} where ${rep(29, (i) => `a${i + 1}.id = a${i}.ref`, " and ")}`)).toMatch(/^admitted/);
    expect(answer(`select 1 as one from ${rep(48, (i) => `orders a${i}`, ", ")} where ${rep(47, (j) => { const i = j + 1; return i % 8 === 0 ? `a${i}.ref = a${i - 1}.customer` : `a${i}.id = a${i - (i % 8)}.id`; }, " and ")}`)).toMatch(/^admitted/);
    expect(answer("select o.ref, c.ref from orders o join orders c on c.id = o.customer where o.id = (select max(z.id) from orders z where z.customer = o.customer)")).toMatch(/^admitted/);
  });
});

describe("columns compared for equality between items, each a join condition the planner weighs for every join it tries (MAX_JOIN_EQUALITIES)", () => {
  const wide = (n: number): string[] => ["id", ...Array.from({ length: n - 1 }, (_, i) => `c${i}`)];
  const tables = new Map([["orders", opts.tableColumns.get("orders")!], ["w300", wide(300)], ["w301", wide(301)], ["w1000", wide(1000)]]);
  const answerOver = (sql: string): string => {
    try { return `admitted ${validatePrepared(prepareSelect(sql), { allowedTables: [...tables.keys()], tableColumns: tables }).expandedBytes}`; } catch (e) { return String((e as Error).message); }
  };
  const refused = /^invalid: the statement is too large for sql_select: it compares about ([\d,]+) columns for equality between its tables/;
  it("admits ROW(a.*) = ROW(b.*) over 300 columns, and refuses it over 301 or through a subquery of a wider table", () => {
    expect(MAX_JOIN_EQUALITIES).toBe(300);
    expect(answerOver("select 1 as one from w300 a, w300 b where row(a.*) = row(b.*)")).toMatch(/^admitted/);
    expect(answerOver("select 1 as one from w301 a, w301 b where row(a.*) = row(b.*)")).toMatch(refused);
    expect(answerOver("select 1 as one from w1000 a join w1000 b on row(a.*) = row(b.*)")).toMatch(refused);
    expect(answerOver("select 1 as one from (select * from w1000) a, w300 b where row(a.*) = row(b.*)")).toMatch(refused);
    // Counted over the whole statement: 300 and one more.
    expect(answerOver("select 1 as one from w300 a, w300 b, w300 c where row(a.*) = row(b.*) and a.id = c.c0")).toMatch(refused);
    expect(answerOver("select 1 as one from w300 a, w300 b, w300 c where row(a.*) = row(b.*) and row(b.*) = row(c.*)")).toMatch(refused);
  });
  it("but not a whole-row comparison, which is one condition, nor columns compared within one item or with constants", () => {
    expect(answerOver("select 1 as one from w1000 a, w1000 b where a = b")).toMatch(/^admitted/);
    expect(answerOver("select 1 as one from w1000 a where row(a.*) = row(a.*)")).toMatch(/^admitted/);
  });
});
