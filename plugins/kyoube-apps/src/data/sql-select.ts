import {
  astVisitor,
  parse,
  parseWithComments,
  type DataTypeDef,
  type ExprCall,
  type ExprCast,
  type PGComment,
  type QNameAliased,
  type SelectFromStatement,
  type Statement,
  type WithRecursiveStatement,
  type WithStatement,
} from "pgsql-ast-parser";
import type { SqlParsePool } from "./sql-parse-pool.js";
import { assertWithinStructure } from "./sql-structure.js";
import { assertWithinShape } from "./sql-shape.js";
import { DataError } from "./errors.js";
import { assertFromItemsAreNamed, assertNoValueKeywordNames, assertReferencesAreColumns } from "./sql-columns.js";
import { ALLOWED_CAST_TYPES, ALLOWED_QUOTED_CAST_TYPES, ALLOWED_SQL_FUNCTIONS, SQL_CALL_CONSTRUCTS } from "./sql-functions.js";
import { assertLexicallySafe } from "./sql-lexical.js";

const MAX_SQL_LENGTH = 20_000;
const REFERENCE_HINT = "SQL may reference only this company's tables by bare name";

/**
 * A locking clause (FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE / FOR KEY SHARE) anywhere in the
 * tree, at any depth. The parser hangs `for` on the `select` node that carries it, so a subquery
 * in FROM (`select * from (select id from t for update) x`), one inside an `IN (…)`, or a CTE body
 * each keep their own — and checking only the statement handed in would let those through to
 * Postgres, which refuses them in a READ ONLY transaction. The caller would then see a mapped
 * driver error instead of `invalid`, which is a worse answer to the same question.
 *
 * Called once per statement, from `assertReadOnlySelect`.
 */
function hasLockingClause(node: unknown): boolean {
  if (Array.isArray(node)) return node.some((item) => hasLockingClause(item));
  if (typeof node !== "object" || node === null) return false;
  const record = node as Record<string, unknown>;
  if (record.type === "select" && record.for !== undefined && record.for !== null) return true;
  for (const [key, value] of Object.entries(record)) {
    if (key === "_location") continue;
    if (hasLockingClause(value)) return true;
  }
  return false;
}

function isReadOnly(statement: Statement): boolean {
  switch (statement.type) {
    // This parser has no SELECT ... INTO support (that input fails to parse before
    // reaching here), so the only way a "select" node stops being read-only is a
    // locking clause — settled for every depth by `hasLockingClause`, which
    // `assertReadOnlySelect` runs once over the whole tree before calling this.
    case "select":
      return true;
    case "union":
    case "union all":
      return isReadOnly(statement.left) && isReadOnly(statement.right);
    case "with":
      return statement.bind.every((cte) => isReadOnly(cte.statement)) && isReadOnly(statement.in);
    case "with recursive":
      return isReadOnly(statement.bind) && isReadOnly(statement.in);
    case "values":
      return true;
    default:
      return false;
  }
}

/**
 * pgsql-ast-parser@12.0.2's statement `_location.end` is unreliable in more than one way: it
 * lands before one or more trailing `)` on a bare parenthesised expression, and separately it
 * lands before a trailing *implicit* alias ("select * from t s" reports `end` right after "t",
 * not after "s" — "select 1 garbage" is the same bug on a column alias: "garbage" is a real,
 * parsed `AS garbage`, just not counted in the location span). Rather than patch each such shape
 * individually, this ignores the statement's own `_location.end` for the upper bound entirely.
 * It starts from the true end of the input and peels off only what is unambiguously trivia — a
 * comment with a known-exact `_location` (from `parseWithComments`), or a single trailing
 * whitespace/`;` character — stopping the instant neither applies. Whatever remains is real
 * statement content, whatever this parser's location bug says about it; genuinely invalid
 * trailing text (e.g. a second bare word with no comma/AS) fails to parse at all, so it never
 * reaches this function in the first place.
 */
function peelTrailingTrivia(sql: string, comments: readonly PGComment[]): number {
  let end = sql.length;
  for (;;) {
    const comment = comments.find((c) => c._location !== undefined && c._location.end === end);
    if (comment) {
      end = comment._location!.start;
      continue;
    }
    if (end > 0 && /[\s;]/.test(sql[end - 1]!)) {
      end -= 1;
      continue;
    }
    return end;
  }
}

