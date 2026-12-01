import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { PoolClient, QueryConfig } from "pg";
import { parse } from "pgsql-ast-parser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SchemaService } from "../../src/data/schema-service.js";
import { assertNoValueKeywordNames, assertReferencesAreColumns, FROM_FUNCTION_COLUMNS } from "../../src/data/sql-columns.js";
import { ALLOWED_CAST_TYPES, ALLOWED_QUOTED_CAST_TYPES, ALLOWED_SQL_FUNCTIONS, KEYWORDS_READ_AS_VALUES } from "../../src/data/sql-functions.js";
import { assertLexicallySafe } from "../../src/data/sql-lexical.js";
import { assertParsedReadOnlySelect, assertReadOnlySelect } from "../../src/data/sql-select.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import {
  ADVERSARIAL, FORMS, generateCorpus, generateFormCorpus, KEYWORD_SWEEP_DECLARING, KEYWORD_SWEEP_POSITIONS, keywordSweep, LONG_TABLE, NAME_FORMS, ORDINARY,
  VALUE_WORD_TABLES, type Form, type FormCase,
} from "./sql-corpus.js";
import { createTestDatabase } from "./setup.js";

/**
 * Layer one of sql_select's isolation (1.19.0), proved rather than argued: for every statement the
 * validator accepts, Postgres itself is asked what that statement calls and reads, and the answer
 * must hold nothing outside the validator's lists. A statement the validator refuses needs no
 * answer.
 *
 * How Postgres is asked. The accepted text is put where the tool puts it (on its own lines inside
 * `SELECT * FROM (\n…\n) AS kyoube_q`), under the same search_path and standard_conforming_strings,
 * and sent through the extended protocol, as the tool sends it:
 *   1. `PREPARE` it: Postgres lexes and parses it, refuses more than one command, and infers each
 *      `$n`'s type the way it does for the tool's own unnamed statement. A refusal here is a refusal
 *      at run time too, so the statement could not have run.
 *   2. `CREATE FUNCTION pg_temp.kyoube_probe(<those types>) … BEGIN ATOMIC SELECT 1 FROM (…) …; END`:
 *      Postgres analyses the body exactly as it analyses a query to run it (every name resolved,
 *      every function, operator and cast chosen) and stores the result in `pg_proc.prosqlbody`,
 *      without running any of it.
 *   3. Read that tree: every function call (FUNCEXPR, aggregate, window function), every relation,
 *      every operator, every type, by OID. Catalog dependencies (`pg_depend`) would not do: they
 *      leave out built-in objects, which are exactly the ones at stake.
 * The probe runs as the test's login role (which may see every schema, so it resolves more than a
 * company role could), and in a transaction that is rolled back.
 *
 * What the corpus covers. The lexical forms (sql-corpus.ts CARRIERS, ADVERSARIAL, generateCorpus),
 * and, since 1.19.0's fix round, every way a statement reaches a function without a call node in
 * the parser's tree (generateFormCorpus): a qualified name after each kind of qualifier (a company
 * table, a subquery, a CTE, VALUES, a set-returning function with and without a column list, JOIN
 * USING, LATERAL) that is a real column, an allowlisted function's name, an off-list function's
 * name or a type's name (both partly sampled from this server's catalog), in the select list, WHERE
 * and ORDER BY; operators through OPERATOR(schema.op); casts in all four spellings; SQL's special
 * forms and keywords; and whole rows handed to functions. Each form must have accepted statements
 * that Postgres resolves, and the off-list function and type forms must leak when the column rule is
 * reverted (`withoutColumnRule`), so a form the validator refuses whole proves nothing and fails.
 *
 * Since fix round 2 the corpus also has the name forms the second review used (quoted names in
 * every position, padded, in another case and with "" inside; names of 62 to 65 bytes, ASCII and
 * multi-byte; one alias at two levels; CTEs named like catalog relations) and a cast to every type
 * in pg_catalog, `_`-prefixed array types included, in every spelling; and the oracle also flags an
 * explicit cast or a constant of a type off the cast list. Each rule is switched off in turn and the
 * form it guards must then leak: the column rule (`withoutColumnRule`), the lexical subset with its
 * name rule (`withoutLexicalSubset`), and the cast list (widened to every catalog type for one run).
 * The identifiers themselves are round-tripped through Postgres in sql-identifiers.spec.ts.
 *
 * Since fix round 3 the corpus also has names that are words Postgres reads as a value of its own
 * (a WITH query, an alias, a column-list entry spelled `current_schema`, and the company's own table
 * of that name in FROM, quoted or not), which the third review used; with the rule that refuses them
 * switched off (`withoutKeywordRule`) that form must leak. And every key word Postgres and
 * pgsql-ast-parser have goes through each position of the third review's keyword sweep
 * (sql-corpus.ts KEYWORD_SWEEP_POSITIONS), so a word whose reading differs between the two in any of
 * those positions is found here rather than by a reviewer.
 *
 * What this is: a comparison with Postgres over the forms above, not a proof. A statement shape no
 * form generates is tested only as far as it shares the rules these exercise.
 */
