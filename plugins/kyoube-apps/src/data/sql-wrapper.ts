import { createHash } from "node:crypto";

/**
 * The one place where sql_select puts its own SQL around a caller's statement (1.19.0).
 *
 * A caller's statement never runs as it stands: it runs as the subquery `kyoube_q` of a statement
 * the plugin writes, which caps the result: its rows (`LIMIT 1001`, one more than is returned, so
 * that a longer result is known to be longer) and their bytes (SQL_MAX_BYTES, cappedSelect below).
 * The reader applies it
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
 * What a wrapper must keep to for this to stay true, when it grows (as it did with the result cap by
 * bytes): it is constant text but for values the plugin itself makes (a limit, a tag); it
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

/** sql_select's other bound: the rows it returns add up to at most this many bytes (see cappedSelect). */
export const SQL_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Functions the wrapper's own text calls that are not on the caller's list
 * (sql-functions.ts ALLOWED_SQL_FUNCTIONS): the byte cap's two measures of a row (cappedSelect).
 * `pg_column_size` reads only the value it is given, its size as stored; `octet_length` only the
 * text it is given, its length in bytes. Neither reads the catalog, a setting or another row.
 */
export const WRAPPER_FUNCTIONS: ReadonlySet<string> = new Set(["octet_length", "pg_column_size"]);

/** How many columns of its own the wrapper adds after the caller's (cappedSelect): the running size and the count of crossing rows before. */
export const WRAPPER_COLUMNS = 2;

/**
 * The caller's statement (as the validator accepted it), wrapped so that the database itself bounds
 * what it sends: at most SQL_SELECT_ROW_LIMIT + 1 rows (the extra one only says there were more),
 * and of those the longest leading run, in the statement's own order, whose sizes add up to at most
 * SQL_MAX_BYTES. A row's size is the larger of its stored size (`pg_column_size`) and the length of
 * its text: a value stored compressed counts at what it becomes once sent.
 *
 * The statement's rows are read no further than the one after the cut. A first window adds up the
 * sizes of the rows before each one (`bytes` adds the row's own); a second counts the rows before
 * each one that crossed the cap (`past`), and the outer `past < 1` on that count, which only grows,
 * becomes the second window's run condition: the first row with a crossing row before it ends the scan, so
 * a statement of many large rows makes, sizes and renders only its first few, and rows past the cut
 * are never computed, as rows past the row limit never were (a statement that would fail on one of
 * them answers its first rows). The count is `count(*) FILTER (…)`, not `count(CASE … END)`: Postgres
 * 16 takes a run condition from `count(*)` alone (its support function), and only 17 from
 * `count(expression)`; on 16 the other form became a filter over every row up to the 1,001st. Both
 * frames end a row before the current one, so neither window reads ahead. Turning a row into text costs far more than reading its stored size, so a row over the cap
 * as stored keeps its stored size and is never rendered; a row over the cap loses its data before
 * the windows, so a single huge value costs one size check and is never carried or sent.
 *
 * The caller's columns travel one by one, as `kyoube_q.*` gives them, so they keep their names,
 * order and types whatever they are called, and each costs the same however wide the row (taken
 * apart from one whole-row value, each column is found by walking the row from its start, so a row's
 * cost grows with the square of its width; and a field of a row value, `(r).*`, is a construct the
 * judge refuses). The whole row is formed only to be measured, as `kyoube_l.*`, never a bare
 * `kyoube_l`: a bare name means a column of that name first, and the caller may have one; a
 * qualified star always means the relation. The wrapper's two columns of its own, the running size
 * and the count of crossing rows before, come last under names made from `tag`, which no statement
 * can know or use; every other name the wrapper declares starts with `kyoube_` and belongs to a
 * relation of its own that holds no caller column. The windows have no ORDER BY or PARTITION BY, so
 * they add no sort, and the lateral joins are nested loops over their left side, which keeps the
 * statement's order. The one row (if any) that crossed the cap is sent with every column null, its
 * size included; every row returned has its size. The two leave room for 1,662 of the caller's
 * columns, of the 1,664 a Postgres row can hold.
 *
 * The statement goes on lines of its own, so a line comment inside it can never swallow what follows.
 * Each `OFFSET 0` keeps a size a step of its own, so the planner cannot merge it into the step above
 * and compute it twice. The statement's FROM item `kyoube_q` is not LATERAL, and nothing of the
 * wrapper's but `LIMIT` stands at its level.
 */
export function cappedSelect(statement: string, tag: string): string {
  if (!/^[0-9a-f]{16}$/.test(tag)) throw new Error("the wrapper's tag is 16 hexadecimal digits");
  const cap = SQL_MAX_BYTES;
  const before = "ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING";
  const bytes = `kyoube_${tag}_b`;
  const past = `kyoube_${tag}_p`;
  return [
    "SELECT kyoube_k.* FROM (",
    `  SELECT kyoube_c.*, count(*) FILTER (WHERE kyoube_c.${bytes} > ${cap}) OVER (${before}) AS ${past} FROM (`,
    `    SELECT kyoube_e.*, coalesce(sum(kyoube_n.kyoube_size) OVER (${before}), 0) + kyoube_n.kyoube_size AS ${bytes} FROM (`,
    `      SELECT ${STATEMENT_ALIAS}.* FROM (`,
    statement,
    `      ) AS ${STATEMENT_ALIAS} LIMIT ${SQL_SELECT_ROW_LIMIT + 1}`,
    "    ) AS kyoube_l",
    `    CROSS JOIN LATERAL (SELECT CASE WHEN kyoube_m.kyoube_stored > ${cap} THEN kyoube_m.kyoube_stored`,
    "      ELSE greatest(kyoube_m.kyoube_stored, octet_length(CAST(kyoube_l.* AS text))) END AS kyoube_size",
    "      FROM (SELECT pg_column_size(kyoube_l.*) AS kyoube_stored OFFSET 0) AS kyoube_m OFFSET 0) AS kyoube_n",
    `    LEFT JOIN LATERAL (SELECT kyoube_l.* WHERE kyoube_n.kyoube_size <= ${cap}) AS kyoube_e ON true`,
    "  ) AS kyoube_c",
    `) AS kyoube_b LEFT JOIN LATERAL (SELECT kyoube_b.* WHERE kyoube_b.${bytes} <= ${cap}) AS kyoube_k ON true`,
    `WHERE kyoube_b.${past} < 1`,
  ].join("\n");
}

/**
 * The tag of a statement's wrapper: the first 16 hex digits of the SHA-256 of the statement's text.
 * Made by the plugin, the same for the text Postgres analyses and the text that runs, and one no
 * statement can hold (it would have to contain its own digest), so no column of the statement can
 * have the wrapper's names.
 */
export function wrapperTag(statement: string): string {
  return createHash("sha256").update(statement).digest("hex").slice(0, 16);
}

/** The statement that runs for a caller's `statement`: the text Postgres analyses for the judge, and then runs. */
export function wrapStatement(statement: string): string {
  return cappedSelect(statement, wrapperTag(statement));
}
