import { describe, expect, it } from "vitest";
import { prepareSelect, validatePrepared } from "../../src/data/sql-select.js";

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
