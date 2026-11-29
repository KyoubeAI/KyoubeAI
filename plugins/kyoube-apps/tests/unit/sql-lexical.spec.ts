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

  it("reads doubled quotes in strings exactly as Postgres does", () => {
    expect(check("select 'it''s' as a, '''' as q")).toBe("select 'it''s' as a, '''' as q");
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

  it("refuses characters outside ASCII outside quoted strings, which Postgres reads as part of a name, and keeps them inside quoted strings", () => {
    for (const sql of ["select\u00a0pg_sleep(1)", "select 1 as a,\u2003pg_sleep(1) as s", "select 1 as café", "\ufeffselect 1"]) {
      expect(() => check(sql), JSON.stringify(sql)).toThrow("characters outside ASCII are accepted only inside quoted strings");
    }
    expect(check("select name from contacts where name = 'José\u00a0Ramírez' or name = '名前'")).toContain("'名前'");
  });

  it("is what assertReadOnlySelect runs first, on the raw text", () => {
    // The lexical refusal comes before the parser's own error for text it cannot read.
    expect(() => check("select 1 as a /* unclosed")).toThrow("comments are not accepted");
    expect(() => assertLexicallySafe("select 1")).not.toThrow();
  });
});

/**
 * The names the validator compares must be the names Postgres resolves (fix round 2 of 1.19.0).
 * Postgres cuts every name to 63 bytes and keeps a quoted name's every byte; pgsql-ast-parser does
 * neither (it trims white space from both ends of every name, keeps "" doubled and never cuts a
 * name), so each statement below names a function, a type or a catalog relation in Postgres's
 * reading and something harmless in the validator's. The pre-lexer accepts only names both read
 * byte for byte the same; the round trip through a real server is
 * tests/integration/sql-identifiers.spec.ts.
 */
describe("assertLexicallySafe: names are accepted only where the parser and Postgres read the same bytes", () => {
  const L = "a".repeat(63);

  it("refuses an unquoted name longer than 63 characters, which Postgres cuts to 63 bytes", () => {
    // Lx and Ly are two names to the validator and one (L) to Postgres, so Lx.pg_sleep was a column
    // of the outer subquery in the validator's reading and pg_sleep(Ly) in Postgres's.
    const truncated = `select (select ${L}x.pg_sleep from generate_series(1,1) ${L}y) as r from (select 1 as pg_sleep) ${L}x`;
    for (const sql of [truncated, `select 1 as ${L}b`, `select ${L}a.n from generate_series(1, 2) as ${L}a(n)`, `with ${"p".repeat(64)} as (select 1 as x) select x from ${"p".repeat(64)}`]) {
      expect(() => check(sql), sql).toThrow("a name longer than 63 characters is not accepted");
    }
    expect(check(`select ${L}.n from generate_series(1, 2) as ${L}(n)`)).toContain(L);
  });

  it("refuses a quoted name with a space at either end, which the parser trims and Postgres keeps", () => {
    for (const sql of [
      'select g.pg_sleep from generate_series(1,1) as g(" pg_sleep")',
      'select g.pg_sleep from generate_series(1,1) as g("pg_sleep ")',
      'with " pg_class" as (select 1 as x) select relname from pg_class',
      'with "pg_settings " as (select 1 as x) select name, setting from pg_settings',
      'select "  " from t',
    ]) {
      expect(() => check(sql), sql).toThrow("must not start or end with a space");
    }
  });

  it("refuses a quoted name holding anything but printable ASCII other than \" and *", () => {
    const e31 = "é".repeat(31);
    for (const sql of [
      'select g.pg_sleep from generate_series(1,1) as g("\tpg_sleep")',
      'select g.pg_sleep from generate_series(1,1) as g(" pg_sleep")',
      'with "\npg_class" as (select 1 as x) select relname from pg_class',
      // 31 two-byte characters are 62 bytes: with one more, Postgres cuts the name to the first 31.
      `select (select "${e31}x".pg_sleep from generate_series(1,1) "${e31}y") as r from (select 1 as pg_sleep) "${e31}x"`,
      'select 1 as "café"',
      'select 1 as "名前"',
      // The parser keeps "" doubled; Postgres reads one ".
      'select "a""b" from t',
      'select 1 as "a*b"',
    ]) {
      expect(() => check(sql), JSON.stringify(sql)).toThrow('a quoted name may hold only printable ASCII characters other than " and *');
    }
  });

  it("refuses an empty quoted name and one longer than 63 characters", () => {
    expect(() => check('select 1 as ""')).toThrow("a quoted name must not be empty");
    expect(() => check(`select 1 as "${"A".repeat(64)}"`)).toThrow("a name longer than 63 characters is not accepted");
    expect(check(`select 1 as "${"A".repeat(63)}"`)).toContain("A".repeat(63));
  });

  it("refuses a number or a parameter written directly against a letter or _, which the parser splits into a value and a name", () => {
    // The parser reads 1e5 as 1 AS e5, 0x10 as 0 AS x10 and 1_000 as 1 AS _000, where Postgres reads
    // one number (and refuses $1abc and 2as).
    for (const sql of ["select 1e5", "select 1.5e3 as n", "select 0x10", "select 0b101", "select 0o17", "select 1_000", "select q._000 from (select 1_000) q", "select $1abc", "select 2as x"]) {
      expect(() => check(sql), sql).toThrow("a number must not be followed directly by a letter or _");
    }
    expect(check("select 1.5 as a, .5 as b, 5. as c, 100000 as d, $1 as e")).toBe("select 1.5 as a, .5 as b, 5. as c, 100000 as d, $1 as e");
  });

  it("accepts the names both read the same: unquoted in any case, quoted printable ASCII", () => {
    // Both lower-case an unquoted name (A to Z only: anything else outside ASCII is refused).
    expect(check("SELECT Name FROM Contacts")).toBe("SELECT Name FROM Contacts");
    for (const sql of ['select 1 as "Total Sales"', 'select "order" from t', "select 1 as \"it's (net) $ #1\"", 'select x."n" from generate_series(1, 2) as x("n")', 'select 1 as "a  b"']) {
      expect(check(sql), sql).toBe(sql);
    }
  });
});
