import { parse } from "pgsql-ast-parser";
import { describe, expect, it } from "vitest";
import { MAX_LISTED_COLUMNS, MAX_SHAPE_VISITS, statementShape } from "../../src/data/sql-shape.js";

/**
 * Three forms a review found the shape count (src/data/sql-shape.ts) to miss, each of which let
 * Postgres store 16 to 88 MB for a statement of under a kilobyte: a recursive WITH query counted
 * by its list of column names, `alias.*` of an outer level counted as nothing, and `alias.*` inside
 * an expression not counted at all. And what the count does where it cannot tell: it counts high.
 * tests/integration/sql-shape-stored.spec.ts holds the count to what Postgres stores.
 */
const columns = (n: number): string[] => ["id", "created_at", "updated_at", "created_by_kind", "created_by_id", ...Array.from({ length: n - 5 }, (_, i) => `f${i}`)];
const TABLES = new Map<string, readonly string[]>([["orders", columns(15)], ["wide", columns(100)], ["huge", columns(1000)]]);
const shape = (sql: string) => statementShape(parse(sql)[0]!, TABLES);
const rep = (item: string, n: number, sep: string): string => Array.from({ length: n }, () => item).join(sep);
const joined = (n: number, what: string): string => Array.from({ length: n }, (_, i) => `${i === 0 ? "" : "join "}${what} r${i}${i === 0 ? "" : " on true"}`).join(" ");

