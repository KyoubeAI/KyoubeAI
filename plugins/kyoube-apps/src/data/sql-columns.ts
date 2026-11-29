import type { From, SelectedColumn, Statement } from "pgsql-ast-parser";
import { DataError } from "./errors.js";
import { ALLOWED_SQL_VALUE_KEYWORDS, SQL_FUNCTION_KEYWORDS } from "./sql-functions.js";

/**
 * sql_select's rule for names that Postgres may read as a function call (1.19.0).
 *
 * Postgres reads `q.name` as the column `name` of the relation `q` when `q` has such a column, and
 * otherwise as the function call `name(q)`: function-call notation (`transformColumnRef` in the
 * core's parse_expr.c, which tries the column first and then `ParseFuncOrColumn`). So
 * `g.pg_sleep` over `generate_series(1, 1) g` calls `pg_sleep(g)`, `s.ts_stat` runs the SQL text in
 * `s`, and `x.regclass` casts `x` to an OID alias type. pgsql-ast-parser gives every such name as a
 * column reference, which the function allowlist and the cast rule never see, so before 1.19.0
 * any function taking one argument could be called this way, by any statement the validator accepted.
 *
 * The rule is positive. A qualified reference `q.name` is accepted only when the validator can show
 * that `name` is a column of every relation the statement calls `q`: a column of the company table
 * (read from Postgres's own catalog, in physical order), an output column the statement itself
 * names for a subquery, a CTE or a VALUES list (an explicit alias, a plain column reference, or an
 * alias column list), the documented columns of a few set-returning functions in FROM, or an alias
 * column list (`generate_series(1, 3) AS g(n)`). Anything it cannot show is refused; no name is
 * refused for being dangerous, and no name is accepted for being harmless. `q.*` (a whole row) is
 * accepted: it is never a call. A three-part name (`schema.table.column`) is refused, as every
 * schema-qualified name is.
 *
 * Unqualified names: Postgres reads a bare name as a column, or failing that as a whole-row reference
 * to a relation of that name, and never as a function call (`transformColumnRef`, case 1). The
 * exceptions are the reserved words its grammar reads as a value or a call without parentheses
 * (`func_expr_common_subexpr` in gram.y): this parser gives all but one as keyword nodes, which are
 * accepted only for the words Postgres evaluates itself, and `system_user`, a call to the function
 * system_user(), as a plain name, which is refused.
 * Parenthesised field selection (`(expr).name`, `(q.*).name`, `(f(x)).name`, `q.a[1].name`) does not
 * parse in pgsql-ast-parser@12.0.2, so it is refused before this runs.
 *
 * Every comparison here is of the parser's strings: a qualifier with the names FROM binds, a column
 * with a relation's columns. They are Postgres's comparisons only because every name in an accepted
 * statement is one the parser gives byte for byte as Postgres stores it (sql-lexical.ts; before fix
 * round 2 of 1.19.0 a 64-character alias or a quoted name with a space at one end was one name here
 * and another in Postgres).
 */

/** A relation's columns as far as the validator can show them: their names, and their order when known. */
interface Columns {
  /** Names that are certainly columns of the relation. */
  names: ReadonlySet<string>;
  /** Every column in order, a name or null where the name is not known; null when the order is not known. */
  ordered: ReadonlyArray<string | null> | null;
}

const NONE: Columns = { names: new Set(), ordered: null };

/**
 * Set-returning functions in FROM whose columns, without an alias column list, are known: "alias"
 * for a function returning one scalar column, which takes the relation's name (its alias, or the
 * function's own name); a list for a function with OUT parameters, whose names those are. Every other
 * function in FROM (`unnest` among them: it returns the element type of its array, which may be a
 * row) has no known columns until the statement names them (`unnest(…) AS u(x)`).
 * tests/integration/sql-differential.spec.ts checks each entry against Postgres.
 */
export const FROM_FUNCTION_COLUMNS: ReadonlyMap<string, "alias" | readonly string[]> = new Map<string, "alias" | readonly string[]>([
  ["generate_series", "alias"],
  ["jsonb_object_keys", "alias"],
  ["regexp_matches", "alias"],
  ["jsonb_array_elements", ["value"]],
  ["jsonb_array_elements_text", ["value"]],
  ["jsonb_each", ["key", "value"]],
  ["jsonb_each_text", ["key", "value"]],
]);