interface CollectedNodes {
  tables: QNameAliased[];
  calls: ExprCall[];
  casts: ExprCast[];
}

/**
 * Every `{ type: "table" }`, `{ type: "call" }` and `{ type: "cast" }` node in the AST, wherever
 * it sits. Used only to cross-check the visitor pass below: a node the visitor never reported is
 * one the parser's own traversal does not reach, and an unchecked reference, call or cast must
 * fail closed rather than run.
 */
function collectNodes(node: unknown, out: CollectedNodes): void {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const record = node as Record<string, unknown>;
  if (record.type === "table" && typeof record.name === "object" && record.name !== null) out.tables.push(record.name as QNameAliased);
  if (record.type === "call" && typeof record.function === "object" && record.function !== null) out.calls.push(record as unknown as ExprCall);
  if (record.type === "cast" && typeof record.to === "object" && record.to !== null) out.casts.push(record as unknown as ExprCast);
  for (const [key, value] of Object.entries(record)) {
    if (key !== "_location") collectNodes(value, out);
  }
}

function qualifiedName(qname: { schema?: string; name: string }): string {
  return qname.schema === undefined ? qname.name : `${qname.schema}.${qname.name}`;
}

/**
 * Accepts a cast only to a type on the list (sql-functions.ts ALLOWED_CAST_TYPES), or to an array of
 * one, at any depth: `v::numeric(10, 2)`, `CAST(v AS text[])`, `date '2024-01-01'` and
 * `v::"timestamptz"` alike, and nothing written with a schema. Until fix round 2 of 1.19.0 this was
 * a blocklist of the OID alias types (ruling P4-R11), which knew `regclass[]` but not `_regclass`.
 * A type name called as a function (`text(v)`, `regclass('x')`) is a call, and refused by the
 * function list.
 */
function assertAllowedCastType(to: DataTypeDef): void {
  if (to.kind === "array") {
    assertAllowedCastType(to.arrayOf);
    return;
  }
  const allowed = to.schema === undefined && (to.doubleQuoted ? ALLOWED_QUOTED_CAST_TYPES.has(to.name) : ALLOWED_CAST_TYPES.has(to.name));
  if (!allowed) {
    throw new DataError("invalid", `cast to "${qualifiedName(to)}" is not allowed in sql_select: it may cast to text, varchar, char, smallint, integer, bigint, numeric, real, double precision, boolean, date, time, timetz, timestamp, timestamptz, interval, json, jsonb, uuid and bytea, and arrays of them written with [] (text[], not _text), without a schema`);
  }
}

/** Interval fields: after an interval type Postgres reads them as a restriction of the interval, the parser as a column alias. */
const INTERVAL_FIELDS = new Set(["year", "month", "day", "hour", "minute", "second"]);

/**
 * `v::interval day` and `interval '1' day` are an interval restricted to days, in a column called
 * "interval", to Postgres, and a column called "day" to pgsql-ast-parser, so `q.day` over such a
 * subquery was a column only in the validator's reading. The tree does not say whether `AS` was
 * written, so `v::interval as day` is refused too; any other alias works.
 */
function assertNoIntervalFieldAlias(node: SelectFromStatement): void {
  for (const column of node.columns ?? []) {
    if (!column.alias || !INTERVAL_FIELDS.has(column.alias.name)) continue;
    const expr = column.expr;
    if (expr.type === "cast" && expr.to.kind !== "array" && expr.to.name === "interval") {
      throw new DataError("invalid", `an interval followed by year, month, day, hour, minute or second is read by Postgres as the interval's fields, not as the alias "${column.alias.name}"; write the interval in one string (interval '1 day') and give the column another name`);
    }
  }
}

