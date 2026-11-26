import { DataError } from "./errors.js";

/**
 * Layer one of `sql_select`'s isolation, as of 1.19.0: what the validator reads must be what
 * Postgres runs.
 *
 * The validator (sql-select.ts) judges a statement by the tree pgsql-ast-parser builds from it, and
 * that parser's lexer does not agree with Postgres's. In every release before 1.19.0 the
 * disagreement about nested block comments let text the parser took for a string literal run in
 * Postgres as SQL (`/* /* *\/ , '*\/ <hidden SQL> --'`). Fixing nested comments alone would leave
 * the next disagreement: the parser also reads `x'…'` and `n'…'` as a cast of a plain string where
 * Postgres reads a bit string and a national string, reads `$$` inside `a$$b$$` as a dollar quote
 * where Postgres reads one name, ends a `--` comment at a different character, and cannot lex
 * `E'\''` at all.
 *
 * So this runs first, on the raw text, and accepts a deliberately small language whose literal and
 * comment boundaries are the same under both lexers: Postgres's own rules (scan.l) for exactly the
 * constructs it accepts, and a refusal for everything else. What it accepts:
 *
 * - **Plain quoted strings** `'…'`, with `''` for a quote inside. Postgres reads a backslash in one
 *   as an ordinary character only while `standard_conforming_strings` is on, so the statement's
 *   transaction pins it on (RecordsService.sqlSelect); the parser reads it the same way.
 * - **Quoted names** `"…"`, with `""` for a quote inside.
 * - **Parameters** `$1`, `$2`, …
 * - Everything else only in printable ASCII, tab, line feed and carriage return.
 *
 * And what it refuses, anywhere a rule names, with the workaround each refusal states:
 *
 * - `/*` anywhere, inside quotes too, and `--` outside quotes: no comments at all.
 * - `$` other than a parameter: no dollar quoting (`$$…$$`, `$tag$…$tag$`), and no `$` inside a
 *   name (Postgres reads `a$1` and `a$$b` as single names).
 * - A quote, `'` or `"`, written directly after a letter, digit, `_`, `$` or `&`: that is how
 *   Postgres spells its other string kinds (`E'…'` escape strings, `U&'…'` and `U&"…"` Unicode
 *   escapes with `UESCAPE`, `B'…'` and `X'…'` bit strings, `N'…'` national strings), and a type
 *   name written against its literal (`date'2024-01-01'`) only differs from the spaced form
 *   (`date '2024-01-01'`, which is accepted) by the missing space.
 * - Two strings separated only by whitespace with a line break: Postgres joins them into one.
 * - A control character other than tab, line feed and carriage return, inside quotes too (the null
 *   byte among them): a value holding one is passed as a parameter.
 * - A character outside ASCII except inside quotes: Postgres reads every such character as part of
 *   a name (a no-break space included), the parser reads some as white space.
 * - A quote that is never closed.
 *
 * Every value a refusal takes away can still be sent, as a `$n` parameter. That this subset really
 * leaves nothing for the two lexers to disagree about is not argued here but tested: the
 * differential suite (tests/integration/sql-differential.spec.ts) asks Postgres itself what each of
 * a few thousand adversarial statements calls and reads, and every one the validator accepts must
 * resolve to nothing outside its lists.
 */

const LINE_BREAK = new Set(["\n", "\r"]);
/** Postgres's `{space}` minus the two control characters (form feed, vertical tab) refused below. */
const SPACE = new Set([" ", "\t", "\n", "\r"]);

/** Postgres's `ident_cont` (scan.l): what continues a name, so a quote or `$` after one is part of a token Postgres reads its own way. */
function continuesName(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function refuse(message: string): never {
  throw new DataError("invalid", `${message} (sql_select accepts a small, unambiguous subset of SQL text; see the Kyoube Data skill)`);
}

function isControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
}

/**
 * Scans a `'…'` string or a `"…"` name from the opening quote at `start`, by Postgres's rules for
 * the plain forms: the same quote twice is one quote of content, anything else is content until the
 * next single one. Returns the index just past the closing quote.
 */
function scanQuoted(sql: string, start: number, quote: "'" | '"'): number {
  let index = start + 1;
  for (;;) {
    if (index >= sql.length) refuse(quote === "'" ? "a quoted string is not closed" : "a quoted name is not closed");
    if (sql[index] === quote) {
      if (sql[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
}

/**
 * Throws DataError("invalid") unless `sql` is inside the lexical subset above. Runs before the
 * parser, on exactly the text that will be run.
 */
export function assertLexicallySafe(sql: string): void {
  // Anywhere, inside quotes too: these two hold whatever the scan below gets wrong.
  if (sql.includes("/*")) refuse("comments are not accepted: remove the /* */ comment, or pass text containing /* as a $n parameter");
  for (let index = 0; index < sql.length; index += 1) {
    if (isControl(sql.charCodeAt(index))) refuse("control characters other than tab, line feed and carriage return are not accepted; pass such a value as a $n parameter");
  }

  let index = 0;
  while (index < sql.length) {
    const ch = sql[index]!;
    const before = index > 0 ? sql[index - 1] : undefined;
    if (ch === "'" || ch === '"') {
      if (continuesName(before) || before === "&") {
        refuse(ch === "'"
          ? "a quoted string must not follow a letter, digit, _, $ or & directly: E'…', U&'…', B'…', X'…' and N'…' strings are not accepted (pass the value as a $n parameter), and a type name needs a space before its literal (date '2024-01-01')"
          : "a quoted name must not follow a letter, digit, _, $ or & directly (U&\"…\" is not accepted)");
      }
      index = scanQuoted(sql, index, ch);
      if (ch === "'") {
        // Postgres joins 'a' <white space with a line break> 'b' into one string.
        let next = index;
        let lineBreak = false;
        while (next < sql.length && SPACE.has(sql[next]!)) {
          if (LINE_BREAK.has(sql[next]!)) lineBreak = true;
          next += 1;
        }
        if (lineBreak && sql[next] === "'") refuse("two quoted strings separated by a line break are joined into one by Postgres; write one string, or join them with ||");
      }
      continue;
    }
    if (ch === "$") {
      if (continuesName(before)) refuse("$ is not accepted inside a name or directly after one; parameters are written $1, $2, … on their own");
      let next = index + 1;
      while (next < sql.length && /[0-9]/.test(sql[next]!)) next += 1;
      if (next === index + 1) refuse("dollar quoting ($$…$$ or $tag$…$tag$) is not accepted; write the text in single quotes, or pass it as a $n parameter");
      index = next;
      continue;
    }
    if (ch === "-" && sql[index + 1] === "-") refuse("comments are not accepted: remove the -- comment");
    if (sql.charCodeAt(index) >= 0x80) refuse("characters outside ASCII are accepted only inside quoted strings and quoted names");
    index += 1;
  }
}