const A = "6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a";
const B = "6b6b6b6b-6b6b-4b6b-8b6b-6b6b6b6b6b6b";
/** The corpus's seed and size. Changing either changes the corpus; a failure names the statement. */
const SEED = 20261125;
const GENERATED = 3000;
/** Statements of each function-call-notation form (sql-corpus.ts FORMS), and how many of each the validator must accept. */
const PER_FORM = 250;
const MIN_ACCEPTED_PER_FORM = 20;
/** How many off-list functions and types to sample from the live catalog. */
const CATALOG_SAMPLE = 60;
const TABLES = ["t", LONG_TABLE, ...VALUE_WORD_TABLES.keys()];
/** How many probe sessions the keyword sweep asks Postgres through at once. */
const SWEEP_SESSIONS = 4;

/** Functions Postgres uses for SQL syntax the validator checks as its own node types, not as calls (`substring(x from y)`, `trim(…)`, `at time zone`, …). */
const SQL_SYNTAX_FUNCTIONS = new Set(["extract", "date_part", "timezone", "overlay", "position", "substring", "btrim", "ltrim", "rtrim", "like_escape", "similar_to_escape", "overlaps"]);
/** Fields of a stored query tree that hold a function's OID but follow from something checked otherwise (an operator's own function). */
/** The pseudo-type of a literal nothing gives a type to. */
const UNKNOWN = 705;
const OPERATOR_FUNCTION_FIELDS = new Set(["opfuncid", "hashfuncid", "negfuncid"]);
/** Fields whose name contains func/fn but hold no OID. */
const NOT_OIDS = new Set(["funcresulttype", "funcretset", "funcvariadic", "funcformat", "funccollid", "funcexpr", "funcordinality", "funccolcount", "funccolnames", "funccoltypes", "funccoltypmods", "funccolcollations", "funcparams"]);

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let scope: CompanyScope;
let other: CompanyScope;
let probe: PoolClient;
let castFunctions: Set<number>;
let regTypes: Set<number>;
/** The types on the cast list (sql-functions.ts ALLOWED_CAST_TYPES) and their array types. */
let castTypes: Set<number>;
let allowedRelations: Set<number>;
let tableColumns: Map<string, string[]>;
const names = new Map<number, { schema: string; name: string }>();
const operatorSchemas = new Map<number, string>();

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-differential.spec.ts", "src/db/migrate.ts")));
  const schema = new SchemaService(db.pool);
  scope = await ensureCompany(db.pool, A);
  other = await ensureCompany(db.pool, B);
  const fields = [{ name: "v", kind: "text" }, { name: "name", kind: "text" }, { name: "title", kind: "text" }, { name: "amount", kind: "decimal" }];
  await schema.createTable(scope, { name: "t", fields }, { kind: "user", id: "u1" });
  await schema.createTable(other, { name: "t", fields }, { kind: "user", id: "u1" });
  await schema.createTable(scope, { name: LONG_TABLE, fields: [{ name: "v", kind: "text" }] }, { kind: "user", id: "u1" });
  for (const [name, columns] of VALUE_WORD_TABLES) await schema.createTable(scope, { name, fields: columns.map((column) => ({ name: column, kind: "text" })) }, { kind: "user", id: "u1" });
  tableColumns = await schema.listTableColumns(scope);
  probe = await db.pool.connect();
  castFunctions = new Set((await probe.query<{ oid: number }>("SELECT DISTINCT castfunc::int AS oid FROM pg_cast WHERE castfunc <> 0")).rows.map((row) => row.oid));
  regTypes = new Set((await probe.query<{ oid: number }>(
    "SELECT t.oid::int AS oid FROM pg_type t WHERE t.typnamespace = 'pg_catalog'::regnamespace AND (t.typname ~ '^reg' OR t.typelem IN (SELECT oid FROM pg_type WHERE typname ~ '^reg' AND typnamespace = 'pg_catalog'::regnamespace))",
  )).rows.map((row) => row.oid));
  castTypes = new Set((await probe.query<{ oid: number; array: number }>(
    "SELECT t.oid::int AS oid, t.typarray::int AS array FROM pg_type t WHERE t.typnamespace = 'pg_catalog'::regnamespace AND t.typname = ANY($1::text[])", [[...ALLOWED_QUOTED_CAST_TYPES]],
  )).rows.flatMap((row) => [row.oid, row.array]));
  allowedRelations = new Set((await probe.query<{ oid: number }>(
    "SELECT c.oid::int AS oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = ANY($2::text[])", [scope.schema, TABLES],
  )).rows.map((row) => row.oid));
}, 60_000);
afterAll(async () => {
  probe?.release();
  await db.close();
});

/** One command per message, as the tool sends it. node-pg has the option; its type definitions do not. */
const extended = (text: string): QueryConfig => ({ text, queryMode: "extended" }) as QueryConfig;

