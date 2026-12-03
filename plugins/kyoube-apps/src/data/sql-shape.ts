import type { Statement } from "pgsql-ast-parser";
import { DataError } from "./errors.js";
import { ALLOWED_SQL_FUNCTIONS, SQL_CALL_CONSTRUCTS } from "./sql-functions.js";

/**
 * A bound on the shape of a statement (1.19.0), part of sql_select's validator (layer one).
 *
 * Why. Before a statement runs, Postgres analyses it and stores the tree it built, and the plugin
 * reads that tree (layer three: src/db/sql-probe.ts, sql-judge.ts). The tree is not as long as the
 * statement: Postgres writes out, for every JOIN, every column of everything that join brings
 * together, and for every SELECT level every column that level returns. So `a1 JOIN a2 JOIN … JOIN
 * an` stores a tree that grows with the square of n: 650 tables of 15 columns, 16 kB of text, were
 * 513 MB of tree. This refuses such a statement before a session is opened or Postgres is asked
 * anything. The judge has its own bound on the tree it reads, in bytes (sql-probe.ts
 * MAX_TREE_BYTES); this one keeps Postgres from building what that would refuse.
 *
 * What is counted, from the parser's tree and the company's own column lists:
 * - **FROM items**: every table, subquery, function and VALUES list in a FROM clause, at every
 *   level: in WITH queries, set operation branches and subqueries in expressions.
 * - **Listed columns**: for each JOIN, the columns of its two sides (the left side is everything
 *   joined so far in that FROM item, so a chain counts its early tables again and again, as
 *   Postgres does); an eighth for each column of each FROM item (Postgres lists their names once
 *   for every item); and, twice, for each SELECT level the columns it returns (`*` is every column
 *   in its FROM; the plugin's wrapper returns the statement's columns once more). Twice, because a
 *   returned column costs Postgres about twice the bytes of a joined one.
 *
 * And, since a review found three forms this did not count (fix round 2): `alias.*` inside an
 * expression counts those columns as returned (Postgres writes ROW(a.*), a comparison of rows, a
 * function's arguments and a row of VALUES out column by column: `values (a.*)` is the whole of
 * `a`); a recursive WITH query is as wide as the first branch of its body, whatever its list of
 * names says; UNION without ALL and DISTINCT count their columns once more (a sort operator each).
 * And, since the next review found two more (fix round 3): which FROM item `alias.*` names depends
 * on Postgres's scoping (a LATERAL subquery sees the items before it; a subquery in FROM that is
 * not LATERAL does not, and its `a.*` is an outer level's `a`, however narrow the item beside it
 * called `a`), so it counts the widest FROM item of that name at any level in sight, which is at
 * least the one Postgres takes. Where the count cannot place a name, it is as wide as the widest
 * table or WITH query in sight: it counts high.
 *
 * And, since the fourth review (fix round 4): Postgres copies some operands before it analyses them,
 * and its analysis cannot be stopped while it does (statement_timeout is not checked until it has
 * finished: a 593-byte statement of BETWEEN nested 22 deep held a backend 10.5 s and 8.9 GB). So
 * this also counts the **expanded size**: an upper bound, in bytes, on the tree Postgres builds,
 * from every node of the statement (EXPANSION_COSTS) multiplied by how many times Postgres builds
 * it (EXPRESSION_FORMS: the left of BETWEEN twice, the left of IN once per item, every other operand
 * of every admitted form once, each measured), with every product and sum saturating, in one pass
 * over the tree. Above MAX_EXPANDED_BYTES the statement is refused, naming BETWEEN or IN when their
 * copies are what puts it over. Measured, as properties on Postgres 16.15 and 17.11
 * (tests/integration/sql-shape-stored.spec.ts): of 1,920 statements of 40 forms over tables of 6,
 * 15, 100 and 1,000 columns at every size; 3,000 generated at random over the scoping rules, half
 * with expressions drawn from the admitted forms and nested in their own copied operands at random
 * depth (tests/integration/sql-scoping-gen.ts); and 3,000 more that also compose windows, FILTER,
 * aggregate ORDER BY, GROUP BY, HAVING, ORDER BY, DISTINCT ON, OFFSET and computed columns of
 * subqueries and WITH queries named several times at random depth: Postgres never stored more than
 * 79 per cent of the expanded size it counted, and the sweeps' maxima are in docs/operations.md.
 * Per position (tests/unit/sql-expansion.spec.ts against tests/fixtures/sql-expansion-measured.json),
 * the backend grew at most 8.2 bytes (17; 5.1 on 16) for each byte the expanded size counts, so the
 * bound holds what one analysis can take to about 13 MB.
 *
 * And, since the fifth review (fix round 5): Postgres then plans the statement, which nothing
 * interrupts either, and its planner copies too. It pulls a subquery in FROM, or a WITH query named
 * once, up into the level above, putting a copy of a computed column wherever that level names it
 * (836 bytes nested 20 deep, each level naming its column twice: 15 to 19 s and 8.5 to 9.0 GB); it
 * puts a copy of a level's conditions into each subquery and UNION ALL branch below it; and it works
 * out calls of constants and keeps every value until it is done (length(''::char(10485760)) 200
 * times: 1.98 GB). So the expanded size counts every subquery and WITH query as pulled up (k names a
 * level, k^n over n levels: the `copying` pass), each condition once for each copy (`targets`), and
 * each constant at the size its function or type makes from the arguments written (FOLD_RULES, held
 * to the lists by an enumeration test and to Postgres by tests/integration/sql-planner-measured.spec.ts);
 * a growing size given by anything but a written number is refused. And it bounds the join search:
 * a chain of equalities over more than MAX_EQUIVALENT_ITEMS items and more than MAX_JOIN_EQUALITIES
 * columns compared between items are refused, and the reader plans with merge joins off and the
 * genetic search from 8 items at effort 1 (src/db/sql-reader.ts). Every place the planner was found
 * to copy or grow a statement is a family of tests/sql-planner-forms.ts, measured on 16 and 17. What
 * the count still misses costs one statement at most 2 GiB of its backend and then an error: the
 * database caps each backend at 2 GiB (docker-compose.yml, `ulimits: data:`).
 *
 * The listed columns, measured: a joined column is about 160 bytes of tree and a returned one about
 * 300, so MAX_LISTED_COLUMNS is about one megabyte of tree. Should a count still be short somewhere,
 * what one company can make Postgres write through the probe is bounded on its own
 * (src/db/sql-probe-budget.ts). Lists that hold no FROM item and no column list (IN lists, CASE arms,
 * VALUES rows, subqueries without FROM) grow the tree in step with the text, which sql-structure.ts
 * bounds at 2,500 words and symbols.
 *
 * How generous. The fifteen realistic statements of the test suite count 66 at most. A join of
 * eight tables of thirty columns each, returning twenty named columns, counts 1,160: under a
 * fifth of the bound. Ten tables of a hundred columns pass, and
 * twenty-seven of fifteen. A statement over the bound can almost always be written under it by
 * joining subqueries that select only the columns needed: a subquery counts what it returns, not
 * what its tables hold. Of the expanded size, the realistic statements count 24 kB at most, the join
 * of twenty-seven tables 1.12 MB and of ten tables of a hundred columns 1.07 MB, and an IN list of
 * 1,000 constants compared with lower(a.ref) 0.96 MB; BETWEEN and IN as people write them (a column
 * or a short expression on the left) count a few kilobytes.
 *
 * The count is an estimate where the validator cannot know better (a function in FROM counts the
 * columns its alias names, or its arguments, two at least; USING and NATURAL joins count their
 * shared columns on both sides, though Postgres merges them; an IN list counts a copy of its left
 * for every item, though Postgres makes one for all its constants together). It errs high for
 * those. What it bounds is Postgres's work before the judge: the judge refuses a tree over its own
 * bound without reading it, but nothing after layer one can stop Postgres while it builds the tree.
 */

/** How many FROM items one statement may hold, at all levels together. */
export const MAX_FROM_ITEMS = 50;
/** How many columns a statement's joins and select lists may spread over, counted as the header says. */
export const MAX_LISTED_COLUMNS = 6_000;
/**
 * The most tables, subqueries and WITH queries one chain of equalities may span (`a.x = b.y and b.y = c.z` is one
 * chain of three). The planner makes an equivalence class of such a chain, and every set of the items it spans
 * becomes a join to plan, each with the conditions the class implies and the index paths they open. Measured over
 * tables with their primary key, as the reader plans (1.19.0, fix round 5, 17.11): with the planner's defaults a
 * chain on `id` over 9 items planned in 83 ms and 92 MB, over 11 in 0.68 s and 720 MB, and over 49 (genetic
 * search) in 53 s; under the reader's settings (geqo_threshold 8, effort 1) a chain over 16 planned in 186 ms, three
 * of 16 in 562 ms, and six of 8 over 48 items, the most this admits, in 198 ms. EXISTS and IN subqueries the planner
 * pulls up join the chain.
 */
export const MAX_EQUIVALENT_ITEMS = 8;
/**
 * The most columns a statement may compare for equality between two of its tables, subqueries or WITH queries,
 * `a.*` counted as every column of `a` (`ROW(a.*) = ROW(b.*)` compares them all). Each is a join condition the
 * planner weighs for every join of the two it tries: measured under the reader's settings (1.19.0, fix round 5,
 * 17.11), ROW(a0.*) = ROW(a1.*) over tables of 100 columns planned in 27 ms at most over 2 to 48 items, of 300
 * columns in 114 ms and 34 MB, and of 1,000 in 1.1 s and 119 MB.
 */
export const MAX_JOIN_EQUALITIES = 300;
/**
 * The most the expanded size may be, in bytes: one and a half times the largest tree the judge reads
 * (sql-probe.ts MAX_TREE_BYTES). The expanded size is an upper bound, about one and a half to two
 * times what Postgres stores for most statements, so this admits what the judge can read (a join of
 * 27 tables of 15 columns stores 0.95 MB) while a statement whose tree would be larger than the
 * judge reads is refused unread by the probe, after Postgres has built no more than this. Since fix
 * round 5 it also holds what the planner copies and the constants it works out (the header): the
 * families of tests/sql-planner-forms.ts and the sweeps' statements admitted under it planned within
 * 0.5 s and 100 MB on 16 and 17 (docs/operations.md has the maxima).
 */
export const MAX_EXPANDED_BYTES = 1_572_864;
/**
 * How many column names Postgres may compare while it resolves the statement's names (a name
 * without a table is looked for in every FROM item in sight, a qualified one in its item): at about
 * 2 ns a comparison measured, a tenth of a second.
 */
export const MAX_NAME_LOOKUPS = 50_000_000;

/** How many column names of a FROM item cost Postgres what one joined column does (about 20 bytes against 160). */
const FROM_COLUMNS_PER_LISTED = 8;
/**
 * How many nodes of a statement's tree the count may look at. It looks at each node once, and a
 * statement of 2,500 words and symbols (sql-structure.ts) has some tens of thousands at most; a
 * count that passed this would be a fault in the count, and the statement is refused rather than
 * counted on.
 */
export const MAX_SHAPE_VISITS = 200_000;
/** A table the validator was given no columns for (tests; RecordsService always gives them). */
const UNKNOWN_TABLE_COLUMNS = 32;

/**
 * What each thing the expanded size counts costs Postgres, in bytes of the stored tree's text: each an
 * upper bound measured on Postgres 16.15 and 17.11 (tests/integration/sql-expansion-measured.spec.ts
 * grows each operand of tests/sql-expansion-forms.ts from 16 to 512 terms, the sweeps of
 * sql-shape-stored.spec.ts the rest), so that the sum is at least what Postgres stores.
 */