interface CteDef { statement: Statement; columnNames?: readonly string[] }

function fromColumns(names: ReadonlyArray<string | null>): Columns {
  return { names: new Set(names.filter((name): name is string => name !== null)), ordered: names };
}

/** An alias column list renames the first columns, in order; the rest keep their names. */
function renamed(inner: Columns, aliases: readonly string[] | undefined): Columns {
  if (!aliases || aliases.length === 0) return inner;
  if (inner.ordered) return fromColumns([...aliases, ...inner.ordered.slice(aliases.length)]);
  // The order is not known, so neither is which names survive: only the aliases are certain.
  return { names: new Set(aliases), ordered: null };
}

function intersect(all: Columns[]): Columns {
  if (all.length === 0) return NONE;
  if (all.length === 1) return all[0]!;
  const [first, ...rest] = all;
  return { names: new Set([...first!.names].filter((name) => rest.every((other) => other.names.has(name)))), ordered: null };
}

function concat(parts: Columns[]): Columns {
  const names = new Set<string>();
  for (const part of parts) for (const name of part.names) names.add(name);
  const ordered = parts.every((part) => part.ordered !== null) ? parts.flatMap((part) => part.ordered!) : null;
  return { names, ordered };
}

function bindingName(item: From): string | undefined {
  if (item.type === "table") return item.name.alias ?? item.name.name;
  if (item.type === "statement") return item.alias;
  return item.alias?.name ?? item.function.name;
}

