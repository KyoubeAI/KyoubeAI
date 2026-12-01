/**
 * The one place where sql_select puts its own SQL around a caller's statement (1.19.0).
 *
 * A caller's statement never runs as it stands: it runs as the subquery `kyoube_q` of a statement
 * the plugin writes, which today does one thing, cap the rows (`LIMIT 1001`, one more than is
 * returned, so that a longer result is known to be longer). The reader applies it
 * (src/db/sql-reader.ts), after the validator has accepted the statement and before Postgres
 * analyses and runs it, and nothing else in the plugin wraps a statement.
 *
 * How the wrapper and the statement are told apart, and why the wrapper may hold what a statement
 * may not:
 * - **Postgres analyses exactly the text that runs**, wrapper included (src/db/sql-probe.ts), so the
 *   tree that is judged is the tree of the statement that runs, not of a part of it.
 * - **The statement is shown to be one whole statement on its own first.** Postgres prepares the
 *   caller's statement alone before it is put into the wrapper. A text that is one complete statement
 *   has balanced parentheses and no second command, so between the wrapper's `(` and `)` it can only
 *   be that statement: it cannot close the wrapper's subquery and write a part of the wrapper itself.
 * - **The judge knows where the statement is by position, not by anything the statement says**
 *   (src/data/sql-judge.ts): the wrapper's own query levels are walked from the top, and the one
 *   range table entry there that is a subquery called STATEMENT_ALIAS is the statement. A statement
 *   that calls a relation of its own `kyoube_q` is already inside, where that changes nothing.
 * - **Inside the statement the caller's lists hold**, and one rule more: nothing in it may refer
 *   to a query level above its own top (a column, an aggregate or a WITH query of the wrapper),
 *   so nothing of the wrapper is reachable from the statement, whatever the wrapper holds.
 * - **Outside it, in the wrapper's own levels, the same rules hold plus WRAPPER_FUNCTIONS**: the
 *   functions the wrapper's constant text calls that a caller may not. There may be no parameter
 *   there, and the statement's entry may not be LATERAL.
 *
 * What a wrapper must keep to for this to stay true, when it grows (a result cap by bytes is
 * planned): it is constant text but for values the plugin itself makes (a limit, a random tag); it
 * holds the statement once, on lines of its own, in parentheses, as a FROM item called
 * STATEMENT_ALIAS that is not LATERAL; it has no `$n` of its own; it refers to the statement's
 * result as a whole (`kyoube_q.*`, `kyoube_q`) or by names it gave itself, never by a column name
 * the statement could choose (Postgres reads `kyoube_q.name` as the function call name(kyoube_q)
 * when there is no such column); every other name it declares starts with `kyoube_`, which no
 * table or field can; and every function it calls that is not on the caller's list is named in
 * WRAPPER_FUNCTIONS, each one a decision like an entry of that list.
 */

/** What the wrapper calls the caller's statement. A reserved prefix: no table or field of a company can start with `kyoube_`. */
export const STATEMENT_ALIAS = "kyoube_q";

/** How many rows sql_select returns; the wrapper asks Postgres for one more. */
export const SQL_SELECT_ROW_LIMIT = 1000;

/**
 * Functions the wrapper's own text calls that are not on the caller's list
 * (sql-functions.ts ALLOWED_SQL_FUNCTIONS). None today: the wrapper is a SELECT * with a LIMIT.
 */
export const WRAPPER_FUNCTIONS: ReadonlySet<string> = new Set();

/** The statement that runs for a caller's `statement`: the text Postgres analyses for the judge, and then runs. */
export function wrapStatement(statement: string): string {
  // On its own lines, as it always was (the validator refuses comments since 1.19.0; with it switched off in a test, a line comment ends at the line's end).
  return `SELECT * FROM (\n${statement}\n) AS ${STATEMENT_ALIAS} LIMIT ${SQL_SELECT_ROW_LIMIT + 1}`;
}
