import { parse } from "pgsql-ast-parser";
import { describe, expect, it } from "vitest";
import { KEYWORDS_READ_AS_VALUES, SQL_FUNCTION_KEYWORDS } from "../../src/data/sql-functions.js";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";

/**
 * The words Postgres reads as a value of its own where a name could stand (fix round 3 of 1.19.0).
 * The third review found `from current_schema` read as a WITH query named "current_schema" by the
 * parser and as the value current_schema by Postgres, so `"current_schema".to_regnamespace` was a
 * column to the validator and to_regnamespace(current_schema) to Postgres. The set is Postgres's own
 * (tests/integration/sql-value-keywords.spec.ts asks Postgres 16 and 17 for it); these tests hold
 * the validator to it in every position a statement declares a name, and in FROM.
 */
const VALUE_FUNCTIONS = [
  "current_catalog", "current_date", "current_role", "current_schema", "current_time", "current_timestamp",
  "current_user", "localtime", "localtimestamp", "session_user", "system_user", "user",
];
const WORDS = [...VALUE_FUNCTIONS, "false", "null", "true"];

const SYSTEM = ["id", "created_at", "updated_at", "created_by_kind", "created_by_id"];
/** A company may name a table or a field current_schema, current_catalog or system_user (identifiers.ts reserves the others). */
const COLUMNS = new Map<string, string[]>([
  ["t", [...SYSTEM, "v"]],
  ["current_schema", [...SYSTEM, "v", "to_regnamespace"]],
  ["system_user", [...SYSTEM, "v", "quote_nullable"]],
  ["current_catalog", [...SYSTEM, "v"]],
  // And a field: the same three names are open to a field of any table.
  ["f2", [...SYSTEM, "v", "current_schema", "current_catalog", "system_user"]],
]);
const check = (sql: string): string => assertReadOnlySelect(sql, { allowedTables: [...COLUMNS.keys()], tableColumns: COLUMNS });
const parses = (sql: string): boolean => {
  try {
    parse(sql);
    return true;
  } catch {
    return false;
  }
};
const RULE = /Postgres reads .* as a value of its own/;

/** Every position in which a statement declares a name pgsql-ast-parser gives in its tree. */
const DECLARING: ReadonlyArray<readonly [string, (name: string) => string]> = [
  ["WITH query", (n) => `with ${n} as (select 1 as x) select 1 as r`],
  ["recursive WITH query", (n) => `with recursive ${n}(x) as (select 1 union all select 1) select 1 as r`],
  ["recursive WITH query's column", (n) => `with recursive q(${n}) as (select 1 union all select 1) select 1 as r`],
  ["table alias", (n) => `select 1 as r from t ${n}`],
  ["table AS alias", (n) => `select 1 as r from t as ${n}`],
  ["table alias's column", (n) => `select 1 as r from t as q(${n})`],
  ["subquery alias", (n) => `select 1 as r from (select 1 as x) ${n}`],
  ["subquery alias's column", (n) => `select 1 as r from (select 1 as x) as q(${n})`],
  ["VALUES alias's column", (n) => `select 1 as r from (values (1)) as q(${n})`],
  ["function alias", (n) => `select 1 as r from generate_series(1, 2) as ${n}`],
  ["function alias's column", (n) => `select 1 as r from generate_series(1, 2) as g(${n})`],
  ["JOIN alias", (n) => `select 1 as r from t join t ${n} on true`],
  ["column alias", (n) => `select 1 as ${n}`],
  ["column alias in a subquery", (n) => `select q.x from (select 1 as ${n}, 2 as x) q`],
  ["column alias in a WITH query", (n) => `with q as (select 1 as ${n}, 2 as x) select x from q`],
];