export const EXPANSION_COSTS = {
  /** Each node of the parser's tree of an expression (an operator, a call, a name, a literal, a CASE arm…). */
  node: 220,
  /** Each character of a literal's text: a string Postgres reads into a value of the type it is compared with (an interval array is 18 bytes of tree a character). */
  literalChar: 20,
  /** Each SELECT or VALUES level: its query node and the range table entry it is to the level above. */
  level: 2_600,
  /** Each FROM item: its range table entry, beyond its columns. */
  item: 900,
  /** Each name of a JOIN's USING list: the join's condition on it, and the merged column. */
  using: 700,
  /** Each item of ORDER BY, GROUP BY, DISTINCT ON and a window's PARTITION BY and ORDER BY: its sort clause and target entry. */
  sortItem: 320,
  /** Each column a JOIN lists (StatementShape.joinColumns). */
  joinColumn: 200,
  /** Each column a SELECT level returns (StatementShape.outputColumns). */
  outputColumn: 340,
  /** Each column name of a FROM item (StatementShape.fromColumns). */
  fromColumn: 24,
  /** The plugin's wrapper around the statement (sql-wrapper.ts): its query, its FROM item and its LIMIT. */
  wrapper: 2_600,
} as const;

/**
 * How Postgres's analysis treats an operand: how many times what stands there is built (1 for
 * everything but the left of BETWEEN and of an IN list); "items", the number of items of the IN list
 * beside it; or a part of the node that is not itself an expression, walked by its own rule.
 */
export type Operand = number | "items" | { readonly each: OperandRule };

/** The operands of one form, and the fields of its node that hold no expression. */
export interface OperandRule {
  readonly operands?: Readonly<Record<string, Operand>>;
  readonly inert?: readonly string[];
}

const WHEN: OperandRule = { operands: { when: 1, value: 1 } };
const SORT: OperandRule = { operands: { by: 1 }, inert: ["order", "nulls"] };
const OVER: OperandRule = { operands: { partitionBy: 1, orderBy: { each: SORT } } };
// WITHIN GROUP is not an operand: no function on the list is an ordered-set aggregate (Postgres refuses it on any
// other), so a call with one is refused here, as is anything else of a node this does not list.
const CALL: OperandRule = { operands: { args: 1, orderBy: { each: SORT }, filter: 1, over: { each: OVER } }, inert: ["function", "distinct"] };
const BINARY: OperandRule = { operands: { left: 1, right: 1 }, inert: ["op", "opSchema"] };
const UNARY: OperandRule = { operands: { operand: 1 }, inert: ["op", "opSchema"] };
const LITERAL: OperandRule = { inert: ["value"] };

/** Every binary operator pgsql-ast-parser@12.0.2 gives (its BinaryOperator), but IN and NOT IN, which have forms of their own. */
export const BINARY_OPERATORS: readonly string[] = [
  "OR", "AND", "LIKE", "NOT LIKE", "ILIKE", "NOT ILIKE", "=", "!=", ">", ">=", "<", "<=", "@>", "<@", "?", "?|", "?&", "#>>", "~", "~*", "!~", "!~*", "@@",
  "||", "-", "#-", "&&", "+", "*", "%", "/", "|", "&", ">>", "^", "#", "<<", "AT TIME ZONE",
];
/** Every unary operator pgsql-ast-parser@12.0.2 gives (its UnaryOperator). */
export const UNARY_OPERATORS: readonly string[] = ["+", "-", "NOT", "IS NULL", "IS NOT NULL", "IS TRUE", "IS FALSE", "IS NOT TRUE", "IS NOT FALSE"];

/**
 * Every form of expression layer one admits, with how Postgres's analysis treats each of its
 * operands: the validator's own allowlist of expressions. A node of any other form, or a field of a
 * node that is neither an operand nor listed as holding no expression, is refused (`formOf` names
 * the form). Statements in expressions (subqueries) are counted as statements. The factors are
 * measured, each operand grown on its own on both versions (tests/fixtures/sql-expansion-measured.json,
 * which tests/unit/sql-expansion.spec.ts holds this table to): Postgres builds `x BETWEEN a AND b` as
 * `x >= a AND x <= b`, analysing x twice, and `x IN (i1, …, in)` with a copy of x for each item that
 * holds a column, and one for the rest together (`x = ANY (…)`), so at most once per item.
 */
export const EXPRESSION_FORMS: Readonly<Record<string, OperandRule>> = (() => {
  const forms: Record<string, OperandRule> = {
    ref: { inert: ["table", "name"] },
    "ref alias.*": { inert: ["table", "name"] },
    "ref *": { inert: ["table", "name"] },
    parameter: { inert: ["name"] },
    // (The parser's `constant` is not here: its grammar never makes one; only its own rewriting does.)
    integer: LITERAL, numeric: LITERAL, string: LITERAL, boolean: LITERAL, null: {},
    keyword: { inert: ["keyword"] },
    list: { operands: { expressions: 1 } },
    array: { operands: { expressions: 1 } },
    "array select": { operands: { select: 1 } },
    arrayIndex: { operands: { array: 1, index: 1 } },
    member: { operands: { operand: 1 }, inert: ["op", "member"] },
    extract: { operands: { from: 1 }, inert: ["field"] },
    overlay: { operands: { value: 1, placing: 1, from: 1, for: 1 } },
    substring: { operands: { value: 1, from: 1, for: 1 } },
    case: { operands: { value: 1, whens: { each: WHEN }, else: 1 } },
    cast: { operands: { operand: 1 }, inert: ["to"] },
    "ternary BETWEEN": { operands: { value: 2, lo: 1, hi: 1 }, inert: ["op"] },
    "ternary NOT BETWEEN": { operands: { value: 2, lo: 1, hi: 1 }, inert: ["op"] },
  };
  for (const op of BINARY_OPERATORS) forms[`binary ${op}`] = BINARY;
  for (const op of ["IN", "NOT IN"]) {
    forms[`binary ${op} list`] = { operands: { left: "items", right: 1 }, inert: ["op", "opSchema"] };
    forms[`binary ${op} subquery`] = BINARY;
    // The parser gives `x IN (y)` as x IN y; and position(a IN b) the same way, which Postgres reads as strpos(b, a).
    forms[`binary ${op} one item`] = BINARY;
  }
  for (const op of UNARY_OPERATORS) forms[`unary ${op}`] = UNARY;
  for (const name of [...ALLOWED_SQL_FUNCTIONS, ...SQL_CALL_CONSTRUCTS]) forms[`call ${name}`] = CALL;
  return forms;
})();

/**
 * A call of a function on the validator's lists as they stand when the statement is counted, as the
 * validator's own rules read them: the same rule as every call (EXPRESSION_FORMS holds the lists as
 * they were at load; tests/unit/sql-expansion.spec.ts requires a measurement for every function on
 * them, so one added to the code's list without one fails there).
 */
function callOnTheLists(form: string): OperandRule | undefined {
  if (!form.startsWith("call ")) return undefined;
  const name = form.slice("call ".length);
  return ALLOWED_SQL_FUNCTIONS.has(name) || SQL_CALL_CONSTRUCTS.has(name) ? CALL : undefined;
}

/**
 * The fields of each part of a statement the count reads (anything else of these nodes is refused):
 * with EXPRESSION_FORMS, the validator's whole allowlist of what a statement may hold, which
 * tests/unit/sql-expansion.spec.ts holds to measurements.
 */
export const STATEMENT_FIELDS = {
  SELECT: ["columns", "from", "where", "groupBy", "having", "limit", "orderBy", "distinct"],
  "a column of SELECT": ["expr", "alias"],
  LIMIT: ["limit", "offset"],
  UNION: ["left", "right"],
  VALUES: ["values"],
  WITH: ["bind", "in"],
  "WITH query": ["alias", "statement"],
  "WITH RECURSIVE": ["alias", "columnNames", "bind", "in"],
  JOIN: ["on", "using"],
  "a table in FROM": ["name", "lateral", "join"],
  "a subquery in FROM": ["statement", "alias", "lateral", "columnNames", "db", "join"],
  "a function in FROM": ["alias", "lateral", "withOrdinality", "join"],
} as const satisfies Record<string, readonly string[]>;

/**
 * What a constant can be once the planner has worked it out (1.19.0, fix round 5): Postgres folds every
 * call, operator and cast whose arguments are all constants while it plans the statement
 * (eval_const_expressions), the parameters among them (the statement runs once, with its parameters,
 * so they are constants to the planner), and keeps each value it made until planning ends. `bytes`
 * is an upper bound on the value's size when `constant` is true; a part that reads a table's column,
 * an aggregate, a window or a subquery is never folded.
 */
export interface Fold { readonly constant: boolean; readonly bytes: number }
const NOT_CONSTANT: Fold = { constant: false, bytes: 0 };

/**
 * The largest value a numeric can be, in bytes of its text: 131,072 digits before the point and
 * 16,383 after (Postgres's NUMERIC limits), with sign and point. A numeric power, an exponential and
 * a numeric written with an exponent ('1e131000', 8 characters) reach it.
 */
export const NUMERIC_MAX_TEXT_BYTES = 147_460;
/** What a folded value of fixed size (a number, a date, a boolean, a uuid) costs at most, with its node. */
const SMALL_VALUE = 64;
/** What numeric arithmetic and rounding may add to their inputs: a result scale of up to 1,000 digits (2,000 for round). */
const NUMERIC_SCALE_BYTES = 2_048;

/**
 * How large the value of a call of each function on the lists can be when the planner folds it: an
 * upper bound from its arguments' bounds (`v`) and, where a number written in the statement says how
 * long the value is, that number. Each rule is checked against Postgres 16 and 17 by
 * tests/integration/sql-planner-measured.spec.ts (pg_proc says which are aggregates, windows,
 * set-returning or volatile, none of which is folded; and each other function's value, for arguments
 * chosen to make it as large as its rule allows, is at most what the rule says), and
 * tests/unit/sql-planner.spec.ts requires a rule for every function on the lists.
 *
 * - `not folded`: an aggregate, a window function, a set-returning function or a volatile one: the
 *   planner leaves it to the run.
 * - `small`: a value of fixed size.
 * - `inputs`: at most `factor` times its arguments' values together (case mapping can lengthen a
 *   multibyte string; quoting doubles quotes; JSON escapes a control character as six).
 * - `times`: repeat: its string as many times as its count says.
 * - `length`: lpad and rpad: as many characters as its length says, four bytes each at most.
 * - `numeric`: power and exp: a numeric as large as its arguments make it, NUMERIC_MAX_TEXT_BYTES at
 *   most.
 * - `replace`, `regexp_replace`, `regexp_match`, `concat_ws`, `array_to_string`, `to_char`, `format`:
 *   their value grows with the product of two arguments (a replacement for every match, a separator
 *   between every element, a capture for every group, a pattern repeated by the format), each by its
 *   own formula below.
 */
export type FoldRule =
  | { readonly kind: "not folded"; readonly as: "aggregate" | "window" | "set-returning" | "volatile" | "subquery" }
  | { readonly kind: "small" }
  | { readonly kind: "inputs"; readonly factor: number; readonly plus: number }
  | { readonly kind: "times" | "length" | "numeric" | "replace" | "regexp_replace" | "regexp_match" | "concat_ws" | "array_to_string" | "to_char" | "format" };

const INPUTS = (factor: number, plus = SMALL_VALUE): FoldRule => ({ kind: "inputs", factor, plus });
const NOT_FOLDED = (as: "aggregate" | "window" | "set-returning" | "volatile" | "subquery"): FoldRule => ({ kind: "not folded", as });

