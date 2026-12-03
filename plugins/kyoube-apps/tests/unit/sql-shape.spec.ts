import { parse } from "pgsql-ast-parser";
import { describe, expect, it } from "vitest";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { assertWithinShape, MAX_FROM_ITEMS, MAX_LISTED_COLUMNS, statementShape } from "../../src/data/sql-shape.js";

/**
 * The bound on a statement's shape (src/data/sql-shape.ts): what layer one refuses before Postgres
 * is asked to analyse anything, because the tree Postgres would build grows with the columns its
 * joins and select lists spread over. tests/integration/sql-judge-size.spec.ts holds the estimate
 * to what real servers store.
 */
const columns = (n: number): string[] => ["id", "created_at", "updated_at", "created_by_kind", "created_by_id", ...Array.from({ length: n - 5 }, (_, i) => `f${i}`)];
const TABLES = new Map<string, readonly string[]>([["orders", columns(15)], ["customers", columns(11)], ["wide", columns(100)], ["huge", columns(1600)]]);
const shape = (sql: string) => statementShape(parse(sql)[0]!, TABLES);
const check = (sql: string): string => assertReadOnlySelect(sql, { allowedTables: [...TABLES.keys()], tableColumns: TABLES });
const refused = (sql: string): string => {
  try {
    check(sql);
  } catch (error) {
    return (error as Error).message.replace(/^invalid: /, "");
  }
  return "accepted";
};
const chain = (n: number, table = "orders", on = "on true"): string => `select 1 as one from ${table} a1 ${Array.from({ length: n - 1 }, (_, i) => `join ${table} a${i + 2} ${on}`).join(" ")} limit 1`;