/**
 * Ruling P2-R28: rejects the statement unless every table it references is one of the company's
 * own active tables, named without a schema. `pg_catalog` is implicitly first on every
 * search_path, so rejecting qualified names alone would still leave a bare `pg_class` (and every
 * other catalog relation) readable by the company role — hence an allowlist of bare names, not
 * a blocklist of schemas.
 *
 * Ruling P4-R11 closes the same hole on the two other ways a statement can reach past its own
 * tables: an unqualified *function* name resolves against `pg_catalog` too (`pg_read_file`,
 * `current_setting`, `pg_relation_size`), and a cast to an OID alias type turns a string into a
 * catalog identifier. So every `call` must name an allowlisted function (a table function like
 * `from generate_series(1, 3) as g` is a call, not a table reference, and is allowlisted by name like
 * any other), and every `cast` must target a type on the cast list (`assertAllowedCastType`).
 *
 * CTE names are tracked per scope rather than collected up front, because a CTE only shadows a
 * real table inside the query that binds it: in
 * `select * from pg_class where 1 = (with pg_class as (select 1) select 1)` the outer reference
 * is the catalog, and a non-recursive CTE body cannot see a sibling declared after it either.
 *
 * A CTE shadows a name here exactly when it does in Postgres only because the two read every
 * accepted name the same (sql-lexical.ts): in every release before 1.19.0,
 * `with " pg_class" as (select 1 as x) select relname from pg_class` was a CTE named `pg_class` to
 * this parser, which trims the spaces, and the catalog relation to Postgres.
 */
function assertAllowedReferences(statement: Statement, allowed: ReadonlySet<string>): void {
  const scopes: Array<Set<string>> = [];
  const checked = new Set<unknown>();
  const check = (ref: QNameAliased): void => {
    checked.add(ref);
    if (ref.schema !== undefined) throw new DataError("invalid", `${REFERENCE_HINT}; remove the schema prefix from "${ref.schema}.${ref.name}"`);
    if (scopes.some((scope) => scope.has(ref.name))) return;
    if (!allowed.has(ref.name)) throw new DataError("invalid", `${REFERENCE_HINT}; unknown table "${ref.name}"`);
  };
  const checkCall = (node: ExprCall): void => {
    checked.add(node);
    const { schema, name } = node.function;
    if (schema === undefined && (ALLOWED_SQL_FUNCTIONS.has(name) || SQL_CALL_CONSTRUCTS.has(name))) return;
    throw new DataError("invalid", `function "${qualifiedName(node.function)}" is not allowed in sql_select`);
  };
  const checkCast = (node: ExprCast): void => {
    checked.add(node);
    assertAllowedCastType(node.to);
  };

  // Verified against pgsql-ast-parser@12.0.2: the default traversal reports `tableRef` for FROM
  // (including comma-separated and every JOIN), subqueries in the select list, WHERE (IN /
  // EXISTS / ANY / scalar), GROUP BY, HAVING, ORDER BY, LIMIT, CASE, CAST, ARRAY(...), FILTER,
  // WITHIN GROUP and VALUES, for CTE bodies and both branches of UNION [ALL], and for LATERAL
  // subqueries in both the comma and JOIN forms. It does *not* descend into DISTINCT ON or the
  // OVER (PARTITION BY / ORDER BY) window clause, which are walked explicitly below; INTERSECT
  // and EXCEPT have no grammar in this parser at all, so they never parse.
  const visitor = astVisitor((v) => ({
    tableRef: (ref: QNameAliased) => check(ref),
    with: (node: WithStatement) => {
      const scope = new Set<string>();
      scopes.push(scope);
      // Each binding is visited before its own name is in scope: Postgres resolves a
      // non-recursive CTE body against the CTEs declared *before* it only.
      for (const bound of node.bind) {
        v.statement(bound.statement);
        scope.add(bound.alias.name);
      }
      v.statement(node.in);
      scopes.pop();
    },
    withRecursive: (node: WithRecursiveStatement) => {
      scopes.push(new Set([node.alias.name]));
      v.statement(node.bind);
      v.statement(node.in);
      scopes.pop();
    },
    selection: (node: SelectFromStatement) => {
      assertNoIntervalFieldAlias(node);
      v.super().selection(node);
      if (Array.isArray(node.distinct)) for (const expr of node.distinct) v.expr(expr);
    },
    call: (node: ExprCall) => {
      checkCall(node);
      v.super().call(node);
      for (const expr of node.over?.partitionBy ?? []) v.expr(expr);
      for (const item of node.over?.orderBy ?? []) v.expr(item.by);
    },
    cast: (node: ExprCast) => {
      checkCast(node);
      v.super().cast(node);
    },
  }));
  visitor.statement(statement);

  // Defense in depth, in the same spirit as the round-trip guard below: if the traversal above
  // ever misses a position (a parser upgrade, or a shape not enumerated here), refuse the
  // statement instead of running an unchecked reference, call or cast.
  const every: CollectedNodes = { tables: [], calls: [], casts: [] };
  collectNodes(statement, every);
  for (const name of every.tables) {
    if (!checked.has(name)) throw new DataError("invalid", `${REFERENCE_HINT}; the reference to "${name.name}" is in a position this validator cannot check`);
  }
  for (const call of every.calls) {
    if (!checked.has(call)) throw new DataError("invalid", `the call to "${qualifiedName(call.function)}" is in a position this validator cannot check`);
  }
  for (const cast of every.casts) {
    if (!checked.has(cast)) throw new DataError("invalid", "a cast is in a position this validator cannot check");
  }
}

