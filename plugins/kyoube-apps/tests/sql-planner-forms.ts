/**
 * Every place the planner copies or grows a part of a statement that layer one admits, as families of statements
 * over the expansion table `t` (tests/sql-expansion-forms.ts), each grown by a size n (1.19.0, fix round 5). The
 * review of fix round 4 found the planner's pull-up of subqueries multiplying a statement past anything the count
 * saw; tests/integration/sql-planner-measured.spec.ts plans each family at growing sizes, on the server the suite
 * runs on, and holds every statement layer one admits to the planning bounds, and every family to a refusal
 * somewhere. What was found at each place, by measurement on Postgres 16.15 and 17.11, is the place's `found`.
 */
const rep = (n: number, f: (i: number) => string, sep: string): string => Array.from({ length: n }, (_, i) => f(i)).join(sep);
/** A chain of m additions on x: m + 1 nodes of tree in every copy. */
const chain = (x: string, m: number): string => `(${x}${" + 1".repeat(m)})`;
const branches = (n: number): string => rep(n, (i) => `select a.n + ${i} as x from t a`, " union all ");

export interface PlannerFamily {
  /** The place in the planner (the factor table's row). */
  place: string;
  /** The sizes it is grown through, in order: the test stops at the first one layer one refuses. */
  sizes: readonly number[];
  make: (n: number) => string;
}

