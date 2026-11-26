import { parse } from "pgsql-ast-parser";
import { describe, expect, it } from "vitest";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { assertLexicallySafe } from "../../src/data/sql-lexical.js";

/**
 * Layer one of sql_select's isolation (1.19.0), tested with layer two out of the picture: these
 * run the validator only. Each statement below hides a call Postgres would make (pg_sleep stands
 * for any disallowed function), or a reference it would resolve, inside text that pgsql-ast-parser
 * may take for a literal or a comment, and each must be refused before the parser is asked.
 * Postgres's own reading of statements like these is checked against a real server in
 * tests/integration/sql-differential.spec.ts.
 */
const TABLES = ["contacts", "deals", "t"];
const check = (sql: string): string => assertReadOnlySelect(sql, { allowedTables: TABLES });

/** What the parser alone (the pre-1.19 validator) sees: whether its tree mentions the hidden name at all. */
function parserSees(sql: string, name: string): boolean {
  return JSON.stringify(parse(sql)).includes(name);
}

describe("assertLexicallySafe: what the parser and Postgres read differently is refused", () => {
  it("refuses block comments anywhere, the 1.18 hole among them, inside quotes too", () => {
    // The parser is fooled by both of these: its tree holds no pg_sleep, Postgres runs it.
    const nested = "select 1 as a /* /* */ , '*/ , pg_sleep(1) as s --' as b";
    const quoteInComment = "select 1 as a /* ' */ , pg_sleep(1) as s /* ' */";
    expect(parserSees(nested, "pg_sleep")).toBe(false);
    expect(parserSees(quoteInComment, "pg_sleep")).toBe(false);
    for (const sql of [
      nested,
      quoteInComment,
      "select 1 as a /* /* */ , '*/ from c_other.t --' as b",
      "select 1 as a /* /* */ , '*/ , (select count(*) from pg_class) as k --' as b",
      "select 1 /* plain */",
      "select '/* inside a string */' as a",
      'select 1 as "/*"',
    ]) {
      expect(() => check(sql), sql).toThrow("comments are not accepted: remove the /* */ comment");
    }
  });

  it("refuses -- comments outside quotes, wherever the parser and Postgres would end them", () => {
    // Postgres ends a -- comment at a line feed or carriage return only; the parser also ends one
    // at U+2028/U+2029. With pgsql-ast-parser@12.0.2 that makes the parser see more than Postgres
    // runs, never less, but a comment is refused rather than trusted to stay that way.
    for (const sql of [
      "select 1 as a -- x\u2028, pg_sleep(1) as s",
      "select 1 as a --\r, pg_sleep(1) as s",
      "select 1 as a --\n, 2 as b",
      "select 1; -- trailing",
      "select 1 --",
    ]) {
      expect(() => check(sql), JSON.stringify(sql)).toThrow("comments are not accepted: remove the -- comment");
    }
  });

  it("refuses dollar quoting and $ inside a name, keeping $n parameters", () => {
    for (const sql of [
      "select $$x$$ as a, pg_sleep(1) as s",
      "select $a$ , pg_sleep(1) as s , $a$",
      "select $1$$ , pg_sleep(1) as s , $$",
      "select 1 as a$$ , pg_sleep(1) as s , 1 as b$$",
      "select a$1 from t",
      "select $ as a",
    ]) {
      expect(() => check(sql), sql).toThrow(/dollar quoting|\$ is not accepted inside a name/);
    }
    expect(check("select name from contacts where name = $1 or id = $10")).toBe("select name from contacts where name = $1 or id = $10");
  });

  it("refuses E'…' escape strings, whose backslash escapes and continuation lines the parser reads differently", () => {
    for (const sql of [
      "select e'\\'' as a",
      "select E'x\\' , pg_sleep(1) as s --' as a",
      "select e'\\\\' , pg_sleep(1) as s",
      "select e'x'\n'\\' , 1 as y, ' , pg_sleep(1) as s",
    ]) {
      expect(() => check(sql), JSON.stringify(sql)).toThrow("E'…', U&'…', B'…', X'…' and N'…' strings are not accepted");
    }
  });

  it("refuses Unicode-escape strings and names, with or without UESCAPE", () => {
    for (const sql of [
      "select U&'d\\0061t' as a",
      "select u&'!0027' UESCAPE '!' , pg_sleep(1) as s",
      'select U&"d\\0061t" from t',
    ]) {
      expect(() => check(sql), sql).toThrow(/must not follow a letter, digit, _, \$ or & directly/);
    }
  });

  it("refuses bit, hex and national strings, which the parser reads as a cast of a plain string", () => {
    // pgsql-ast-parser reads x'…' as ''::x and n'…' as ''::n; Postgres reads a hex bit string
    // (no '' inside it) and a national character string.
    for (const sql of [
      "select x'' , pg_sleep(1) as s , '' as z",
      "select X'1''2' , pg_sleep(1) as s, '' as z",
      "select b'' as a",
      "select B'1''' , pg_sleep(1) as s",
      "select n'a''' , pg_sleep(1) as s",
      "select N'x' as a",
    ]) {
      expect(() => check(sql), sql).toThrow("E'…', U&'…', B'…', X'…' and N'…' strings are not accepted");
    }
  });

  it("refuses a type name written against its literal, and accepts it with a space", () => {
    expect(() => check("select date'2024-01-01' as d")).toThrow("a type name needs a space before its literal");
    expect(check("select date '2024-01-01' as d")).toBe("select date '2024-01-01' as d");
    expect(check("select interval '1 day' as i")).toBe("select interval '1 day' as i");
  });

  it("refuses two strings that Postgres would join across a line break", () => {
    for (const sql of ["select 'a'\n'b' as z", "select 'a' \r\n  'b' as z", "select 'a'\n' , pg_sleep(1) as s , ' as z"]) {
      expect(() => check(sql), JSON.stringify(sql)).toThrow("two quoted strings separated by a line break");
    }
    // On one line Postgres does not join them (a syntax error in both), and || is the way to write it.
    expect(check("select 'a' || 'b' as z")).toBe("select 'a' || 'b' as z");
    expect(check("select 'a',\n'b'")).toBe("select 'a',\n'b'");
  });

  it("reads doubled quotes in strings and names exactly as Postgres does", () => {
    expect(check("select 'it''s' as a, '''' as q")).toBe("select 'it''s' as a, '''' as q");
    expect(check('select "a""b" from t')).toBe('select "a""b" from t');
    expect(check("select 'a--b' as c, '*/' as d, 'x;y' as e")).toBe("select 'a--b' as c, '*/' as d, 'x;y' as e");
    expect(check("select '$$' as d, '$a$' as e, '\"' as f, 'U&' as g")).toBe("select '$$' as d, '$a$' as e, '\"' as f, 'U&' as g");
    // A backslash is an ordinary character of a plain string (standard_conforming_strings, which
    // the statement's transaction pins on): regular expressions and LIKE patterns keep working.
    expect(check("select regexp_replace(name, '\\s+', ' ', 'g') from contacts where name like '50\\%'")).toContain("'\\s+'");
    // So this is one string, a backslash, and then a call, exactly as Postgres reads it.
    expect(() => check("select 'a\\' , pg_sleep(1) as s")).toThrow('function "pg_sleep" is not allowed');
  });

  it("refuses unclosed quotes", () => {
    expect(() => check("select 'abc")).toThrow("a quoted string is not closed");
    expect(() => check('select "abc')).toThrow("a quoted name is not closed");
    expect(() => check("select 'it''")).toThrow("a quoted string is not closed");
  });

  it("refuses control characters anywhere, the null byte included, and keeps tab, line feed and carriage return", () => {
    for (const sql of ["select 1 as a\u0000, pg_sleep(1) as s", "select '\u0000' as a", "select 1\u000b", "select 1\u000c", "select '\u001b[31m' as a", "select 1\u007f"]) {
      expect(() => check(sql), JSON.stringify(sql)).toThrow("control characters other than tab, line feed and carriage return are not accepted");
    }
    expect(check("select\tname\r\nfrom\ncontacts")).toBe("select\tname\r\nfrom\ncontacts");
  });

  it("refuses characters outside ASCII outside quotes, which Postgres reads as part of a name, and keeps them inside quotes", () => {
    for (const sql of ["select\u00a0pg_sleep(1)", "select 1 as a,\u2003pg_sleep(1) as s", "select 1 as café", "\ufeffselect 1"]) {
      expect(() => check(sql), JSON.stringify(sql)).toThrow("characters outside ASCII are accepted only inside quoted strings and quoted names");
    }
    expect(check("select name from contacts where name = 'José\u00a0Ramírez' or name = '名前'")).toContain("'名前'");
    expect(check('select 1 as "café"')).toBe('select 1 as "café"');
  });

  it("is what assertReadOnlySelect runs first, on the raw text", () => {
    // The lexical refusal comes before the parser's own error for text it cannot read.
    expect(() => check("select 1 as a /* unclosed")).toThrow("comments are not accepted");
    expect(() => assertLexicallySafe("select 1")).not.toThrow();
  });
});
