import type { From, SelectedColumn, Statement } from "pgsql-ast-parser";
import { DataError } from "./errors.js";
import { ALLOWED_SQL_VALUE_KEYWORDS, KEYWORDS_READ_AS_VALUES, SQL_FUNCTION_KEYWORDS } from "./sql-functions.js";
import { unquotedWords } from "./sql-lexical.js";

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
 * "Every relation the statement calls `q`" is only as good as the validator's knowledge of what each
 * relation is called, and it has none beyond what the statement writes. Until fix round 4 of 1.19.0
 * a function in FROM without an alias was bound here under the name written, and Postgres names such
 * a relation after the function its grammar resolves: `from trim(' x ')` is a relation called `btrim`
 * (gram.y turns TRIM(…) into a call of btrim). With a subquery aliased `btrim` elsewhere in the
 * statement, `btrim.quote_nullable` was a column of that subquery here and the call
 * quote_nullable(btrim(' x ')) in Postgres (the fourth review). So everything in FROM but a table or a
 * WITH query must carry an alias (`assertFromItemsAreNamed`), which is its one name to both sides,
 * and a table or a WITH query is called what the statement wrote, alias or name. The model below
 * binds a function or a subquery under its alias and under nothing else.
 * sql-differential.spec.ts asks Postgres what it calls every FROM item of every statement accepted
 * there, and which columns it gives each, and both must be what this model holds.
 *
 * Unqualified names: Postgres reads a bare name as a column, or failing that as a whole-row reference
 * to a relation of that name, and never as a function call (`transformColumnRef`, case 1). That holds
 * for names. The words its grammar reads as a value of its own (sql-functions.ts
 * KEYWORDS_READ_AS_VALUES: the value functions of `func_expr_common_subexpr` and the constants) are
 * not names where they are written without quotes as a bare expression, nor (the value functions)
 * as a FROM item; after AS and after a dot Postgres reads them as names. As a bare expression this
 * parser gives the value functions as keyword nodes, accepted only for the words Postgres evaluates
 * itself, and `system_user`, a call to the function system_user(), as a plain name, which is refused
 * unless the statement writes the word only in double quotes (a field of that name). As a FROM item
 * it gives `current_schema` and `system_user` as a table, which the third review of 1.19.0 turned
 * into function-call notation: with a WITH query named "current_schema"
 * in scope, `"current_schema".to_regnamespace` was a column of that query here and the call
 * to_regnamespace(current_schema) in Postgres, which reads the FROM item as the value. So none of
 * these words may name anything a statement declares, and a FROM item spelled as one without quotes
 * is refused (`assertNoValueKeywordNames`); a company table of that name is read in double quotes.
 * This is the validator's account of Postgres's grammar, tested and not proven. The set comes from
 * Postgres (tests/integration/sql-value-keywords.spec.ts asks it), and the keyword sweep in
 * sql-differential.spec.ts asks it about every key word in each position. The round before this one
 * stated the rule for bare expressions only, and the third review found the FROM case.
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
 * for a function returning one scalar column, which Postgres names after the relation's alias (and
 * every function in FROM has one, `assertFromItemsAreNamed`); a list for a function with OUT
 * parameters, whose names those are. Every other function in FROM (`unnest` among them: it returns
 * the element type of its array, which may be a row) has no known columns until the statement names
 * them (`unnest(…) AS u(x)`). tests/integration/sql-differential.spec.ts checks each entry against
 * Postgres, with an alias, a column list and WITH ORDINALITY.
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

/**
 * What the statement calls a FROM item: a table or a WITH query by its alias or else its name, as
 * Postgres does (the name written is the relation's), and a subquery, a VALUES list or a function by
 * its alias alone. Without one it has no name here, whatever Postgres would invent for it.
 */
