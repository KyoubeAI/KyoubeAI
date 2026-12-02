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
 * And, since a review found three forms this did not count (fix round 2): `alias.*` is the columns
 * of the FROM item of that name at its own level or a level around it (a LATERAL subquery or a
 * subquery in a condition can return an outer table whole); `alias.*` inside an expression counts
 * those columns as returned (Postgres writes ROW(a.*), a comparison of rows and a function's
 * arguments out column by column); a recursive WITH query is as wide as the first branch of its
 * body, whatever its list of names says; UNION without ALL and DISTINCT count their columns once
 * more (a sort operator each). Where the count cannot place a name, it is as wide as the widest
 * table or WITH query in sight: it counts high.
 *
 * Measured on Postgres 16.15 and 17.11: a joined column is about 160 bytes of tree and a returned
 * one about 300, so MAX_LISTED_COLUMNS is about one megabyte of tree. As a property
 * (tests/integration/sql-shape-stored.spec.ts: 30 forms over tables of 6, 15, 100 and 1,000
 * columns at every size up to the bound, and a review's 58 statements): of 1,498 statements 912
 * are admitted, and the largest tree Postgres stores for any of them is 0.92 MB, with 285 kB of
 * write-ahead log; the test holds 1.5 MB. Lists that hold no FROM item and no column list (IN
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
  /** joinColumns + 2 × outputColumns + fromColumns / 8: what MAX_LISTED_COLUMNS bounds. */
  listedColumns: number;
}

type Node = Record<string, unknown>;
type Scope = ReadonlyMap<string, number>;
/** The FROM items in sight of a query level, by the name a statement can qualify with, with the columns of each: its own, and those of the levels around it. */
interface Sight { widths: Map<string, number>; outer: Sight | undefined }

const STATEMENT_TYPES = new Set(["select", "union", "union all", "values", "with", "with recursive"]);

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const nameOf = (value: unknown): string | undefined => (isNode(value) && typeof value.name === "string" ? value.name : undefined);

class Counter {
  fromItems = 0;
  joinColumns = 0;
  outputColumns = 0;
  fromColumns = 0;
  /** The widest of the company's tables: what a name counts that this cannot place. */
  private readonly widestTable: number;

  constructor(private readonly tableColumns: ReadonlyMap<string, readonly string[]>) {
    this.widestTable = Math.max(UNKNOWN_TABLE_COLUMNS, ...[...tableColumns.values()].map((columns) => columns.length));
  }

  /** The columns `alias.*` stands for: the FROM item of that name at this level or one around it; a name it cannot place counts as the widest thing in sight. */
  private starOf(alias: string, sight: Sight | undefined, scope: Scope): number {
    for (let at = sight; at; at = at.outer) {
      const width = at.widths.get(alias);
      if (width !== undefined) return width;
    }
    return this.widest(sight, scope);
  }

  private widest(sight: Sight | undefined, scope: Scope): number {
    let most = this.widestTable;
    for (const width of scope.values()) most = Math.max(most, width);
    for (let at = sight; at; at = at.outer) for (const width of at.widths.values()) most = Math.max(most, width);
    return most;
  }

  /** Anything that is not itself a statement: looks for the statements inside it, and for `alias.*` in an expression, which Postgres writes out column by column wherever it stands (ROW(a.*), a comparison of rows, a function's argument). */
  visit(value: unknown, scope: Scope, sight: Sight | undefined): void {
    if (Array.isArray(value)) {
      for (const item of value) this.visit(item, scope, sight);
      return;
    }
    if (!isNode(value)) return;
    if (typeof value.type === "string" && STATEMENT_TYPES.has(value.type)) {
      this.statement(value, scope, sight);
      return;
    }
    // A bare * in an expression is count(*)'s, which names no column.
    if (value.type === "ref" && value.name === "*" && nameOf(value.table) !== undefined) this.outputColumns += this.starOf(nameOf(value.table)!, sight, scope);
    for (const [key, inner] of Object.entries(value)) if (key !== "_location") this.visit(inner, scope, sight);
  }

  /** Counts a statement and everything in it, and returns how many columns it returns. `scope` is the WITH queries in sight, by name, with the columns each returns; `sight` the FROM items of the levels around it. */
  statement(node: Node, scope: Scope, sight: Sight | undefined): number {
    switch (node.type) {
      case "select":
        return this.select(node, scope, sight);
      case "union":
      case "union all": {
        const left = isNode(node.left) ? this.statement(node.left, scope, sight) : 0;
        const right = isNode(node.right) ? this.statement(node.right, scope, sight) : 0;
        const width = Math.max(left, right);
        // UNION without ALL has Postgres list a sort operator for every column, at every UNION: once more each.
        if (node.type === "union") this.outputColumns += width;
        return width;
      }
      case "values": {
        this.visit(node.values, scope, sight);
        let width = 0;
        for (const row of Array.isArray(node.values) ? node.values : []) if (Array.isArray(row)) width = Math.max(width, row.length);
        this.outputColumns += width;
        return width;
      }
      case "with": {
        const inner = new Map(scope);
        for (const bound of Array.isArray(node.bind) ? node.bind : []) {
          if (!isNode(bound)) continue;
          const width = isNode(bound.statement) ? this.statement(bound.statement, inner, sight) : 0;
          const name = nameOf(bound.alias);
          if (name !== undefined) inner.set(name, width);
        }
        return isNode(node.in) ? this.statement(node.in, inner, sight) : 0;
      }
      case "with recursive": {
        // The query returns what the first branch of its body returns (the branch that does not refer to it): the list
        // of names after it renames the first of those columns and does not cut the rest off. That branch's width is
        // found first, without counting (were it to name the query all the same, the query is as wide as the widest
        // thing in sight meanwhile), and the whole body is then counted with it.
        const inner = new Map(scope);
        const name = nameOf(node.alias);
        const named = Array.isArray(node.columnNames) ? node.columnNames.length : 0;
        if (name !== undefined) inner.set(name, Math.max(named, this.widest(sight, scope)));
        let first: unknown = node.bind;
        while (isNode(first) && (first.type === "union" || first.type === "union all")) first = first.left;
        const body = isNode(first) ? new Counter(this.tableColumns).statement(first, inner, sight) : 0;
        if (name !== undefined) inner.set(name, Math.max(named, body));
        if (isNode(node.bind)) this.statement(node.bind, inner, sight);
        return isNode(node.in) ? this.statement(node.in, inner, sight) : 0;
      }
      default:
        // Not a statement this knows: counted for whatever statements it holds, and as wide as the widest thing in sight.
        for (const [key, inner] of Object.entries(node)) if (key !== "_location") this.visit(inner, scope, sight);
        return this.widest(sight, scope);
    }
  }

  private select(node: Node, scope: Scope, outer: Sight | undefined): number {
    /** This level's FROM items: in sight of what follows them in FROM (a LATERAL subquery) and of every expression of the level. */
    const sight: Sight = { widths: new Map(), outer };
    let all = 0;
    /** The columns of everything joined so far in the FROM item being read: a JOIN's left side. */
    let joined = 0;
    for (const item of Array.isArray(node.from) ? node.from : []) {
      if (!isNode(item)) continue;
      this.fromItems += 1;
      const { name, width } = this.fromItem(item, scope, sight);
      if (name !== undefined) sight.widths.set(name, width);
      all += width;
      this.fromColumns += width;
      if (isNode(item.join)) {
        this.joinColumns += joined + width;
        joined += width;
        this.visit(item.join, scope, sight);
      } else {
        // After a comma: a new item, joined to nothing yet.
        joined = width;
      }
    }
    let returned = 0;
    for (const column of Array.isArray(node.columns) ? node.columns : []) {
      const expr = isNode(column) ? column.expr : undefined;
      if (isNode(expr) && expr.type === "ref" && expr.name === "*") {
        const table = nameOf(expr.table);
        returned += table === undefined ? all : this.starOf(table, sight, scope);
      } else {
        returned += 1;
        this.visit(expr, scope, sight);
      }
    }
    // DISTINCT has Postgres list a sort operator for every column it returns: once more.
    this.outputColumns += node.distinct ? 2 * returned : returned;
    for (const [key, inner] of Object.entries(node)) if (key !== "from" && key !== "columns" && key !== "_location") this.visit(inner, scope, sight);
    return returned;
  }

  private fromItem(item: Node, scope: Scope, sight: Sight): { name: string | undefined; width: number } {
    if (item.type === "table" && isNode(item.name)) {
      const table = nameOf(item.name);
      const alias = typeof item.name.alias === "string" ? item.name.alias : table;
      if (table === undefined) return { name: alias, width: this.widest(sight, scope) };
      // A bare name is a WITH query in sight before it is a table, as in Postgres.
      const cte = item.name.schema === undefined ? scope.get(table) : undefined;
      return { name: alias, width: cte ?? this.tableColumns.get(table)?.length ?? UNKNOWN_TABLE_COLUMNS };
    }
    if (item.type === "statement" && isNode(item.statement)) {
      return { name: typeof item.alias === "string" ? item.alias : undefined, width: this.statement(item.statement, scope, sight) };
    }
    if (item.type === "call") {
      this.visit(item.args, scope, sight);
      const named = isNode(item.alias) && Array.isArray(item.alias.columns) ? item.alias.columns.length : 0;
      const args = Array.isArray(item.args) ? item.args.length : 0;
      return { name: nameOf(item.alias), width: (named > 0 ? named : Math.max(2, args)) + (item.withOrdinality === true ? 1 : 0) };
    }
    // Not a FROM item this knows: counted for whatever statements it holds, and as wide as the widest thing in sight.
    for (const [key, inner] of Object.entries(item)) if (key !== "_location" && key !== "join") this.visit(inner, scope, sight);
    return { name: undefined, width: this.widest(sight, scope) };
  }
}

/** What `statement` (the parser's tree of one statement) counts, given the company's tables' columns. */
export function statementShape(statement: Statement, tableColumns: ReadonlyMap<string, readonly string[]>): StatementShape {
  const counter = new Counter(tableColumns);
  // The plugin's wrapper (sql-wrapper.ts) returns the statement's columns once more.
  const returned = counter.statement(statement as unknown as Node, new Map(), undefined);
  counter.outputColumns += returned;
  return {
    fromItems: counter.fromItems, joinColumns: counter.joinColumns, outputColumns: counter.outputColumns, fromColumns: counter.fromColumns,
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