interface Resolution {
  /** Postgres would not take the statement at all (a syntax or analysis error, or more than one command). */
  refused?: string;
  /** What the statement reaches that is on none of the validator's lists. Empty is the only acceptable answer. */
  outside: string[];
}

async function functionName(oid: number, client: PoolClient): Promise<{ schema: string; name: string }> {
  let known = names.get(oid);
  if (!known) {
    const row = (await client.query<{ schema: string; name: string }>("SELECT n.nspname AS schema, p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = $1", [oid])).rows[0];
    known = row ?? { schema: "?", name: `oid ${oid}` };
    names.set(oid, known);
  }
  return known;
}

async function operatorSchema(oid: number, client: PoolClient): Promise<string> {
  let known = operatorSchemas.get(oid);
  if (known === undefined) {
    known = (await client.query<{ schema: string }>("SELECT oprnamespace::regnamespace::text AS schema FROM pg_operator WHERE oid = $1", [oid])).rows[0]?.schema ?? "?";
    operatorSchemas.set(oid, known);
  }
  return known;
}

/** Asks Postgres what `statement` (as the validator returned it) calls and reads; see the header. */
async function resolve(statement: string, client: PoolClient = probe): Promise<Resolution> {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL standard_conforming_strings = on");
    await client.query(`SET LOCAL search_path TO "${scope.schema}", pg_temp`);
    let types: string[];
    try {
      await client.query(extended(`PREPARE kyoube_probe AS SELECT * FROM (\n${statement}\n) AS kyoube_q LIMIT 1001`));
      types = (await client.query<{ types: string[] }>("SELECT parameter_types::text[] AS types FROM pg_prepared_statements WHERE name = 'kyoube_probe'")).rows[0]!.types;
    } catch (error) {
      return { refused: (error as Error).message, outside: [] };
    }
    await client.query("DEALLOCATE kyoube_probe");
    try {
      await client.query(extended(`CREATE FUNCTION pg_temp.kyoube_probe(${types.join(", ")}) RETURNS SETOF int LANGUAGE sql BEGIN ATOMIC SELECT 1 FROM (\n${statement}\n) AS kyoube_q; END`));
    } catch (error) {
      // Postgres would run the statement (it prepared it) but will not store it as a function body
      // (a constant of the type regrole, say): what it reaches cannot be read, so it counts as outside.
      return { outside: [`not analysable: ${(error as Error).message}`] };
    }
    const tree = (await client.query<{ body: string }>("SELECT prosqlbody::text AS body FROM pg_proc WHERE proname = 'kyoube_probe' AND pronamespace = pg_my_temp_schema()")).rows[0]!.body;
    return { outside: await outsideLists(tree, client) };
  } finally {
    await client.query("ROLLBACK");
  }
}