export const FOLD_RULES: Readonly<Record<string, FoldRule>> = {
  ...Object.fromEntries(["count", "sum", "avg", "min", "max", "string_agg", "array_agg", "bool_and", "bool_or"].map((name) => [name, NOT_FOLDED("aggregate")])),
  ...Object.fromEntries(["row_number", "rank", "dense_rank", "lag", "lead", "first_value", "last_value", "ntile", "percent_rank", "cume_dist", "nth_value"].map((name) => [name, NOT_FOLDED("window")])),
  ...Object.fromEntries(["unnest", "generate_series", "jsonb_array_elements", "jsonb_array_elements_text", "jsonb_each", "jsonb_each_text", "jsonb_object_keys", "regexp_matches"].map((name) => [name, NOT_FOLDED("set-returning")])),
  random: NOT_FOLDED("volatile"), gen_random_uuid: NOT_FOLDED("volatile"),
  exists: NOT_FOLDED("subquery"),
  ...Object.fromEntries([
    "length", "char_length", "position", "strpos", "starts_with", "md5", "sign", "width_bucket", "now", "current_date", "current_timestamp", "current_time",
    "date_trunc", "date_part", "extract", "age", "make_date", "make_timestamp", "to_date", "to_timestamp", "justify_days", "justify_hours", "justify_interval",
    "num_nonnulls", "num_nulls", "jsonb_array_length", "jsonb_typeof", "array_length", "cardinality", "array_position", "any", "all", "some",
  ].map((name) => [name, { kind: "small" } as FoldRule])),
  ...Object.fromEntries([
    "trim", "ltrim", "rtrim", "substring", "substr", "overlay", "left", "right", "concat", "split_part", "reverse", "coalesce", "nullif", "greatest", "least",
    "jsonb_extract_path", "jsonb_extract_path_text", "array_remove", "array_append", "decode", "abs", "ceil", "ceiling", "floor", "mod", "row",
  ].map((name) => [name, INPUTS(1)])),
  ...Object.fromEntries(["round", "trunc", "sqrt", "ln", "log"].map((name) => [name, INPUTS(1, NUMERIC_SCALE_BYTES)])),
  lower: INPUTS(3), upper: INPUTS(3), initcap: INPUTS(3),
  quote_literal: INPUTS(2), quote_ident: INPUTS(2), encode: INPUTS(4), string_to_array: INPUTS(8),
  ...Object.fromEntries(["to_json", "to_jsonb", "row_to_json", "json_build_object", "jsonb_build_object", "jsonb_build_array"].map((name) => [name, INPUTS(6)])),
  repeat: { kind: "times" }, lpad: { kind: "length" }, rpad: { kind: "length" },
  power: { kind: "numeric" }, exp: { kind: "numeric" },
  replace: { kind: "replace" }, regexp_replace: { kind: "regexp_replace" }, regexp_match: { kind: "regexp_match" },
  concat_ws: { kind: "concat_ws" }, array_to_string: { kind: "array_to_string" }, to_char: { kind: "to_char" }, format: { kind: "format" },
};

/** The functions whose value grows with an argument's value or with a product of arguments: what a refusal for folded constants names. */
const GROWING: ReadonlySet<string> = new Set(Object.entries(FOLD_RULES).filter(([, rule]) => rule.kind !== "not folded" && rule.kind !== "small" && rule.kind !== "inputs").map(([name]) => name));

/**
 * What one column of a FROM item, a WITH query or a level costs the level that names it (1.19.0, fix
 * round 5). The planner pulls a subquery in FROM, and a WITH query named once, up into the level that
 * reads it, and puts a copy of the column's expression wherever that level names the column (and a
 * qualifier it pushes down into a subquery it keeps, or into each branch of a set operation, is
 * copied the same way): `bytes` is the expanded size of that expression, which each name of it adds;
 * `fold`, what it is as a constant. Every subquery and WITH query is counted as pulled up, whether
 * Postgres pulls it up or not.
 */
interface ColumnCost { readonly bytes: number; readonly fold: Fold }
const TABLE_COLUMN: ColumnCost = { bytes: 0, fold: NOT_CONSTANT };
/** No column at all: what a FROM item whose columns all have names gives a name it does not have. */
const NO_COLUMN: ColumnCost = { bytes: 0, fold: NOT_CONSTANT };

/** Either of two columns, not knowing which: the larger expression, and a constant if either can be one. */
function eitherColumn(a: ColumnCost, b: ColumnCost): ColumnCost {
  const fold = a.fold.constant && b.fold.constant ? { constant: true, bytes: Math.max(a.fold.bytes, b.fold.bytes) } : a.fold.constant ? a.fold : b.fold;
  return { bytes: Math.max(a.bytes, b.bytes), fold };
}
/** Both of two columns: a branch of a set operation over another, or every column of an item (`a.*`). */
function bothColumns(a: ColumnCost, b: ColumnCost): ColumnCost {
  return { bytes: sat(a.bytes + b.bytes), fold: a.fold.constant && b.fold.constant ? { constant: true, bytes: sat(a.fold.bytes + b.fold.bytes) } : NOT_CONSTANT };
}

/** The columns of a FROM item, a WITH query or a level, as a level that names them reaches them. */
interface Columns {
  /** By name, the costliest of a name. */
  readonly named: ReadonlyMap<string, ColumnCost>;
  /** What a name not in `named` costs: the costliest column without a name of its own (a table's, one `*` spread, one Postgres names itself). */
  readonly other: ColumnCost;
  /** Every column at once (`*`, `a.*`). */
  readonly all: ColumnCost;
  /** Each column in order, with its name, when every one is known by its place (no `*` among them): for a list of names after an alias, and a set operation's branches. */
  readonly ordered?: ReadonlyArray<{ readonly name: string | undefined; readonly cost: ColumnCost }>;
  /**
   * How many copies the planner makes of a condition of the level that reads this item, pushed down into it: one
   * in the item's own level, one more in each subquery below it the condition can be pushed on into, and all that
   * for each branch of a set operation (an append relation gets a copy of the condition for every branch). A table
   * or a function: none (0 when absent). Counted high: as if every condition named this item and every subquery
   * kept it.
   */
  readonly targets?: number;
}
/** A table's columns: each a column Postgres reads, which no name of it copies. */
const TABLE_COLUMNS: Columns = { named: new Map(), other: TABLE_COLUMN, all: TABLE_COLUMN };

/** Columns from a list in order. */
function columnsInOrder(list: ReadonlyArray<{ readonly name: string | undefined; readonly cost: ColumnCost }>): Columns {
  const named = new Map<string, ColumnCost>();
  let other = NO_COLUMN;
  let all: ColumnCost = { bytes: 0, fold: { constant: true, bytes: 0 } };
  for (const { name, cost } of list) {
    if (name === undefined) other = eitherColumn(other, cost);
    else named.set(name, named.has(name) ? eitherColumn(named.get(name)!, cost) : cost);
    all = bothColumns(all, cost);
  }
  return { named, other, all: list.length === 0 ? TABLE_COLUMN : all, ordered: list };
}

/** The costliest column of `columns`, whatever its name. */
function costliest(columns: Columns): ColumnCost {
  let most = columns.other;
  for (const cost of columns.named.values()) most = eitherColumn(most, cost);
  return most;
}

/** `columns` under the names of a list after an alias: by place when the places are known, else every name at the costliest. */
function renamed(columns: Columns, names: readonly string[]): Columns {
  if (names.length === 0) return columns;
  if (columns.ordered) return { ...columnsInOrder(columns.ordered.map((column, index) => ({ name: index < names.length ? names[index] : column.name, cost: column.cost }))), targets: columns.targets };
  const most = costliest(columns);
  return { named: new Map(names.map((name) => [name, most])), other: most, all: columns.all, targets: columns.targets };
}

/** The columns of a set operation's branches together: by place, each the sum of the branches' (a qualifier is pushed into, and an append relation built for, every branch), named by the first. */
function branchesTogether(first: Columns, second: Columns): Columns {
  const targets = sat((first.targets ?? 0) + (second.targets ?? 0));
  if (first.ordered && second.ordered && first.ordered.length === second.ordered.length) {
    return { ...columnsInOrder(first.ordered.map((column, index) => ({ name: column.name, cost: bothColumns(column.cost, second.ordered![index]!.cost) }))), targets };
  }
  const each = bothColumns(costliest(first), costliest(second));
  return { named: new Map(), other: each, all: bothColumns(first.all, second.all), targets };
}

export interface StatementShape {
  fromItems: number;
  /** For each JOIN, the columns of both its sides. */
  joinColumns: number;
  /** For each SELECT level, the columns it returns; the wrapper's level included. */
  outputColumns: number;
  /** For each FROM item, its columns: Postgres lists their names once for every item. */
  fromColumns: number;
  /** How many nodes of the tree the count looked at. */
  visits: number;
  /** joinColumns + 2 × outputColumns + fromColumns / 8: what MAX_LISTED_COLUMNS bounds. */
  listedColumns: number;
  /** The expanded size: at least the bytes of the tree Postgres stores for the statement, copies included. What MAX_EXPANDED_BYTES bounds. */
  expandedBytes: number;
  /** At least how many column names Postgres compares to resolve the statement's names, copies included. What MAX_NAME_LOOKUPS bounds. */
  nameLookups: number;
  /** The most times any part of the statement is built (1 when nothing is copied). */
  copies: number;
  /** The forms that copy an operand, where they did: "BETWEEN", "IN", "subquery" for a pulled-up column named, and "condition" for a condition pushed into the subqueries below its level. */
  copiedBy: string[];
  /** What the planner's folded constants come to, at most (part of expandedBytes). */
  foldBytes: number;
  /** The functions and casts whose value grows with an argument, where they were folded: what a refusal names. */
  foldedBy: string[];
  /** A function whose value would grow with an argument that is a constant the statement does not write as a number (a parameter, an expression): refused. */
  unboundedFold: string | undefined;
}

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const nameOf = (value: unknown): string | undefined => (isNode(value) && typeof value.name === "string" ? value.name : undefined);

/** Arithmetic that stops at a ceiling instead of running into what a double cannot say: every count here is at least 0. */
const CEILING = 2 ** 50;
const sat = (value: number): number => (value >= CEILING || Number.isNaN(value) ? CEILING : value);

/** The form of an expression node, as EXPRESSION_FORMS names it; undefined for a statement (a subquery). */
export function formOf(node: Node): string | undefined {
  const type = node.type;
  if (typeof type !== "string") return "(no type)";
  if (STATEMENT_TYPES.has(type)) return undefined;
  switch (type) {
    case "ref":
      return node.name === "*" ? (node.table === undefined || node.table === null ? "ref *" : "ref alias.*") : "ref";
    case "binary": {
      const op = String(node.op);
      if (op !== "IN" && op !== "NOT IN") return `binary ${op}`;
      const right = node.right;
      if (isNode(right) && right.type === "list") return `binary ${op} list`;
      if (isNode(right) && typeof right.type === "string" && STATEMENT_TYPES.has(right.type)) return `binary ${op} subquery`;
      return `binary ${op} one item`;
    }
    case "unary":
    case "ternary":
      return `${type} ${String(node.op)}`;
    case "call":
      return isNode(node.function) && node.function.schema === undefined ? `call ${String(node.function.name)}` : "call (qualified)";
    default:
      return type;
  }
}

/** What a form that copies an operand is called where a refusal names it. */
const COPYING: Readonly<Record<string, string>> = {
  "ternary BETWEEN": "BETWEEN", "ternary NOT BETWEEN": "BETWEEN", "binary IN list": "IN", "binary NOT IN list": "IN",
};

