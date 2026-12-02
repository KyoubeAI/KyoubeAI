import { DataError } from "./errors.js";

/**
 * A bound on the structure of a statement's text (1.19.0), the last step of sql_select's
 * validator before the statement is parsed.
 *
 * Why. The validator reads a statement with pgsql-ast-parser, whose parser (an Earley parser) is
 * not linear in the text. Measured (tests/unit/sql-parse-cost.spec.ts keeps a short form of the
 * sweep): a comma list inside a subquery that stands in an expression costs the cube of its
 * length (800 items, 1.7 kB: 5 s and 0.8 GB), an IN list and a chain of UNIONs the square, and
 * the rest grows with the number of words and symbols. So this counts those, from the text alone,
 * and refuses a statement over any of them before it is parsed: it costs a few microseconds a
 * character and nothing more.
 *
 * It is not what keeps the plugin's event loop free: the parser also has inputs it reads two ways,
 * and a handful of those in one statement double its work each (twenty copies of `exists (select
 * 1, 1)`, 0.5 kB, would take seconds and gigabytes), and nobody can list them all. That is
 * sql-parse-pool.ts: the product parses in a thread of its own, with a limit on its time and its
 * memory. These bounds keep honest statements well inside that limit, and give a statement that
 * is merely too long an answer that says what to shorten.
 *
 * It runs after assertLexicallySafe, so the text holds only what that accepts: quoted strings and
 * names, plain names, decimal numbers, `$n`, and printable ASCII punctuation; no comments.
 */

/** Words and symbols in one statement: names, numbers, strings, parameters, each bracket and comma, each run of operator characters. */
export const MAX_TOKENS = 2_500;
/** How deep parentheses and square brackets may nest. */
export const MAX_NESTING = 64;
/** Items in the comma lists of one level: of the statement itself, or of one pair of brackets (an IN list, a function's arguments, a row of VALUES, a subquery in FROM or WITH). */
export const MAX_LIST_ITEMS = 1_000;
/**
 * Commas at the own level of every subquery that stands in an expression (`exists (select …)`,
 * `x in (select …)`, `(select …) = 1`, a scalar subquery in a select list), all of them together:
 * between the items of their select lists, GROUP BY and ORDER BY. This is where the parser's cost
 * is the cube of a list's length, and a sum bounds the cubes by one list's. A subquery in FROM or in
 * WITH (`from (select …) q`, `w as (select …)`) is not one of these: the parser reads it in step
 * with its length. Which is which is told by the word before the bracket.
 */
export const MAX_EXPRESSION_SUBQUERY_COMMAS = 100;
/** UNION, INTERSECT and EXCEPT in one statement, at all levels together. */
export const MAX_SET_OPERATIONS = 64;

export interface StatementStructure {
  tokens: number;
  nesting: number;
  /** The most comma-separated items at one level. */
  listItems: number;
  /** The commas at the own level of the subqueries in expressions, in all. */
  expressionSubqueryCommas: number;
  setOperations: number;
}