export const PLANNER_FAMILIES: Readonly<Record<string, PlannerFamily>> = {
  // Pull-up: a subquery in FROM and a WITH query named once become part of the level above, and every name of one of
  // their columns a copy of its expression. Counted: each name at its column's expanded size (k names a level: k^n).
  "subqueries n deep, the column named twice a level": { place: "pull-up", sizes: [2, 4, 6, 8, 9, 10, 12, 20], make: (n) => { let s = "select a.n as x0 from t a"; for (let i = 1; i <= n; i += 1) s = `select t${i}.x${i - 1} + t${i}.x${i - 1} as x${i} from (${s}) t${i}`; return s; } },
  "subqueries n deep, the column named three times a level": { place: "pull-up", sizes: [2, 4, 5, 6, 8, 12], make: (n) => { let s = "select a.n as x0 from t a"; for (let i = 1; i <= n; i += 1) s = `select ${rep(3, () => `t${i}.x${i - 1}`, " + ")} as x${i} from (${s}) t${i}`; return s; } },
  "subqueries n deep, the column named once a level": { place: "pull-up", sizes: [10, 20, 40, 49], make: (n) => { let s = "select a.n as x0 from t a"; for (let i = 1; i <= n; i += 1) s = `select t${i}.x${i - 1} * 2 as x${i} from (${s}) t${i}`; return s; } },
  "WITH queries n deep, each named once, its column twice": { place: "pull-up", sizes: [2, 4, 6, 8, 10, 20], make: (n) => `with ${["q0 as (select a.n as x from t a)", ...Array.from({ length: n }, (_, i) => `q${i + 1} as (select q${i}.x + q${i}.x as x from q${i})`)].join(", ")} select q${n}.x from q${n}` },
  "LATERAL subquery naming an outer column's expression n times": { place: "pull-up", sizes: [4, 16, 40, 64], make: (n) => `select l.y from t a, lateral (select ${rep(n, () => chain("a.n", 20), " + ")} as y) l` },
  "a scalar subquery's column named n times above": { place: "pull-up", sizes: [4, 16, 64, 128], make: (n) => `select ${rep(n, () => "s.x", " + ")} as y from t a, (select ${chain("b.n", 100)} as x from t b) s` },
  // Append relations: a UNION ALL in FROM becomes one relation of its branches, and a name of its column a copy of each branch's.
  "UNION ALL of n branches, its column named 8 times": { place: "append relation", sizes: [2, 10, 20, 40], make: (n) => `select ${rep(8, () => "s.x", " + ")} as y from (${branches(n)}) s` },
  "UNION ALL of n branches nested in subqueries, named twice a level": { place: "append relation", sizes: [2, 4, 8, 16], make: (n) => `select s2.y + s2.y as z from (select s.x + s.x as y from (${branches(n)}) s) s2` },
  // Qualifier pushdown: a condition goes into each branch of an append relation, and on down through subqueries that are not pulled up.
  "a condition of 400 additions over a UNION ALL of n branches": { place: "qualifier pushdown", sizes: [1, 2, 4, 10, 40], make: (n) => `select s.x from (${branches(n)}) s where ${chain("s.x", 400)} > 0` },
  "the same, branches without FROM": { place: "qualifier pushdown", sizes: [1, 2, 4, 10, 60], make: (n) => `select s.x from (${rep(n, (i) => `select ${i} as x`, " union all ")}) s where ${chain("s.x", 400)} > 0` },
  "a condition of 400 additions pushed through n DISTINCT subqueries": { place: "qualifier pushdown", sizes: [1, 2, 4, 10, 40], make: (n) => `select q.n from ${"(select distinct * from ".repeat(n)}t${rep(n, (i) => `) q${i === n - 1 ? "" : i}`, "")} where ${chain("q.n", 400)} > 0` },
  "a join condition of 200 additions over n subqueries": { place: "qualifier pushdown", sizes: [2, 8, 20, 49], make: (n) => `select 1 as one from ${rep(n, (i) => `(select distinct b.n from t b) s${i}`, ", ")} where ${rep(n - 1, (i) => `${chain(`s${i}.n`, 200)} = s${i + 1}.n`, " and ")}` },
  // Equivalence classes: members equal to each other, the planner derives a clause for pairs of them.
  "n items equal in a chain, one member 200 additions long": { place: "equivalence classes", sizes: [4, 12, 30, 49], make: (n) => `select 1 as one from ${rep(n, (i) => `t a${i}`, ", ")} where ${chain("a0.n", 200)} = a1.n and ${rep(n - 1, (i) => `a${i}.n = a${i + 1}.n`, " and ")}` },
  "n items equal in a chain and to a constant of 200 additions": { place: "equivalence classes", sizes: [4, 12, 30, 49], make: (n) => `select 1 as one from ${rep(n, (i) => `t a${i}`, ", ")} where a0.n = ${chain("5", 200)} and ${rep(n - 1, (i) => `a${i}.n = a${i + 1}.n`, " and ")}` },
  "three classes over n items": { place: "equivalence classes", sizes: [4, 12, 30, 49], make: (n) => `select 1 as one from ${rep(n, (i) => `t a${i}`, ", ")} where ${rep(n - 1, (i) => `a${i}.n = a${i + 1}.n and a${i}.m = a${i + 1}.m and a${i}.id = a${i + 1}.id`, " and ")}` },
  "a chain of equalities on id over n items": { place: "equivalence classes", sizes: [4, 6, 8, 9, 12], make: (n) => `select 1 as one from ${rep(n, (i) => `t a${i}`, ", ")} where ${rep(n - 1, (i) => `a${i + 1}.id = a0.id`, " and ")}` },
  "n EXISTS subqueries equal on id": { place: "equivalence classes (sublinks pulled up as joins)", sizes: [4, 6, 7, 8, 12], make: (n) => `select 1 as one from t a where ${rep(n, () => "exists (select * from t z where z.id = a.id)", " and ")}` },
  "k chains of 8 equal on id, n, m, each linked to the next by x (8k items)": { place: "join search (exhaustive below 8 items, genetic from 8)", sizes: [1, 2, 4, 6], make: (k) => `select 1 as one from ${rep(8 * k, (i) => `t a${i}`, ", ")} where ${rep(8 * k - 1, (j) => { const i = j + 1; return i % 8 === 0 ? `a${i}.x = a${i - 1}.x` : `a${i}.id = a${i - (i % 8)}.id and a${i}.n = a${i - (i % 8)}.n and a${i}.m = a${i - (i % 8)}.m`; }, " and ")}` },
  "a chain of 8 on id and one of n, linked": { place: "join search (exhaustive below 8 items, genetic from 8)", sizes: [2, 3, 5, 8], make: (n) => `select 1 as one from ${rep(8 + n, (i) => `t a${i}`, ", ")} where ${rep(7, (i) => `a${i + 1}.id = a0.id`, " and ")} and a8.x = a7.x and ${rep(n - 1, (i) => `a${i + 9}.id = a8.id`, " and ")}` },
  "ROW(a0.*) = ROW(a1.*) over n items": { place: "equivalence classes (merge join keys)", sizes: [2, 4, 8, 16, 32], make: (n) => `select 1 as one from ${rep(n, (i) => `t a${i}`, ", ")} where row(a0.*) = row(a1.*)` },
  "ORDER BY 400 additions over a UNION ALL of n branches": { place: "equivalence classes (sort keys of an append relation's branches)", sizes: [1, 10, 40], make: (n) => `select s.x from (${branches(n)}) s order by ${chain("s.x", 400)}` },
  "GROUP BY and PARTITION BY 200 additions over a UNION ALL of n branches": { place: "equivalence classes (sort keys of an append relation's branches)", sizes: [1, 10, 40], make: (n) => `select ${chain("s.x", 200)} as g, count(*) over (partition by ${chain("s.x", 200)}) as w from (${branches(n)}) s group by ${chain("s.x", 200)}` },
  // SQL functions the planner inlines (lpad and rpad of two arguments, round, trunc and log of a numeric, substring … similar, age, date_part of a date, quote_literal): each body names each argument once.
  "inlined SQL functions nested n deep": { place: "inlining of SQL functions", sizes: [4, 16, 64, 200], make: (n) => `select ${"lpad(".repeat(n)}a.s${", 5)".repeat(n)} as l, ${"round(".repeat(n)}a.x${")".repeat(n)} as r, ${"quote_literal(".repeat(n)}a.s${")".repeat(n)} as q from t a` },
  "substring(text, pattern, escape) (inlined) n times": { place: "inlining of SQL functions", sizes: [4, 32, 128], make: (n) => `select ${rep(n, (i) => `substring(a.s, '%#"q${i}#"%', '#')`, " || ")} as v from t a` },
  // Constant folding: values the planner works out while it plans and keeps to the end of planning.
  "char(n) padding of an empty string, 8 times": { place: "constant folding", sizes: [1_000, 10_000, 100_000, 1_000_000], make: (n) => `select ${rep(8, (i) => `length(''::char(${n})) as c${i}`, ", ")}` },
  "repeat('ab', n), 8 times": { place: "constant folding", sizes: [100, 1_000, 10_000, 100_000], make: (n) => `select ${rep(8, (i) => `length(repeat('ab', ${n})) as c${i}`, ", ")}` },
  "lpad of n characters, 8 times": { place: "constant folding", sizes: [100, 1_000, 10_000, 100_000], make: (n) => `select ${rep(8, (i) => `length(lpad('x', ${n}, 'é')) as c${i}`, ", ")}` },
  "a constant string joined to itself n times": { place: "constant folding", sizes: [10, 50, 200, 600], make: (n) => `select length(${rep(n, () => `'${"q".repeat(30)}'`, " || ")}) as c` },
  "power(10::numeric, n)": { place: "constant folding (a numeric is 147,460 characters at most)", sizes: [100, 1_000, 10_000, 100_000], make: (n) => `select length(power(10::numeric, ${n})::text) as c` },
  "format with a width of n, 8 times": { place: "constant folding", sizes: [100, 1_000, 10_000, 100_000, 1_000_000], make: (n) => `select ${rep(8, (i) => `length(format('%${n}s', 'x')) as c${i}`, ", ")}` },
  "a chain of n constant additions": { place: "constant folding", sizes: [100, 400, 1_000], make: (n) => `select ${chain("1", n)} as c` },
  // Anything else the measurement shows: the join search, sublinks pulled up as joins, WITH queries kept apart, OR clauses split, windows, DISTINCT ON.
  "a comma list of n items": { place: "join search (genetic from 8 items, as the reader sets it)", sizes: [8, 12, 30, 49], make: (n) => `select 1 as one from ${rep(n, (i) => `t a${i}`, ", ")} where ${rep(n - 1, (i) => `a${i}.n = a${i + 1}.m`, " and ")}` },
  "a JOIN chain of n items": { place: "join search (genetic from 8 items, as the reader sets it)", sizes: [8, 12, 30, 49], make: (n) => `select 1 as one from t a0 ${rep(n - 1, (i) => `join t a${i + 1} on a${i + 1}.n = a${i}.m`, " ")}` },
  "n IN (subquery) conditions, each pulled up as a join": { place: "sublinks pulled up as joins", sizes: [4, 12, 20, 30], make: (n) => `select 1 as one from t a where ${rep(n, (i) => `a.n in (select b.n from t b where ${chain("b.m", 30)} > ${i})`, " and ")}` },
  "a WITH query named n times (kept apart)": { place: "WITH queries named more than once", sizes: [2, 20, 49], make: (n) => `with w as (select ${chain("a.n", 100)} as x from t a) select 1 as one from ${rep(n, (i) => `w w${i}`, ", ")}` },
  "an OR of n ANDs across two items": { place: "OR clauses split per item", sizes: [4, 10, 20, 40], make: (n) => `select 1 as one from t a, t b where ${rep(n, (i) => `(a.n = ${i} and b.n = ${i} and ${chain("a.m", 20)} > ${i})`, " or ")}` },
  "n windows partitioned by 40 additions": { place: "windows and DISTINCT ON", sizes: [2, 4, 8, 16], make: (n) => `select ${rep(n, (i) => `count(*) over (partition by ${chain("a.n", 40)} order by a.m) as w${i}`, ", ")} from t a` },
  "DISTINCT ON n keys of 20 additions": { place: "windows and DISTINCT ON", sizes: [4, 10, 20], make: (n) => `select distinct on (${rep(n, () => chain("a.n", 20), ", ")}) a.m from t a order by ${rep(n, () => chain("a.n", 20), ", ")}` },
};

/** Forms the planner would expand that layer one refuses outright: grouping sets, and OVERLAPS (an SQL function that names an argument twice). */
export const REFUSED_PLANNER_FORMS: Readonly<Record<string, string>> = {
  "GROUPING SETS": "select count(*) as n from t a group by grouping sets ((a.n), (a.m))",
  CUBE: "select count(*) as n from t a group by cube (a.n, a.m)",
  ROLLUP: "select count(*) as n from t a group by rollup (a.n, a.m)",
  OVERLAPS: "select 1 as one from t a where (a.d, a.d) overlaps (a.d, interval '1 day')",
  "overlaps by name": "select overlaps(a.d, a.d, a.d, a.d) as o from t a",
};