describe("the shape of a statement, as layer one counts it", () => {
  it("counts every FROM item at every level: tables, subqueries, functions, VALUES, in WITH queries, set operation branches and subqueries in expressions", () => {
    expect(shape("select 1").fromItems).toBe(0);
    expect(shape("select * from orders").fromItems).toBe(1);
    expect(shape("select * from orders o join customers c on c.id = o.id, generate_series(1, 2) as g(n), (values (1, 2)) as v(x, y), (select 1 as a) as s").fromItems).toBe(5);
    expect(shape("with w as (select * from orders), x as (select * from w) select * from x union all select * from orders where exists (select 1 from customers) and id in (select id from customers)").fromItems).toBe(6);
    expect(shape("select (select count(*) from orders), array(select id from customers) from wide where f0 = any (select f1 from wide)").fromItems).toBe(4);
  });

  it("counts for each JOIN the columns of everything it joins, and for each SELECT level the columns it returns", () => {
    // Two tables: one join over 15 + 11 columns; the statement returns 26, and so does the plugin's wrapper around it.
    expect(shape("select * from orders o join customers c on c.id = o.id")).toMatchObject({ fromItems: 2, joinColumns: 26, outputColumns: 52, fromColumns: 26, listedColumns: 26 + 2 * 52 + 4 });
    // A chain: each join carries everything joined before it.
    expect(shape(chain(4)).joinColumns).toBe(30 + 45 + 60);
    // A comma starts a new chain: nothing is joined, so nothing is listed twice.
    expect(shape("select 1 as one from orders a, orders b, orders c").joinColumns).toBe(0);
    expect(shape("select 1 as one from orders a, orders b join customers c on true").joinColumns).toBe(26);
    // A subquery brings only the columns it returns; t.* the columns of t; a WITH query its own.
    expect(shape("select 1 as one from orders a join (select id, f0 from wide) w on w.id = a.id").joinColumns).toBe(17);
    expect(shape("select a.*, 1 as n from orders a join customers c on true").outputColumns).toBe(2 * 16);
    expect(shape("with w as (select id, f0, f1 from wide) select 1 as one from w a join w b on true").joinColumns).toBe(6);
    expect(shape("with recursive r(n, m) as (select 1, 2 union all select n + 1, m from r where n < 3) select 1 as one from r a join r b on true").joinColumns).toBe(4);
    // A function in FROM: the columns its alias names or its arguments (unnest), whichever is more, two at least (an alias may name fewer than there are); VALUES: its widest row's.
    expect(shape("select 1 as one from generate_series(1, 2) as g(n) join jsonb_each('{}') as e(k, v) on true join (values (1, 2, 3)) as v(a, b, c) on true").joinColumns).toBe(2 + 2 + 4 + 3);
    // Every level of select * returns the columns again.
    expect(shape("select * from (select * from (select * from wide) a) b").outputColumns).toBe(400);
    expect(shape("select * from wide union all select * from wide union all select * from wide").outputColumns).toBe(400);
  });

  it("accepts what an agent writes with room to spare, and says how much of the bounds each uses", () => {
    const realistic: Array<[string, number]> = [
      ["select c.f0, count(*) as n, sum(o.f1::numeric) as total from orders o join customers c on c.id = o.f2::uuid where o.created_at > now() - interval '30 days' group by c.f0 order by total desc limit 20", 45],
      // Eight tables of 30 columns joined, twenty columns named.
      [`select ${Array.from({ length: 20 }, (_, i) => `t1.f${i}`).join(", ")} from ${Array.from({ length: 8 }, (_, i) => `wide30 t${i + 1}${i === 0 ? "" : ` on t${i + 1}.id = t1.id`}`).join(" join ")}`, 1200],
      // Ten tables of 100 columns joined, each to the one before (a chain of ten on one column is refused since fix round 5).
      [`select 1 as one from wide a1 ${Array.from({ length: 9 }, (_, i) => `join wide a${i + 2} on a${i + 2}.id = a${i + 1}.f0`).join(" ")} limit 1`, 5600],
      // Twenty-five tables of 15.
      [chain(25), 5000],
      // Forty branches of select * over the 15-column table.
      [Array.from({ length: 40 }, () => "select * from orders").join(" union all "), 1400],
    ];
    const tables = new Map([...TABLES, ["wide30", columns(30)]]);
    for (const [sql, about] of realistic) {
      const got = statementShape(parse(sql)[0]!, tables);
      expect(got.listedColumns, sql.slice(0, 60)).toBeLessThanOrEqual(about);
      expect(got.listedColumns).toBeLessThanOrEqual(MAX_LISTED_COLUMNS);
      expect(assertReadOnlySelect(sql, { allowedTables: [...tables.keys()], tableColumns: tables })).toBe(sql);
    }
    // The realistic eight-table join uses under a fifth of the bound.
    expect(statementShape(parse(realistic[1]![0])[0]!, tables).listedColumns * 5).toBeLessThan(MAX_LISTED_COLUMNS);
  });

  it("refuses more FROM items than MAX_FROM_ITEMS, wherever they are, and says what to do", () => {
    expect(MAX_FROM_ITEMS).toBe(50);
    const list = (n: number): string => `select 1 as one from ${Array.from({ length: n }, (_, i) => `(values (1)) as v${i}(x)`).join(", ")}`;
    expect(refused(list(50))).toBe("accepted");
    expect(refused(list(51))).toBe("the statement reads from 51 tables, subqueries and functions in all; sql_select allows 50 in one statement. Split it into several statements");
    expect(refused(Array.from({ length: 51 }, () => "select id from orders").join(" union all "))).toMatch(/^the statement reads from 51 tables/);
    expect(refused(`select ${Array.from({ length: 51 }, (_, i) => `(select count(*) from orders) as c${i}`).join(", ")}`)).toMatch(/^the statement reads from 51 tables/);
    expect(refused(`with ${Array.from({ length: 51 }, (_, i) => `w${i} as (select id from orders)`).join(", ")} select 1 as one`)).toMatch(/^the statement reads from 51 tables/);
  });

  it("refuses a statement whose joins and select lists spread over more columns than MAX_LISTED_COLUMNS, and says what to reduce", () => {
    expect(MAX_LISTED_COLUMNS).toBe(6000);
    // The first review's statements, 300 and 650 tables joined: by their shape (since fix round 2 the longer one's length refuses it first, sql-structure.ts).
    for (const n of [300, 650]) expect(() => assertWithinShape(parse(chain(n))[0]!, TABLES)).toThrow(/the statement reads from \d+ tables/);
    expect(refused(chain(650))).toMatch(/^the statement is too long for sql_select: it has [\d,]+ words and symbols/);
    expect(refused(chain(300))).toMatch(/^the statement reads from 300 tables/);
    // Under the FROM bound, the columns decide: 27 tables of 15 columns pass, 28 do not; 10 of 100 pass, 12 do not; 2 of 1600 pass, 3 do not.
    expect(refused(chain(27))).toBe("accepted");
    expect(refused(chain(28))).toBe(
      "the statement is too large for sql_select: its joins and select lists spread over about 6,132 columns, and 6,000 are allowed (each JOIN counts every column of everything it joins, each SELECT level the columns it returns). " +
        "Join fewer tables, join subqueries that select only the columns needed, and name columns instead of *",
    );
    expect(refused(chain(10, "wide"))).toBe("accepted");
    expect(refused(chain(12, "wide"))).toMatch(/spread over about [\d,]+ columns, and 6,000 are allowed/);
    expect(refused(chain(2, "huge"))).toBe("accepted");
    expect(refused(chain(3, "huge"))).toMatch(/spread over about [\d,]+ columns, and 6,000 are allowed/);
    // Twenty of the 100-column table: refused joined whole, accepted through subqueries that name what they need.
    expect(refused(chain(20, "wide"))).toMatch(/spread over about [\d,]+ columns, and 6,000 are allowed/);
    expect(refused(`select 1 as one from (select id, f0 from wide) a1 ${Array.from({ length: 19 }, (_, i) => `join (select id, f0 from wide) a${i + 2} on a${i + 2}.id = a${i + 1}.f0`).join(" ")}`)).toBe("accepted");
    // Nesting and set operations of select * count each level.
    const nested = (n: number, table: string): string => `${"select * from (".repeat(n)}select * from ${table}${Array.from({ length: n }, (_, i) => `) q${i}`).join("")}`;
    expect(refused(nested(20, "wide"))).toBe("accepted");
    expect(refused(nested(40, "wide"))).toMatch(/spread over about [\d,]+ columns, and 6,000 are allowed/);
    expect(refused(Array.from({ length: 40 }, () => "select * from wide").join(" union all "))).toMatch(/spread over about [\d,]+ columns, and 6,000 are allowed/);
    expect(refused("select a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.*, a.* from wide a")).toMatch(/spread over about [\d,]+ columns, and 6,000 are allowed/);
  });

  it("is not what makes these large: long lists that hold no FROM item and no column list pass, as far as the bound on the text's structure lets them", () => {
    expect(refused(`select 1 as one from orders where f0 in (${Array.from({ length: 1000 }, (_, i) => `'${i}'`).join(", ")})`)).toBe("accepted");
    expect(refused(`select ${Array.from({ length: 150 }, (_, i) => `sum(1) over (partition by f${i % 10}) as w${i}`).join(", ")} from orders`)).toBe("accepted");
    expect(refused(`select * from (values ${Array.from({ length: 400 }, (_, i) => `(${i}, 'x')`).join(", ")}) as v(a, b)`)).toBe("accepted");
  });
});
