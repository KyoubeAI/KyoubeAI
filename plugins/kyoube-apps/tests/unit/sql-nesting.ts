import { MAX_NESTING, MAX_TOKENS, statementStructure } from "../../src/data/sql-structure.js";

/**
 * Statements that nest every construct that can nest, alone and two by two, from one level to past
 * the structure bounds (sql-structure.ts: 64 brackets, 2,500 words and symbols), for the sweep of
 * what layer one costs the event loop (sql-parse-cost.spec.ts). A review found the shape count
 * doubling its work with every nested recursive WITH query (fix round 3); each construct here is a
 * place a walk of the tree can go down, and every walk must stay linear whatever is nested in what.
 *
 * Each wrapper takes a statement that returns one column `x` and returns one that does too.
 */
export const NESTING_WRAPPERS: Record<string, (inner: string, level: number) => string> = {
  "recursive WITH, inner in a FROM subquery of its first branch": (s, i) => `with recursive r${i}(x) as (select x from (${s}) q${i} union all select x from r${i} where false) select x from r${i}`,
  "recursive WITH, inner as its first branch": (s, i) => `with recursive r${i}(x) as (${s} union all select x from r${i} where false) select x from r${i}`,
  "recursive WITH, inner as a scalar subquery of its first branch": (s, i) => `with recursive r${i}(x) as (select (${s} limit 1) as x union all select x from r${i} where false) select x from r${i}`,
  "recursive WITH, inner in EXISTS in its first branch": (s, i) => `with recursive r${i}(x) as (select 1 as x where exists (${s}) union all select x from r${i} where false) select x from r${i}`,
  "recursive WITH, inner in its second branch": (s, i) => `with recursive r${i}(x) as (select 1 as x union all select x from r${i} where x in (${s})) select x from r${i}`,
  "plain WITH": (s, i) => `with w${i} as (${s}) select x from w${i}`,
  "plain WITH, inner referenced twice": (s, i) => `with w${i} as (${s}) select a${i}.x from w${i} a${i} join w${i} b${i} on true`,
  "FROM subquery": (s, i) => `select x from (${s}) q${i}`,
  "LATERAL subquery": (s, i) => `select q${i}.x from orders o${i} join lateral (${s}) q${i} on true`,
  "scalar subquery": (s) => `select (${s}) as x`,
  "EXISTS": (s) => `select 1 as x where exists (${s})`,
  "IN subquery": (s) => `select 1 as x where 1 in (${s})`,
  "UNION ALL in a FROM subquery": (s, i) => `select x from (${s} union all select 2 as x) u${i}`,
  "UNION in a FROM subquery": (s, i) => `select x from (${s} union select 2 as x) u${i}`,
  "CASE around a scalar subquery": (s) => `select case when true then (${s}) else 0 end as x`,
  "function call around a scalar subquery": (s) => `select coalesce((${s}), 1) as x`,
};

/** Expressions that nest without a subquery: each takes an expression and returns one. */
export const EXPRESSION_WRAPPERS: Record<string, (inner: string) => string> = {
  "CASE": (e) => `case when true then ${e} else 0 end`,
  "function call": (e) => `coalesce(${e}, 1)`,
  "brackets": (e) => `(${e})`,
  "ROW": (e) => `row(${e}, 1)`,
};

export interface NestedStatement { shape: string; depth: number; sql: string }

/** Whether the structure bounds would refuse `sql` before any parse. */
const pastTheBounds = (sql: string): boolean => {
  const found = statementStructure(sql);
  return found.nesting > MAX_NESTING || found.tokens > MAX_TOKENS || sql.length > 20_000;
};

/** Nests `wrap` from one level until two levels past the structure bounds (those two are refused before the parse). */
function nest(shape: string, wrap: (inner: string, level: number) => string, base: string, depths?: readonly number[]): NestedStatement[] {
  const out: NestedStatement[] = [];
  let sql = base;
  let past = 0;
  for (let depth = 1; depth <= 200 && past < 2; depth += 1) {
    sql = wrap(sql, depth);
    if (pastTheBounds(sql)) past += 1;
    if (!depths || depths.includes(depth) || past > 0) out.push({ shape, depth, sql });
  }
  return out;
}

/**
 * Every wrapper alone at every depth; every expression wrapper alone at every depth; and every pair
 * of wrappers alternating, at `pairDepths` (every depth when not given).
 */
export function nestingSweep(pairDepths?: readonly number[]): NestedStatement[] {
  const out: NestedStatement[] = [];
  for (const [name, wrap] of Object.entries(NESTING_WRAPPERS)) out.push(...nest(name, wrap, "select 1 as x"));
  for (const [name, wrap] of Object.entries(EXPRESSION_WRAPPERS)) out.push(...nest(`${name} (expression)`, (e) => wrap(e), "1").map((each) => ({ ...each, sql: `select ${each.sql} as x` })));
  const names = Object.keys(NESTING_WRAPPERS);
  for (const a of names) {
    for (const b of names) {
      if (a === b) continue;
      const wrapA = NESTING_WRAPPERS[a]!;
      const wrapB = NESTING_WRAPPERS[b]!;
      out.push(...nest(`${a} / ${b}`, (s, i) => (i % 2 === 1 ? wrapA(s, i) : wrapB(s, i)), "select 1 as x", pairDepths));
    }
  }
  return out;
}