/** Every object node in the tree, depth first. */
function walk(node: unknown, visit: (record: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const record = node as Record<string, unknown>;
  visit(record);
  for (const [key, value] of Object.entries(record)) if (key !== "_location") walk(value, visit);
}

class ColumnModel {
  private readonly ctes = new Map<string, CteDef[]>();
  private readonly bindings = new Map<string, From[]>();
  private readonly computing = new Set<CteDef>();

  constructor(statement: Statement, private readonly tables: ReadonlyMap<string, readonly string[]>) {
    walk(statement, (record) => {
      if (record.type === "with") {
        for (const bound of (record as { bind: Array<{ alias: { name: string }; statement: Statement }> }).bind) {
          this.addCte(bound.alias.name, { statement: bound.statement });
        }
      } else if (record.type === "with recursive") {
        const node = record as { alias: { name: string }; columnNames?: Array<{ name: string }>; bind: Statement };
        this.addCte(node.alias.name, { statement: node.bind, columnNames: node.columnNames?.map((column) => column.name) });
      } else if (record.type === "select" && Array.isArray(record.from)) {
        for (const item of record.from as From[]) {
          const name = bindingName(item);
          if (name === undefined) continue;
          const list = this.bindings.get(name) ?? [];
          list.push(item);
          this.bindings.set(name, list);
        }
      }
    });
  }

  private addCte(name: string, def: CteDef): void {
    const list = this.ctes.get(name) ?? [];
    list.push(def);
    this.ctes.set(name, list);
  }

  /** A company table, and no CTE of the statement has its name. */
  isCompanyTable(name: string): boolean {
    return this.tables.has(name) && !this.ctes.has(name);
  }

  /** The relations the statement calls `name` anywhere; a qualifier must hold for every one of them. */
  bound(name: string): readonly From[] {
    return this.bindings.get(name) ?? [];
  }

  qualifier(name: string): Columns {
    return intersect(this.bound(name).map((item) => this.relation(item)));
  }

  relation(item: From): Columns {
    if (item.type === "table") {
      // A company table and every CTE of that name anywhere in the statement: the name means one of
      // them here, so only a column of all of them is certain.
      const sources: Columns[] = [];
      const table = this.tables.get(item.name.name);
      if (item.name.schema === undefined && table) sources.push(fromColumns(table));
      for (const def of this.ctes.get(item.name.name) ?? []) sources.push(this.cte(def));
      return renamed(intersect(sources), item.name.columnNames?.map((column) => column.name));
    }
    if (item.type === "statement") return renamed(this.statement(item.statement), item.columnNames?.map((column) => column.name));
    const known = item.function.schema === undefined ? FROM_FUNCTION_COLUMNS.get(item.function.name) : undefined;
    let base: Columns;
    if (known === "alias") base = fromColumns([item.alias?.name ?? item.function.name]);
    else if (known) base = fromColumns(known);
    else base = NONE;
    if (item.withOrdinality) base = base.ordered ? fromColumns([...base.ordered, "ordinality"]) : NONE;
    return renamed(base, item.alias?.columns?.map((column) => column.name));
  }

  private cte(def: CteDef): Columns {
    if (this.computing.has(def)) return NONE;
    this.computing.add(def);
    try {
      return renamed(this.statement(def.statement), def.columnNames);
    } finally {
      this.computing.delete(def);
    }
  }

  /** The output columns of a statement used as a relation (a subquery, a CTE body, a VALUES list). */
  statement(statement: Statement): Columns {
    switch (statement.type) {
      case "select": {
        const from = statement.from ?? [];
        return concat((statement.columns ?? []).map((column) => this.selected(column, from)));
      }
      case "union":
      case "union all":
        // A set operation's columns are named by its first branch.
        return this.statement(statement.left);
      case "values": {
        const width = statement.values[0]?.length ?? 0;
        return fromColumns(Array.from({ length: width }, (_, index) => `column${index + 1}`));
      }
      case "with":
      case "with recursive":
        return this.statement(statement.in as Statement);
      default:
        return NONE;
    }
  }

  private selected(column: SelectedColumn, from: readonly From[]): Columns {
    if (column.alias) return fromColumns([column.alias.name]);
    const expr = column.expr;
    if (expr.type === "ref") {
      if (expr.name !== "*") return fromColumns([expr.name]);
      if (expr.table) return expr.table.schema === undefined ? this.qualifier(expr.table.name) : NONE;
      if (from.length === 1) return this.relation(from[0]!);
      return { names: concat(from.map((item) => this.relation(item))).names, ordered: null };
    }
    // Postgres names every other expression too (`count`, `?column?`, …), but the validator does not
    // claim to know how: the column is there, its name is not certain.
    return fromColumns([null]);
  }
}

function refuseQualified(qualifier: string, name: string, why: string, derived: boolean): never {
  const how = derived
    ? `give the subquery, VALUES list or function in FROM explicit column names and use those (for example generate_series(1, 3) AS ${qualifier}(n), or (select count(*) from t) AS ${qualifier}(n))`
    : "use one of the table's columns (data_describe_table lists them)";
  throw new DataError("invalid", `"${qualifier}.${name}" is not a column sql_select can confirm (${why}), and Postgres would read it as the function call ${name}(${qualifier}); ${how}`);
}

/**
 * Throws DataError("invalid") unless every qualified reference in `statement` is a column the
 * validator can show, and no bare word is one Postgres reads as a function call. `tables` holds the
 * company's tables and their columns; a table missing from it has no columns the validator knows.
 */
export function assertReferencesAreColumns(statement: Statement, tables: ReadonlyMap<string, readonly string[]>): void {
  const model = new ColumnModel(statement, tables);
  walk(statement, (record) => {
    if (record.type === "keyword") {
      const keyword = String(record.keyword);
      if (!ALLOWED_SQL_VALUE_KEYWORDS.has(keyword)) throw new DataError("invalid", `${keyword} is not allowed in sql_select`);
      return;
    }
    if (record.type !== "ref") return;
    const ref = record as { table?: { schema?: string; name: string }; name: string };
    if (!ref.table) {
      if (SQL_FUNCTION_KEYWORDS.has(ref.name)) throw new DataError("invalid", `${ref.name} is not allowed in sql_select: Postgres reads it as a function call, which is not on the list`);
      return;
    }
    if (ref.table.schema !== undefined) {
      throw new DataError("invalid", `SQL may reference only this company's tables by bare name; remove the schema prefix from "${ref.table.schema}.${ref.table.name}.${ref.name}"`);
    }
    if (ref.name === "*") return;
    const bound = model.bound(ref.table.name);
    if (bound.length === 0) refuseQualified(ref.table.name, ref.name, `nothing in FROM is called "${ref.table.name}"`, true);
    if (!model.qualifier(ref.table.name).names.has(ref.name)) {
      const tablesOnly = bound.every((item) => item.type === "table" && model.isCompanyTable(item.name.name));
      const why = tablesOnly ? `the table has no column "${ref.name}"` : `"${ref.table.name}" has no column of that name the statement names`;
      refuseQualified(ref.table.name, ref.name, why, !tablesOnly);
    }
  });
}