/**
 * Names in sight with the columns each stands for, innermost last: the WITH queries, or the FROM
 * items. Looking a name up and taking the widest in sight cost nothing that grows with the
 * statement (a name's own entries, one for each level it is declared at; a running maximum).
 */
class Names {
  private readonly byName = new Map<string, Array<{ width: number; columns: Columns }>>();
  private readonly order: string[] = [];
  /** Each declaration's columns, in order: what a name without a table is looked for among. */
  private readonly declared: Columns[] = [];
  /** The widest in sight after each declaration: the last is the widest now. */
  private readonly widestSoFar: number[] = [];
  /** The columns of everything in sight after each declaration: the last is what a name without a table is looked for among. */
  private readonly columnsSoFar: number[] = [];

  /** How many are declared: a mark to come back to. */
  get mark(): number { return this.order.length; }

  declare(name: string | undefined, width: number, columns: Columns = TABLE_COLUMNS): void {
    const key = name ?? "";
    const entries = this.byName.get(key);
    if (entries) entries.push({ width, columns });
    else this.byName.set(key, [{ width, columns }]);
    this.order.push(key);
    this.declared.push(columns);
    this.widestSoFar.push(Math.max(width, this.widest));
    this.columnsSoFar.push(sat(this.columns + width));
  }

  /** Forgets everything declared since `mark`. */
  backTo(mark: number): void {
    while (this.order.length > mark) {
      this.byName.get(this.order.pop()!)!.pop();
      this.declared.pop();
      this.widestSoFar.pop();
      this.columnsSoFar.pop();
    }
  }

  /** The innermost declaration of the name, as Postgres resolves a WITH query's. */
  innermost(name: string): { width: number; columns: Columns } | undefined {
    return this.byName.get(name)?.at(-1);
  }

  /** The widest declaration of the name at any level in sight: what a name counts where which level it belongs to is Postgres's to say. */
  widestOf(name: string): number | undefined {
    const entries = this.byName.get(name);
    if (!entries || entries.length === 0) return undefined;
    let most = 0;
    for (const entry of entries) most = Math.max(most, entry.width);
    return most;
  }

  /** Every column of the declarations of the name at any level in sight (`a.*`), the costliest of them; undefined when none is declared. */
  allOf(name: string): ColumnCost | undefined {
    const entries = this.byName.get(name);
    if (!entries || entries.length === 0) return undefined;
    let most: ColumnCost = NO_COLUMN;
    for (const entry of entries) most = eitherColumn(most, entry.columns.all);
    return most;
  }

  /**
   * What naming `column` costs: of the declarations of `table` at any level in sight (or, without a
   * table, of every declaration in sight), the costliest column of that name, or of those without a
   * name of their own; undefined when nothing of that name is in sight.
   */
  columnOf(table: string | undefined, column: string): ColumnCost | undefined {
    const look = (columns: Columns): ColumnCost => columns.named.get(column) ?? columns.other;
    if (table !== undefined) {
      const entries = this.byName.get(table);
      if (!entries || entries.length === 0) return undefined;
      let most: ColumnCost = NO_COLUMN;
      for (const entry of entries) most = eitherColumn(most, look(entry.columns));
      return most;
    }
    let most: ColumnCost = NO_COLUMN;
    for (const columns of this.declared) most = eitherColumn(most, look(columns));
    return most;
  }

  /** The declarations of the name at any level in sight as one (what `a.*` spreads); undefined when none is. */
  columnsOf(name: string): Columns | undefined {
    const entries = this.byName.get(name);
    if (!entries || entries.length === 0) return undefined;
    return entries.length === 1 ? entries[0]!.columns : spreadColumns([], entries.map((entry) => entry.columns));
  }

  /** The columns of the declarations since `mark` (a level's FROM items, for its `*`), together. */
  since(mark: number): Columns[] {
    return this.declared.slice(mark);
  }

  get widest(): number { return this.widestSoFar.at(-1) ?? 0; }
  /** The columns of every item in sight, at every level. */
  get columns(): number { return this.columnsSoFar.at(-1) ?? 0; }
}

class Counter {
  fromItems = 0;
  joinColumns = 0;
  outputColumns = 0;
  fromColumns = 0;
  /** What the count adds up besides the columns and the folded constants, in bytes of tree: nodes, literals, levels, items, sort items, copies of pulled-up columns. */
  bytes: number = EXPANSION_COSTS.wrapper;
  /** The values the planner folds, in bytes, as many times as each is built. */
  foldBytes = 0;
  nameLookups = 0;
  /** How many nodes of the tree have been looked at: each is looked at once, and the count is refused past MAX_SHAPE_VISITS. */
  visits = 0;
  /** How many times what is being counted now is built: the product of the factors of the operands it stands in. */
  private weight = 1;
  copies = 1;
  readonly copiedBy = new Set<string>();
  readonly foldedBy = new Set<string>();
  unboundedFold: string | undefined;
  /** What the node visit() looked at last is as a constant, and, for a list, each of its items. */
  private folded: Fold = NOT_CONSTANT;
  private foldedItems: Fold[] = [];
  /** The columns of the statement statement() counted last. */
  private returnedColumns: Columns = TABLE_COLUMNS;
  /** The widest of the company's tables: part of what a name counts that this cannot place. */
  private readonly widestTable: number;
  private readonly queries = new Names();
  private readonly items = new Names();

  /** `copying` false counts every operand and every name once: what the statement would build were nothing copied (only to word a refusal). */
  constructor(
    private readonly tableColumns: ReadonlyMap<string, readonly string[]>,
    private readonly copying = true,
    private readonly parameterBytes: readonly number[] = [],
  ) {
    let widest = UNKNOWN_TABLE_COLUMNS;
    for (const columns of tableColumns.values()) widest = Math.max(widest, columns.length);
    this.widestTable = widest;
  }

  private look(): void {
    this.visits += 1;
    if (this.visits > MAX_SHAPE_VISITS) throw new DataError("invalid", "the statement is too involved for sql_select to count what it would make the database write; simplify it");
  }

  /** Adds `count` of something, as many times as what is being counted now is built. */
  private add(count: number): number {
    return sat(this.weight * count);
  }

  private addBytes(bytes: number): void {
    this.bytes = sat(this.bytes + this.add(bytes));
  }

  /** Everything counted so far, in bytes: what statementShape reports as the expanded size. */
  expanded(): number {
    return sat(
      this.bytes + EXPANSION_COSTS.joinColumn * this.joinColumns + EXPANSION_COSTS.outputColumn * this.outputColumns + EXPANSION_COSTS.fromColumn * this.fromColumns + this.foldBytes,
    );
  }

  /** What counting `work` adds, per time it is built: the expanded size of one copy of it. */
  private costOf(work: () => void): number {
    const before = this.expanded();
    work();
    const after = this.expanded();
    return after >= CEILING ? CEILING : Math.max(0, (after - before) / this.weight);
  }

  /** A name of a column the planner puts a copy of the column's expression in place of: that copy counted, where nothing is counted once only. */
  private copyOf(column: ColumnCost | undefined): void {
    if (!column || column.bytes <= 0 || !this.copying) return;
    this.addBytes(column.bytes);
    this.copiedBy.add("subquery");
  }

  /** What a name counts that cannot be placed: the widest table, WITH query or FROM item in sight. */
  private get widest(): number {
    return Math.max(this.widestTable, this.queries.widest, this.items.widest);
  }

  /**
   * The columns `alias.*` stands for. Which FROM item of that name it is depends on rules this does
   * not re-implement (a LATERAL subquery sees the items before it, another subquery in FROM does
   * not and reaches past them to an outer level): it counts the widest FROM item of that name at any
   * level in sight, which is at least the one Postgres takes; a name declared nowhere counts as
   * the widest thing in sight.
   */
  private starOf(alias: string): number {
    return this.items.widestOf(alias) ?? this.widest;
  }

  /** `value` counted as an operand that Postgres builds `factor` times over; `form` is what copies it, when it does. */
  private operand(value: unknown, factor: number, form: string): number {
    if (value === undefined || value === null) {
      this.folded = NOT_CONSTANT;
      this.foldedItems = [];
      return 0;
    }
    if (factor === 1 || !this.copying) return this.visit(value);
    const saved = this.weight;
    this.weight = sat(saved * factor);
    if (factor > 1) {
      this.copies = Math.max(this.copies, this.weight);
      const name = COPYING[form];
      if (name !== undefined) this.copiedBy.add(name);
    }
    try {
      return this.visit(value);
    } finally {
      this.weight = saved;
    }
  }

  /**
   * Every field of `node` by `rule`: each operand counted at its factor; a field listed as holding no
   * expression skipped; anything else refused, so that no part of a statement goes uncounted. What each
   * operand is as a constant goes into `folds` (a list's items one by one).
   */
  private fields(node: Node, rule: OperandRule, form: string, skip: readonly string[] = [], folds: Record<string, Fold[]> = {}): number {
    let stars = 0;
    for (const key in node) {
      if (key === "type" || key === "_location" || skip.includes(key)) continue;
      const value = node[key];
      const operand = rule.operands?.[key];
      if (operand === undefined) {
        if (value === undefined || value === null || rule.inert?.includes(key)) continue;
        throw new DataError("invalid", `sql_select cannot tell what the database would make of ${describe(form)} as written (its ${key}); write it another way`);
      }
      if (typeof operand === "object") {
        for (const part of Array.isArray(value) ? value : [value]) {
          if (!isNode(part)) continue;
          this.look();
          this.addBytes(operand.each === SORT ? EXPANSION_COSTS.sortItem : EXPANSION_COSTS.node);
          stars += this.fields(part, operand.each, form);
        }
        // A sort clause, a window or a CASE arm: the parts are counted, and the node is not a constant (a CASE arm's are read below).
        folds[key] = [NOT_CONSTANT];
        continue;
      }
      const factor = operand === "items" ? listLength(node.right) : operand;
      // And for each item of an IN list, the comparison Postgres makes of it with its copy of the left.
      if (operand === "items") this.addBytes(sat(EXPANSION_COSTS.node * factor));
      stars += this.operand(value, factor, form);
      folds[key] = Array.isArray(value) ? this.foldedItems : [this.folded];
    }
    return stars;
  }

