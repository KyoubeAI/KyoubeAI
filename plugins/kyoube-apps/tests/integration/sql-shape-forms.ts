/**
 * The forms of statement the shape bound's sweeps grow (tests/integration/sql-shape-stored.spec.ts),
 * each a function of a table and a size: every way a statement makes Postgres write columns out,
 * and (fix round 4) the forms whose operand Postgres copies, nested in it.
 */
export const rep = (n: number, make: (i: number) => string, sep: string): string => Array.from({ length: n }, (_, i) => make(i)).join(sep);

/** Each way a statement makes Postgres write columns out, as a function of a table and a size. */
export const FORMS: Record<string, (table: string, n: number) => string> = {
  "recursive WITH query, referenced n times in a join": (t, n) => `with recursive r(x) as (select * from ${t} union all select * from r where false) select 1 as one from ${rep(n, (i) => `${i ? "join " : ""}r r${i}${i ? " on true" : ""}`, " ")}`,
  "recursive WITH query, n references, select *": (t, n) => `with recursive r(x) as (select * from ${t} union all select * from r where false) select * from ${rep(n, (i) => `r r${i}`, ", ")}`,
  "plain WITH query, referenced n times in a join": (t, n) => `with w as (select * from ${t}) select 1 as one from ${rep(n, (i) => `${i ? "join " : ""}w w${i}${i ? " on true" : ""}`, " ")}`,
  "WITH query of a join, referenced n times in a join": (t, n) => `with w as (select x.*, y.* from ${t} x join ${t} y on true) select 1 as one from ${rep(n, (i) => `${i ? "join " : ""}w w${i}${i ? " on true" : ""}`, " ")}`,
  "n WITH queries, each select * of the one before": (t, n) => `with w0 as (select * from ${t})${rep(n, (i) => `, w${i + 1} as (select * from w${i})`, "")} select * from w${n}`,
  "LATERAL (select a.*), n times": (t, n) => `select 1 as one from ${t} a ${rep(n, (i) => `join lateral (select a.*) b${i} on true`, " ")}`,
  "LATERAL (select a.*, b.* of the one before), n times": (t, n) => `select 1 as one from ${t} a join lateral (select a.*) b0 on true ${rep(n, (i) => `join lateral (select b${i}.*) b${i + 1} on true`, " ")}`,
  "LATERAL (select a.* from another table), n times": (t, n) => `select 1 as one from ${t} a ${rep(n, (i) => `join lateral (select a.* from narrow z) b${i} on true`, " ")}`,
  "EXISTS (select a.*), n times": (t, n) => `select 1 as one from ${t} a where ${rep(n, () => "exists (select a.*)", " and ")}`,
  "EXISTS (select * from the table), n times": (t, n) => `select 1 as one from narrow a where ${rep(n, () => `exists (select * from ${t} z where z.id = a.id)`, " and ")}`,
  "IN (select a.id from a subquery of *), n times": (t, n) => `select 1 as one from narrow a where ${rep(n, () => `a.id in (select q.id from (select * from ${t}) q)`, " and ")}`,
  "ROW(a.*) in the select list, n times": (t, n) => `select ${rep(n, (i) => `row(a.*) as c${i}`, ", ")} from ${t} a`,
  "ROW(a.*) = ROW(a.*) in WHERE, n times": (t, n) => `select 1 as one from ${t} a where ${rep(n, () => "row(a.*) = row(a.*)", " and ")}`,
  "ROW(a.*) IS NOT NULL in a join condition, n joins": (t, n) => `select 1 as one from ${t} a ${rep(n, (i) => `join narrow b${i} on row(a.*) is not null`, " ")}`,
  "a.* as a function's arguments, n times": (t, n) => `select ${rep(n, (i) => `num_nulls(a.*) as c${i}`, ", ")} from ${t} a`,
  "a.*, n times in the select list": (t, n) => `select ${rep(n, () => "a.*", ", ")} from ${t} a`,
  "scalar subquery of ROW(z.*), n times": (t, n) => `select ${rep(n, (i) => `(select row(z.*) from ${t} z limit 1) as c${i}`, ", ")}`,
  "UNION ALL of select *, n branches": (t, n) => rep(n + 1, () => `select * from ${t}`, " union all "),
  "UNION of select *, n branches": (t, n) => rep(n + 1, () => `select * from ${t}`, " union "),
  "select distinct * nested n deep": (t, n) => `${"select distinct * from (".repeat(n)}select distinct * from ${t}${rep(n, (i) => `) q${i}`, "")}`,
  "select * nested n deep": (t, n) => `${"select * from (".repeat(n)}select * from ${t}${rep(n, (i) => `) q${i}`, "")}`,
  "JOIN chain of n": (t, n) => `select 1 as one from ${rep(n + 1, (i) => `${i ? "join " : ""}${t} a${i}${i ? " on true" : ""}`, " ")}`,
  "FULL JOIN USING chain of n": (t, n) => `select 1 as one from ${rep(n + 1, (i) => `${i ? "full join " : ""}${t} a${i}${i ? " using (id)" : ""}`, " ")}`,
  "JOIN chain of n subqueries of *": (t, n) => `select 1 as one from ${rep(n + 1, (i) => `${i ? "join " : ""}(select * from ${t}) a${i}${i ? " on true" : ""}`, " ")}`,
  "JOIN chain of n, select *": (t, n) => `select * from ${rep(n + 1, (i) => `${i ? "join " : ""}${t} a${i}${i ? " on true" : ""}`, " ")}`,
  "comma list of n, WHERE ROW(a0.*) = ROW(a1.*)": (t, n) => `select 1 as one from ${rep(n + 1, (i) => `${t} a${i}`, ", ")} where row(a0.*) = row(a1.*)`,
  "GROUP BY and ORDER BY ROW(a.*), n times": (t, n) => `select count(*) as n from ${t} a group by ${rep(n, () => "row(a.*)", ", ")} order by ${rep(n, () => "row(a.*)", ", ")}`,
  "window PARTITION BY ROW(a.*), n windows": (t, n) => `select ${rep(n, (i) => `count(*) over (partition by row(a.*)) as w${i}`, ", ")} from ${t} a`,
  "CASE of ROW(a.*) comparisons, n arms": (t, n) => `select case ${rep(n, () => "when row(a.*) is null then 1", " ")} end as c from ${t} a`,
  "subquery in FROM of EXISTS (select o.*) of the outer level, n times": (t, n) => `select 1 as one from ${t} o where exists (select 1 from narrow z where ${rep(n, () => "exists (select o.*)", " and ")})`,
  // Fix round 4: the forms whose operand Postgres copies before it analyses it, nested in that operand, and long lists of them.
  "BETWEEN nested n deep around a column": (_t, n) => `select 1 as one from orders a where ${nest("a.paid", n, (x) => `(${x} between false and true)`)}`,
  "NOT BETWEEN nested n deep around ROW(a.*) BETWEEN": (t, n) => `select 1 as one from ${t} a where ${nest("(row(a.*) between row(a.*) and row(a.*))", n, (x) => `(${x} not between false and true)`)}`,
  "BETWEEN nested n deep around a long constant": (_t, n) => `select 1 as one from orders a where ${nest(`(a.ref = '${"Qz7".repeat(600)}')`, n, (x) => `(${x} between false and true)`)}`,
  "IN (a.paid, a.paid) nested n deep": (_t, n) => `select 1 as one from orders a where ${nest("a.paid", n, (x) => `(${x} in (a.paid, a.paid))`)}`,
  "IN of 16n columns": (_t, n) => `select 1 as one from orders a where a.qty in (${rep(16 * n, () => "a.qty", ", ")})`,
  "IN of 4n columns around a long constant": (_t, n) => `select 1 as one from orders a where length('${"Qz7".repeat(600)}') in (${rep(4 * n, () => "a.qty", ", ")})`,
  "ROW(a.*) IN n rows of ROW(a.*)": (t, n) => `select 1 as one from ${t} a where row(a.*) in (${rep(n, () => "row(a.*)", ", ")})`,
  "row IN of 4 rows, nested in CASE n deep": (_t, n) => `select 1 as one from orders a where ${nest("a.qty", n, (x) => `(case when (${x}, a.ref) in (${rep(4, (i) => `(${i}, 'r')`, ", ")}) then 1 else 0 end)`)} > 0`,
  "BETWEEN of a subquery of *, nested in CASE n deep": (t, n) => `select 1 as one from orders a where ${nest(`(select count(*) from ${t} z where row(z.*) is not null)`, n, (x) => `(case when ${x} between 1 and 2 then 1 else 0 end)`)} > 0`,
  "CASE x WHEN nested n deep": (_t, n) => `select ${nest("a.qty", n, (x) => `case ${x} when 1 then a.qty else 2 end`)} as c from orders a`,
};
/** `inner` wrapped `depth` times by `wrap`. */
export function nest(inner: string, depth: number, wrap: (x: string) => string): string {
  let x = inner;
  for (let i = 0; i < depth; i += 1) x = wrap(x);
  return x;
}
export const TABLE_NAMES = ["narrow", "orders", "wide", "huge"];
export const SIZES = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64];
