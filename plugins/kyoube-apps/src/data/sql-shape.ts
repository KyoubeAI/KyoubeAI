import type { Statement } from "pgsql-ast-parser";
import { DataError } from "./errors.js";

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
 * Measured on Postgres 16.15 and 17.11: a joined column is about 160 bytes of tree and a returned
 * one about 300, so MAX_LISTED_COLUMNS is about one megabyte of tree. As a property
 * (tests/integration/sql-shape-stored.spec.ts, on 16 and 17): of 1,514 statements (30 forms over
 * tables of 6, 15, 100 and 1,000 columns at every size up to the bound, and the 74 statements of
 * two reviews) 898 are admitted, and the largest tree Postgres stores for any of them is 0.92 MB;
 * of 3,000 generated at random over the scoping rules (stars, aliases reused at every level,
 * VALUES, ROW, LATERAL and plain subqueries in FROM, recursive and plain WITH queries, at random
 * depth; tests/integration/sql-scoping-gen.ts) 1,672 are admitted, and the largest is 1.07 MB,
 * which sql-probe.ts then refuses unread. None wrote more than 0.34 MB of write-ahead log. The test
 * holds every admitted statement to 1.5 MB of tree and 0.4 MB of log (and the suite runs 300 of the
 * generated ones). Should the count still be short somewhere, what one company can make Postgres
 * write through the probe is bounded on its own (src/db/sql-probe-budget.ts). Lists that hold no FROM item and no column list (IN
 * lists, CASE arms, VALUES rows, subqueries without FROM) grow the tree in step with the text,
 * which sql-structure.ts bounds at 2,500 words and symbols: at most about 0.5 MB.
 *
 * How generous. The fifteen realistic statements of the test suite count 66 at most. A join of
 * eight tables of thirty columns each, returning twenty named columns, counts 1,160: under a
 * fifth of the bound. Ten tables of a hundred columns pass, and
 * twenty-seven of fifteen. A statement over the bound can almost always be written under it by
 * joining subqueries that select only the columns needed: a subquery counts what it returns, not
 * what its tables hold.
 *
 * The count is an estimate where the validator cannot know better (a function in FROM counts the
 * columns its alias names, or its arguments, two at least; USING and NATURAL joins count their
 * shared columns on both sides, though Postgres merges them). It errs high for those, and it is
 * not the security boundary: whatever it lets through, the judge refuses a tree over its own bound
 * without reading it.
 */