  /**
   * Anything that is not itself a statement: an expression of one of EXPRESSION_FORMS, counted at the
   * weight it stands at, with every operand at its factor; a statement inside it (a subquery) is
   * counted as one. Returns the columns of the `alias.*` stars it found outside any statement inside
   * it, which Postgres writes out column by column wherever they stand (ROW(a.*), a comparison of
   * rows, a function's arguments, a row of VALUES). Leaves in `folded` what the node is as a constant
   * (and in `foldedItems`, for a list, each item), and counts what the planner folds of it.
   */
  visit(value: unknown): number {
    if (Array.isArray(value)) {
      let stars = 0;
      const items: Fold[] = [];
      for (const item of value) {
        stars = sat(stars + this.visit(item));
        items.push(this.folded);
      }
      this.foldedItems = items;
      this.folded = items.every((fold) => fold.constant) ? { constant: true, bytes: items.reduce((sum, fold) => sat(sum + fold.bytes), 0) } : NOT_CONSTANT;
      return stars;
    }
    if (!isNode(value)) {
      this.folded = NOT_CONSTANT;
      return 0;
    }
    this.look();
    const form = formOf(value);
    if (form === undefined) {
      this.statement(value);
      this.folded = NOT_CONSTANT;
      return 0;
    }
    const rule = EXPRESSION_FORMS[form] ?? callOnTheLists(form);
    if (!rule) throw new DataError("invalid", `${describe(form)} is not something sql_select accepts in a statement`);
    this.addBytes(EXPANSION_COSTS.node);
    if (rule === LITERAL) this.addBytes(EXPANSION_COSTS.literalChar * literalLength(value));
    let stars = 0;
    let named: ColumnCost | undefined;
    if (form === "ref alias.*") {
      const table = nameOf(value.table)!;
      stars = this.starOf(table);
      this.outputColumns = sat(this.outputColumns + this.add(stars));
      this.nameLookups = sat(this.nameLookups + this.add(this.items.mark + stars));
      // A whole row of a pulled-up item is a row of copies of all its columns.
      named = this.items.allOf(table);
      this.copyOf(named);
    } else if (form === "ref") {
      const table = nameOf(value.table);
      // Without a table, Postgres looks for the name in every item in sight; with one, among the items for it, then in its columns.
      const compared = table === undefined ? this.items.columns : this.items.mark + (this.items.widestOf(table) ?? this.widest);
      this.nameLookups = sat(this.nameLookups + this.add(compared));
      named = typeof value.name === "string" ? this.items.columnOf(table, value.name) : undefined;
      this.copyOf(named);
    }
    const folds: Record<string, Fold[]> = {};
    stars = sat(stars + this.fields(value, rule, form, [], folds));
    this.folded = this.foldOf(form, value, folds, named);
    if (this.folded.constant && COMPUTED.has(form.split(" ")[0]!)) {
      this.foldBytes = sat(this.foldBytes + this.add(this.folded.bytes));
      if (form.startsWith("call ") && GROWING.has(form.slice(5))) this.foldedBy.add(form.slice(5));
      if (form === "cast" && castPadding(value.to) > 0) this.foldedBy.add("char(n)");
    }
    return stars;
  }

  /** What the node of `form` is as a constant, from what its operands are (`folds`): see FOLD_RULES. */
  private foldOf(form: string, node: Node, folds: Record<string, Fold[]>, named: ColumnCost | undefined): Fold {
    const all = Object.values(folds).flat();
    if (!all.every((fold) => fold.constant)) return NOT_CONSTANT;
    const v = (key: string, index = 0): number => folds[key]?.[index]?.bytes ?? 0;
    const sum = all.reduce((total, fold) => sat(total + fold.bytes), 0);
    const constant = (bytes: number): Fold => ({ constant: true, bytes: sat(bytes) });
    switch (form) {
      case "integer": case "numeric": case "boolean": case "null":
        return constant(SMALL_VALUE + literalLength(node));
      case "string":
        return constant(stringValueBytes(node));
      case "parameter": {
        const index = Number(String(node.name).slice(1)) - 1;
        return constant(8 * (this.parameterBytes[index] ?? 0) + SMALL_VALUE);
      }
      case "keyword":
        return constant(SMALL_VALUE);
      case "ref":
      case "ref alias.*":
        // A table's column is read at the run; a pulled-up column is what its expression is.
        return named?.fold.constant ? named.fold : NOT_CONSTANT;
      case "ref *":
      case "array select":
        return NOT_CONSTANT;
      case "list":
        return constant(sum);
      case "array":
        return constant(sum + 16 * all.length + SMALL_VALUE);
      case "cast": {
        const pad = castPadding(node.to);
        // A cast's value is its operand's in another form (SMALL_VALUE covers a number or a date as text), and char(n)'s
        // padding besides: not its operand's and SMALL_VALUE again, which would make a chain of casts cost its square.
        return constant(pad < 0 ? sat(sum * (1 - pad)) + SMALL_VALUE : Math.max(sum, SMALL_VALUE) + pad);
      }
      default:
        break;
    }
    if (form.startsWith("binary ")) {
      const op = form.slice("binary ".length);
      if (op === "^") return constant(this.numericPower(v("left"), node.right));
      if (op === "||") return constant(sum + SMALL_VALUE);
      // Arithmetic: a sum or a remainder has at most one digit more than its longer operand, a product as many as
      // both together, a quotient its longer operand's and a scale of up to 1,000 digits; never past the largest
      // numeric. (Each step of a chain is folded and kept: a chain of sums costs about its length times its longest
      // operand.)
      const longer = Math.max(v("left"), v("right"));
      if (op === "+" || op === "-" || op === "%") return constant(Math.min(longer + 1, NUMERIC_MAX_TEXT_BYTES + SMALL_VALUE));
      if (op === "*") return constant(Math.min(sum + 1, NUMERIC_MAX_TEXT_BYTES + SMALL_VALUE));
      if (op === "/") return constant(Math.min(longer + NUMERIC_SCALE_BYTES, NUMERIC_MAX_TEXT_BYTES + SMALL_VALUE));
      if (op === "#>>" || op === "#-") return constant(v("left") + SMALL_VALUE);
      return constant(SMALL_VALUE);
    }
    if (form.startsWith("unary ")) return constant(form === "unary -" || form === "unary +" ? Math.max(sum, SMALL_VALUE) + 1 : SMALL_VALUE);
    if (form.startsWith("ternary ")) return constant(SMALL_VALUE);
    if (form.startsWith("call ")) return this.foldCall(form.slice("call ".length), node, folds);
    // case, arrayIndex, member, extract, substring, overlay: at most their operands together.
    return constant(sum + SMALL_VALUE);
  }

  /** A numeric power: its base's digits as many times as the exponent written says, NUMERIC_MAX_TEXT_BYTES at most. */
  private numericPower(base: number, exponent: unknown): number {
    const times = writtenNumber(exponent);
    return Math.min(NUMERIC_MAX_TEXT_BYTES, times === undefined ? NUMERIC_MAX_TEXT_BYTES : sat(Math.max(1, base) * Math.max(1, times))) + SMALL_VALUE;
  }

  /** What a call of `name` is as a constant, from its arguments (FOLD_RULES). */
  private foldCall(name: string, node: Node, folds: Record<string, Fold[]>): Fold {
    if (node.over || node.filter || node.orderBy || node.distinct) return NOT_CONSTANT;
    const rule = FOLD_RULES[name];
    if (!rule || rule.kind === "not folded") return NOT_CONSTANT;
    const args = Array.isArray(node.args) ? (node.args as unknown[]) : [];
    const v = (index: number): number => folds.args?.[index]?.bytes ?? 0;
    const sum = (folds.args ?? []).reduce((total, fold) => sat(total + fold.bytes), 0);
    /** The number written as argument `index`; a constant that is not written as a number cannot be bounded, and is refused. */
    const written = (index: number): number => {
      const value = writtenNumber(args[index]);
      if (value !== undefined) return value;
      this.unboundedFold ??= name;
      return CEILING;
    };
    const constant = (bytes: number): Fold => ({ constant: true, bytes: sat(bytes) });
    switch (rule.kind) {
      case "small":
        return constant(SMALL_VALUE);
      case "inputs":
        return constant(sat(rule.factor * sum) + rule.plus);
      case "times":
        return constant(sat(v(0) * written(1)) + SMALL_VALUE);
      case "length":
        return constant(sat(4 * written(1)) + v(0) + v(2) + SMALL_VALUE);
      case "numeric":
        return constant(name === "exp" ? Math.min(NUMERIC_MAX_TEXT_BYTES, writtenNumber(args[0]) ?? NUMERIC_MAX_TEXT_BYTES) + SMALL_VALUE : this.numericPower(v(0), args[1]));
      case "replace":
        // Every match of `from` replaced by `to`: at most a copy of `to` for each byte of the string.
        return constant(sat(v(0) * (1 + v(2))) + SMALL_VALUE);
      case "regexp_replace":
        // A match at every place (an empty pattern), each replaced by the replacement, whose \& and \n repeat the match.
        return constant(sat((2 * v(0) + 1) * (1 + v(2))) + SMALL_VALUE);
      case "regexp_match":
        // A capture for each group, each as long as the string at most.
        return constant(sat(v(0) * (1 + v(1))) + SMALL_VALUE);
      case "concat_ws":
        return constant(sat(v(0) * args.length) + sum + SMALL_VALUE);
      case "array_to_string":
        // A separator (and the text for a null) between every two elements.
        return constant(sat(v(0) * (1 + v(1) + v(2))) + SMALL_VALUE);
      case "to_char":
        // Each pattern of the format makes up to about eight characters (RN, two, makes fifteen).
        return constant(sat(8 * v(1)) + v(0) + SMALL_VALUE);
      case "format":
        return constant(sat(v(0) * (1 + sum)) + this.formatWidths(args) + SMALL_VALUE);
      default:
        return NOT_CONSTANT;
    }
  }

  /** The widths a format string written in the statement asks for (every number in it, counted high), and those `*` takes from arguments. */
  private formatWidths(args: unknown[]): number {
    const pattern = args[0];
    if (!isNode(pattern) || pattern.type !== "string" || typeof pattern.value !== "string") {
      this.unboundedFold ??= "format";
      return CEILING;
    }
    let widths = 0;
    for (const match of pattern.value.matchAll(/\d+/g)) widths = sat(widths + Number(match[0]));
    if (pattern.value.includes("*")) {
      for (const arg of args.slice(1)) {
        const width = writtenNumber(arg);
        if (width !== undefined) widths = sat(widths + width);
        else if (!(isNode(arg) && (arg.type === "string" || arg.type === "boolean" || arg.type === "null"))) {
          this.unboundedFold ??= "format";
          return CEILING;
        }
      }
    }
    return widths;
  }