function bindingName(item: From): string | undefined {
  if (item.type === "table") return item.name.alias ?? item.name.name;
  if (item.type === "statement") return item.alias;
  return item.alias?.name;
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
    // A function the statement gives no name: nothing is claimed about it (`assertFromItemsAreNamed` refuses it).
    if (!item.alias) return NONE;
    const known = item.function.schema === undefined ? FROM_FUNCTION_COLUMNS.get(item.function.name) : undefined;
    let base: Columns;
    if (known === "alias") base = fromColumns([item.alias.name]);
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

/**
 * Throws DataError("invalid") when a name `statement` declares is a word Postgres reads as a value of
 * its own (sql-functions.ts KEYWORDS_READ_AS_VALUES), in any letter case and quoted or not: a WITH
 * query, a recursive WITH query's column, an alias of a table, subquery, VALUES list, function or
 * JOIN, any alias column list, and any column alias. And when a FROM item is spelled as one of those
 * words without quotes: Postgres reads it as the value, never as a table or a WITH query, so anything
 * qualified by it is a function call there. A company table of such a name (a company may name one
 * current_schema, current_catalog or system_user) is read written in double quotes; the tree does
 * not say which was written, so `text`, the statement the tree was parsed from, does: a FROM item of
 * such a name is accepted only when the statement writes the word nowhere without quotes.
 */
export function assertNoValueKeywordNames(statement: Statement, text: string): void {
  const isValueWord = (name: string): boolean => KEYWORDS_READ_AS_VALUES.has(name.toLowerCase());
  const declared = (name: string | undefined, what: string): void => {
    if (name === undefined || !isValueWord(name)) return;
    const word = name.toLowerCase();
    throw new DataError("invalid", `"${name}" cannot be ${what} in sql_select: Postgres reads ${word} as a value of its own where it is written without quotes in place of a value, so the name and its uses could mean different things; use another name, such as ${word}_value`);
  };
  const unquoted = unquotedWords(text);
  const fromItem = (name: string): void => {
    if (!isValueWord(name)) return;
    const word = name.toLowerCase();
    if (unquoted.has(word)) {
      throw new DataError("invalid", `Postgres reads ${word} written without quotes as a value of its own, not as a table or a WITH query, and this statement writes it so; to read a table called ${word}, write its name in double quotes everywhere ("${word}"), and to use the value, select ${word} in the column list`);
    }
  };
  walk(statement, (record) => {
    if (record.type === "with") {
      for (const bound of (record as { bind: Array<{ alias: { name: string } }> }).bind) declared(bound.alias.name, "the name of a WITH query");
      return;
    }
    if (record.type === "with recursive") {
      const node = record as { alias: { name: string }; columnNames?: Array<{ name: string }> };
      declared(node.alias.name, "the name of a WITH query");
      for (const column of node.columnNames ?? []) declared(column.name, "a column name");
      return;
    }
    if (record.type !== "select") return;
    for (const column of (record.columns ?? []) as SelectedColumn[]) declared(column.alias?.name, "a column alias");
    for (const item of (record.from ?? []) as From[]) {
      if (item.type === "table") {
        fromItem(item.name.name);
        declared(item.name.alias, "an alias");
        for (const column of item.name.columnNames ?? []) declared(column.name, "a column name");
      } else if (item.type === "statement") {
        declared(item.alias, "an alias");
        for (const column of item.columnNames ?? []) declared(column.name, "a column name");
      } else {
        declared(item.alias?.name, "an alias");
        for (const column of item.alias?.columns ?? []) declared(column.name, "a column name");
      }
    }
  });
}

/**
 * Throws DataError("invalid") unless every FROM item of `statement` that is not a table or a WITH
 * query carries an alias: a function of any kind (the set-returning ones whose columns are known
 * among them), a subquery, a VALUES list. Postgres gives an item without one a name of its own
 * making, which is not always the one written (`trim(…)` is `btrim`, an unaliased VALUES list is
 * `*VALUES*`), and a qualifier is judged by the names the validator knows (see the header). With an
 * alias the validator never has to know what Postgres would have called the item. The alias is a
 * name like any other: the lexical subset holds it to the forms both sides read alike, and
 * `assertNoValueKeywordNames` to words that are names. A JOIN cannot be given an alias at all:
 * pgsql-ast-parser@12.0.2 parses neither `(a join b on …) as j` nor `join b using (…) as j`.
 */
export function assertFromItemsAreNamed(statement: Statement): void {
  walk(statement, (record) => {
    if (record.type !== "select") return;
    for (const item of (record.from ?? []) as From[]) {
      if (item.type === "table") continue;
      if (item.type === "statement") {
        if (item.alias === undefined) throw new DataError("invalid", 'a subquery or a VALUES list in FROM needs an alias in sql_select: write "from (select …) as q" and refer to its columns as q.name');
        continue;
      }
      if (item.alias === undefined) {
        const name = item.function.name;
        throw new DataError("invalid", `${name}(…) in FROM needs an alias in sql_select: write "from ${name}(…) as g", or name its columns too, "from ${name}(…) as g(n)". Postgres names a function in FROM without an alias itself, and not always as it is written (trim(…) is called btrim), so sql_select reads only the names a statement gives`);
      }
    }
  });
}

/** What the validator holds about one FROM item: see `describeFromItems`. */
export interface FromItemView {
  /** The name the statement gives it, by which a qualifier reaches it; undefined when it gives none. */
  name: string | undefined;
  /** The columns the validator is certain it has. */
  certain: string[];
  /** Every column in order, null where the name is not known; null when the order is not known. */
  ordered: Array<string | null> | null;
}

/**
 * Every FROM item of `statement`, at any depth, as the column rule sees it: what it is called and
 * which columns it certainly has. Exported only for tests/integration/sql-differential.spec.ts,
 * which asks Postgres what it calls each FROM item of the same statement and which columns it gives
 * it: the names must be the same, and every column held certain here must be one there.
 */
export function describeFromItems(statement: Statement, tables: ReadonlyMap<string, readonly string[]>): FromItemView[] {
  const model = new ColumnModel(statement, tables);
  const out: FromItemView[] = [];
  walk(statement, (record) => {
    if (record.type !== "select") return;
    for (const item of (record.from ?? []) as From[]) {
      const columns = model.relation(item);
      out.push({ name: bindingName(item), certain: [...columns.names], ordered: columns.ordered ? [...columns.ordered] : null });
    }
  });
  return out;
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
 * `text` is the statement the tree was parsed from: a bare name spelled as a value function is a
 * column only where it was written in double quotes (a company may name a field current_schema,
 * current_catalog or system_user), and the tree does not say which was written. So such a name is
 * accepted only when the statement writes the word nowhere without quotes, as for a table of that
 * name (`assertNoValueKeywordNames`). After a dot Postgres reads the word as a name either way.
 */
export function assertReferencesAreColumns(statement: Statement, tables: ReadonlyMap<string, readonly string[]>, text: string): void {
  const model = new ColumnModel(statement, tables);
  const unquoted = unquotedWords(text);
  walk(statement, (record) => {
    if (record.type === "keyword") {
      const keyword = String(record.keyword);
      if (!ALLOWED_SQL_VALUE_KEYWORDS.has(keyword)) throw new DataError("invalid", `${keyword} is not allowed in sql_select`);
      return;
    }
    if (record.type !== "ref") return;
    const ref = record as { table?: { schema?: string; name: string }; name: string };
    if (!ref.table) {
      if (SQL_FUNCTION_KEYWORDS.has(ref.name) && unquoted.has(ref.name)) {
        const reads = ref.name === "system_user" ? "a call to the function system_user(), which is not on the list" : "a value of its own";
        throw new DataError("invalid", `${ref.name} is not allowed in sql_select without quotes: Postgres reads it as ${reads}, and this statement writes it so; to read a column called ${ref.name}, write it in double quotes ("${ref.name}") everywhere in the statement`);
      }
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
