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
 *   Postgres does); and, twice, for each SELECT level the columns it returns (`*` is every column
 *   in its FROM; the plugin's wrapper returns the statement's columns once more). Twice, because a
 *   returned column costs Postgres about twice the bytes of a joined one.
 *
 * Measured on Postgres 16.15 and 17.11 (tests/integration/sql-judge-size.spec.ts holds this to
 * live servers): a joined column is about 160 bytes of tree and a returned one about 300, so
 * MAX_LISTED_COLUMNS is about one megabyte of tree from these two causes. Long lists that hold no
 * FROM item and no column list (IN lists, CASE arms, window definitions, VALUES rows) grow the
 * tree in step with the text, which MAX_SQL_LENGTH bounds: at most about 0.8 MB more.
 *
 * How generous. The fifteen realistic statements of the test suite count 62 at most. A join of
 * eight tables of thirty columns each, returning twenty named columns, counts 1,130: under a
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

/** A table the validator was given no columns for (tests; RecordsService always gives them). */
const UNKNOWN_TABLE_COLUMNS = 32;

export interface StatementShape {
  fromItems: number;
  /** For each JOIN, the columns of both its sides. */
  joinColumns: number;
  /** For each SELECT level, the columns it returns; the wrapper's level included. */
  outputColumns: number;
  /** joinColumns + 2 × outputColumns: what MAX_LISTED_COLUMNS bounds. */
  listedColumns: number;
}

type Node = Record<string, unknown>;
type Scope = ReadonlyMap<string, number>;

const STATEMENT_TYPES = new Set(["select", "union", "union all", "values", "with", "with recursive"]);

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const nameOf = (value: unknown): string | undefined => (isNode(value) && typeof value.name === "string" ? value.name : undefined);

class Counter {
  fromItems = 0;
  joinColumns = 0;
  outputColumns = 0;

  constructor(private readonly tableColumns: ReadonlyMap<string, readonly string[]>) {}

  /** Anything that is not itself a statement: looks for the statements inside it. */
  visit(value: unknown, scope: Scope): void {
    if (Array.isArray(value)) {
      for (const item of value) this.visit(item, scope);
      return;
    }
    if (!isNode(value)) return;
    if (typeof value.type === "string" && STATEMENT_TYPES.has(value.type)) {
      this.statement(value, scope);
      return;
    }
    for (const [key, inner] of Object.entries(value)) if (key !== "_location") this.visit(inner, scope);
  }

  /** Counts a statement and everything in it, and returns how many columns it returns. `scope` is the WITH queries in sight, by name, with the columns each returns. */
  statement(node: Node, scope: Scope): number {
    switch (node.type) {
      case "select":
        return this.select(node, scope);
      case "union":
      case "union all": {
        const left = isNode(node.left) ? this.statement(node.left, scope) : 0;
        if (isNode(node.right)) this.statement(node.right, scope);
        return left;
      }
      case "values": {
        this.visit(node.values, scope);
        const first = Array.isArray(node.values) ? node.values[0] : undefined;
        const width = Array.isArray(first) ? first.length : 0;
        this.outputColumns += width;
        return width;
      }
      case "with": {
        const inner = new Map(scope);
        for (const bound of Array.isArray(node.bind) ? node.bind : []) {
          if (!isNode(bound)) continue;
          const width = isNode(bound.statement) ? this.statement(bound.statement, inner) : 0;
          const name = nameOf(bound.alias);
          if (name !== undefined) inner.set(name, width);
        }
        return isNode(node.in) ? this.statement(node.in, inner) : 0;
      }
      case "with recursive": {
        const inner = new Map(scope);
        const name = nameOf(node.alias);
        if (name !== undefined) inner.set(name, Array.isArray(node.columnNames) ? node.columnNames.length : 1);
        if (isNode(node.bind)) this.statement(node.bind, inner);
        return isNode(node.in) ? this.statement(node.in, inner) : 0;
      }
      default:
        // Not a statement this knows: counted for whatever statements it holds, and as one column.
        for (const [key, inner] of Object.entries(node)) if (key !== "_location") this.visit(inner, scope);
        return 1;
    }
  }

  private select(node: Node, scope: Scope): number {
    /** The columns of each FROM item, by the name the statement can qualify with; and of all of them. */
    const widths = new Map<string, number>();
    let all = 0;
    /** The columns of everything joined so far in the FROM item being read: a JOIN's left side. */
    let joined = 0;
    for (const item of Array.isArray(node.from) ? node.from : []) {
      if (!isNode(item)) continue;
      this.fromItems += 1;
      const { name, width } = this.fromItem(item, scope);
      if (name !== undefined) widths.set(name, width);
      all += width;
      if (isNode(item.join)) {
        this.joinColumns += joined + width;
        joined += width;
        this.visit(item.join, scope);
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
        returned += table === undefined ? all : widths.get(table) ?? all;
      } else {
        returned += 1;
        this.visit(expr, scope);
      }
    }
    this.outputColumns += returned;
    for (const [key, inner] of Object.entries(node)) if (key !== "from" && key !== "columns" && key !== "_location") this.visit(inner, scope);
    return returned;
  }

  private fromItem(item: Node, scope: Scope): { name: string | undefined; width: number } {
    if (item.type === "table" && isNode(item.name)) {
      const table = nameOf(item.name);
      const alias = typeof item.name.alias === "string" ? item.name.alias : table;
      if (table === undefined) return { name: alias, width: UNKNOWN_TABLE_COLUMNS };
      // A bare name is a WITH query in sight before it is a table, as in Postgres.
      const cte = item.name.schema === undefined ? scope.get(table) : undefined;
      return { name: alias, width: cte ?? this.tableColumns.get(table)?.length ?? UNKNOWN_TABLE_COLUMNS };
    }
    if (item.type === "statement" && isNode(item.statement)) {
      return { name: typeof item.alias === "string" ? item.alias : undefined, width: this.statement(item.statement, scope) };
    }
    if (item.type === "call") {
      this.visit(item.args, scope);
      const named = isNode(item.alias) && Array.isArray(item.alias.columns) ? item.alias.columns.length : 0;
      const args = Array.isArray(item.args) ? item.args.length : 0;
      return { name: nameOf(item.alias), width: (named > 0 ? named : Math.max(2, args)) + (item.withOrdinality === true ? 1 : 0) };
    }
    // Not a FROM item this knows: counted for whatever statements it holds.
    for (const [key, inner] of Object.entries(item)) if (key !== "_location" && key !== "join") this.visit(inner, scope);
    return { name: undefined, width: UNKNOWN_TABLE_COLUMNS };
  }
}

/** What `statement` (the parser's tree of one statement) counts, given the company's tables' columns. */
export function statementShape(statement: Statement, tableColumns: ReadonlyMap<string, readonly string[]>): StatementShape {
  const counter = new Counter(tableColumns);
  // The plugin's wrapper (sql-wrapper.ts) returns the statement's columns once more.
  const returned = counter.statement(statement as unknown as Node, new Map());
  counter.outputColumns += returned;
  return { fromItems: counter.fromItems, joinColumns: counter.joinColumns, outputColumns: counter.outputColumns, listedColumns: counter.joinColumns + 2 * counter.outputColumns };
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
