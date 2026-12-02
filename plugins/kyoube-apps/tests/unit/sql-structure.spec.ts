import { describe, expect, it } from "vitest";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { assertWithinStructure, MAX_EXPRESSION_SUBQUERY_COMMAS, MAX_LIST_ITEMS, MAX_NESTING, MAX_SET_OPERATIONS, MAX_TOKENS, statementStructure } from "../../src/data/sql-structure.js";
import { REALISTIC } from "../integration/sql-judge-statements.js";
import { ORDINARY } from "../integration/sql-corpus.js";

/**
 * The bound on a statement's text before it is parsed (src/data/sql-structure.ts): what it counts,
 * each bound at its edge and one past it, and how far inside the realistic statements are.
 * tests/unit/sql-parse-cost.spec.ts measures what the bounds are for.
 */
const rep = (item: string, n: number, sep = ", "): string => Array.from({ length: n }, () => item).join(sep);
const refused = (sql: string): string => {
  try {
    assertWithinStructure(sql);
  } catch (error) {
    return (error as Error).message.replace(/^invalid: /, "");
  }
  return "within";
};

describe("the structure of a statement's text", () => {
  it("counts words and symbols: a name, a number, a string, a parameter, a bracket, a comma and a run of operator characters are one each", () => {
    expect(statementStructure("select 1").tokens).toBe(2);
    expect(statementStructure("select a.b, 'it''s ( , ) select' as \"x ( , y\", $1::int, 1.5 >= .5 from t").tokens).toBe(18);
    expect(statementStructure("select\n\t1\r\n ;").tokens).toBe(3);
    // Brackets and commas inside a string or a quoted name are that string's own.
    expect(statementStructure("select '((((,,,,' as \"((,,\"")).toMatchObject({ nesting: 0, listItems: 1, tokens: 4 });
  });

  it("counts how deep brackets nest, round and square alike", () => {
    expect(statementStructure("select 1").nesting).toBe(0);
    expect(statementStructure("select (1 + (2 * (3)))").nesting).toBe(3);
    expect(statementStructure("select a[1][b[2]] from t where x in (select y from (select 1) q)").nesting).toBe(2);
  });

  it("counts the items of the longest list at one level: the statement's own, or one pair of brackets'", () => {
    expect(statementStructure("select a, b, c from t").listItems).toBe(3);
    expect(statementStructure("select a from t where x in (1, 2, 3, 4) and y in (1, 2)").listItems).toBe(4);
    // One level's lists count together: a select list, a FROM list and a GROUP BY of one query level.
    expect(statementStructure("select a, b from t, u group by a, b order by 1, 2").listItems).toBe(5);
    // A level is its own: the commas of a function's arguments are not the select list's.
    expect(statementStructure("select coalesce(a, b, c), d from t").listItems).toBe(3);
  });

  it("counts the commas of subqueries that stand in an expression, all of them together, and not those of a subquery in FROM or WITH", () => {
    expect(statementStructure("select 1 from t where exists (select a, b, c from u)").expressionSubqueryCommas).toBe(2);
    expect(statementStructure("select 1 from t where x in (select a from u group by a, b order by 1, 2) and y = (select b, c from u)").expressionSubqueryCommas).toBe(3);
    expect(statementStructure("select (select a, b from u), (with w as (select 1, 2) select 3, 4, 5 from w), (values (1, 2), (3, 4)) from t").expressionSubqueryCommas).toBe(1 + 2 + 1);
    // A table: after FROM, JOIN, LATERAL, and AS or MATERIALIZED in WITH.
    for (const sql of ["select 1 from (select a, b, c from u) q", "select 1 from t join (select a, b from u) q on true", "select 1 from t, lateral (select a, b from u) q", "with w as (select a, b from u), x as materialized (select a, b from u), y as not materialized (select 1, 2) select 1 from w"]) {
      expect(statementStructure(sql).expressionSubqueryCommas, sql).toBe(0);
    }
    // After a comma it cannot tell, and counts: a subquery after a comma in FROM is counted as one in an expression.
    expect(statementStructure("select 1 from t, (select a, b from u) q").expressionSubqueryCommas).toBe(1);
    // Brackets that hold no subquery are not counted, wherever they stand: an IN list, a function's arguments.
    expect(statementStructure("select 1 from t where x in (1, 2, 3) and coalesce(a, b, c) = 1").expressionSubqueryCommas).toBe(0);
    // What is nested deeper inside such a subquery is counted by what it is itself.
    expect(statementStructure("select 1 from t where exists (select 1 from u where x in (1, 2, 3))").expressionSubqueryCommas).toBe(0);
  });

  it("counts UNION, INTERSECT and EXCEPT at every level", () => {
    expect(statementStructure("select 1 union all select 2 except select 3 intersect (select 4 union select 5)").setOperations).toBe(4);
    expect(statementStructure("select 'union' as \"union\"").setOperations).toBe(0);
  });

  it("admits a statement at each bound and refuses the one past it, saying what to shorten", () => {
    expect([MAX_TOKENS, MAX_NESTING, MAX_LIST_ITEMS, MAX_EXPRESSION_SUBQUERY_COMMAS, MAX_SET_OPERATIONS]).toEqual([2500, 64, 1000, 100, 64]);
    // Words and symbols: 2,500.
    const sum = (terms: number): string => `select ${rep("1", terms, " + ")}`;
    expect(statementStructure(sum(1250)).tokens).toBe(2500);
    expect(refused(sum(1250))).toBe("within");
    expect(refused(`${sum(1250)} c`)).toBe("the statement is too long for sql_select: it has 2,501 words and symbols, and 2,500 are allowed. Split it into several statements, and pass a long list of values as one array parameter (x = any($1::text[]))");
    // Nesting: 64.
    expect(refused(`select ${"(".repeat(64)}1${")".repeat(64)}`)).toBe("within");
    expect(refused(`select ${"(".repeat(65)}1${")".repeat(65)}`)).toBe("the statement nests brackets 65 deep, and 64 are allowed. Write the inner parts as WITH queries, or drop brackets that group nothing");
    // One list: 1,000 items.
    expect(refused(`select 1 from t where x in (${rep("1", 1000)})`)).toBe("within");
    expect(refused(`select 1 from t where x in (${rep("1", 1001)})`)).toBe("a list in the statement has 1,001 items, and 1,000 are allowed in one list. Pass a list of values as one array parameter (x = any($1::text[]))");
    expect(refused(`select ${rep("a", 1000)} from t`)).toBe("within");
    expect(refused(`select ${rep("a", 1001)} from t`)).toMatch(/^a list in the statement has 1,001 items/);
    expect(refused(`select 1 from (select ${rep("a", 1001)} from t) q`)).toMatch(/^a list in the statement has 1,001 items/);
    // Commas in subqueries in expressions: 100 in all.
    expect(refused(`select 1 from t where exists (select ${rep("a", 101)} from u)`)).toBe("within");
    expect(refused(`select 1 from t where exists (select ${rep("a", 102)} from u)`)).toBe(
      "the subqueries inside the statement's conditions and expressions hold 101 commas between them (in their select lists, GROUP BY and ORDER BY), and 100 are allowed. Shorten those lists, or move such a subquery into a WITH query and join it",
    );
    expect(refused(`select 1 from t where ${rep("x in (select a, b, c, d, e from u)", 25, " and ")}`)).toBe("within");
    expect(refused(`select 1 from t where ${rep("x in (select a, b, c, d, e from u)", 25, " and ")} and exists (select 1, 2)`)).toMatch(/hold 101 commas between them/);
    // The same list in a WITH query is a table's, and bounded as any list.
    expect(refused(`with w as (select ${rep("a", 500)} from u) select 1 from w`)).toBe("within");
    // Set operations: 64, that is 65 SELECTs.
    expect(refused(rep("select 1", 65, " union all "))).toBe("within");
    expect(refused(rep("select 1", 66, " union all "))).toBe("the statement combines 66 SELECTs with UNION, INTERSECT or EXCEPT, and 65 are allowed. Split it into several statements");
  });

  it("is the validator's answer for such a statement, before it is parsed", () => {
    const options = { allowedTables: ["t"], tableColumns: new Map([["t", ["id", "x"]]]) };
    expect(() => assertReadOnlySelect(`select 1 as one from t where x in (${rep("1", 1001)})`, options)).toThrow(/^invalid: a list in the statement has 1,001 items/);
    // The lexical subset comes first: what it refuses is not counted.
    expect(() => assertReadOnlySelect(`select 1 as one from t where x in (${rep("1", 1001)}) -- note`, options)).toThrow(/comment/i);
  });

  it("leaves the realistic statements far inside every bound", () => {
    const most = { tokens: 0, nesting: 0, listItems: 0, expressionSubqueryCommas: 0, setOperations: 0 };
    for (const sql of [...REALISTIC.map((each) => each.sql), ...ORDINARY]) {
      const found = statementStructure(sql);
      for (const key of Object.keys(most) as Array<keyof typeof most>) most[key] = Math.max(most[key], found[key]);
      expect(refused(sql), sql).toBe("within");
    }
    // The most any of them uses: under a tenth of each bound.
    expect(most.tokens).toBeLessThan(MAX_TOKENS / 10);
    expect(most.nesting).toBeLessThan(MAX_NESTING / 10);
    expect(most.listItems).toBeLessThan(MAX_LIST_ITEMS / 10);
    expect(most.expressionSubqueryCommas).toBeLessThan(MAX_EXPRESSION_SUBQUERY_COMMAS / 10);
    expect(most.setOperations).toBeLessThan(MAX_SET_OPERATIONS / 10);
    expect(most).toEqual(EXPECTED_MOST);
  });
});

/** The most the realistic and ordinary statements use of each bound (the report and the documents quote these). */
const EXPECTED_MOST = { tokens: 76, nesting: 2, listItems: 6, expressionSubqueryCommas: 0, setOperations: 1 };