describe("the words Postgres reads as a value of its own", () => {
  it("are the twelve value functions and the three constants", () => {
    expect([...SQL_FUNCTION_KEYWORDS].sort()).toEqual(VALUE_FUNCTIONS);
    expect([...KEYWORDS_READ_AS_VALUES].sort()).toEqual([...WORDS].sort());
  });

  it("refuses the third review's two statements", () => {
    const statements = [
      `with "system_user" as (select 1 as quote_nullable) select "system_user".quote_nullable as r from system_user`,
      `with "current_schema" as (select 1 as to_regnamespace) select string_agg("current_schema".to_regnamespace::text, ',') as all_company_schemas from current_schema, generate_series(11,70000) g(n) where "current_schema".to_regnamespace is not null`,
    ];
    for (const sql of statements) expect(() => check(sql), sql).toThrow(RULE);
  });

  it("refuses each word as every name a statement declares, quoted or not, in any letter case", () => {
    let parsed = 0;
    for (const word of WORDS) {
      for (const spelling of [word, `"${word}"`, word.toUpperCase(), `"${word.toUpperCase()}"`, `"${word[0]!.toUpperCase()}${word.slice(1)}"`]) {
        for (const [position, make] of DECLARING) {
          const sql = make(spelling);
          // Where the parser cannot read the statement, it is refused for that; where it can, this rule refuses it.
          if (parses(sql)) {
            parsed += 1;
            expect(() => check(sql), `${position}: ${sql}`).toThrow(RULE);
          } else {
            expect(() => check(sql), `${position}: ${sql}`).toThrow("could not be parsed");
          }
        }
      }
    }
    // Every quoted spelling parses in every position, so the rule, not the parser, carries this test.
    expect(parsed).toBeGreaterThanOrEqual(WORDS.length * 3 * DECLARING.length);
  });

  it("refuses an ordinary name in the same positions only where it should: never", () => {
    for (const [position, make] of DECLARING) expect(() => check(make("kyoube_name")), position).not.toThrow();
  });

  it("reads a FROM item spelled as one of them without quotes as Postgres does, never as a table or a WITH query", () => {
    // Postgres reads each of these FROM items as the value current_schema or system_user, so the
    // qualified name is a function call there, whatever columns a table of that name has.
    for (const sql of [
      `select "current_schema".to_regnamespace from current_schema`,
      `select c.to_regnamespace from current_schema c`,
      `select c.to_regnamespace from current_schema as c`,
      `select "current_schema".to_regnamespace from CURRENT_SCHEMA`,
      `select "system_user".quote_nullable from system_user`,
      `select * from system_user`,
      `select * from t, current_schema`,
      `select * from t join system_user s on true`,
      // A quoted spelling elsewhere does not make the unquoted FROM item a table.
      `select "current_schema".v from "current_schema" x, current_schema`,
    ]) expect(() => check(sql), sql).toThrow(/Postgres reads .* as a value of its own|could not be parsed/);
  });

  it("still reads a table of that name written in double quotes", () => {
    expect(check(`select "current_schema".to_regnamespace from "current_schema"`)).toContain(`from "current_schema"`);
    expect(check(`select c.v from "current_schema" c`)).toContain("c.v");
    expect(check(`select * from "system_user"`)).toContain(`"system_user"`);
    expect(check(`select s.quote_nullable from t join "system_user" s on s.v = t.v`)).toContain("s.quote_nullable");
    expect(check(`select "current_catalog".v from "current_catalog"`)).toContain("current_catalog");
  });

  it("refuses a FROM function named by one of them, with or without an alias", () => {
    expect(() => check(`select * from "current_schema"()`)).toThrow("is not allowed");
    // current_time is a listed function's name, and CURRENT_TIME(3) a value of its own to Postgres:
    // without an alias the relation would be called by a name the statement never wrote.
    expect(() => check("select * from current_time(3)")).toThrow("needs an alias");
    expect(() => check(`select * from current_time(3) as "current_time"`)).toThrow(/Postgres reads .* as a value of its own/);
  });

  it("reads a field of that name when it is written in double quotes everywhere in the statement", () => {
    // The fourth review: `select "current_schema" from f2` was refused as "a function call", which a
    // quoted name never is to Postgres. It reads the field.
    expect(check(`select "current_schema" from f2`)).toBe(`select "current_schema" from f2`);
    expect(check(`select "system_user", "current_catalog" from f2 where "current_schema" is not null order by "system_user"`)).toContain(`"current_catalog"`);
    expect(check(`select f2."current_schema", f."system_user" from f2 join f2 f on f.id = f2.id`)).toContain(`f."system_user"`);
    expect(check(`select q."current_schema" from (select "current_schema" from f2) q`)).toContain(`q."current_schema"`);
    // After a dot Postgres reads the word as a name, quoted or not; the parser reads system_user so too.
    expect(check("select f2.system_user from f2")).toBe("select f2.system_user from f2");
  });

  it("refuses the field's name where the statement also writes the word without quotes, and says what is true", () => {
    // The tree does not say which spelling a bare name had; the statement's text does.
    const reason = (word: string): RegExp => new RegExp(`${word} is not allowed in sql_select without quotes: .*to read a column called ${word}, write it in double quotes \\("${word}"\\) everywhere in the statement`);
    expect(() => check(`select "current_schema", current_schema from f2`)).toThrow(reason("current_schema"));
    expect(() => check(`select "current_schema" from f2 where v = current_schema`)).toThrow(reason("current_schema"));
    expect(() => check(`select "system_user" from f2 where system_user is not null`)).toThrow(reason("system_user"));
    expect(() => check("select system_user from f2")).toThrow(/system_user is not allowed in sql_select without quotes: Postgres reads it as a call to the function system_user\(\), which is not on the list/);
    expect(() => check(`select "current_catalog" from f2 where CURRENT_CATALOG = 'x'`)).toThrow(/Postgres reads it as a value of its own/);
    // Without quotes Postgres reads the value, not the field: accepted as the value it is.
    expect(check("select current_schema from f2")).toBe("select current_schema from f2");
  });

  it("still accepts the values themselves where Postgres reads them as values", () => {
    expect(check("select current_date as d, current_schema as s, user as u, current_user as cu, session_user as su")).toContain("current_date");
    expect(check("select t.v from t where t.created_at < current_timestamp and t.v is not null")).toContain("current_timestamp");
    expect(check(`select true as yes, false as no, null as nothing`)).toContain("null as nothing");
  });
});
