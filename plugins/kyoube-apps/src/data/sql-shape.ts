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
 * 15, 100 and 1,000 columns at every size, and 3,000 generated at random over the scoping rules
 * with expressions of every admitted form composed at random depth (tests/integration/
 * sql-scoping-gen.ts), Postgres never stored more than 86 per cent of the expanded size it
 * counted, stored 0.97 MB at most, wrote 0.30 MB of WAL at most, took 27 ms at most for both steps
 * of its analysis and grew its backend by 6.2 MB at most. Per position (tests/unit/
 * sql-expansion.spec.ts against tests/fixtures/sql-expansion-measured.json), the backend grew at most
 * 8.2 bytes (17; 5.1 on 16) for each byte the expanded size counts, so the bound holds what one
 * analysis can take to about 13 MB.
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
 * The most the expanded size may be, in bytes: one and a half times the largest tree the judge reads
 * (sql-probe.ts MAX_TREE_BYTES). The expanded size is an upper bound, about one and a half to two
 * times what Postgres stores for most statements, so this admits what the judge can read (a join of
 * 27 tables of 15 columns stores 0.95 MB) while a statement whose tree would be larger than the
 * judge reads is refused unread by the probe, after Postgres has built no more than this.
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
  /** The forms that copy an operand, where they did: "BETWEEN", "IN". */
  copiedBy: string[];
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
  private readonly byName = new Map<string, number[]>();
  private readonly order: string[] = [];
  /** The widest in sight after each declaration: the last is the widest now. */
  private readonly widestSoFar: number[] = [];
  /** The columns of everything in sight after each declaration: the last is what a name without a table is looked for among. */
  private readonly columnsSoFar: number[] = [];

  /** How many are declared: a mark to come back to. */
  get mark(): number { return this.order.length; }

  declare(name: string | undefined, width: number): void {
    const key = name ?? "";
    const widths = this.byName.get(key);
    if (widths) widths.push(width);
    else this.byName.set(key, [width]);
    this.order.push(key);
    this.widestSoFar.push(Math.max(width, this.widest));
    this.columnsSoFar.push(sat(this.columns + width));
  }

  /** Forgets everything declared since `mark`. */
  backTo(mark: number): void {
    while (this.order.length > mark) {
      this.byName.get(this.order.pop()!)!.pop();
      this.widestSoFar.pop();
      this.columnsSoFar.pop();
    }
  }

  /** The innermost declaration of the name, as Postgres resolves a WITH query's. */
  innermost(name: string): number | undefined {
    return this.byName.get(name)?.at(-1);
  }

  /** The widest declaration of the name at any level in sight: what a name counts where which level it belongs to is Postgres's to say. */
  widestOf(name: string): number | undefined {
    const widths = this.byName.get(name);
    if (!widths || widths.length === 0) return undefined;
    let most = 0;
    for (const width of widths) most = Math.max(most, width);
    return most;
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
  /** What the count adds up besides the columns, in bytes of tree: nodes, literals, levels, items, sort items. */
  bytes: number = EXPANSION_COSTS.wrapper;
  nameLookups = 0;
  /** How many nodes of the tree have been looked at: each is looked at once, and the count is refused past MAX_SHAPE_VISITS. */
  visits = 0;
  /** How many times what is being counted now is built: the product of the factors of the operands it stands in. */
  private weight = 1;
  copies = 1;
  readonly copiedBy = new Set<string>();
  /** The widest of the company's tables: part of what a name counts that this cannot place. */
  private readonly widestTable: number;
  private readonly queries = new Names();
  private readonly items = new Names();

  /** `copying` false counts every operand once: what the statement would build were nothing copied (only to word a refusal). */
  constructor(
    private readonly tableColumns: ReadonlyMap<string, readonly string[]>,
    private readonly copying = true,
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
    if (value === undefined || value === null) return 0;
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
   * expression skipped; anything else refused, so that no part of a statement goes uncounted.
   */
  private fields(node: Node, rule: OperandRule, form: string, skip: readonly string[] = []): number {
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
        continue;
      }
      const factor = operand === "items" ? listLength(node.right) : operand;
      // And for each item of an IN list, the comparison Postgres makes of it with its copy of the left.
      if (operand === "items") this.addBytes(sat(EXPANSION_COSTS.node * factor));
      stars += this.operand(value, factor, form);
    }
    return stars;
  }

  /**
   * Anything that is not itself a statement: an expression of one of EXPRESSION_FORMS, counted at the
   * weight it stands at, with every operand at its factor; a statement inside it (a subquery) is
   * counted as one. Returns the columns of the `alias.*` stars it found outside any statement inside
   * it, which Postgres writes out column by column wherever they stand (ROW(a.*), a comparison of
   * rows, a function's arguments, a row of VALUES).
   */
  visit(value: unknown): number {
    if (Array.isArray(value)) {
      let stars = 0;
      for (const item of value) stars = sat(stars + this.visit(item));
      return stars;
    }
    if (!isNode(value)) return 0;
    this.look();
    const form = formOf(value);
    if (form === undefined) {
      this.statement(value);
      return 0;
    }
    const rule = EXPRESSION_FORMS[form] ?? callOnTheLists(form);
    if (!rule) throw new DataError("invalid", `${describe(form)} is not something sql_select accepts in a statement`);
    this.addBytes(EXPANSION_COSTS.node);
    if (rule === LITERAL) this.addBytes(EXPANSION_COSTS.literalChar * literalLength(value));
    let stars = 0;
    if (form === "ref alias.*") {
      stars = this.starOf(nameOf(value.table)!);
      this.outputColumns = sat(this.outputColumns + this.add(stars));
      this.nameLookups = sat(this.nameLookups + this.add(this.items.mark + stars));
    } else if (form === "ref") {
      const table = nameOf(value.table);
      // Without a table, Postgres looks for the name in every item in sight; with one, among the items for it, then in its columns.
      const compared = table === undefined ? this.items.columns : this.items.mark + (this.items.widestOf(table) ?? this.widest);
      this.nameLookups = sat(this.nameLookups + this.add(compared));
    }
    return sat(stars + this.fields(value, rule, form));
  }

  /** Counts a statement and everything in it, once, and returns how many columns it returns. */
  statement(node: Node): number {
    this.look();
    switch (node.type) {
      case "select":
        this.addBytes(EXPANSION_COSTS.level);
        return this.select(node);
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
        for (const row of Array.isArray(node.values) ? node.values : []) {
          let columns = 0;
          for (const item of Array.isArray(row) ? row : [row]) columns = sat(columns + 1 + this.visit(item));
          width = Math.max(width, columns);
        }
        this.outputColumns = sat(this.outputColumns + this.add(width));
        return width;
      }
      case "with": {
        this.allow(node, STATEMENT_FIELDS.WITH, "WITH");
        const mark = this.queries.mark;
        for (const bound of Array.isArray(node.bind) ? node.bind : []) {
          if (!isNode(bound)) continue;
          this.allow(bound, STATEMENT_FIELDS["WITH query"], "WITH");
          const width = isNode(bound.statement) ? this.statement(bound.statement) : 0;
          this.queries.declare(nameOf(bound.alias), width);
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
        const named = Array.isArray(node.columnNames) ? node.columnNames.length : 0;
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
        for (const [index, branch] of branches.entries()) {
          const columns = this.statement(branch);
          if (index === 0) {
            width = Math.max(named, columns);
            if (name !== undefined) this.queries.declare(name, width);
          } else {
            width = Math.max(width, columns);
          }
        }
        this.outputColumns = sat(this.outputColumns + this.add(distinct * width));
        // A body of more than one branch is a query of set operations, which returns every column again (as above).
        if (branches.length > 1) this.addBytes(sat(EXPANSION_COSTS.outputColumn * width));
        const result = isNode(node.in) ? this.statement(node.in) : 0;
        this.queries.backTo(mark);
        return result;
      }
      default:
        throw new DataError("invalid", `${describe(String(node.type))} is not something sql_select accepts in a statement`);
    }
  }

  /** Counts a chain of set operations, each branch once, and returns how many columns it returns. */
  private setOperation(node: Node): number {
    this.look();
    this.allow(node, STATEMENT_FIELDS.UNION, String(node.type));
    const branch = (side: unknown): number => {
      if (!isNode(side)) return 0;
      return side.type === "union" || side.type === "union all" ? this.setOperation(side) : this.statement(side);
    };
    const width = Math.max(branch(node.left), branch(node.right));
    // UNION without ALL has Postgres list a sort operator for every column, at every UNION: once more each.
    this.addBytes(EXPANSION_COSTS.node);
    if (node.type === "union") this.outputColumns = sat(this.outputColumns + this.add(width));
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
    for (const item of Array.isArray(node.from) ? node.from : []) {
      if (!isNode(item)) continue;
      this.fromItems += 1;
      this.addBytes(EXPANSION_COSTS.item);
      const { name, width } = this.fromItem(item);
      // Declared once it is counted: in sight of what follows it in FROM and of every expression of this level,
      // and of everything nested in them.
      this.items.declare(name, width);
      all = sat(all + width);
      this.fromColumns = sat(this.fromColumns + this.add(width));
      if (isNode(item.join)) {
        this.allow(item.join, STATEMENT_FIELDS.JOIN, "JOIN");
        this.joinColumns = sat(this.joinColumns + this.add(joined + width));
        joined = sat(joined + width);
        this.visit(item.join.on);
        if (Array.isArray(item.join.using)) this.addBytes(EXPANSION_COSTS.using * item.join.using.length);
      } else {
        // After a comma: a new item, joined to nothing yet.
        joined = width;
      }
    }
    let returned = 0;
    /** Stars inside the select list's expressions: counted where they stand, and not a second time as this level's columns. */
    let inExpressions = 0;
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
      } else {
        // One column, and as many more as the stars inside it name: Postgres spreads some of those out as columns
        // of their own, and this does not try to say which.
        const stars = this.visit(expr);
        inExpressions = sat(inExpressions + stars);
        returned = sat(returned + 1 + stars);
      }
    }
    // DISTINCT has Postgres list a sort operator for every column it returns: once more.
    this.outputColumns = sat(this.outputColumns + this.add(Math.max(0, (node.distinct === "distinct" ? 2 * returned : returned) - inExpressions)));
    this.visit(node.where);
    this.visit(node.having);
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
    return returned;
  }

  private fromItem(item: Node): { name: string | undefined; width: number } {
    this.look();
    if (item.type === "table" && isNode(item.name)) {
      this.allow(item, STATEMENT_FIELDS["a table in FROM"], "a table in FROM");
      const table = nameOf(item.name);
      const alias = typeof item.name.alias === "string" ? item.name.alias : table;
      if (table === undefined) return { name: alias, width: this.widest };
      // A bare name is a WITH query in sight before it is a table, as in Postgres.
      const query = item.name.schema === undefined ? this.queries.innermost(table) : undefined;
      return { name: alias, width: query ?? this.tableColumns.get(table)?.length ?? this.widest };
    }
    if (item.type === "statement" && isNode(item.statement)) {
      this.allow(item, STATEMENT_FIELDS["a subquery in FROM"], "a subquery in FROM");
      return { name: typeof item.alias === "string" ? item.alias : undefined, width: this.statement(item.statement) };
    }
    if (item.type === "call") {
      const form = formOf(item)!;
      if (!EXPRESSION_FORMS[form]) throw new DataError("invalid", `${describe(form)} is not something sql_select accepts in a statement`);
      this.addBytes(EXPANSION_COSTS.node);
      const stars = this.fields(item, CALL, form, STATEMENT_FIELDS["a function in FROM"]);
      const named = isNode(item.alias) && Array.isArray(item.alias.columns) ? item.alias.columns.length : 0;
      const args = Array.isArray(item.args) ? item.args.length : 0;
      return { name: nameOf(item.alias), width: Math.max(named, 2, args + stars) + (item.withOrdinality === true ? 1 : 0) };
    }
    throw new DataError("invalid", `${describe(String(item.type))} in FROM is not something sql_select accepts`);
  }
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
export function statementShape(statement: Statement, tableColumns: ReadonlyMap<string, readonly string[]>, copying = true): StatementShape {
  const counter = new Counter(tableColumns, copying);
  // The plugin's wrapper (sql-wrapper.ts) returns the statement's columns once more.
  const returned = counter.statement(statement as unknown as Node);
  counter.outputColumns = sat(counter.outputColumns + returned);
  const listedColumns = sat(counter.joinColumns + 2 * counter.outputColumns + Math.ceil(counter.fromColumns / FROM_COLUMNS_PER_LISTED));
  const expandedBytes = sat(
    counter.bytes + EXPANSION_COSTS.joinColumn * counter.joinColumns + EXPANSION_COSTS.outputColumn * counter.outputColumns + EXPANSION_COSTS.fromColumn * counter.fromColumns,
  );
  return {
    fromItems: counter.fromItems, joinColumns: counter.joinColumns, outputColumns: counter.outputColumns, fromColumns: counter.fromColumns, visits: counter.visits,
    listedColumns, expandedBytes: Math.ceil(expandedBytes), nameLookups: counter.nameLookups, copies: counter.copies, copiedBy: [...counter.copiedBy].sort(),
  };
}