  /** Counts a statement and everything in it, once, and returns how many columns it returns; leaves its columns in `returnedColumns`. */
  statement(node: Node): number {
    this.look();
    switch (node.type) {
      case "select": {
        this.addBytes(EXPANSION_COSTS.level);
        return this.select(node);
      }
      case "union":
      case "union all": {
        const width = this.setOperation(node);
        // Postgres makes one query of a chain of set operations, which returns every column again (a target entry each).
        this.addBytes(sat(EXPANSION_COSTS.outputColumn * width));
        return width;
      }
      case "values": {
        this.allow(node, STATEMENT_FIELDS.VALUES, "VALUES");
        this.addBytes(EXPANSION_COSTS.level);
        // As wide as its widest row; and a row is as wide as its items, where `a.*` is every column of a.
        let width = 0;
        /** Each place's costliest item over the rows: a VALUES of one row is pulled up like a subquery. */
        const places: ColumnCost[] = [];
        let spread = false;
        for (const row of Array.isArray(node.values) ? node.values : []) {
          let columns = 0;
          for (const [index, item] of (Array.isArray(row) ? row : [row]).entries()) {
            let stars = 0;
            const bytes = this.costOf(() => { stars = this.visit(item); });
            if (stars > 0) spread = true;
            const cost: ColumnCost = { bytes, fold: this.folded };
            places[index] = places[index] ? eitherColumn(places[index]!, cost) : cost;
            columns = sat(columns + 1 + stars);
          }
          width = Math.max(width, columns);
        }
        this.outputColumns = sat(this.outputColumns + this.add(width));
        const list = places.map((cost, index) => ({ name: `column${index + 1}`, cost }));
        this.returnedColumns = { ...(spread ? { named: new Map(), other: list.reduce((most, column) => eitherColumn(most, column.cost), NO_COLUMN), all: columnsInOrder(list).all } : columnsInOrder(list)), targets: 1 };
        return width;
      }
      case "with": {
        this.allow(node, STATEMENT_FIELDS.WITH, "WITH");
        const mark = this.queries.mark;
        for (const bound of Array.isArray(node.bind) ? node.bind : []) {
          if (!isNode(bound)) continue;
          this.allow(bound, STATEMENT_FIELDS["WITH query"], "WITH");
          const width = isNode(bound.statement) ? this.statement(bound.statement) : 0;
          this.queries.declare(nameOf(bound.alias), width, isNode(bound.statement) ? this.returnedColumns : TABLE_COLUMNS);
        }
        const width = isNode(node.in) ? this.statement(node.in) : 0;
        this.queries.backTo(mark);
        return width;
      }
      case "with recursive": {
        this.allow(node, STATEMENT_FIELDS["WITH RECURSIVE"], "WITH RECURSIVE");
        // The query returns what the first branch of its body returns (the branch that does not refer to it): the
        // list of names after it renames the first of those columns and does not cut the rest off. So the first
        // branch is counted first, and the other branches after it with the query's width known: every branch
        // once. (Were the first branch to name the query all the same, the query is not declared yet, and a name
        // that is not declared counts as the widest thing in sight.)
        const mark = this.queries.mark;
        const name = nameOf(node.alias);
        const names = Array.isArray(node.columnNames) ? node.columnNames.map((column: unknown) => nameOf(column) ?? "") : [];
        const named = names.length;
        /** The body's branches from the first on, and the UNIONs without ALL among the set operations that join them. */
        const branches: Node[] = [];
        let distinct = 0;
        let at: unknown = node.bind;
        while (isNode(at) && (at.type === "union" || at.type === "union all")) {
          this.look();
          this.allow(at, STATEMENT_FIELDS.UNION, String(at.type));
          this.addBytes(EXPANSION_COSTS.node);
          if (at.type === "union") distinct += 1;
          if (isNode(at.right)) branches.push(at.right);
          at = at.left;
        }
        if (isNode(at)) branches.push(at);
        branches.reverse();
        let width = named;
        let together: Columns | undefined;
        for (const [index, branch] of branches.entries()) {
          const columns = this.statement(branch);
          together = together ? branchesTogether(together, this.returnedColumns) : this.returnedColumns;
          if (index === 0) {
            width = Math.max(named, columns);
            if (name !== undefined) this.queries.declare(name, width, renamed(together, names));
          } else {
            width = Math.max(width, columns);
          }
        }
        // Named again with every branch's columns: what the statement after it reads (counted high, as if pulled up).
        if (name !== undefined && together) this.queries.declare(name, width, renamed(together, names));
        this.outputColumns = sat(this.outputColumns + this.add(distinct * width));
        // A body of more than one branch is a query of set operations, which returns every column again (as above).
        if (branches.length > 1) this.addBytes(sat(EXPANSION_COSTS.outputColumn * width));
        const result = isNode(node.in) ? this.statement(node.in) : 0;
        const returned = this.returnedColumns;
        this.queries.backTo(mark);
        this.returnedColumns = returned;
        return result;
      }
      default:
        throw new DataError("invalid", `${describe(String(node.type))} is not something sql_select accepts in a statement`);
    }
  }

  /** Counts a chain of set operations, each branch once, and returns how many columns it returns; leaves the branches' columns together in `returnedColumns`. */
  private setOperation(node: Node): number {
    this.look();
    this.allow(node, STATEMENT_FIELDS.UNION, String(node.type));
    const branch = (side: unknown): { width: number; columns: Columns } => {
      if (!isNode(side)) return { width: 0, columns: TABLE_COLUMNS };
      const width = side.type === "union" || side.type === "union all" ? this.setOperation(side) : this.statement(side);
      return { width, columns: this.returnedColumns };
    };
    const left = branch(node.left);
    const right = branch(node.right);
    const width = Math.max(left.width, right.width);
    // UNION without ALL has Postgres list a sort operator for every column, at every UNION: once more each.
    this.addBytes(EXPANSION_COSTS.node);
    if (node.type === "union") this.outputColumns = sat(this.outputColumns + this.add(width));
    this.returnedColumns = branchesTogether(left.columns, right.columns);
    return width;
  }

  /** Refuses a field of a statement's node that this does not count. */
  private allow(node: Node, counted: readonly string[], what: string): void {
    for (const key in node) {
      if (key === "type" || key === "_location" || counted.includes(key)) continue;
      if (node[key] === undefined || node[key] === null) continue;
      throw new DataError("invalid", `sql_select cannot tell what the database would make of ${what} as written (its ${key}); write it another way`);
    }
  }

  private select(node: Node): number {
    this.allow(node, STATEMENT_FIELDS.SELECT, "SELECT");
    const mark = this.items.mark;
    let all = 0;
    /** The columns of everything joined so far in the FROM item being read: a JOIN's left side. */
    let joined = 0;
    /** The copies the planner makes of a condition of this level in each of its FROM items (Columns.targets), and in them all. */
    const targetsOf = new Map<string, number>();
    let below = 0;
    /** This level's conditions, each operand of AND on its own: what each cost, and the FROM items it names. */
    const conditions: Array<{ cost: number; names: Set<string> | undefined }> = [];
    const condition = (value: unknown): void => {
      const { parts, ands } = conjuncts(value);
      for (let i = 0; i < ands; i += 1) {
        this.look();
        this.addBytes(EXPANSION_COSTS.node);
      }
      for (const part of parts) conditions.push({ cost: this.costOf(() => this.visit(part)), names: itemsNamed(part) });
    };
    for (const item of Array.isArray(node.from) ? node.from : []) {
      if (!isNode(item)) continue;
      this.fromItems += 1;
      this.addBytes(EXPANSION_COSTS.item);
      const { name, width, columns } = this.fromItem(item);
      // Declared once it is counted: in sight of what follows it in FROM and of every expression of this level,
      // and of everything nested in them.
      this.items.declare(name, width, columns);
      below = sat(below + (columns.targets ?? 0));
      if (name !== undefined) targetsOf.set(name, columns.targets ?? 0);
      all = sat(all + width);
      this.fromColumns = sat(this.fromColumns + this.add(width));
      if (isNode(item.join)) {
        this.allow(item.join, STATEMENT_FIELDS.JOIN, "JOIN");
        this.joinColumns = sat(this.joinColumns + this.add(joined + width));
        joined = sat(joined + width);
        condition(item.join.on);
        if (Array.isArray(item.join.using)) this.addBytes(EXPANSION_COSTS.using * item.join.using.length);
      } else {
        // After a comma: a new item, joined to nothing yet.
        joined = width;
      }
    }
    let returned = 0;
    /** Stars inside the select list's expressions: counted where they stand, and not a second time as this level's columns. */
    let inExpressions = 0;
    /** This level's columns, for the level that reads it: in order while no `*` spreads an item's columns. */
    const listed: Array<{ name: string | undefined; cost: ColumnCost }> = [];
    let spread: Columns[] | undefined;
    for (const column of Array.isArray(node.columns) ? node.columns : []) {
      if (!isNode(column)) continue;
      this.allow(column, STATEMENT_FIELDS["a column of SELECT"], "a column of SELECT");
      const expr = column.expr;
      if (isNode(expr) && expr.type === "ref" && expr.name === "*") {
        this.look();
        const table = nameOf(expr.table);
        const width = table === undefined ? all : this.starOf(table);
        returned = sat(returned + width);
        this.nameLookups = sat(this.nameLookups + this.add(this.items.mark + width));
        // Each column `*` spreads is named once: a copy of it, where the item is pulled up.
        const items = table === undefined ? this.items.since(mark) : [this.starColumns(table)];
        for (const columns of items) this.copyOf(columns.all);
        spread = [...(spread ?? []), ...items];
      } else {
        // One column, and as many more as the stars inside it name: Postgres spreads some of those out as columns
        // of their own, and this does not try to say which.
        let stars = 0;
        const bytes = this.costOf(() => { stars = this.visit(expr); });
        inExpressions = sat(inExpressions + stars);
        returned = sat(returned + 1 + stars);
        const alias = isNode(column.alias) && typeof column.alias.name === "string" ? column.alias.name : isNode(expr) && expr.type === "ref" && typeof expr.name === "string" ? expr.name : undefined;
        listed.push({ name: alias, cost: { bytes, fold: this.folded } });
      }
    }
    // DISTINCT has Postgres list a sort operator for every column it returns: once more.
    this.outputColumns = sat(this.outputColumns + this.add(Math.max(0, (node.distinct === "distinct" ? 2 * returned : returned) - inExpressions)));
    condition(node.where);
    condition(node.having);
    // The planner pushes a condition down into a subquery in FROM, on through the subqueries below it, and into every
    // branch of a set operation, a copy each time (review of fix round 4); and a condition that joins items can give
    // each of them a condition derived from it. So each operand of AND is counted again for every copy in each item of
    // this level it names, and in every item of it when it names a column without saying whose.
    if (this.copying && below > 0) {
      let pushed = 0;
      for (const each of conditions) {
        let copies = 0;
        if (each.names === undefined) copies = below;
        else for (const name of each.names) copies = sat(copies + (targetsOf.get(name) ?? 0));
        pushed = sat(pushed + sat(each.cost * copies));
      }
      if (pushed > 0) {
        this.addBytes(pushed);
        this.copiedBy.add("condition");
      }
    }
    for (const key of ["groupBy", "orderBy"] as const) {
      for (const item of Array.isArray(node[key]) ? (node[key] as unknown[]) : []) {
        this.addBytes(EXPANSION_COSTS.sortItem);
        if (key === "groupBy") this.visit(item);
        else if (isNode(item)) { this.look(); this.fields(item, SORT, "ORDER BY"); }
      }
    }
    if (Array.isArray(node.distinct)) {
      for (const item of node.distinct) {
        this.addBytes(EXPANSION_COSTS.sortItem);
        this.visit(item);
      }
    } else if (node.distinct !== undefined && node.distinct !== null && node.distinct !== "all" && node.distinct !== "distinct") {
      throw new DataError("invalid", "sql_select cannot tell what the database would make of this DISTINCT; write it another way");
    }
    if (isNode(node.limit)) {
      this.allow(node.limit, STATEMENT_FIELDS.LIMIT, "LIMIT");
      this.visit(node.limit.limit);
      this.visit(node.limit.offset);
    }
    this.items.backTo(mark);
    this.returnedColumns = { ...(spread === undefined ? columnsInOrder(listed) : spreadColumns(listed, spread)), targets: sat(1 + below) };
    return returned;
  }

  /** The columns `table.*` spreads: the declarations of that name in sight, together; of a name declared nowhere, none. */
  private starColumns(table: string): Columns {
    return this.items.columnsOf(table) ?? { named: new Map(), other: NO_COLUMN, all: NO_COLUMN };
  }

  private fromItem(item: Node): { name: string | undefined; width: number; columns: Columns } {
    this.look();
    if (item.type === "table" && isNode(item.name)) {
      this.allow(item, STATEMENT_FIELDS["a table in FROM"], "a table in FROM");
      const table = nameOf(item.name);
      const alias = typeof item.name.alias === "string" ? item.name.alias : table;
      if (table === undefined) return { name: alias, width: this.widest, columns: TABLE_COLUMNS };
      // A bare name is a WITH query in sight before it is a table, as in Postgres.
      const query = item.name.schema === undefined ? this.queries.innermost(table) : undefined;
      if (query) return { name: alias, width: query.width, columns: renamed(query.columns, namesOf(item.name.columnNames)) };
      return { name: alias, width: this.tableColumns.get(table)?.length ?? this.widest, columns: TABLE_COLUMNS };
    }
    if (item.type === "statement" && isNode(item.statement)) {
      this.allow(item, STATEMENT_FIELDS["a subquery in FROM"], "a subquery in FROM");
      const width = this.statement(item.statement);
      return { name: typeof item.alias === "string" ? item.alias : undefined, width, columns: renamed(this.returnedColumns, namesOf(item.columnNames)) };
    }
    if (item.type === "call") {
      const form = formOf(item)!;
      if (!EXPRESSION_FORMS[form]) throw new DataError("invalid", `${describe(form)} is not something sql_select accepts in a statement`);
      let stars = 0;
      // A function in FROM whose value the planner can work out is put in place of every name of its columns.
      const bytes = this.costOf(() => {
        this.addBytes(EXPANSION_COSTS.node);
        const folds: Record<string, Fold[]> = {};
        stars = this.fields(item, CALL, form, STATEMENT_FIELDS["a function in FROM"], folds);
        this.folded = this.foldCall(form.slice("call ".length), item, folds);
        if (this.folded.constant) {
          this.foldBytes = sat(this.foldBytes + this.add(this.folded.bytes));
          if (GROWING.has(form.slice(5))) this.foldedBy.add(form.slice(5));
        }
      });
      const named = isNode(item.alias) && Array.isArray(item.alias.columns) ? item.alias.columns.length : 0;
      const args = Array.isArray(item.args) ? item.args.length : 0;
      const each: ColumnCost = { bytes, fold: this.folded };
      return { name: nameOf(item.alias), width: Math.max(named, 2, args + stars) + (item.withOrdinality === true ? 1 : 0), columns: { named: new Map(), other: each, all: each } };
    }
    throw new DataError("invalid", `${describe(String(item.type))} in FROM is not something sql_select accepts`);
  }
}

