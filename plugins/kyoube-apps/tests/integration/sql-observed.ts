import type { PoolClient, QueryConfig } from "pg";

/**
 * A second ground truth for sql-differential.spec.ts: what a statement reaches, observed without
 * reading the tree Postgres stores for it.
 *
 * The first ground truth (that file's `outsideLists`) searches the text of `pg_proc.prosqlbody` for
 * OIDs. The judge reads the same text, so a fault in how that text is understood could be shared
 * by both. This one asks Postgres three other ways, in a subtransaction that is rolled back:
 *
 * 1. **Relations, by the locks.** The statement is planned (`EXPLAIN`, never executed), and every
 *    relation Postgres opened for it holds a lock until the subtransaction ends: the tables the
 *    statement names, the tables behind every view it names (the rewriter opens them), and their
 *    indexes (the planner opens them). `pg_locks` lists them. Any that is not one of the company's
 *    tables or an index of one is outside.
 *    *Sees:* every table, view, sequence, catalog and foreign table the statement reads by name or
 *    through a view. *Does not see:* what a function reads when it runs (a file, a catalog), for
 *    nothing runs here.
 * 2. **Objects initdb did not pin, by the dependencies.** The statement is made the body of a
 *    function, and Postgres's own dependency walker (in C, over the tree in memory) records in
 *    `pg_depend` every function, operator, type, collation and relation it refers to, except the
 *    pinned ones (OIDs below 12000). So any function, operator, type or collation a company, an
 *    extension or anyone else created shows here by OID, whatever it is called.
 *    *Does not see:* the built-in objects of the catalog itself (pg_sleep, regclass), which are pinned.
 * 3. **Function calls, by name, in the plan.** `EXPLAIN (VERBOSE)` prints every expression of the
 *    plan, with each function call by its name. Any name that is not on sql_select's function list
 *    (this file's own copy, taken when it is loaded) is outside; so is any name written with a
 *    schema other than pg_catalog.
 *    *Sees:* every call left in the plan, by any spelling the statement used. *Does not see:* a
 *    call the planner removed: an immutable function of constants only (it is evaluated while
 *    planning and its result printed instead), a function written in SQL that the planner inlined
 *    (its body is printed instead), and a cast's function, which is printed as `::type`. A function
 *    of the company's own schema prints without a schema when the search path finds it; way 2 sees
 *    it by OID.
 *
 * A statement Postgres will not plan (a statement with `$n` whose type only its use as a function's
 * body settles, mostly) is observed by its dependencies alone, and counted as not planned.
 *
 * Only a statement the judge accepted is observed: planning runs immutable functions of constants
 * and, for estimates, stable ones, so a statement the judge refused is not planned here. That is
 * also the question this answers: did the judge accept something that reaches outside the lists.
 */

export interface Observation {
  /** What the statement reaches that is outside the lists, by any of the three ways; empty when nothing. */
  outside: string[];
  /** Why Postgres would not plan the statement, when it would not (the statement then counts as not observed). */
  notPlanned?: string;
  /** How much was seen, so that a test can show the observation is not empty-handed. */
  relations: number;
  dependencies: number;
  names: string[];
}

export interface ObserveOptions {
  /** The company's tables, by OID, and their indexes. */
  allowedRelations: ReadonlySet<number>;
  /** The function names a statement may call: a copy, not the product's own set. */
  allowedNames: ReadonlySet<string>;
}

const extended = (text: string): QueryConfig => ({ text, queryMode: "extended" }) as QueryConfig;
const WRAP = (statement: string): string => `SELECT * FROM (\n${statement}\n) AS kyoube_q LIMIT 1001`;

/** Keys of EXPLAIN's JSON whose values are not expressions. */
const NOT_EXPRESSIONS = new Set([
  "Node Type", "Parent Relationship", "Join Type", "Strategy", "Partial Mode", "Operation", "Command", "Scan Direction", "Subplan Name", "Relation Name", "Schema", "Alias",
  "Index Name", "CTE Name", "Function Name", "Table Function Name", "Tuplestore Name", "Sort Method", "Sort Space Type", "Setop Strategy", "Custom Plan Provider",
]);