/** How many FROM items one statement may hold, at all levels together. */
export const MAX_FROM_ITEMS = 50;
/** How many columns a statement's joins and select lists may spread over, counted as the header says. */
export const MAX_LISTED_COLUMNS = 6_000;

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
}

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const nameOf = (value: unknown): string | undefined => (isNode(value) && typeof value.name === "string" ? value.name : undefined);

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

  /** How many are declared: a mark to come back to. */
  get mark(): number { return this.order.length; }

  declare(name: string, width: number): void {
    const widths = this.byName.get(name);
    if (widths) widths.push(width);
    else this.byName.set(name, [width]);
    this.order.push(name);
    this.widestSoFar.push(Math.max(width, this.widest));
  }

  /** Forgets everything declared since `mark`. */
  backTo(mark: number): void {
    while (this.order.length > mark) {
      this.byName.get(this.order.pop()!)!.pop();
      this.widestSoFar.pop();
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
}

class Counter {
  fromItems = 0;
  joinColumns = 0;
  outputColumns = 0;
  fromColumns = 0;
  /** How many nodes of the tree have been looked at: each is looked at once, and the count is refused past MAX_SHAPE_VISITS. */
  visits = 0;
  /** The widest of the company's tables: part of what a name counts that this cannot place. */
  private readonly widestTable: number;
  private readonly queries = new Names();
  private readonly items = new Names();

  constructor(private readonly tableColumns: ReadonlyMap<string, readonly string[]>) {
    let widest = UNKNOWN_TABLE_COLUMNS;
    for (const columns of tableColumns.values()) widest = Math.max(widest, columns.length);
    this.widestTable = widest;
  }

  private look(): void {
    this.visits += 1;
    if (this.visits > MAX_SHAPE_VISITS) throw new DataError("invalid", "the statement is too involved for sql_select to count what it would make the database write; simplify it");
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

  /**
   * Anything that is not itself a statement: looks for the statements inside it, and for `alias.*`,
   * which Postgres writes out column by column wherever it stands (ROW(a.*), a comparison of rows,
   * a function's arguments, a row of VALUES). Returns the columns of the stars it found outside any
   * statement inside it.
   */
  visit(value: unknown): number {
    if (Array.isArray(value)) {
      let stars = 0;
      for (const item of value) stars += this.visit(item);
      return stars;
    }
    if (!isNode(value)) return 0;
    this.look();
    if (typeof value.type === "string" && STATEMENT_TYPES.has(value.type)) {
      this.statement(value);
      return 0;
    }
    let stars = 0;
    // A bare * in an expression is count(*)'s, which names no column.
    if (value.type === "ref" && value.name === "*" && nameOf(value.table) !== undefined) {
      stars = this.starOf(nameOf(value.table)!);
      this.outputColumns += stars;
    }
    for (const key in value) if (key !== "_location") stars += this.visit(value[key]);
    return stars;
  }

  /** Counts a statement and everything in it, once, and returns how many columns it returns. */
  statement(node: Node): number {
    this.look();
    switch (node.type) {
      case "select":
        return this.select(node);
      case "union":
      case "union all": {
        const left = isNode(node.left) ? this.statement(node.left) : 0;
        const right = isNode(node.right) ? this.statement(node.right) : 0;
        const width = Math.max(left, right);
        // UNION without ALL has Postgres list a sort operator for every column, at every UNION: once more each.
        if (node.type === "union") this.outputColumns += width;
        return width;
      }
      case "values": {
        // As wide as its widest row; and a row is as wide as its items, where `a.*` is every column of a.
        let width = 0;
        for (const row of Array.isArray(node.values) ? node.values : []) {
          let columns = 0;
          for (const item of Array.isArray(row) ? row : [row]) columns += 1 + this.visit(item);
          width = Math.max(width, columns);
        }
        this.outputColumns += width;
        return width;
      }
      case "with": {
        const mark = this.queries.mark;
        for (const bound of Array.isArray(node.bind) ? node.bind : []) {
          if (!isNode(bound)) continue;
          const width = isNode(bound.statement) ? this.statement(bound.statement) : 0;
          const name = nameOf(bound.alias);
          if (name !== undefined) this.queries.declare(name, width);
        }
        const width = isNode(node.in) ? this.statement(node.in) : 0;
        this.queries.backTo(mark);
        return width;
      }
      case "with recursive": {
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
        this.outputColumns += distinct * width;
        const result = isNode(node.in) ? this.statement(node.in) : 0;
        this.queries.backTo(mark);
        return result;
      }
      default: {
        // Not a statement this knows: counted for whatever statements it holds, and as wide as the widest thing in sight.
        let stars = 0;
        for (const key in node) if (key !== "_location") stars += this.visit(node[key]);
        return this.widest + stars;
      }
    }
  }

  private select(node: Node): number {
    const mark = this.items.mark;
    let all = 0;
    /** The columns of everything joined so far in the FROM item being read: a JOIN's left side. */
    let joined = 0;
    for (const item of Array.isArray(node.from) ? node.from : []) {
      if (!isNode(item)) continue;
      this.fromItems += 1;
      const { name, width } = this.fromItem(item);
      // Declared once it is counted: in sight of what follows it in FROM and of every expression of this level,
      // and of everything nested in them.
      if (name !== undefined) this.items.declare(name, width);
      all += width;
      this.fromColumns += width;
      if (isNode(item.join)) {
        this.joinColumns += joined + width;
        joined += width;
        this.visit(item.join);
      } else {
        // After a comma: a new item, joined to nothing yet.
        joined = width;
      }
    }
    let returned = 0;
    /** Stars inside the select list's expressions: counted where they stand, and not a second time as this level's columns. */
    let inExpressions = 0;
    for (const column of Array.isArray(node.columns) ? node.columns : []) {
      const expr = isNode(column) ? column.expr : undefined;
      if (isNode(expr) && expr.type === "ref" && expr.name === "*") {
        this.look();
        const table = nameOf(expr.table);
        returned += table === undefined ? all : this.starOf(table);
      } else {
        // One column, and as many more as the stars inside it name: Postgres spreads some of those out as columns
        // of their own, and this does not try to say which.
        const stars = this.visit(expr);
        inExpressions += stars;
        returned += 1 + stars;
      }
    }
    // DISTINCT has Postgres list a sort operator for every column it returns: once more.
    this.outputColumns += (node.distinct ? 2 * returned : returned) - inExpressions;
    for (const key in node) if (key !== "from" && key !== "columns" && key !== "_location") this.visit(node[key]);
    this.items.backTo(mark);
    return returned;
  }

  private fromItem(item: Node): { name: string | undefined; width: number } {
    this.look();
    if (item.type === "table" && isNode(item.name)) {
      const table = nameOf(item.name);
      const alias = typeof item.name.alias === "string" ? item.name.alias : table;
      if (table === undefined) return { name: alias, width: this.widest };
      // A bare name is a WITH query in sight before it is a table, as in Postgres.
      const query = item.name.schema === undefined ? this.queries.innermost(table) : undefined;
      return { name: alias, width: query ?? this.tableColumns.get(table)?.length ?? this.widest };
    }
    if (item.type === "statement" && isNode(item.statement)) {
      return { name: typeof item.alias === "string" ? item.alias : undefined, width: this.statement(item.statement) };
    }
    if (item.type === "call") {
      const stars = this.visit(item.args);
      const named = isNode(item.alias) && Array.isArray(item.alias.columns) ? item.alias.columns.length : 0;
      const args = Array.isArray(item.args) ? item.args.length : 0;
      return { name: nameOf(item.alias), width: Math.max(named, 2, args + stars) + (item.withOrdinality === true ? 1 : 0) };
    }
    // Not a FROM item this knows: counted for whatever statements it holds, and as wide as the widest thing in sight.
    let stars = 0;
    for (const key in item) if (key !== "_location" && key !== "join") stars += this.visit(item[key]);
    return { name: undefined, width: this.widest + stars };
  }
}

const STATEMENT_TYPES = new Set(["select", "union", "union all", "values", "with", "with recursive"]);

/** What `statement` (the parser's tree of one statement) counts, given the company's tables' columns. */
export function statementShape(statement: Statement, tableColumns: ReadonlyMap<string, readonly string[]>): StatementShape {
  const counter = new Counter(tableColumns);
  // The plugin's wrapper (sql-wrapper.ts) returns the statement's columns once more.
  const returned = counter.statement(statement as unknown as Node);
  counter.outputColumns += returned;
  return {
    fromItems: counter.fromItems, joinColumns: counter.joinColumns, outputColumns: counter.outputColumns, fromColumns: counter.fromColumns, visits: counter.visits,
    listedColumns: counter.joinColumns + 2 * counter.outputColumns + Math.ceil(counter.fromColumns / FROM_COLUMNS_PER_LISTED),
  };
}

/** Throws DataError("invalid", …) when `statement` is over either bound, saying which and what to reduce. */
export function assertWithinShape(statement: Statement, tableColumns: ReadonlyMap<string, readonly string[]>): void {
  const shape = statementShape(statement, tableColumns);
  const count = (n: number): string => n.toLocaleString("en-US");
  if (shape.fromItems > MAX_FROM_ITEMS) {
    throw new DataError("invalid", `the statement reads from ${count(shape.fromItems)} tables, subqueries and functions in all; sql_select allows ${count(MAX_FROM_ITEMS)} in one statement. Split it into several statements`);
  }
  if (shape.listedColumns > MAX_LISTED_COLUMNS) {
    throw new DataError(
      "invalid",
      `the statement is too large for sql_select: its joins and select lists spread over about ${count(shape.listedColumns)} columns, and ${count(MAX_LISTED_COLUMNS)} are allowed ` +
        "(each JOIN counts every column of everything it joins, each SELECT level the columns it returns). Join fewer tables, join subqueries that select only the columns needed, and name columns instead of *",
    );
  }
}