/** Throws DataError("invalid", …) when `statement` is over any bound, saying which and what to reduce; returns its shape otherwise. */
export function assertWithinShape(statement: Statement, tableColumns: ReadonlyMap<string, readonly string[]>): StatementShape {
  const shape = statementShape(statement, tableColumns);
  const count = (n: number): string => n.toLocaleString("en-US");
  const megabytes = (n: number): string => {
    if (n >= CEILING) return "more than a petabyte";
    if (n >= 1024 * 1_048_576) return `${(n / 1024 / 1_048_576).toFixed(n < 10 * 1024 * 1_048_576 ? 1 : 0)} GB`;
    return `${(n / 1_048_576).toFixed(n < 10 * 1_048_576 ? 1 : 0)} MB`;
  };
  if (shape.fromItems > MAX_FROM_ITEMS) {
    throw new DataError("invalid", `the statement reads from ${count(shape.fromItems)} tables, subqueries and functions in all; sql_select allows ${count(MAX_FROM_ITEMS)} in one statement. Split it into several statements`);
  }
  const over = (each: StatementShape): boolean => each.listedColumns > MAX_LISTED_COLUMNS || each.expandedBytes > MAX_EXPANDED_BYTES;
  // The copies are named only when they are what puts the statement over: counted once each, it would pass.
  if (over(shape) && shape.copiedBy.length > 0 && !over(statementShape(statement, tableColumns, false))) {
    const copied = shape.copiedBy.map((name) => (name === "BETWEEN" ? "BETWEEN analyses the expression on its left twice" : "IN analyses the expression on its left once for each item of its list")).join(", and ");
    throw new DataError(
      "invalid",
      `the statement is too large for sql_select: the database would build about ${megabytes(shape.expandedBytes)} to analyse it, and ${megabytes(MAX_EXPANDED_BYTES)} is allowed. ${copied}, ` +
        `so nesting multiplies the statement (here up to ${count(shape.copies)} times). Write the left side of ${shape.copiedBy.join(" and ")} as a column, a constant or a parameter, nest ${shape.copiedBy.length > 1 ? "them" : "it"} less` +
        `${shape.copiedBy.includes("IN") ? ", or compare with = ANY (ARRAY[…]) instead of a long IN list" : ""}`,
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
      `the statement is too large for sql_select: the database would build about ${megabytes(shape.expandedBytes)} to analyse it, and ${megabytes(MAX_EXPANDED_BYTES)} is allowed. ` +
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