export interface ReadOnlySelectOptions {
  /**
   * The company's active table names. Required, so the reference check can never be skipped by
   * calling the structure check on its own.
   */
  allowedTables: readonly string[];
  /**
   * Those tables' columns, as Postgres has them (in physical order, without dropped ones). A
   * qualified reference `t.name` is accepted only when the validator can show `name` is a column
   * (sql-columns.ts); a table missing here has no column it knows of, so every `t.name` into it is
   * refused.
   */
  tableColumns?: ReadonlyMap<string, readonly string[]>;
  /**
   * How long each parameter's value is, in bytes of its text, by its place ($1 first): the planner
   * works out the statement with them as constants (src/data/sql-shape.ts counts what it makes of
   * them). Missing, a parameter counts as empty.
   */
  parameterBytes?: readonly number[];
}

/** How long each of a call's parameters is, as node-pg sends it: a string as itself, anything else as its JSON (a buffer's at least twice its bytes, as its hex is). */
export function parameterBytesOf(params: readonly unknown[]): number[] {
  return params.map((value) => {
    if (value === null || value === undefined) return 0;
    if (typeof value === "string") return Buffer.byteLength(value);
    try {
      return Buffer.byteLength(JSON.stringify(value) ?? String(value));
    } catch {
      return Buffer.byteLength(String(value));
    }
  });
}

function assertWithinLength(sql: string): void {
  if (sql.length > MAX_SQL_LENGTH) throw new DataError("invalid", `sql is too long (max ${MAX_SQL_LENGTH} characters)`);
}

/**
 * Returns the parsed statement's own source text when `sql` is exactly one read-only SELECT that
 * references nothing but `options.allowedTables` (and its own CTEs), ignoring only trailing
 * whitespace and semicolons; throws DataError("invalid", ...) otherwise.
 *
 * The text must first be inside the lexical subset `assertLexicallySafe` accepts (no comments, no
 * dollar quoting, no prefixed strings, …), so that the tree checked afterwards is the statement
 * Postgres will run, not one this parser's lexer imagines (the pre-1.19 nested-comment hole). And
 * every name Postgres could read as a function call must be shown to be a column
 * (`assertReferencesAreColumns`), since the parser gives `g.pg_sleep` as a column reference that
 * the function allowlist never sees (the pre-1.19 function-call-notation hole). Before that, no name
 * the statement declares may be a word Postgres reads as a value of its own, and no FROM item may be
 * spelled as one without quotes (`assertNoValueKeywordNames`): Postgres reads `from current_schema`
 * as the value, where the parser reads a WITH query or a table of that name. And everything in FROM
 * but a table or a WITH query must carry an alias (`assertFromItemsAreNamed`): Postgres names an
 * unaliased function in FROM itself (`trim(…)` is `btrim`), and a qualifier is judged by the names
 * the validator knows. And the statement's shape is bounded (`assertWithinShape`, sql-shape.ts):
 * how many FROM items it holds, and how many columns its joins and select lists spread over,
 * which is what decides how large a tree Postgres builds of it.
 */