/** How Postgres prints the functions SQL has its own syntax for (ruleutils.c get_func_sql_syntax), by the function each is. */
const SQL_SYNTAX_SPELLINGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bAT TIME ZONE\b|\bAT LOCAL\b/, "timezone"], [/\bOVERLAPS\b/, "overlaps"], [/\bEXTRACT\(/, "extract"], [/\bIS (?:NOT )?(?:[A-Z]+ )?NORMALIZED\b/, "is_normalized"],
  [/\bCOLLATION FOR \(/, "pg_collation_for"], [/\bNORMALIZE\(/, "normalize"], [/\bOVERLAY\(/, "overlay"], [/\bPOSITION\(/, "position"], [/\bSUBSTRING\(/, "substring"],
  [/\bTRIM\(BOTH\b/, "btrim"], [/\bTRIM\(LEADING\b/, "ltrim"], [/\bTRIM\(TRAILING\b/, "rtrim"], [/\bSYSTEM_USER\b/, "system_user"], [/\bXMLEXISTS\(/, "xmlexists"],
];

const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z_0-9$]*)`;
/** A string constant; a cast's target with its modifier (not a call); or a name, with whether a parenthesis follows it. */
const TOKEN = new RegExp(
  String.raw`E'(?:[^'\\]|\\.|'')*'|'(?:[^']|'')*'` +
    String.raw`|::\s*${IDENT}(?:\.${IDENT})?(?: (?:varying|precision))?(?:\(\d+(?:,\s*\d+)?\))?(?: with(?:out)? time zone)?` +
    String.raw`|(${IDENT}(?:\.${IDENT})*)(\s*\()?`,
  "g",
);

/** The names an expression of EXPLAIN's output calls: every name directly before a parenthesis that is not SQL's own (those are printed in capitals), and the functions behind SQL's special syntax. */
export function calledNames(expression: string): string[] {
  const names: string[] = [];
  let bare = "";
  for (const match of expression.matchAll(TOKEN)) {
    const [whole, name, paren] = match;
    if (name === undefined) continue;
    bare += ` ${whole}`;
    if (paren === undefined) continue;
    // A word of SQL's own syntax: COALESCE(, ANY (, ROW(, FILTER (, OVER (.
    if (!name.includes('"') && name === name.toUpperCase()) continue;
    names.push(name);
  }
  for (const [spelling, name] of SQL_SYNTAX_SPELLINGS) if (spelling.test(bare) || spelling.test(expression.replace(/'(?:[^']|'')*'/g, "''"))) names.push(name);
  return names;
}

function expressions(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) expressions(item, out);
    return;
  }
  if (typeof node === "string") {
    out.push(node);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  for (const [key, value] of Object.entries(node)) if (!NOT_EXPRESSIONS.has(key)) expressions(value, out);
}

const unquote = (part: string): string => (part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part);

/** Which of `names` (as `calledNames` returns them) is not a function a statement may call. */
export function namesOutside(names: readonly string[], allowed: ReadonlySet<string>): string[] {
  const outside: string[] = [];
  for (const name of names) {
    const parts = name.match(new RegExp(IDENT, "g")) ?? [];
    const last = unquote(parts.at(-1) ?? "");
    if (parts.length === 1 ? !allowed.has(last) : !(parts.length === 2 && unquote(parts[0]!) === "pg_catalog" && allowed.has(last))) outside.push(`calls ${name}`);
  }
  return outside;
}

/** This session's relation locks: in this database, and on the catalogs all databases share (pg_authid), which Postgres lists under database 0. */
const LOCKS = "SELECT l.relation::int8 AS oid FROM pg_locks l WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND (l.database = 0 OR l.database = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database()))";

/**
 * Observes `statement` (the caller's, not wrapped) in `client`'s open transaction, with the
 * search path already set as the tool sets it. Everything it does is rolled back.
 */
export async function observe(client: PoolClient, statement: string, opts: ObserveOptions): Promise<Observation> {
  const outside: string[] = [];
  let relations = 0;
  let dependencies = 0;
  let names: string[] = [];
  await client.query("SAVEPOINT kyoube_observe");
  try {
    const before = new Set((await client.query<{ oid: string }>(LOCKS)).rows.map((row) => Number(row.oid)));
    let plan: unknown;
    let notPlanned: string | undefined;
    await client.query("SAVEPOINT kyoube_plan");
    try {
      // GENERIC_PLAN (Postgres 16 and later) plans a statement with $n in it, inferring the types as PREPARE does. By the simple
      // protocol, which binds no parameters; the judge has accepted the statement, so Postgres took it as one statement before.
      const explained = (await client.query(`EXPLAIN (VERBOSE, FORMAT JSON, GENERIC_PLAN) ${WRAP(statement)}`)) as unknown;
      if (Array.isArray(explained)) return { outside: ["is more than one statement"], relations, dependencies, names };
      plan = (explained as { rows: Array<Record<string, unknown>> }).rows[0]?.["QUERY PLAN"];
    } catch (error) {
      // Not planned: no locks to read and no plan to print. The dependencies are still recorded below.
      notPlanned = (error as Error).message;
      await client.query("ROLLBACK TO SAVEPOINT kyoube_plan");
    }
    // 1. The relations Postgres opened to plan it.
    const locked = notPlanned === undefined ? (await client.query<{ oid: string }>(LOCKS)).rows.map((row) => Number(row.oid)).filter((oid) => !before.has(oid)) : [];
    relations = locked.length;
    const strangers = locked.filter((oid) => !opts.allowedRelations.has(oid));
    if (strangers.length > 0) {
      const rows = (await client.query<{ oid: string; name: string; kind: string; of: string }>(
        "SELECT c.oid::int8 AS oid, c.oid::regclass::text AS name, c.relkind::text AS kind, coalesce(i.indrelid, 0)::int8 AS of FROM pg_class c LEFT JOIN pg_index i ON i.indexrelid = c.oid WHERE c.oid = ANY($1::oid[])", [strangers],
      )).rows;
      for (const oid of strangers) {
        const row = rows.find((each) => Number(each.oid) === oid);
        // An index of one of the company's tables is the planner's own doing.
        if (row && row.kind === "i" && opts.allowedRelations.has(Number(row.of))) continue;
        outside.push(`opens relation ${row?.name ?? oid}`);
      }
    }
    // 3. The calls left in the plan, by name.
    const printed: string[] = [];
    expressions(plan, printed);
    names = [...new Set(printed.flatMap(calledNames))];
    outside.push(...namesOutside(names, opts.allowedNames));
    // 2. What Postgres's dependency walker records for the statement as a function's body.
    try {
      await client.query(extended(`PREPARE kyoube_observe AS ${statement}`));
      const inferred = (await client.query<{ types: string[] }>("SELECT parameter_types::text[] AS types FROM pg_prepared_statements WHERE name = 'kyoube_observe'")).rows[0]!.types;
      await client.query("DEALLOCATE kyoube_observe");
      await client.query(extended(`CREATE FUNCTION pg_temp.kyoube_observe(${inferred.join(", ")}) RETURNS void LANGUAGE sql BEGIN ATOMIC ${WRAP(statement)}\n; END`));
    } catch (error) {
      // Postgres planned it and will not take it as a function's body: what it depends on cannot be seen, which counts as outside.
      return { outside: [...new Set([...outside, `dependencies not observable: ${(error as Error).message}`])], ...(notPlanned === undefined ? {} : { notPlanned }), relations, dependencies, names };
    }
    const depends = (await client.query<{ class: string; oid: string; name: string }>(
      "SELECT d.refclassid::regclass::text AS class, d.refobjid::int8 AS oid, " +
        "CASE d.refclassid WHEN 'pg_proc'::regclass THEN d.refobjid::regprocedure::text WHEN 'pg_operator'::regclass THEN d.refobjid::regoperator::text WHEN 'pg_type'::regclass THEN d.refobjid::regtype::text " +
        "WHEN 'pg_class'::regclass THEN d.refobjid::regclass::text WHEN 'pg_namespace'::regclass THEN d.refobjid::regnamespace::text ELSE d.refobjid::text END AS name " +
        "FROM pg_depend d JOIN pg_proc p ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid WHERE p.proname = 'kyoube_observe' AND p.pronamespace = pg_my_temp_schema() " +
        "AND NOT (d.refclassid = 'pg_namespace'::regclass AND d.refobjid = p.pronamespace)",
    )).rows;
    dependencies = depends.length;
    for (const row of depends) {
      if (row.class === "pg_class" && opts.allowedRelations.has(Number(row.oid))) continue;
      outside.push(`depends on ${row.class} ${row.name}`);
    }
    return { outside: [...new Set(outside)], ...(notPlanned === undefined ? {} : { notPlanned }), relations, dependencies, names };
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT kyoube_observe; RELEASE SAVEPOINT kyoube_observe");
  }
}
