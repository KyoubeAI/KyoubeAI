import { describe, expect, it } from "vitest";
import { ALLOWED_SQL_FUNCTIONS, SQL_CALL_CONSTRUCTS } from "../../src/data/sql-functions.js";
import { prepareSelect, validatePrepared } from "../../src/data/sql-select.js";
import { FOLD_RULES } from "../../src/data/sql-shape.js";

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
    expect(answer(`select 1 as one from (select id, ref from orders) a1 ${Array.from({ length: 19 }, (_, i) => `join (select id, ref from orders) a${i + 2} on a${i + 2}.id = a1.id`).join(" ")}`)).toMatch(/^admitted/);
    expect(answer("select s.ref, s.n from (select o.ref, count(*) as n from orders o where o.paid group by o.ref) s where s.n > 2 order by s.n desc")).toMatch(/^admitted/);
  });
});