const SUBQUERY_WORDS = new Set(["select", "with", "values"]);
/** The words a bracket follows when what it holds is a table: a subquery in FROM, or a WITH query's body. */
const BEFORE_A_TABLE = new Set(["from", "join", "lateral", "as", "materialized"]);
const SET_OPERATIONS = new Set(["union", "intersect", "except"]);
const OPERATOR = /[+\-*/<>=~!@#%^&|?:]/;

/**
 * Counts what the bounds are about. `sql` must have passed assertLexicallySafe; text that has not
 * is still counted without failing (a quote left open runs to the end).
 */
export function statementStructure(sql: string): StatementStructure {
  const found: StatementStructure = { tokens: 0, nesting: 0, listItems: 1, expressionSubqueryCommas: 0, setOperations: 0 };
  /** One entry for each open bracket, and the statement itself first: the commas at that level, whether it is a subquery in an expression, and whether its first token is still to come. */
  const levels: Array<{ commas: number; expression: boolean; first: boolean; afterTable: boolean }> = [{ commas: 0, expression: false, first: false, afterTable: false }];
  const close = (): void => {
    const level = levels.pop()!;
    found.listItems = Math.max(found.listItems, level.commas + 1);
    if (level.expression) found.expressionSubqueryCommas += level.commas;
  };
  /** The token before the one being read, in lower case: what a bracket follows. */
  let before = "";
  let index = 0;
  while (index < sql.length) {
    const ch = sql[index]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      index += 1;
      continue;
    }
    found.tokens += 1;
    const level = levels[levels.length - 1]!;
    const first = level.first;
    level.first = false;
    if (ch === "'" || ch === '"') {
      // To the closing quote; a doubled quote is part of the string.
      let next = index + 1;
      while (next < sql.length) {
        if (sql[next] === ch) {
          if (sql[next + 1] === ch) next += 2;
          else break;
        } else next += 1;
      }
      index = next + 1;
    } else if (/[A-Za-z_]/.test(ch)) {
      let next = index + 1;
      while (next < sql.length && /[A-Za-z0-9_]/.test(sql[next]!)) next += 1;
      const word = sql.slice(index, next).toLowerCase();
      if (first && SUBQUERY_WORDS.has(word) && !level.afterTable) level.expression = true;
      if (SET_OPERATIONS.has(word)) found.setOperations += 1;
      before = word;
      index = next;
      continue;
    } else if (/[0-9$.]/.test(ch) && (ch !== "." || /[0-9]/.test(sql[index + 1] ?? ""))) {
      let next = index + 1;
      while (next < sql.length && /[0-9.]/.test(sql[next]!)) next += 1;
      index = next;
    } else if (ch === "(" || ch === "[") {
      levels.push({ commas: 0, expression: false, first: true, afterTable: BEFORE_A_TABLE.has(before) });
      found.nesting = Math.max(found.nesting, levels.length - 1);
      index += 1;
    } else if (ch === ")" || ch === "]") {
      // A bracket that closes nothing is the parser's to refuse.
      if (levels.length > 1) close();
      index += 1;
    } else if (ch === ",") {
      level.commas += 1;
      index += 1;
    } else if (OPERATOR.test(ch)) {
      let next = index + 1;
      while (next < sql.length && OPERATOR.test(sql[next]!)) next += 1;
      index = next;
    } else {
      index += 1;
    }
    before = ch;
  }
  while (levels.length > 0) close();
  return found;
}

/** Throws DataError("invalid", …) when `sql` is over a bound, naming it and what to shorten. */
export function assertWithinStructure(sql: string): void {
  const found = statementStructure(sql);
  const count = (n: number): string => n.toLocaleString("en-US");
  if (found.tokens > MAX_TOKENS) {
    throw new DataError("invalid", `the statement is too long for sql_select: it has ${count(found.tokens)} words and symbols, and ${count(MAX_TOKENS)} are allowed. Split it into several statements, and pass a long list of values as one array parameter (x = any($1::text[]))`);
  }
  if (found.nesting > MAX_NESTING) {
    throw new DataError("invalid", `the statement nests brackets ${count(found.nesting)} deep, and ${count(MAX_NESTING)} are allowed. Write the inner parts as WITH queries, or drop brackets that group nothing`);
  }
  if (found.expressionSubqueryCommas > MAX_EXPRESSION_SUBQUERY_COMMAS) {
    throw new DataError("invalid", `the subqueries inside the statement's conditions and expressions hold ${count(found.expressionSubqueryCommas)} commas between them (in their select lists, GROUP BY and ORDER BY), and ${count(MAX_EXPRESSION_SUBQUERY_COMMAS)} are allowed. Shorten those lists, or move such a subquery into a WITH query and join it`);
  }
  if (found.listItems > MAX_LIST_ITEMS) {
    throw new DataError("invalid", `a list in the statement has ${count(found.listItems)} items, and ${count(MAX_LIST_ITEMS)} are allowed in one list. Pass a list of values as one array parameter (x = any($1::text[]))`);
  }
  if (found.setOperations > MAX_SET_OPERATIONS) {
    throw new DataError("invalid", `the statement combines ${count(found.setOperations + 1)} SELECTs with UNION, INTERSECT or EXCEPT, and ${count(MAX_SET_OPERATIONS + 1)} are allowed. Split it into several statements`);
  }
}