export function assertReadOnlySelect(sql: string, options: ReadOnlySelectOptions): string {
  return validatePrepared(prepareSelect(sql), options).text;
}

/** One statement as the parser read it: its own source text, which is what runs, and its tree. */
export interface ParsedSelect { text: string; statement: Statement }

const TOO_DEEP = "the statement nests or chains too deep for sql_select to read; write it with fewer operators in one chain and less nesting";

/** `work`, with the engine's own "too much recursion" answered as the tool's `invalid`: a tree that deep is a statement to refuse, not a fault. */
function shallow<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof RangeError) throw new DataError("invalid", TOO_DEEP);
    throw error;
  }
}

/**
 * Everything before the parse: the length, the lexical subset (sql-lexical.ts) and the bound on the
 * text's structure (sql-structure.ts), each of which costs time in step with the text's length
 * and nothing more. Returns the text to parse: `sql` without white space before it and white space
 * and semicolons after it, which is the statement's own text unless the parser says otherwise.
 */
export function prepareSelect(sql: string): string {
  assertWithinLength(sql);
  assertLexicallySafe(sql);
  if (sql.trim().length === 0) throw new DataError("invalid", "sql must contain one SELECT statement");
  assertWithinStructure(sql);
  // By hand, from each end, so that it is one pass: a pattern anchored at the end is tried from every
  // run of white space in the text (19.9 kB of spaces inside a string took it half a second).
  let start = 0;
  let end = sql.length;
  while (start < end && isWhiteSpace(sql.charCodeAt(start))) start += 1;
  while (end > start && (isWhiteSpace(sql.charCodeAt(end - 1)) || sql.charCodeAt(end - 1) === 59 /* ; */)) end -= 1;
  return sql.slice(start, end);
}