/**
 * The most items one chain of equalities spans, anywhere in the statement: every `=` between two operands, a row
 * or a list compared place by place, `x IN (SELECT …)` and `x = ANY (SELECT …)` with the subquery's columns, and a
 * JOIN USING with the item before it. A column of one FROM item is one member wherever it is named, so equalities
 * that share it join; any other operand is a member of its own, and counts the items it names. Every FROM item
 * is an item of its own, at whatever level and under whatever alias (eight EXISTS subqueries that each name `t z`
 * are eight items); a column named without its table counts as every item of its level (counted high).
 */
export function equivalentItems(statement: Statement): number {
  return equivalence(statement).items;
}

/**
 * The most items one chain of equalities spans (equivalentItems), and how many columns the statement compares
 * for equality between two items or more, `a.*` counted at the columns of `a`'s table, and at the widest of
 * `tableColumns` when `a` is a subquery, a WITH query or a column named without its table (counted high).
 */
export function equivalence(statement: Statement, tableColumns: ReadonlyMap<string, readonly string[]> = new Map()): { items: number; equalities: number } {
  type Levels = ReadonlyArray<ReadonlyMap<string, string>>;
  const widest = Math.max(1, ...[...tableColumns.values()].map((columns) => columns.length));
  const widths = new Map<string, number>();
  let equalities = 0;
  const parent = new Map<string, string>();
  const items = new Map<string, Set<string>>();
  const levelsOf = new WeakMap<object, Levels>();
  let serial = 0;
  const find = (key: string): string => {
    let at = key;
    while (parent.get(at) !== at) at = parent.get(at)!;
    parent.set(key, at);
    return at;
  };
  const member = (key: string, named: Iterable<string>): string => {
    if (!parent.has(key)) {
      parent.set(key, key);
      items.set(key, new Set());
    }
    for (const name of named) items.get(find(key))!.add(name);
    return key;
  };
  const join = (a: string, b: string): void => {
    const x = find(a);
    const y = find(b);
    if (x === y) return;
    parent.set(y, x);
    for (const name of items.get(y)!) items.get(x)!.add(name);
  };
  const aliasOf = (item: unknown): string | undefined => {
    if (!isNode(item)) return undefined;
    if (item.type === "table" && isNode(item.name)) return typeof item.name.alias === "string" ? item.name.alias : nameOf(item.name);
    return typeof item.alias === "string" ? item.alias : nameOf(item.alias);
  };
  /** The items a SELECT can name: its own FROM items, each given a key of its own, inside the levels around it. */
  const levels = (select: Node, outer: Levels): Levels => {
    const known = levelsOf.get(select);
    if (known !== undefined) return known;
    const own = new Map<string, string>();
    if (Array.isArray(select.from)) {
      for (const item of select.from) {
        const alias = aliasOf(item);
        if (alias === undefined) continue;
        const key = `${alias}#${serial++}`;
        own.set(alias, key);
        const table = isNode(item) && item.type === "table" && isNode(item.name) ? nameOf(item.name) : undefined;
        widths.set(key, (table === undefined ? undefined : tableColumns.get(table)?.length) ?? widest);
      }
    }
    const all = [...outer, own];
    levelsOf.set(select, all);
    return all;
  };
  /** The items a column names: its table's, or every item of the nearest level with any, for a bare column. */
  const itemsOf = (table: string | undefined, at: Levels): string[] => {
    for (let i = at.length - 1; i >= 0; i -= 1) {
      const level = at[i]!;
      if (table === undefined) {
        if (level.size > 0) return [...level.values()];
      } else {
        const key = level.get(table);
        if (key !== undefined) return [key];
      }
    }
    return [`${table ?? "?"}#outside`];
  };
  /** The items an expression names, outside any subquery in it. */
  const namedIn = (value: unknown, at: Levels, into: Set<string>): Set<string> => {
    if (Array.isArray(value)) value.forEach((each) => namedIn(each, at, into));
    else if (isNode(value) && value.type !== "select" && value.type !== "union" && value.type !== "union all" && value.type !== "with") {
      if (value.type === "ref") for (const key of itemsOf(nameOf(value.table), at)) into.add(key);
      else for (const key in value) if (key !== "_location") namedIn(value[key], at, into);
    }
    return into;
  };
  /** The members an operand stands for, place by place, each a key, the items it names and how many columns it is. */
  const members = (value: unknown, at: Levels): Array<[string, string[], number?]> => {
    if (!isNode(value)) return [];
    if (value.type === "ref") {
      const keys = itemsOf(nameOf(value.table), at);
      const width = value.name === "*" ? Math.max(...keys.map((key) => widths.get(key) ?? widest)) : 1;
      return [[`${keys.join("|")}.${String(value.name)}`, keys, width]];
    }
    if (value.type === "list" && Array.isArray(value.expressions)) return value.expressions.flatMap((each: unknown) => members(each, at));
    if (value.type === "call" && nameOf(value.function) === "row" && Array.isArray(value.args)) return value.args.flatMap((each: unknown) => members(each, at));
    if (value.type === "call" && ["any", "some", "all"].includes(String(nameOf(value.function))) && Array.isArray(value.args) && isNode(value.args[0]) && value.args[0].type === "select") return members(value.args[0], at);
    if (value.type === "select" && Array.isArray(value.columns)) {
      const inner = levels(value, at);
      return value.columns.flatMap((column: unknown) => (isNode(column) ? members(column.expr, inner) : []));
    }
    const named = namedIn(value, at, new Set());
    return named.size === 0 ? [] : [[`#${serial++}`, [...named]]];
  };
  const pair = (left: unknown, right: unknown, at: Levels): void => {
    const leftMembers = members(left, at);
    const rightMembers = members(right, at);
    if (leftMembers.length === 0 || rightMembers.length === 0) return;
    const a = leftMembers.map(([key, named]) => member(key, named));
    const b = rightMembers.map(([key, named]) => member(key, named));
    const named = new Set([...leftMembers, ...rightMembers].flatMap(([, keys]) => keys));
    if (named.size > 1) equalities += Math.max(...[leftMembers, rightMembers].map((side) => side.reduce((sum, [, , width]) => sum + (width ?? 1), 0)));
    if (a.length === b.length) a.forEach((key, index) => join(key, b[index]!));
    else for (const key of [...a, ...b]) join(a[0]!, key);
  };
  const walk = (value: unknown, outer: Levels): void => {
    if (Array.isArray(value)) {
      for (const each of value) walk(each, outer);
      return;
    }
    if (!isNode(value)) return;
    let at = outer;
    if (value.type === "select") {
      at = levels(value, outer);
      const own = at[at.length - 1]!;
      let before: string | undefined;
      for (const item of Array.isArray(value.from) ? value.from : []) {
        const alias = aliasOf(item);
        if (isNode(item) && isNode(item.join) && Array.isArray(item.join.using) && alias !== undefined && before !== undefined) {
          for (const column of item.join.using) {
            const name = nameOf(column);
            if (name !== undefined) join(member(`${own.get(before)}.${name}`, [own.get(before)!]), member(`${own.get(alias)}.${name}`, [own.get(alias)!]));
          }
        }
        before = alias ?? before;
      }
    }
    if (value.type === "binary" && (value.op === "=" || value.op === "IN")) pair(value.left, value.right, at);
    for (const key in value) if (key !== "_location") walk(value[key], at);
  };
  walk(statement, []);
  let most = 0;
  for (const key of parent.keys()) if (find(key) === key) most = Math.max(most, items.get(key)!.size);
  return { items: most, equalities };
}

/** The operands of AND in a condition, at any depth, and how many AND nodes join them. */
function conjuncts(value: unknown): { parts: unknown[]; ands: number } {
  if (isNode(value) && value.type === "binary" && value.op === "AND") {
    const left = conjuncts(value.left);
    const right = conjuncts(value.right);
    return { parts: [...left.parts, ...right.parts], ands: left.ands + right.ands + 1 };
  }
  return { parts: value === undefined || value === null ? [] : [value], ands: 0 };
}

/** The items a condition names its columns by (`a.x`, `a.*`), at any depth; undefined when it names a column without saying whose. */
function itemsNamed(value: unknown): Set<string> | undefined {
  const names = new Set<string>();
  let unplaced = false;
  const walk = (at: unknown): void => {
    if (unplaced) return;
    if (Array.isArray(at)) {
      for (const item of at) walk(item);
      return;
    }
    if (!isNode(at)) return;
    if (at.type === "ref") {
      const table = nameOf(at.table);
      if (table === undefined) unplaced = true;
      else names.add(table);
      return;
    }
    for (const key in at) if (key !== "_location") walk(at[key]);
  };
  walk(value);
  return unplaced ? undefined : names;
}

/** The names of a list after an alias (`t(a, b)`). */
function namesOf(list: unknown): string[] {
  return Array.isArray(list) ? list.map((column) => nameOf(column) ?? "") : [];
}

/** A level's columns when `*` spread items' columns among those listed: names from all of them, nothing by place. */
function spreadColumns(listed: ReadonlyArray<{ name: string | undefined; cost: ColumnCost }>, spread: readonly Columns[]): Columns {
  const own = columnsInOrder(listed);
  const named = new Map(own.named);
  let other = own.other;
  let all = listed.length > 0 ? own.all : undefined;
  for (const columns of spread) {
    for (const [name, cost] of columns.named) named.set(name, named.has(name) ? eitherColumn(named.get(name)!, cost) : cost);
    other = eitherColumn(other, columns.other);
    all = all === undefined ? columns.all : bothColumns(all, columns.all);
  }
  return { named, other, all: all ?? NO_COLUMN };
}

/** The forms whose node the planner computes when its operands are constants (a call, an operator, a cast, a constructor…): what is counted as folded. */
const COMPUTED: ReadonlySet<string> = new Set(["call", "binary", "unary", "ternary", "cast", "array", "case", "arrayIndex", "member", "extract", "substring", "overlay"]);

/**
 * What a cast adds to its operand's value: the padding of char(n) (n characters; for an array of
 * char(n), a negative n says each element is padded), nothing for any other type (varchar(n) cuts,
 * numeric(p, s) has 1,000 digits at most, the others are of fixed size).
 */