describe("what the shape count used to miss", () => {
  it("counts a recursive WITH query as wide as its body, whatever its list of names says", () => {
    // r(x) names the first column; the query still returns all hundred.
    const recursive = (table: string, n: number): string => `with recursive r(x) as (select * from ${table} union all select * from r where false) select 1 as one from ${joined(n, "r")}`;
    expect(shape(recursive("wide", 2)).joinColumns).toBe(200);
    expect(shape(recursive("wide", 48)).joinColumns).toBe(100 * (48 * 49 / 2 - 1));
    expect(shape(recursive("wide", 48)).listedColumns).toBeGreaterThan(MAX_LISTED_COLUMNS);
    expect(shape(recursive("huge", 3)).listedColumns).toBeGreaterThan(MAX_LISTED_COLUMNS);
    // The same with every column named, and with more names than columns: as many as there are of either.
    expect(shape("with recursive r(a, b) as (select 1, 2 union all select a + 1, b from r where a < 3) select 1 as one from r r0 join r r1 on true").joinColumns).toBe(4);
    expect(shape("with recursive r(a, b, c) as (select 1 union all select 2 from r) select 1 as one from r r0 join r r1 on true").joinColumns).toBe(6);
    // A plain WITH query was counted by its body already.
    expect(shape(`with w as (select * from wide) select 1 as one from ${joined(3, "w")}`).joinColumns).toBe(200 + 300);
  });

  it("counts alias.* by the FROM item of that name at the level it belongs to, however far out", () => {
    // A LATERAL subquery that returns the outer table whole, 49 times.
    const lateral = (n: number): string => `select 1 as one from wide a ${Array.from({ length: n }, (_, i) => `join lateral (select a.*) b${i} on true`).join(" ")}`;
    expect(shape(lateral(1))).toMatchObject({ joinColumns: 200, outputColumns: 100 + 1 + 1 });
    expect(shape(lateral(49)).listedColumns).toBeGreaterThan(MAX_LISTED_COLUMNS);
    // A subquery in a condition that returns the outer table whole.
    expect(shape("select 1 as one from wide a where exists (select a.*)").outputColumns).toBe(100 + 1 + 1);
    expect(shape(`select 1 as one from wide a where ${rep("exists (select a.*)", 40, " and ")}`).listedColumns).toBeGreaterThan(MAX_LISTED_COLUMNS);
    // Two levels out.
    expect(shape("select 1 as one from wide a where exists (select 1 from orders o where exists (select a.*, o.* from orders z))").outputColumns).toBe(115 + 1 + 1 + 1);
    // Where two levels have an item of that name, the wider counts: which one Postgres takes is its scoping's to say, and the count does not re-implement it.
    expect(shape("select 1 as one from wide a where exists (select a.* from orders a)").outputColumns).toBe(100 + 1 + 1);
    // A subquery in FROM that is not LATERAL does not see the items beside it: `a.*` in it is the OUTER a, all thousand columns,
    // though a narrow item beside it has the same name (a review got 73 to 93 MB stored through the count taking the narrow one).
    const beside = (n: number): string => `select 1 as one from huge a where exists (select 1 as y from (select 1 as x) a ${Array.from({ length: n }, (_, i) => `join (select a.*) q${i} on true`).join(" ")})`;
    expect(shape(beside(1)).joinColumns).toBe(1 + 1000);
    expect(shape(beside(2)).joinColumns).toBe(1 + 1000 + 1001 + 1000);
    expect(shape(beside(3)).listedColumns).toBeGreaterThan(MAX_LISTED_COLUMNS);
  });

  it("counts alias.* inside an expression: Postgres writes out every column wherever it stands", () => {
    // In a select list the item counts as its stars and one more, at this level and at every level that returns it again.
    expect(shape("select row(a.*) as r from wide a").outputColumns).toBe(101 + 101);
    expect(shape("select 1 as one from wide a where row(a.*) = row(a.*)").outputColumns).toBe(200 + 1 + 1);
    expect(shape("select coalesce(a.*) as c, 1 as n from wide a order by row(a.*)").outputColumns).toBe(102 + 100 + 102);
    expect(shape(`select 1 as one from wide a where ${rep("row(a.*) = row(a.*)", 20, " and ")}`).listedColumns).toBeGreaterThan(MAX_LISTED_COLUMNS);
    // count(*) names no column.
    expect(shape("select count(*) as n from wide a").outputColumns).toBe(2);
  });

  it("counts a row of VALUES by what its items stand for: `values (a.*)` is the whole of a", () => {
    expect(shape("select 1 as one from orders a join lateral (values (a.*)) as v on true").joinColumns).toBe(15 + 16);
    expect(shape("select 1 as one from orders a join lateral (values (1, 2), (a.*, a.*)) as v on true").joinColumns).toBe(15 + 32);
    expect(shape(`select 1 as one from orders a ${Array.from({ length: 49 }, (_, i) => `join lateral (values (a.*)) as v${i} on true`).join(" ")}`).listedColumns).toBeGreaterThan(MAX_LISTED_COLUMNS);
    // As the first branch of a recursive WITH query.
    expect(shape("select 1 as one from wide a where exists (with recursive r(x) as (values (a.*) union all select * from r where false) select 1 as y from r r0 join r r1 on true)").joinColumns).toBe(101 + 101);
    // And a function in FROM by its arguments' stars.
    expect(shape("select 1 as one from orders a join lateral unnest(array[1], a.*) as u on true").joinColumns).toBeGreaterThanOrEqual(15 + 17);
  });

  it("looks at every node once, however the statement nests: a recursive WITH query inside a recursive WITH query, 32 deep", () => {
    // A review's statement: the count took the first branch twice at every level, so 22 levels (2.3 kB) held the plugin 11.9 s.
    const nested = (depth: number): string => (depth === 0 ? "select 1" : `with recursive r(x) as (select (${nested(depth - 1)} limit 1) as x union all select x from r where false) select x from r`);
    const visits: number[] = [];
    for (const depth of [4, 8, 16, 32]) {
      const tree = parse(nested(depth))[0]!;
      const started = performance.now();
      const counted = statementShape(tree, TABLES);
      expect(performance.now() - started, String(depth)).toBeLessThan(50);
      visits.push(counted.visits);
    }
    // In step with the depth: twice as deep, twice the nodes, and no more.
    expect(visits[1]! / visits[0]!).toBeLessThan(2.2);
    expect(visits[3]! / visits[2]!).toBeLessThan(2.2);
    expect(visits[3]!).toBeLessThan(5000);
    // The same of plain WITH queries, FROM subqueries and set operations nested in each other.
    const mixed = (depth: number): string => (depth === 0 ? "select * from orders" : `with w as (select * from (${mixed(depth - 1)}) q union select * from (${depth % 2 ? "select 1 as x" : "select * from wide"}) p) select * from w w0 join w w1 on true`);
    const small = statementShape(parse(mixed(4))[0]!, TABLES).visits;
    const large = statementShape(parse(mixed(8))[0]!, TABLES).visits;
    expect(large / small).toBeLessThan(2.2);
    expect(MAX_SHAPE_VISITS).toBe(200_000);
  });

  it("counts high where it cannot tell: a name it cannot place is as wide as the widest thing in sight", () => {
    // x is no FROM item anywhere: the widest table (1,000 columns).
    expect(shape("select x.* from orders a").outputColumns).toBe(2 * 1000);
    expect(shape("select 1 as one from orders a where row(x.*) is null").outputColumns).toBe(1000 + 1 + 1);
    // A WITH query in sight that is wider still.
    expect(shape("with w as (select h.*, g.* from huge h, huge g) select x.* from orders a").outputColumns).toBe(2000 + 2 * 2000);
    // UNION without ALL lists its columns once more; DISTINCT too; VALUES is as wide as its widest row.
    expect(shape("select * from wide union select * from wide").outputColumns).toBe(100 + 100 + 100 + 100);
    expect(shape("select * from wide union all select * from wide").outputColumns).toBe(100 + 100 + 100);
    expect(shape("select distinct * from wide").outputColumns).toBe(200 + 100);
    expect(shape("select * from (values (1), (1, 2, 3)) as v(a, b, c)").outputColumns).toBe(3 + 3 + 3);
  });
});