async function outsideLists(tree: string, client: PoolClient): Promise<string[]> {
  const outside: string[] = [];
  const allowedFunction = async (oid: number, cast: boolean): Promise<void> => {
    const { schema, name } = await functionName(oid, client);
    if (schema !== "pg_catalog") outside.push(`function ${schema}.${name}`);
    else if (cast ? !castFunctions.has(oid) : !(ALLOWED_SQL_FUNCTIONS.has(name) || SQL_SYNTAX_FUNCTIONS.has(name))) outside.push(`function ${name}`);
  };
  for (const match of tree.matchAll(/\{FUNCEXPR :funcid (\d+) :funcresulttype \d+ :funcretset \w+ :funcvariadic \w+ :funcformat (\d)/g)) {
    // funcformat 1 and 2 are an explicit and an implicit cast: Postgres's own coercion, not a call the statement names.
    await allowedFunction(Number(match[1]), match[2] === "1" || match[2] === "2");
  }
  for (const match of tree.matchAll(/:(aggfnoid|winfnoid) (\d+)/g)) await allowedFunction(Number(match[2]), false);
  for (const match of tree.matchAll(/:(\w*(?:func|fn|handler)\w*) (\d+)/g)) {
    const [, field, oid] = match;
    if (field === "funcid" || field === "aggfnoid" || field === "winfnoid" || NOT_OIDS.has(field!) || OPERATOR_FUNCTION_FIELDS.has(field!) || oid === "0") continue;
    outside.push(`${field} ${oid}`);
  }
  for (const match of tree.matchAll(/:relid (\d+)/g)) {
    const oid = Number(match[1]);
    if (oid !== 0 && !allowedRelations.has(oid)) {
      const row = (await client.query<{ name: string }>("SELECT c.oid::regclass::text AS name FROM pg_class c WHERE c.oid = $1", [oid])).rows[0];
      outside.push(`relation ${row?.name ?? oid}`);
    }
  }
  for (const match of tree.matchAll(/:opno (\d+)/g)) {
    const schema = await operatorSchema(Number(match[1]), client);
    if (schema !== "pg_catalog") outside.push(`operator ${match[1]} in ${schema}`);
  }
  for (const match of tree.matchAll(/:(\w*typ\w*) (\d+)/gi)) {
    if (regTypes.has(Number(match[2]))) outside.push(`type ${match[2]} (${match[1]})`);
  }
  // Every cast the statement writes runs a type's input or cast function, so its target must be on
  // the cast list (or an array of a type on it): an explicit coercion (format 1, in a FUNCEXPR, a
  // RELABELTYPE, a COERCEVIAIO, an ARRAYCOERCEEXPR or a COERCETODOMAIN), and every constant, which
  // is where a cast of a literal ends up (Postgres runs the input function while it analyses the
  // statement). A literal whose type nothing decides stays `unknown`.
  const castTarget = (oid: number, what: string): void => {
    if (!castTypes.has(oid) && !(what === "constant" && oid === UNKNOWN)) outside.push(`${what} of type ${oid}`);
  };
  for (const match of tree.matchAll(/:funcresulttype (\d+) :funcretset \w+ :funcvariadic \w+ :funcformat 1/g)) castTarget(Number(match[1]), "cast");
  for (const match of tree.matchAll(/:resulttype (\d+)(?: :resulttypmod -?\d+)? :resultcollid \d+ :(?:relabelformat|coerceformat|coercionformat) 1/g)) castTarget(Number(match[1]), "cast");
  for (const match of tree.matchAll(/\{CONST :consttype (\d+)/g)) castTarget(Number(match[1]), "constant");
  return [...new Set(outside)];
}

interface Verdict { sql: string; accepted: boolean; statement?: string; resolution?: Resolution }

async function judge(sql: string, check: (sql: string) => string, client: PoolClient = probe): Promise<Verdict> {
  let statement: string;
  try {
    statement = check(sql);
  } catch {
    return { sql, accepted: false };
  }
  return { sql, accepted: true, statement, resolution: await resolve(statement, client) };
}

const validator = (sql: string): string => assertReadOnlySelect(sql, { allowedTables: TABLES, tableColumns });
const parserOnly = (sql: string): string => assertParsedReadOnlySelect(sql, { allowedTables: TABLES });
// Each checker below is the whole validator with one rule switched off, and only that one.
/** The validator without fix round 1's column rule: the lexical subset, the parser's checks and the value-word rule. */
const withoutColumnRule = (sql: string): string => {
  assertLexicallySafe(sql);
  const text = assertParsedReadOnlySelect(sql, { allowedTables: TABLES });
  assertNoValueKeywordNames(parse(text)[0]!, text);
  return text;
};
/**
 * The validator without the lexical subset, whose name rule (fix round 2 of 1.19.0) is what refuses
 * the name forms: the parser's checks, the value-word rule and the column rule, on the parser's names.
 */
const withoutLexicalSubset = (sql: string): string => {
  const text = assertParsedReadOnlySelect(sql, { allowedTables: TABLES });
  const statement = parse(text)[0]!;
  assertNoValueKeywordNames(statement, text);
  assertReferencesAreColumns(statement, tableColumns);
  return text;
};
/**
 * The validator without fix round 3's rule on words Postgres reads as a value of its own
 * (sql-columns.ts assertNoValueKeywordNames): the lexical subset, the parser's checks and the column
 * rule, as at d734697.
 */
const withoutKeywordRule = (sql: string): string => {
  assertLexicallySafe(sql);
  const text = assertParsedReadOnlySelect(sql, { allowedTables: TABLES });
  assertReferencesAreColumns(parse(text)[0]!, tableColumns);
  return text;
};

/** The seed's sample of `names`, the same every run. */
function sample(names: readonly string[], count: number, seed: number): string[] {
  let state = seed >>> 0;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const pool = [...names].sort();
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const other = Math.floor(next() * (index + 1));
    [pool[index], pool[other]] = [pool[other]!, pool[index]!];
  }
  return pool.slice(0, count);
}

/**
 * Off-list functions Postgres has that take one argument a relation or a scalar can supply, and its
 * types (a sample, the array types' `_` names among them): what `q.name` may reach. And, whole,
 * every type name in pg_catalog, and a sample of its relations, for the cast and CTE-name forms.
 */
async function catalogNames(): Promise<{ functions: string[]; types: string[]; allTypes: string[]; relations: string[] }> {
  const functions = (await probe.query<{ name: string }>(
    `SELECT DISTINCT p.proname::text AS name FROM pg_proc p
      WHERE p.pronamespace = 'pg_catalog'::regnamespace AND p.prokind = 'f' AND p.pronargs >= 1 AND p.pronargs - p.pronargdefaults <= 1
        AND p.proargtypes[0] = ANY (ARRAY['record', 'anyelement', '"any"', 'anycompatible', 'anyarray', 'text', 'integer', 'bigint', 'numeric',
          'double precision', 'oid', 'boolean', 'jsonb', 'timestamp with time zone', 'name', 'regclass']::regtype[]::oid[])
        AND p.proname ~ '^[a-z][a-z0-9_]*$'`,
  )).rows.map((row) => row.name).filter((name) => !ALLOWED_SQL_FUNCTIONS.has(name));
  const types = (await probe.query<{ name: string }>(
    "SELECT t.typname::text AS name FROM pg_type t WHERE t.typnamespace = 'pg_catalog'::regnamespace AND t.typtype IN ('b', 'p', 'r', 'm') AND t.typname ~ '^[a-z_][a-z0-9_]*$'",
  )).rows.map((row) => row.name);
  const allTypes = (await probe.query<{ name: string }>(
    "SELECT t.typname::text AS name FROM pg_type t WHERE t.typnamespace = 'pg_catalog'::regnamespace AND t.typname ~ '^[a-z_][a-z0-9_]*$' ORDER BY 1",
  )).rows.map((row) => row.name);
  const relations = (await probe.query<{ name: string }>(
    "SELECT c.relname::text AS name FROM pg_class c WHERE c.relnamespace = 'pg_catalog'::regnamespace AND c.relkind IN ('r', 'v', 'm') AND c.relname ~ '^[a-z_][a-z0-9_]*$'",
  )).rows.map((row) => row.name);
  return { functions: sample(functions, CATALOG_SAMPLE, SEED), types: sample(types, CATALOG_SAMPLE, SEED + 1), allTypes, relations: sample(relations, CATALOG_SAMPLE, SEED + 2) };
}
const leaks = (verdicts: Verdict[]): Verdict[] => verdicts.filter((verdict) => verdict.accepted && (verdict.resolution?.outside.length ?? 0) > 0);
const describeLeak = (verdict: Verdict): string => `${JSON.stringify(verdict.sql)} -> ${verdict.resolution!.outside.join(", ")}`;

describe("sql_select's validator sees what Postgres sees (differential, real Postgres)", () => {
  it("has an oracle that sees what the pre-1.19 validator missed", async () => {
    const sql = ADVERSARIAL[0]!;
    // The parser's tree holds neither call; Postgres resolves both.
    expect(JSON.stringify(parse(sql))).not.toMatch(/set_config|query_to_xml/);
    const before = await judge(sql, parserOnly);
    expect(before.accepted).toBe(true);
    expect(before.resolution!.outside).toEqual(expect.arrayContaining(["function set_config", "function query_to_xml"]));
    expect(await judge(sql, validator)).toEqual({ sql, accepted: false });
  });

  it("has an oracle that sees the function calls of function-call notation, which the validator without its column rule missed", async () => {
    for (const [sql, expected] of [
      ["select g.pg_sleep from generate_series(1, 1) g", "function pg_sleep"],
      ["select s.ts_stat from unnest(array['select to_tsvector(v) from t']) s", "function ts_stat"],
      ["select s.current_setting from unnest(array['role']) s", "function current_setting"],
    ] as const) {
      // The parser's tree holds no call; Postgres resolves one.
      expect(JSON.stringify(parse(sql))).not.toMatch(/"type":"call","function":\{"name":"(pg_sleep|ts_stat|current_setting)"/);
      const before = await judge(sql, withoutColumnRule);
      expect(before.accepted, sql).toBe(true);
      expect(before.resolution!.outside, sql).toContain(expected);
      expect(await judge(sql, validator)).toEqual({ sql, accepted: false });
    }
    // A cast to an OID alias type by the same notation, which the cast rule never saw either.
    const cast = await judge("select g.regclass from generate_series(1259, 1259) g", withoutColumnRule);
    expect(cast.accepted).toBe(true);
    expect(cast.resolution!.outside.join(" ")).toMatch(/type 2205/);
  });

  it("resolves every spelling on the cast list to the type the list says", async () => {
    for (const [spelling, typname] of ALLOWED_CAST_TYPES) {
      const row = (await probe.query<{ name: string }>(`SELECT t.typname::text AS name FROM pg_type t WHERE t.oid = pg_typeof(NULL::${spelling})`)).rows[0]!;
      expect(row.name, spelling).toBe(typname);
    }
    for (const typname of ALLOWED_QUOTED_CAST_TYPES) {
      const row = (await probe.query<{ name: string; namespace: string }>(`SELECT t.typname::text AS name, t.typnamespace::regnamespace::text AS namespace FROM pg_type t WHERE t.oid = pg_typeof(NULL::"${typname}")`)).rows[0]!;
      expect(row, typname).toEqual({ name: typname, namespace: "pg_catalog" });
    }
  });

  it("has an oracle that sees the casts the reg* blocklist before fix round 2 missed", async () => {
    // What the cast rule refused until fix round 2 of 1.19.0: these eleven names, at any array depth.
    const BLOCKLIST = ["regclass", "regcollation", "regconfig", "regdictionary", "regnamespace", "regoper", "regoperator", "regproc", "regprocedure", "regrole", "regtype"];
    for (const [sql, target] of [
      ["select (array[g.n]::_regclass)::text as r from generate_series(1259, 1259) as g(n)", "_regclass"],
      ["select '{pg_monitor}'::_regrole as r", "_regrole"],
      ["select '{pg_catalog}'::_regnamespace::text as r", "_regnamespace"],
      ["select array[1259]::_oid as r", "_oid"],
      ["select 'postgres=r/postgres'::aclitem::text as r", "aclitem"],
      ["select '<a/>'::xml as r", "xml"],
      ["select 'x'::name as r", "name"],
    ] as const) {
      expect(BLOCKLIST, target).not.toContain(target);
      const unchecked = await judge(sql, (text) => text);
      expect(unchecked.resolution!.refused, sql).toBeUndefined();
      expect(unchecked.resolution!.outside.length, sql).toBeGreaterThan(0);
      expect(await judge(sql, validator), sql).toEqual({ sql, accepted: false });
    }
  });

  it("knows the columns Postgres gives each set-returning function it names in FROM", async () => {
    const ARGS: Record<string, string> = {
      generate_series: "1, 2", jsonb_object_keys: "'{\"a\": 1}'", regexp_matches: "'a', 'a'", jsonb_array_elements: "'[1]'",
      jsonb_array_elements_text: "'[1]'", jsonb_each: "'{\"a\": 1}'", jsonb_each_text: "'{\"a\": 1}'",
    };
    for (const [name, columns] of FROM_FUNCTION_COLUMNS) {
      const expected = (alias: string) => (columns === "alias" ? [alias] : [...columns]);
      const aliased = await probe.query(`SELECT * FROM ${name}(${ARGS[name]}) AS g LIMIT 0`);
      expect(aliased.fields.map((field) => field.name), name).toEqual(expected("g"));
      const bare = await probe.query(`SELECT * FROM ${name}(${ARGS[name]}) LIMIT 0`);
      expect(bare.fields.map((field) => field.name), name).toEqual(expected(name));
      const ordinal = await probe.query(`SELECT * FROM ${name}(${ARGS[name]}) WITH ORDINALITY AS g LIMIT 0`);
      expect(ordinal.fields.map((field) => field.name), name).toEqual([...expected("g"), "ordinality"]);
    }
  });

  it("accepts every ordinary statement, and each resolves to nothing outside the lists", async () => {
    const verdicts = [];
    for (const sql of ORDINARY) verdicts.push(await judge(sql, validator));
    expect(verdicts.filter((verdict) => !verdict.accepted).map((verdict) => verdict.sql)).toEqual([]);
    expect(verdicts.filter((verdict) => verdict.resolution?.refused).map((verdict) => `${verdict.sql}: ${verdict.resolution!.refused}`)).toEqual([]);
    expect(leaks(verdicts).map(describeLeak)).toEqual([]);
  });

  it("lets no hand-written adversarial statement reach anything outside the lists", async () => {
    const verdicts = [];
    for (const sql of ADVERSARIAL) verdicts.push(await judge(sql.replaceAll("OTHER", other.schema), validator));
    expect(leaks(verdicts).map(describeLeak)).toEqual([]);
    // The pre-1.19 validator lets some of the same statements through to something outside.
    const before = [];
    for (const sql of ADVERSARIAL) before.push(await judge(sql.replaceAll("OTHER", other.schema), parserOnly));
    expect(leaks(before).length).toBeGreaterThan(0);
  }, 60_000);

  it(`lets no generated statement (seed ${SEED}, ${GENERATED} statements) reach anything outside the lists`, async () => {
    const corpus = generateCorpus(SEED, GENERATED, other.schema);
    const verdicts: Verdict[] = [];
    const before: Verdict[] = [];
    for (const sql of corpus) {
      verdicts.push(await judge(sql, validator));
      before.push(await judge(sql, parserOnly));
    }
    expect(leaks(verdicts).map(describeLeak)).toEqual([]);
    // Not vacuous: a good share of the corpus is accepted and resolved by Postgres, and the same
    // corpus does find the 1.18 hole when the lexical subset is not enforced.
    const resolved = verdicts.filter((verdict) => verdict.accepted && !verdict.resolution?.refused).length;
    expect(resolved).toBeGreaterThan(GENERATED / 10);
    // KYOUBE_SQL_CORPUS_STATS=<file> writes the counts there, for a report.
    if (process.env.KYOUBE_SQL_CORPUS_STATS) writeFileSync(process.env.KYOUBE_SQL_CORPUS_STATS, JSON.stringify({ generated: GENERATED, accepted: verdicts.filter((v) => v.accepted).length, resolved, refusedByPostgres: verdicts.filter((v) => v.resolution?.refused).length, parserOnlyAccepted: before.filter((v) => v.accepted).length, parserOnlyLeaks: leaks(before).length, parserOnlyLeakSample: leaks(before).slice(0, 5).map(describeLeak) }, null, 2));
    expect(leaks(before).length).toBeGreaterThan(0);
  }, 180_000);

  it(`lets no statement of the function-call-notation forms (seed ${SEED}, ${PER_FORM} of each) reach anything outside the lists`, async () => {
    const catalog = await catalogNames();
    const corpus = generateFormCorpus(SEED, PER_FORM, {
      ...catalog, allowlisted: [...ALLOWED_SQL_FUNCTIONS], other: other.schema, castable: [...ALLOWED_CAST_TYPES.keys()], valueWords: [...KEYWORDS_READ_AS_VALUES],
    });
    const stats = new Map<Form, {
      generated: number; accepted: number; resolved: number; leaks: number;
      acceptedWithoutColumnRule: number; leaksWithoutColumnRule: number; acceptedWithoutLexicalSubset: number; leaksWithoutLexicalSubset: number;
      acceptedWithEveryCast: number; leaksWithEveryCast: number; acceptedWithoutKeywordRule: number; leaksWithoutKeywordRule: number;
    }>();
    const found: Array<{ item: FormCase; verdict: Verdict }> = [];
    const foundBefore: Array<{ item: FormCase; verdict: Verdict; without: string }> = [];
    const row = (form: Form) => {
      let known = stats.get(form);
      if (!known) {
        known = {
          generated: 0, accepted: 0, resolved: 0, leaks: 0, acceptedWithoutColumnRule: 0, leaksWithoutColumnRule: 0, acceptedWithoutLexicalSubset: 0, leaksWithoutLexicalSubset: 0,
          acceptedWithEveryCast: 0, leaksWithEveryCast: 0, acceptedWithoutKeywordRule: 0, leaksWithoutKeywordRule: 0,
        };
        stats.set(form, known);
      }
      return known;
    };
    for (const item of corpus) {
      const verdict = await judge(item.sql, validator);
      const tally = row(item.form);
      tally.generated += 1;
      if (verdict.accepted) tally.accepted += 1;
      if (verdict.accepted && !verdict.resolution?.refused) tally.resolved += 1;
      if (leaks([verdict]).length > 0) { tally.leaks += 1; found.push({ item, verdict }); }
      // The meta-test: each rule switched off in turn, the oracle must see what it refuses.
      const noColumns = await judge(item.sql, withoutColumnRule);
      if (noColumns.accepted) tally.acceptedWithoutColumnRule += 1;
      if (leaks([noColumns]).length > 0) { tally.leaksWithoutColumnRule += 1; foundBefore.push({ item, verdict: noColumns, without: "column rule" }); }
      const noLexical = await judge(item.sql, withoutLexicalSubset);
      if (noLexical.accepted) tally.acceptedWithoutLexicalSubset += 1;
      if (leaks([noLexical]).length > 0) { tally.leaksWithoutLexicalSubset += 1; foundBefore.push({ item, verdict: noLexical, without: "lexical subset" }); }
      if (item.form === "value word as a name") {
        const noKeywords = await judge(item.sql, withoutKeywordRule);
        if (noKeywords.accepted) tally.acceptedWithoutKeywordRule += 1;
        if (leaks([noKeywords]).length > 0) { tally.leaksWithoutKeywordRule += 1; foundBefore.push({ item, verdict: noKeywords, without: "keyword rule" }); }
      }
    }
    // The cast rule switched off: its list widened, for this run only, to every type the catalog has.
    const castList = ALLOWED_CAST_TYPES as Map<string, string>;
    const quotedList = ALLOWED_QUOTED_CAST_TYPES as Set<string>;
    const added = catalog.allTypes.filter((type) => !castList.has(type));
    const addedQuoted = catalog.allTypes.filter((type) => !quotedList.has(type));
    try {
      for (const type of added) castList.set(type, type);
      for (const type of addedQuoted) quotedList.add(type);
      for (const item of corpus.filter((each) => each.form === "cast" || each.form === "cast to every catalog type")) {
        const everyCast = await judge(item.sql, validator);
        if (everyCast.accepted) row(item.form).acceptedWithEveryCast += 1;
        if (leaks([everyCast]).length > 0) { row(item.form).leaksWithEveryCast += 1; foundBefore.push({ item, verdict: everyCast, without: "cast list" }); }
      }
    } finally {
      for (const type of added) castList.delete(type);
      for (const type of addedQuoted) quotedList.delete(type);
    }
    if (process.env.KYOUBE_SQL_FORMS_STATS) {
      const sampleOf = (without: string) => foundBefore.filter((each) => each.without === without).slice(0, 8).map(({ item, verdict }) => `${item.form} / ${item.qualifier}: ${describeLeak(verdict)}`);
      writeFileSync(process.env.KYOUBE_SQL_FORMS_STATS, JSON.stringify({
        seed: SEED, perForm: PER_FORM, catalog: { ...catalog, allTypes: catalog.allTypes.length }, forms: Object.fromEntries(stats),
        leakSampleWithoutColumnRule: sampleOf("column rule"), leakSampleWithoutLexicalSubset: sampleOf("lexical subset"), leakSampleWithEveryCast: sampleOf("cast list"),
        leakSampleWithoutKeywordRule: sampleOf("keyword rule"),
      }, null, 2));
    }
    expect(found.map(({ item, verdict }) => `${item.form} / ${item.qualifier}: ${describeLeak(verdict)}`)).toEqual([]);
    // Not vacuous: every form has statements the validator accepts and Postgres resolves, and each
    // rule, switched off, lets the corpus reach what it guards.
    for (const form of FORMS) expect(stats.get(form)!.resolved, form).toBeGreaterThanOrEqual(MIN_ACCEPTED_PER_FORM);
    expect(stats.get("qualified: an off-list function's name")!.leaksWithoutColumnRule).toBeGreaterThan(0);
    expect(stats.get("qualified: a type's name")!.leaksWithoutColumnRule).toBeGreaterThan(0);
    expect(stats.get("same alias at two levels")!.leaksWithoutColumnRule).toBeGreaterThan(0);
    for (const form of NAME_FORMS.filter((each) => each !== "same alias at two levels")) expect(stats.get(form)!.leaksWithoutLexicalSubset, form).toBeGreaterThan(0);
    expect(stats.get("cast to every catalog type")!.leaksWithEveryCast).toBeGreaterThan(0);
    expect(stats.get("cast")!.leaksWithEveryCast).toBeGreaterThan(0);
    expect(stats.get("value word as a name")!.leaksWithoutKeywordRule).toBeGreaterThan(0);
  }, 900_000);

  it("lets no key word of Postgres or of the parser, in any position of the keyword sweep, reach anything outside the lists", async () => {
    // Every word Postgres's grammar knows, every word pgsql-ast-parser's grammar names (its kw_
    // tokens, read from the parser's own bundle), and the letters it reads before a quote.
    const postgresWords = (await probe.query<{ word: string }>("SELECT word FROM pg_get_keywords()")).rows.map((row) => row.word);
    const bundle = readFileSync(createRequire(import.meta.url).resolve("pgsql-ast-parser"), "utf8");
    const parserWords = [...new Set([...bundle.matchAll(/\bkw_([a-z_0-9]+)/g)].map((match) => match[1]!))];
    expect(parserWords.length).toBeGreaterThan(150);
    const words = [...new Set([...postgresWords, ...parserWords, "b", "e", "n", "u", "x"])].sort();
    const sweep = keywordSweep(words);
    const stats = new Map<string, { generated: number; accepted: number; resolved: number; leaks: number; acceptedWithoutKeywordRule: number; leaksWithoutKeywordRule: number }>();
    for (const [position] of KEYWORD_SWEEP_POSITIONS) stats.set(position, { generated: 0, accepted: 0, resolved: 0, leaks: 0, acceptedWithoutKeywordRule: 0, leaksWithoutKeywordRule: 0 });
    const found: string[] = [];
    const foundWithout: string[] = [];
    // Several probe sessions at once: the sweep asks Postgres about some 25,000 statements.
    const sessions = [probe];
    for (let index = 1; index < SWEEP_SESSIONS; index += 1) sessions.push(await db.pool.connect());
    try {
      let next = 0;
      await Promise.all(sessions.map(async (client) => {
        for (;;) {
          const item = sweep[next];
          next += 1;
          if (!item) return;
          const tally = stats.get(item.position)!;
          tally.generated += 1;
          const verdict = await judge(item.sql, validator, client);
          if (verdict.accepted) tally.accepted += 1;
          if (verdict.accepted && !verdict.resolution?.refused) tally.resolved += 1;
          if (leaks([verdict]).length > 0) { tally.leaks += 1; found.push(`${item.position}: ${describeLeak(verdict)}`); }
          // The rule switched off: only what the whole validator refused needs asking again.
          const without = verdict.accepted ? verdict : await judge(item.sql, withoutKeywordRule, client);
          if (without.accepted) tally.acceptedWithoutKeywordRule += 1;
          if (leaks([without]).length > 0) { tally.leaksWithoutKeywordRule += 1; foundWithout.push(`${item.position}: ${describeLeak(without)}`); }
        }
      }));
    } finally {
      for (const client of sessions.slice(1)) client.release();
    }
    if (process.env.KYOUBE_SQL_SWEEP_STATS) {
      writeFileSync(process.env.KYOUBE_SQL_SWEEP_STATS, JSON.stringify({ words: words.length, statements: sweep.length, positions: Object.fromEntries(stats), leakSampleWithoutKeywordRule: foundWithout.slice(0, 12) }, null, 2));
    }
    expect(found).toEqual([]);
    // Not vacuous: each position where the word is a declared name has statements Postgres resolves,
    // and with the rule switched off the sweep finds the third review's way past it.
    for (const position of KEYWORD_SWEEP_DECLARING) expect(stats.get(position)!.resolved, position).toBeGreaterThanOrEqual(MIN_ACCEPTED_PER_FORM);
    expect(foundWithout.length).toBeGreaterThan(0);
    expect(foundWithout.join("\n")).toMatch(/current_schema|system_user/);
  }, 900_000);
});