function castPadding(to: unknown): number {
  if (!isNode(to)) return 0;
  if (to.kind === "array") {
    const inner = castPadding(to.arrayOf);
    return inner > 0 ? -inner : inner;
  }
  const name = typeof to.name === "string" ? to.name.toLowerCase() : "";
  if (name !== "char" && name !== "character" && name !== "bpchar") return 0;
  const length = Array.isArray(to.config) && typeof to.config[0] === "number" ? to.config[0] : 1;
  return Math.max(0, length);
}

/**
 * The most a string constant can be as a value: eight bytes for each of its characters (an array of
 * intervals, the widest a literal can be read as), and, for each exponent written in it, the digits
 * that exponent makes when the planner turns a numeric into text ('1e131000' is 131,001 characters).
 */
function stringValueBytes(node: Node): number {
  const text = typeof node.value === "string" ? node.value : "";
  let bytes = sat(8 * Buffer.byteLength(text) + SMALL_VALUE);
  for (const match of text.matchAll(/e[+-]?(\d{1,7})/gi)) bytes = sat(bytes + Math.min(NUMERIC_MAX_TEXT_BYTES, Number(match[1])));
  return bytes;
}

/** The number an argument writes (an integer or a decimal, a string of digits, a cast of either, a sign before it), or undefined. */
function writtenNumber(node: unknown): number | undefined {
  if (!isNode(node)) return undefined;
  if ((node.type === "integer" || node.type === "numeric") && typeof node.value === "number") return Math.max(0, node.value);
  if (node.type === "string" && typeof node.value === "string" && /^\s*\+?\d{1,12}(\.\d*)?\s*$/.test(node.value)) return Number(node.value);
  if (node.type === "cast") return writtenNumber(node.operand);
  if (node.type === "unary" && node.op === "-") return writtenNumber(node.operand) === undefined ? undefined : 0;
  if (node.type === "unary" && node.op === "+") return writtenNumber(node.operand);
  return undefined;
}

/** How many items the IN list on the right of `node` holds: one when it is not a list (the parser gives `x IN (y)` as x IN y). */
function listLength(right: unknown): number {
  return isNode(right) && right.type === "list" && Array.isArray(right.expressions) ? Math.max(1, right.expressions.length) : 1;
}

/** How long a literal is as written: its place in the text when the parser kept it, else its value's length. */
function literalLength(node: Node): number {
  const at = node._location;
  if (isNode(at) && typeof at.start === "number" && typeof at.end === "number" && at.end >= at.start) return at.end - at.start;
  const value = node.value;
  return typeof value === "string" ? value.length : String(value ?? "").length;
}

/** A form as a refusal names it. */
function describe(form: string): string {
  if (form.startsWith("call ")) return `the function ${form.slice(5)}`;
  if (form.startsWith("binary ") || form.startsWith("unary ") || form.startsWith("ternary ")) return `the operator ${form.slice(form.indexOf(" ") + 1)}`;
  return form;
}

const STATEMENT_TYPES = new Set(["select", "union", "union all", "values", "with", "with recursive"]);

/** What `statement` (the parser's tree of one statement) counts, given the company's tables' columns. */
export function statementShape(statement: Statement, tableColumns: ReadonlyMap<string, readonly string[]>, copying = true, parameterBytes: readonly number[] = []): StatementShape {
  const counter = new Counter(tableColumns, copying, parameterBytes);
  // The plugin's wrapper (sql-wrapper.ts) returns the statement's columns once more, and names each of them once.
  const returned = counter.statement(statement as unknown as Node);
  counter.outputColumns = sat(counter.outputColumns + returned);
  const listedColumns = sat(counter.joinColumns + 2 * counter.outputColumns + Math.ceil(counter.fromColumns / FROM_COLUMNS_PER_LISTED));
  return {
    fromItems: counter.fromItems, joinColumns: counter.joinColumns, outputColumns: counter.outputColumns, fromColumns: counter.fromColumns, visits: counter.visits,
    listedColumns, expandedBytes: Math.ceil(counter.expanded()), nameLookups: counter.nameLookups, copies: counter.copies, copiedBy: [...counter.copiedBy].sort(),
    foldBytes: Math.ceil(counter.foldBytes), foldedBy: [...counter.foldedBy].sort(), unboundedFold: counter.unboundedFold,
  };
}

/** How a refusal for folded constants says what each growing function makes. */
const FOLD_WORDING: Readonly<Record<string, string>> = {
  "char(n)": "char(n) pads its value to n characters",
  repeat: "repeat makes its string as many times as its count",
  lpad: "lpad makes as many characters as its length",
  rpad: "rpad makes as many characters as its length",
  format: "format makes every width its format string asks for",
};

const capitalised = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Throws DataError("invalid", …) when `statement` is over any bound, saying which and what to reduce; returns its shape otherwise. */
export function assertWithinShape(statement: Statement, tableColumns: ReadonlyMap<string, readonly string[]>, parameterBytes: readonly number[] = []): StatementShape {
  const shape = statementShape(statement, tableColumns, true, parameterBytes);
  const count = (n: number): string => n.toLocaleString("en-US");
  const megabytes = (n: number): string => {
    if (n >= CEILING) return "more than a petabyte";
    if (n >= 1024 * 1_048_576) return `${(n / 1024 / 1_048_576).toFixed(n < 10 * 1024 * 1_048_576 ? 1 : 0)} GB`;
    return `${(n / 1_048_576).toFixed(n < 10 * 1_048_576 ? 1 : 0)} MB`;
  };
  if (shape.fromItems > MAX_FROM_ITEMS) {
    throw new DataError("invalid", `the statement reads from ${count(shape.fromItems)} tables, subqueries and functions in all; sql_select allows ${count(MAX_FROM_ITEMS)} in one statement. Split it into several statements`);
  }
  // A chain of equalities over more items than the planner's equivalence classes handle in time (MAX_EQUIVALENT_ITEMS).
  const { items: equivalent, equalities } = equivalence(statement, tableColumns);
  if (equalities > MAX_JOIN_EQUALITIES) {
    throw new DataError(
      "invalid",
      `the statement is too large for sql_select: it compares about ${count(equalities)} columns for equality between its tables, subqueries and WITH queries ` +
        `(ROW(a.*) = ROW(b.*) compares every column of a with b's), and ${count(MAX_JOIN_EQUALITIES)} are allowed, as the database weighs each for every join it tries. ` +
        "Compare the columns that identify a row (a.id = b.id) instead of whole rows",
    );
  }
  if (equivalent > MAX_EQUIVALENT_ITEMS) {
    throw new DataError(
      "invalid",
      `the statement is too large for sql_select: it makes one chain of equalities over ${count(equivalent)} tables, subqueries and WITH queries (a.x = b.y and b.y = c.z ` +
        `is one chain over three; EXISTS and IN subqueries are part of it), and ${count(MAX_EQUIVALENT_ITEMS)} are allowed, as planning such a chain grows fast with its length. ` +
        "Compare each table with one other instead of chaining them all on one column, or split the statement",
    );
  }
  // A value the planner works out whose size a constant decides that the statement does not write as a number.
  if (shape.unboundedFold !== undefined) {
    const what = shape.unboundedFold === "format" ? "format's format string, and a width it takes from an argument," : `the ${shape.unboundedFold === "repeat" ? "count" : shape.unboundedFold === "exp" ? "argument" : "length"} given to ${shape.unboundedFold}`;
    throw new DataError(
      "invalid",
      `the statement is too large for sql_select: ${what} must be written in the statement as a number (or a string) when it is a constant, or come from a table's column: ` +
        "the database works out a constant while it plans the statement, whatever its size (a parameter or an expression of constants among them). Write the number itself",
    );
  }
  const over = (each: StatementShape): boolean => each.listedColumns > MAX_LISTED_COLUMNS || each.expandedBytes > MAX_EXPANDED_BYTES;
  // The copies are named only when they are what puts the statement over: counted once each, it would pass.
  if (over(shape) && shape.copiedBy.length > 0) {
    const once = statementShape(statement, tableColumns, false, parameterBytes);
    if (!over(once)) {
      const why: Record<string, string> = {
        BETWEEN: "BETWEEN analyses the expression on its left twice",
        IN: "IN analyses the expression on its left once for each item of its list",
        subquery: "the database puts a copy of a subquery's or WITH query's column wherever the level above names it",
        condition: "the database puts a copy of a level's conditions into each subquery in its FROM, each subquery below that, and each branch of a UNION ALL there",
      };
      const how: Record<string, string> = {
        BETWEEN: "write the left side of BETWEEN as a column, a constant or a parameter",
        IN: "write the left side of IN as a column, a constant or a parameter, or compare with = ANY (ARRAY[…]) instead of a long IN list",
        subquery: "name each computed column of a subquery or WITH query once in the level above (t.x * 2, not t.x + t.x), or compute it in the level that uses it",
        condition: "put a long condition inside the subquery it is about, or nest and join fewer subqueries under it",
      };
      const times = shape.copies > 1 && !shape.copiedBy.includes("subquery") && !shape.copiedBy.includes("condition") ? shape.copies : Math.ceil(shape.expandedBytes / Math.max(1, once.expandedBytes));
      throw new DataError(
        "invalid",
        `the statement is too large for sql_select: the database would build about ${megabytes(shape.expandedBytes)} to analyse and plan it, and ${megabytes(MAX_EXPANDED_BYTES)} is allowed. ` +
          `${capitalised(shape.copiedBy.map((name) => why[name]).join(", and "))}, so nesting multiplies the statement (here ${shape.copiedBy.includes("subquery") || shape.copiedBy.includes("condition") ? "about" : "up to"} ${count(times)} times). ` +
          `${capitalised(shape.copiedBy.map((name) => how[name]).join("; "))}; and nest less`,
      );
    }
  }
  // The constants the planner folds, when they are what puts the statement over.
  if (shape.expandedBytes > MAX_EXPANDED_BYTES && shape.foldBytes > 0 && shape.expandedBytes - shape.foldBytes <= MAX_EXPANDED_BYTES) {
    const named = shape.foldedBy.length > 0 ? ` (${shape.foldedBy.map((name) => FOLD_WORDING[name] ?? `${name} makes a value as long as the product of its arguments`).join("; ")})` : "";
    throw new DataError(
      "invalid",
      `the statement is too large for sql_select: the database would make about ${megabytes(shape.foldBytes)} of constants while it plans it${named}, and ${megabytes(MAX_EXPANDED_BYTES)} is allowed in all. ` +
        "Write smaller lengths, counts and widths, or work on a table's columns instead of constants",
    );
  }
  if (shape.listedColumns > MAX_LISTED_COLUMNS) {
    throw new DataError(
      "invalid",
      `the statement is too large for sql_select: its joins and select lists spread over about ${count(shape.listedColumns)} columns, and ${count(MAX_LISTED_COLUMNS)} are allowed ` +
        "(each JOIN counts every column of everything it joins, each SELECT level the columns it returns). Join fewer tables, join subqueries that select only the columns needed, and name columns instead of *",
    );
  }
  if (shape.expandedBytes > MAX_EXPANDED_BYTES) {
    throw new DataError(
      "invalid",
      `the statement is too large for sql_select: the database would build about ${megabytes(shape.expandedBytes)} to analyse and plan it, and ${megabytes(MAX_EXPANDED_BYTES)} is allowed. ` +
        "Shorten its constants and lists, write fewer expressions in it, or split it into several statements",
    );
  }
  if (shape.nameLookups > MAX_NAME_LOOKUPS) {
    throw new DataError(
      "invalid",
      `the statement is too large for sql_select: the database would compare about ${count(shape.nameLookups)} column names to find the ones it names, and ${count(MAX_NAME_LOOKUPS)} are allowed. ` +
        "Write each column with its table's alias (a.name), and read from fewer or narrower tables and subqueries",
    );
  }
  return shape;
}