/** Space, tab, line feed and carriage return: the white space assertLexicallySafe admits outside quotes. */
function isWhiteSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * What the parser made of `text`: it must be exactly one read-only statement. `text` is
 * prepareSelect's the first time. When the statement the parser found is not the whole of it (it
 * skipped something before or after), this returns that statement's own text as `again`, with where
 * it lies in `text`: the caller has it parsed and comes back with `whole` set, and that parse must
 * then be one read-only statement as it stands. So the tree that is checked is always the parse of
 * exactly the text that is returned to run (the parser's location tracking has been wrong before),
 * and a statement is parsed once unless the parser trims it, which no plainly written statement
 * makes it do.
 */
export function selectFromParse(text: string, parsed: { ast: Statement[]; comments: PGComment[] }, whole = false): ParsedSelect | { again: string; start: number; end: number } {
  const { ast, comments } = parsed;
  if (whole) {
    if (ast.length !== 1 || !shallow(() => isReadOnly(ast[0]!))) throw new DataError("invalid", "sql round-trip did not reproduce a single read-only statement");
    return { text, statement: ast[0]! };
  }
  if (ast.length !== 1) throw new DataError("invalid", "sql must contain exactly one statement");
  const statement = ast[0]!;
  // One scan of the whole tree, here, rather than one inside every `isReadOnly` call (see parseReadOnlySelect).
  if (shallow(() => hasLockingClause(statement) || !isReadOnly(statement))) throw new DataError("invalid", "only read-only SELECT statements are allowed");
  const start = statement._location?.start ?? -1;
  const end = peelTrailingTrivia(text, comments);
  // Where the statement lies is told as offsets into the text (sql-parse-pool.ts): they must be ones a slice takes as they are.
  if (!Number.isInteger(start) || start < 0 || start >= end) throw new DataError("invalid", "sql could not be parsed: the parser did not place the statement in its text");
  const result = text.slice(start, end);
  return result === text ? { text, statement } : { again: result, start, end };
}

/** The parser, here and now, on this thread: for tests and tools, and in the validator's own thread (sql-thread.ts). */
function parseHere(text: string, failed: string): { ast: Statement[]; comments: PGComment[] } {
  try {
    return parseWithComments(text, { locationTracking: true });
  } catch (error) {
    if (error instanceof RangeError) throw new DataError("invalid", TOO_DEEP);
    throw new DataError("invalid", `${failed}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** prepareSelect, the parse and selectFromParse, on this thread. */
export function parseSelectHere(sql: string): ParsedSelect {
  return parsePrepared(prepareSelect(sql)).select;
}

/** The parse and selectFromParse of a text prepareSelect returned, on this thread; and where the statement to run lies in that text. */
function parsePrepared(text: string): { select: ParsedSelect; start: number; end: number } {
  const first = selectFromParse(text, parseHere(text, "sql could not be parsed"));
  if (!("again" in first)) return { select: first, start: 0, end: text.length };
  const select = selectFromParse(first.again, parseHere(first.again, "sql round-trip failed to reparse"), true) as ParsedSelect;
  return { select, start: first.start, end: first.end };
}

/**
 * What the validator says of a statement it accepts: the text to run, the tables to lock for it, and
 * its expanded size (sql-shape.ts): at least the bytes of the tree Postgres stores for it, which the
 * reader reserves the probe's charge by (sql-probe-budget.ts).
 */
export interface ValidatedSelect { text: string; tables: string[]; expandedBytes: number }

/**
 * Everything after prepareSelect, on the calling thread: the parse, and every rule over the tree.
 * `text` is prepareSelect's; `start` and `end` say where the statement to run lies in it. This is
 * what the validator's own thread runs for the product (sql-thread.ts, under sql-parse-pool.ts's
 * limits: the parse is not linear in the text, and no walk of the tree is the event loop's to pay
 * for), and what assertReadOnlySelect runs here.
 */
export function validatePrepared(text: string, options: ReadOnlySelectOptions): ValidatedSelect & { start: number; end: number } {
  const { select, start, end } = parsePrepared(text);
  const allowed = assertSelectAllowedShape(select, options);
  return { text: allowed.text, start, end, tables: referencedTablesIn(select.statement), expandedBytes: allowed.expandedBytes };
}

/**
 * The validator as RecordsService.sqlSelect calls it: prepareSelect here, on the event loop, which
 * is one pass over the text (tests/unit/sql-text-scans.spec.ts), and everything else in `pool`'s
 * threads (sql-parse-pool.ts). `turn` is the company whose call it is.
 *
 * What comes back from the thread is its verdict, and two things this checks before it uses them,
 * so that a thread that answered wrongly could not widen what runs: where the statement lies, as
 * offsets into the prepared text (the text to run is that slice of the caller's own text, never
 * text the thread made), and the tables to lock, which must be among the company's own (others are
 * dropped). Nothing else of the statement comes back: no tree, and no walk of one here.
 */
export async function validateOffLoop(sql: string, options: ReadOnlySelectOptions, pool: SqlParsePool, turn: string): Promise<ValidatedSelect> {
  const text = prepareSelect(sql);
  const answer = await pool.validate(text, options, turn);
  const { start, end, tables, expandedBytes } = answer;
  if (typeof start !== "number" || typeof end !== "number" || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || start >= end || !Array.isArray(tables)) {
    throw new Error("sql_select's validator answered with something other than a place in the statement and a list of tables");
  }
  if (typeof expandedBytes !== "number" || !Number.isFinite(expandedBytes) || expandedBytes < 0) throw new Error("sql_select's validator answered without the statement's expanded size");
  const allowed = new Set(options.allowedTables);
  const named = new Set<string>();
  for (const name of tables as unknown[]) if (typeof name === "string" && allowed.has(name)) named.add(name);
  return { text: text.slice(start, end), tables: [...named], expandedBytes };
}

/**
 * The validator's rules over a parsed statement, given the company's tables and their columns: what
 * it may reference, how its names may be spelled, how large its shape may be, and that every
 * qualified name is a column. Returns the statement's text. It parses nothing, so it can be asked
 * twice of one parse: before a session is opened, and again inside it with the columns read under
 * the tables' locks.
 */
export function assertSelectAllowed(select: ParsedSelect, options: ReadOnlySelectOptions): string {
  return assertSelectAllowedShape(select, options).text;
}

/** assertSelectAllowed, with the statement's expanded size (sql-shape.ts) beside its text. */
export function assertSelectAllowedShape(select: ParsedSelect, options: ReadOnlySelectOptions): { text: string; expandedBytes: number } {
  const { text, statement } = select;
  return shallow(() => {
    assertAllowedReferences(statement, new Set(options.allowedTables));
    assertNoValueKeywordNames(statement, text);
    assertFromItemsAreNamed(statement);
    const shape = assertWithinShape(statement, options.tableColumns ?? new Map(), options.parameterBytes ?? []);
    assertReferencesAreColumns(statement, options.tableColumns ?? new Map(), text);
    return { text, expandedBytes: shape.expandedBytes };
  });
}

/** The names of the tables a parsed statement reads, its CTEs' names among them: what sql_select locks before it reads their columns (RecordsService.sqlSelect). */
export function referencedTablesIn(statement: Statement): string[] {
  return shallow(() => {
    const every: CollectedNodes = { tables: [], calls: [], casts: [] };
    collectNodes(statement, every);
    return [...new Set(every.tables.filter((name) => name.schema === undefined).map((name) => name.name))];
  });
}

/**
 * The same from a statement's text (as `assertReadOnlySelect` returned it), parsed here: for tests.
 */
export function referencedTables(statement: string): string[] {
  const every: CollectedNodes = { tables: [], calls: [], casts: [] };
  collectNodes(parse(statement), every);
  return [...new Set(every.tables.filter((name) => name.schema === undefined).map((name) => name.name))];
}

/**
 * The checks on the parser's tree alone, without the lexical subset or the column rule: exactly the
 * validator of every release before 1.19.0. Exported only for tests/integration/sql-differential.spec.ts,
 * which shows that this on its own is fooled and that the whole validator is not. Everything that
 * runs a caller's statement calls `assertReadOnlySelect`, never this.
 */
export function assertParsedReadOnlySelect(sql: string, options: ReadOnlySelectOptions): string {
  return parseReadOnlySelect(sql, options).text;
}

function parseReadOnlySelect(sql: string, options: ReadOnlySelectOptions): { text: string; statement: Statement } {
  assertWithinLength(sql);
  if (sql.trim().length === 0) throw new DataError("invalid", "sql must contain one SELECT statement");
  let parsed: { ast: Statement[]; comments: PGComment[] };
  try {
    parsed = parseWithComments(sql, { locationTracking: true });
  } catch (error) {
    throw new DataError("invalid", `sql could not be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { ast, comments } = parsed;
  if (ast.length !== 1) throw new DataError("invalid", "sql must contain exactly one statement");
  const statement = ast[0]!;
  // One scan of the whole tree, here, rather than one inside every `isReadOnly` call: that function
  // recurses into union branches and CTE bodies, and re-scanning each subtree on the way down is
  // quadratic on a deeply nested statement for no extra coverage. The text this function returns is
  // a slice of exactly the statement scanned here, so the round-trip re-parse below cannot contain
  // a locking clause this pass missed.
  if (hasLockingClause(statement) || !isReadOnly(statement)) throw new DataError("invalid", "only read-only SELECT statements are allowed");
  const start = statement._location!.start;
  const end = peelTrailingTrivia(sql, comments);
  const result = sql.slice(start, end);

  // Defense in depth: this parser's location tracking has already proven unreliable more than
  // once (that's what peelTrailingTrivia works around above), so never trust it blindly a second
  // time either. Re-parse exactly the text we are about to return and require it to still be
  // exactly one read-only statement on its own, closing off any other boundary quirk this parser
  // might have that we have not yet enumerated.
  let roundTrip: Statement[];
  try {
    roundTrip = parse(result, { locationTracking: true });
  } catch (error) {
    throw new DataError("invalid", `sql round-trip failed to reparse: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (roundTrip.length !== 1 || !isReadOnly(roundTrip[0]!)) {
    throw new DataError("invalid", "sql round-trip did not reproduce a single read-only statement");
  }
  // Checked on the round-trip AST: that is the parse of exactly the text this returns to run.
  assertAllowedReferences(roundTrip[0]!, new Set(options.allowedTables));
  return { text: result, statement: roundTrip[0]! };
}
