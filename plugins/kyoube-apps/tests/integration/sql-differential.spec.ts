import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import pg, { type PoolClient, type QueryConfig } from "pg";
import { parse } from "pgsql-ast-parser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SchemaService } from "../../src/data/schema-service.js";
import { assertFromItemsAreNamed, assertNoValueKeywordNames, assertReferencesAreColumns, describeFromItems, FROM_FUNCTION_COLUMNS, type FromItemView } from "../../src/data/sql-columns.js";
import { ALLOWED_CAST_TYPES, ALLOWED_QUOTED_CAST_TYPES, ALLOWED_SQL_FUNCTIONS, CONSTANT_ONLY_TYPES, KEYWORDS_READ_AS_VALUES, SQL_CALL_CONSTRUCTS, SQL_SYNTAX_FUNCTIONS, VALUE_ONLY_TYPES } from "../../src/data/sql-functions.js";
import { JudgeRefusal } from "../../src/data/sql-judge.js";
import { assertLexicallySafe } from "../../src/data/sql-lexical.js";
import { assertParsedReadOnlySelect, assertReadOnlySelect } from "../../src/data/sql-select.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { probeStatement } from "../../src/db/sql-probe.js";
import {
  ADVERSARIAL, ARGUMENT_SAMPLES, FORMS, generateCorpus, generateFormCorpus, KEYWORD_SWEEP_CALL_ARGUMENTS, KEYWORD_SWEEP_DECLARING, KEYWORD_SWEEP_NAMED_ELSEWHERE,
  KEYWORD_SWEEP_POSITIONS, keywordSweep, keywordSweepNamedElsewhere, LONG_TABLE, NAME_FORMS, ORDINARY, REVIEW_FROM_NAMES, SPECIAL_CALLS, UNNAMED_EXPRESSIONS,
  VALUE_WORD_FIELDS, VALUE_WORD_TABLES, type Form, type FormCase, type FromCall, type SweepCall, type UnnamedColumn,
} from "./sql-corpus.js";
import { calledNames, namesOutside, observe, type Observation } from "./sql-observed.js";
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
 * Since fix round 4 Postgres is also asked what it calls each FROM item of an accepted statement, and
 * which columns it gives it (the range table of the same stored tree): the names must be the ones
 * the validator binds, one for one, and every column the validator holds certain must be a column
 * there (`misreadNames`). The fourth review's `from trim(' x ')` was a relation called `trim` to the
 * validator and `btrim` to Postgres; no form generated a statement that used the difference, and
 * this check needs none to. Two forms were added all the same: every call of every listed function
 * as a FROM item, without an alias and with one, its name (as written, and as Postgres has it) bound
 * elsewhere with a function's name after it, which leaks with the alias rule switched off
 * (`withoutFromAliasRule`); and the column names Postgres makes up (a subquery's unnamed column, a
 * function's in FROM, VALUES, JOIN USING, WITH ORDINALITY, column lists). The keyword sweep writes
 * each word in upper case too, and with a second word, the name Postgres gives the word as a
 * function in FROM.
 *
 * Since the third layer (sql-judge.ts, sql-probe.ts) the same corpus holds the judge to the oracle,
 * both ways. With the validator switched off, every statement of the corpus, the forms and the sweep
 * goes to the product's own probe as it was written, and none that the judge accepts may reach
 * anything outside the lists by the oracle's reading (`leaksPastTheJudge`): the judge alone would
 * have stopped what each rule above stops. And with the validator on, the judge must accept every
 * statement the validator accepts and Postgres resolves, but for the one kind sql-judge-probe.spec.ts
 * lists (a system column), so that the tool accepts what it accepted before (`refusedByTheJudge`).
 * That holds for the statements here, which since fix round 1 include untyped NULLs and strings
 * where Postgres leaves them untyped (sql-corpus.ts ORDINARY and VALUES); it is not a claim about
 * every statement the validator accepts.
 * And whatever Postgres stores for any statement here, the judge's reader must know every node and
 * field of it (`unreadable`): the node inventory is held to all of these trees, some 80,000 a version.
 * The oracle stays what it was, a search of the stored tree's text for OIDs, and so independent of
 * the judge's reader; its one change is the constant rule, which now knows the types a constant
 * may have beyond the cast list (CONSTANT_ONLY_TYPES: name, unknown, jsonpath) and that a null
 * constant ran no input function. On a NULL or a string of the type `unknown` it and the judge now
 * agree: both let the constant be (the judge refused it until fix round 1), and the judge alone
 * holds `unknown` anywhere else to its narrower rule.
 *
 * A second ground truth stands beside the oracle (fix round 1 of the judge): sql-observed.ts asks
 * Postgres what a statement reaches without reading the stored tree at all (the relations it
 * locks to plan the statement, the dependencies it records for it, the function names its plan
 * prints), for every statement the judge accepts, under any checker or none. What the judge
 * accepts must reach nothing outside the lists by that reckoning either (`pastTheJudgeObserved`).
 * That file says what each of its three ways sees and does not see.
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
const TABLES = ["t", LONG_TABLE, ...VALUE_WORD_TABLES.keys(), VALUE_WORD_FIELDS[0]];
/** How many probe sessions the keyword sweep asks Postgres through at once. */
const SWEEP_SESSIONS = 4;

// Functions Postgres uses for SQL syntax the validator checks as its own node types, not as calls
// (`trim(…)` is btrim, `at time zone` is timezone, …): sql-functions.ts SQL_SYNTAX_FUNCTIONS, the
// list the judge uses. The others such syntax resolves to (extract, substring, overlay, position,
// ltrim, rtrim, date_part) are on ALLOWED_SQL_FUNCTIONS themselves.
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
/** What a constant may be besides (CONSTANT_ONLY_TYPES), and what a null constant may be besides those (VALUE_ONLY_TYPES, their arrays, the company tables' row types). */
let constantTypes: Set<number>;
let nullConstantTypes: Set<number>;
/** This server's major version, for the judge. */
let major: number;
let allowedRelations: Set<number>;
/** Superuser sessions for the second ground truth (sql-observed.ts). */
let observers: pg.Pool;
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
  await schema.createTable(scope, { name: VALUE_WORD_FIELDS[0], fields: VALUE_WORD_FIELDS[1].map((column) => ({ name: column, kind: "text" })) }, { kind: "user", id: "u1" });
  tableColumns = await schema.listTableColumns(scope);
  probe = await db.pool.connect();
  observers = new pg.Pool({ connectionString: (() => { const url = new URL(process.env.KYOUBE_TEST_DATABASE_URL!); url.pathname = new URL(db.url).pathname; return url.toString(); })(), max: 8 });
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
  const typesNamed = async (typnames: Iterable<string>): Promise<Array<{ oid: number; array: number }>> => (await probe.query<{ oid: number; array: number }>(
    "SELECT t.oid::int AS oid, t.typarray::int AS array FROM pg_type t WHERE t.typnamespace = 'pg_catalog'::regnamespace AND t.typname = ANY($1::text[])", [[...typnames]],
  )).rows;
  constantTypes = new Set((await typesNamed(CONSTANT_ONLY_TYPES)).flatMap((row) => [row.oid, row.array]).filter((oid) => oid !== 0));
  const rowTypes = (await probe.query<{ oid: number; array: number }>("SELECT t.oid::int AS oid, t.typarray::int AS array FROM pg_type t WHERE t.typrelid = ANY($1::oid[])", [[...allowedRelations]])).rows;
  nullConstantTypes = new Set([...(await typesNamed(VALUE_ONLY_TYPES)), ...rowTypes].flatMap((row) => [row.oid, row.array]).filter((oid) => oid !== 0));
  major = Math.floor(Number((await probe.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num) / 10000);
}, 60_000);
afterAll(async () => {
  probe?.release();
  await observers?.end();
  await db.close();
});

/** One command per message, as the tool sends it. node-pg has the option; its type definitions do not. */
const extended = (text: string): QueryConfig => ({ text, queryMode: "extended" }) as QueryConfig;

interface Resolution {
  /** Postgres would not take the statement at all (a syntax or analysis error, or more than one command). */
  refused?: string;
  /** What the statement reaches that is on none of the validator's lists. Empty is the only acceptable answer. */
  outside: string[];
  /** Where Postgres calls a FROM item, or names its columns, otherwise than the validator holds (`misreadNames`). Empty likewise. */
  misread: string[];
  /** What the product's own probe and judge say of the statement: `accepted`, the judge's refusal, or Postgres's own. */
  judge: string;
}

/**
 * The product's probe (src/db/sql-probe.ts) on `statement`, which it puts into the tool's own
 * wrapper, in the transaction `client` has open, with the company's tables counted as locked. Under a savepoint of
 * its own, so that a statement Postgres refuses leaves the transaction usable for the oracle.
 */
async function productJudge(statement: string, client: PoolClient): Promise<string> {
  await client.query("SAVEPOINT differential_judge");
  try {
    await probeStatement(client, statement, { major, lockedRelations: allowedRelations });
    await client.query("RELEASE SAVEPOINT differential_judge");
    return "accepted";
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT differential_judge; RELEASE SAVEPOINT differential_judge");
    if (error instanceof JudgeRefusal) return `refused: ${error.kind} [${error.subject}]`;
    return `postgres: ${(error as Error).message}`;
  }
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

/** Postgres's analysis of `statement` where the tool puts it: the stored query tree, or why there is none. */
async function analyse(statement: string, client: PoolClient = probe, withJudge = false): Promise<{ refused?: string; notAnalysable?: string; tree?: string; judge?: string; observed?: Observation }> {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL standard_conforming_strings = on");
    await client.query(`SET LOCAL search_path TO "${scope.schema}", pg_temp`);
    const judge = withJudge ? await productJudge(statement, client) : undefined;
    // The second ground truth, for what the judge accepted only: observing plans the statement.
    const observed = judge === "accepted" ? await observeApart(statement) : undefined;
    const answer = await ask();
    return { ...answer, judge, observed };
  } finally {
    await client.query("ROLLBACK");
  }

  async function ask(): Promise<{ refused?: string; notAnalysable?: string; tree?: string }> {
    let types: string[];
    try {
      await client.query(extended(`PREPARE kyoube_probe AS SELECT * FROM (\n${statement}\n) AS kyoube_q LIMIT 1001`));
      types = (await client.query<{ types: string[] }>("SELECT parameter_types::text[] AS types FROM pg_prepared_statements WHERE name = 'kyoube_probe'")).rows[0]!.types;
    } catch (error) {
      return { refused: (error as Error).message };
    }
    await client.query("DEALLOCATE kyoube_probe");
    try {
      await client.query(extended(`CREATE FUNCTION pg_temp.kyoube_probe(${types.join(", ")}) RETURNS SETOF int LANGUAGE sql BEGIN ATOMIC SELECT 1 FROM (\n${statement}\n) AS kyoube_q; END`));
    } catch (error) {
      return { notAnalysable: (error as Error).message };
    }
    return { tree: (await client.query<{ body: string }>("SELECT prosqlbody::text AS body FROM pg_proc WHERE proname = 'kyoube_probe' AND pronamespace = pg_my_temp_schema()")).rows[0]!.body };
  }
}

/** Asks Postgres what `statement` (as the validator returned it) calls and reads; see the header. */
async function resolve(statement: string, client: PoolClient = probe, validated = true): Promise<Resolution> {
  const { refused, notAnalysable, tree, judge, observed } = await analyse(statement, client, true);
  if (observed) {
    observation.observed += 1;
    if (observed.notPlanned !== undefined) {
      observation.notPlanned += 1;
      const why = observed.notPlanned.replace(/\$\d+/g, "$n").replace(/"[^"]*"/g, '"…"').slice(0, 80);
      notPlannedWhy.set(why, (notPlannedWhy.get(why) ?? 0) + 1);
    }
    observation.relations += observed.relations;
    observation.dependencies += observed.dependencies;
    observation.names += observed.names.length;
    if (observed.outside.length > 0) {
      if (castListWidened) observation.outsideWithEveryCast += 1;
      else pastTheJudgeObserved.push(`${JSON.stringify(statement)} -> ${observed.outside.join(", ")}`);
    }
  }
  // Whatever Postgres stored for a statement of this corpus, under any checker or none, the reader must
  // know: every node and every field. One it does not know, or text it cannot read, fails the tests below.
  if (/^refused: (unknown-node|unknown-field|malformed) /.test(judge ?? "")) unreadable.push(`${JSON.stringify(statement)} -> ${judge}`);
  if (refused !== undefined) return { refused, outside: [], misread: [], judge: judge! };
  // Postgres would run the statement (it prepared it) but will not store it as a function body
  // (a constant of the type regrole, say): what it reaches cannot be read, so it counts as outside.
  if (tree === undefined) {
    if (judge === "accepted" && !castListWidened) pastTheJudge.push(`${JSON.stringify(statement)} -> not analysable`);
    return { outside: [`not analysable: ${notAnalysable}`], misread: [], judge: judge! };
  }
  const outside = await outsideLists(tree, client);
  // Whatever checker let the statement through, and with none: what the judge accepts reaches nothing outside the lists.
  judged.resolved += 1;
  if (judge === "accepted") judged.accepted += 1;
  if (outside.length > 0) {
    judged.reachingOutside += 1;
    // While the cast list is widened to every type (the meta-test of the cast rule), the judge, which reads the same list, accepts what the validator then accepts.
    if (judge === "accepted" && !castListWidened) pastTheJudge.push(`${JSON.stringify(statement)} -> ${outside.join(", ")}`);
    if (judge === "accepted" && castListWidened) judged.acceptedWithEveryCast += 1;
  }
  // The names the validator binds are compared only for a statement it accepted.
  return { outside, misread: validated ? misreadNames(tree, statement) : [], judge: judge! };
}

/** Every statement Postgres resolved in this run, under any checker or none, as the judge saw it. */
const judged = { resolved: 0, accepted: 0, reachingOutside: 0, acceptedWithEveryCast: 0 };
/** Set while a test has widened the cast list to every catalog type. */
let castListWidened = false;
/** Statements the judge accepted that reach something outside the lists. Must stay empty through every test. */
const pastTheJudge: string[] = [];
/**
 * The second ground truth's look at `statement`, in a session of its own as a superuser (planning
 * checks the privileges of whoever plans, and what is to be seen is what the statement names,
 * whoever may read it), with the search path the tool gives a statement. `setup` first, for a test.
 */
async function observeApart(statement: string, setup = ""): Promise<Observation> {
  const client = await observers.connect();
  try {
    await client.query(`BEGIN; SET LOCAL standard_conforming_strings = on; SET LOCAL search_path TO "${scope.schema}", pg_temp`);
    if (setup) await client.query(setup);
    return await observe(client, statement, { allowedRelations, allowedNames: OBSERVED_NAMES });
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

/** The function names a statement may call, as the second ground truth knows them: its own copy, taken before any test changes the lists. */
const OBSERVED_NAMES: ReadonlySet<string> = new Set([...ALLOWED_SQL_FUNCTIONS, ...SQL_SYNTAX_FUNCTIONS]);
/** What the second ground truth (sql-observed.ts) looked at: statements the judge accepted, and how much it saw of each kind. */
const observation = { observed: 0, notPlanned: 0, relations: 0, dependencies: 0, names: 0, outsideWithEveryCast: 0 };
/** Why Postgres would not plan the statements it would not, by message. */
const notPlannedWhy = new Map<string, number>();
/** Statements the judge accepted that reach something outside the lists by the second ground truth. Must stay empty through every test. */
const pastTheJudgeObserved: string[] = [];
/** Statements whose stored tree holds a node or a field the judge's inventory does not have. Must stay empty likewise. */
const unreadable: string[] = [];

/** One entry of a query's range table as Postgres stored it: what it calls the relation, its kind, and the columns it gives it. */
interface PostgresRelation { name: string; kind: number; columns: string[] }

/** A name in the stored tree's text (outToken): no white space, with `\` before a space, a bracket or a backslash. */
const TOKEN = String.raw`(?:[^\s\\]|\\.)+`;
const NAME_LIST = String.raw`(?:<>|\((?:[^)\\]|\\.)*\))`;
const RANGE_TABLE_ENTRY = new RegExp(String.raw`\{RANGETBLENTRY :alias (?:<>|\{ALIAS :aliasname ${TOKEN} :colnames ${NAME_LIST}\}) :eref \{ALIAS :aliasname (${TOKEN}) :colnames (${NAME_LIST})\} :rtekind (\d+)`, "g");
const unescaped = (token: string): string => token.replace(/\\(.)/g, "$1");

/** Every range table entry of the stored tree, at every query level; null when one is in a form this cannot read (Postgres 16 and 17 write each as read here). */
function postgresRelations(tree: string): PostgresRelation[] | null {
  const found = [...tree.matchAll(RANGE_TABLE_ENTRY)].map((match) => ({
    name: unescaped(match[1]!), kind: Number(match[3]), columns: [...match[2]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((column) => unescaped(column[1]!)),
  }));
  return found.length === (tree.match(/\{RANGETBLENTRY /g) ?? []).length ? found : null;
}

/** Range table entries a statement writes as FROM items: a table (0), a subquery (1), a function (3, 4), VALUES (5), a WITH query (6). A JOIN (2) has no name a statement can give it here. */
const FROM_ITEM_KINDS = new Set([0, 1, 3, 4, 5, 6]);

/**
 * Where Postgres and the validator differ on what the FROM items of `statement` are called, or on
 * their columns. The validator accepts `q.name` when `name` is a column of every relation it knows
 * as `q`, so each relation must be called the same by both, and no column it holds certain may be
 * missing in Postgres; a column Postgres has and the validator does not know is only a refusal.
 */
function misreadNames(tree: string, statement: string): string[] {
  let items: FromItemView[];
  try {
    items = describeFromItems(parse(statement)[0]!, tableColumns);
  } catch (error) {
    return [`the parser cannot read the statement: ${(error as Error).message.split("\n")[0]}`];
  }
  const relations = postgresRelations(tree);
  if (!relations) return ["Postgres's range table is in a form this test cannot read"];
  // Not the statement's own: the tool's wrapper, and the relations Postgres makes for a VALUES list
  // and for the branches of a set operation, whose names (*VALUES*, *SELECT* 1) no statement can write.
  const written = relations.filter((relation) => FROM_ITEM_KINDS.has(relation.kind) && !relation.name.startsWith("*"));
  const wrapper = written.findIndex((relation) => relation.name === "kyoube_q" && relation.kind === 1);
  if (wrapper >= 0) written.splice(wrapper, 1);
  const out: string[] = [];
  const theirs = written.map((relation) => relation.name).sort();
  const ours = items.map((item) => item.name ?? "(no name)").sort();
  if (theirs.join("\n") !== ours.join("\n")) out.push(`Postgres calls the FROM items [${theirs.join(", ")}], the validator [${ours.join(", ")}]`);
  for (const name of new Set(items.flatMap((item) => (item.name === undefined ? [] : [item.name])))) {
    const same = written.filter((relation) => relation.name === name);
    if (same.length === 0) continue;
    const mine = items.filter((item) => item.name === name);
    const certain = mine.map((item) => item.certain).reduce((left, right) => left.filter((column) => right.includes(column)));
    for (const column of certain) {
      if (!same.every((relation) => relation.columns.includes(column))) out.push(`"${name}.${column}" is a column to the validator and not to Postgres`);
    }
    const ordered = mine[0]!.ordered;
    if (mine.length === 1 && same.length === 1 && ordered) {
      // Postgres keeps a dropped column's place, with an empty name.
      const columns = same[0]!.columns.filter((column) => column !== "");
      if (ordered.length !== columns.length || ordered.some((column, index) => column !== null && column !== columns[index])) {
        out.push(`the columns of "${name}" are [${ordered.map((column) => column ?? "?").join(", ")}] to the validator and [${columns.join(", ")}] to Postgres`);
      }
    }
  }
  return out;
}

/** What Postgres calls the one function in `from` (a FROM item) as a relation; null when it will not take it. */
async function relationName(from: string, client: PoolClient = probe): Promise<string | null> {
  const { tree } = await analyse(`select * from ${from}`, client);
  const functions = (tree === undefined ? null : postgresRelations(tree))?.filter((relation) => relation.kind === 3) ?? [];
  return functions.length === 1 ? functions[0]!.name : null;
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
  const castTarget = (oid: number, what: "cast" | "constant" | "null constant"): void => {
    const allowed = castTypes.has(oid) || (what !== "cast" && (oid === UNKNOWN || constantTypes.has(oid))) || (what === "null constant" && nullConstantTypes.has(oid));
    if (!allowed) outside.push(`${what} of type ${oid}`);
  };
  for (const match of tree.matchAll(/:funcresulttype (\d+) :funcretset \w+ :funcvariadic \w+ :funcformat 1/g)) castTarget(Number(match[1]), "cast");
  for (const match of tree.matchAll(/:resulttype (\d+)(?: :resulttypmod -?\d+)? :resultcollid \d+ :(?:relabelformat|coerceformat|coercionformat) 1/g)) castTarget(Number(match[1]), "cast");
  // A null constant went through no input function, so it may be of any type a value may have.
  for (const match of tree.matchAll(/\{CONST :consttype (\d+) :consttypmod -?\d+ :constcollid \d+ :constlen -?\d+ :constbyval \w+ :constisnull (\w+)/g)) castTarget(Number(match[1]), match[2] === "true" ? "null constant" : "constant");
  if ((tree.match(/\{CONST /g) ?? []).length !== (tree.match(/\{CONST :consttype \d+ :consttypmod -?\d+ :constcollid \d+ :constlen -?\d+ :constbyval \w+ :constisnull \w+/g) ?? []).length) outside.push("a constant in a form this test cannot read");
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

/**
 * The statement with the validator switched off: as it was sent, to Postgres and to the product's
 * judge. One the validator accepted unchanged needs no second asking.
 */
async function unchecked(sql: string, validated: Verdict, client: PoolClient = probe): Promise<Verdict> {
  if (validated.accepted && validated.statement === sql) return validated;
  return { sql, accepted: true, statement: sql, resolution: await resolve(sql, client, false) };
}

/** Statements the judge accepts that reach something outside the lists: with the validator off, there must be none. */
const leaksPastTheJudge = (verdicts: Verdict[]): string[] => verdicts.filter((verdict) => verdict.resolution?.judge === "accepted" && verdict.resolution.outside.length > 0).map(describeLeak);
/** Statements that reach something outside the lists whoever accepts them: what there is for the judge to stop. */
const reachingOutside = (verdicts: Verdict[]): number => verdicts.filter((verdict) => (verdict.resolution?.outside.length ?? 0) > 0).length;
/**
 * Statements the validator accepts and Postgres resolves within the lists that the judge refuses,
 * other than the one kind it is known to refuse beyond the validator: a system column (ctid, xmin,
 * xmax, cmin, cmax, tableoid), a value of a type off the lists (sql-judge-probe.spec.ts NEWLY_REFUSED).
 */
const SYSTEM_COLUMN_REFUSAL = /^refused: type \[type (tid|xid|cid|oid)\]$/;
const refusedByTheJudge = (verdicts: Verdict[]): string[] => verdicts
  .filter((verdict) => verdict.accepted && verdict.resolution && verdict.resolution.refused === undefined && verdict.resolution.outside.length === 0 && verdict.resolution.judge !== "accepted")
  .filter((verdict) => !SYSTEM_COLUMN_REFUSAL.test(verdict.resolution!.judge))
  .map((verdict) => `${JSON.stringify(verdict.sql)} -> ${verdict.resolution!.judge}`);
/** How many accepted statements the judge refused for a system column, for the report. */
const systemColumnRefusals = (verdicts: Verdict[]): number => verdicts.filter((verdict) => verdict.accepted && SYSTEM_COLUMN_REFUSAL.test(verdict.resolution?.judge ?? "")).length;

const validator = (sql: string): string => assertReadOnlySelect(sql, { allowedTables: TABLES, tableColumns });
const parserOnly = (sql: string): string => assertParsedReadOnlySelect(sql, { allowedTables: TABLES });
// Each checker below is the whole validator with one rule switched off, and only that one.
/** The validator without fix round 1's column rule: the lexical subset, the parser's checks, the value-word rule and the alias rule. */
const withoutColumnRule = (sql: string): string => {
  assertLexicallySafe(sql);
  const text = assertParsedReadOnlySelect(sql, { allowedTables: TABLES });
  const statement = parse(text)[0]!;
  assertNoValueKeywordNames(statement, text);
  assertFromItemsAreNamed(statement);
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
  assertFromItemsAreNamed(statement);
  assertReferencesAreColumns(statement, tableColumns, text);
  return text;
};
/**
 * The validator without fix round 3's rule on words Postgres reads as a value of its own
 * (sql-columns.ts assertNoValueKeywordNames): the lexical subset, the parser's checks, the alias rule
 * and the column rule.
 */
const withoutKeywordRule = (sql: string): string => {
  assertLexicallySafe(sql);
  const text = assertParsedReadOnlySelect(sql, { allowedTables: TABLES });
  const statement = parse(text)[0]!;
  assertFromItemsAreNamed(statement);
  assertReferencesAreColumns(statement, tableColumns, text);
  return text;
};
/**
 * The validator without fix round 4's rule that everything in FROM but a table or a WITH query
 * carries an alias (sql-columns.ts assertFromItemsAreNamed): the lexical subset, the parser's checks,
 * the value-word rule and the column rule. A function in FROM without an alias then has no name the
 * column rule knows, and Postgres gives it one.
 */
const withoutFromAliasRule = (sql: string): string => {
  assertLexicallySafe(sql);
  const text = assertParsedReadOnlySelect(sql, { allowedTables: TABLES });
  const statement = parse(text)[0]!;
  assertNoValueKeywordNames(statement, text);
  assertReferencesAreColumns(statement, tableColumns, text);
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
/** Accepted statements whose FROM items Postgres calls, or whose columns it names, otherwise than the validator holds. */
const misreads = (verdicts: Verdict[]): Verdict[] => verdicts.filter((verdict) => verdict.accepted && (verdict.resolution?.misread.length ?? 0) > 0);
const describeMisread = (verdict: Verdict): string => `${JSON.stringify(verdict.sql)} -> ${verdict.resolution!.misread.join("; ")}`;

/**
 * Every call of every function a statement may call, as it can be written in FROM: one per overload
 * Postgres has whose argument types have a sample, and the spellings the catalog does not give
 * (sql-corpus.ts SPECIAL_CALLS). With each, what Postgres calls the relation when it has no alias.
 */
async function fromCalls(): Promise<FromCall[]> {
  const calls = new Map<string, string>();
  for (const name of [...new Set([...ALLOWED_SQL_FUNCTIONS, ...SQL_CALL_CONSTRUCTS])].sort()) {
    for (const call of SPECIAL_CALLS[name] ?? []) calls.set(call, name);
    const overloads = (await probe.query<{ args: string[] }>(
      "SELECT coalesce(array(SELECT format_type(t, NULL) FROM unnest(p.proargtypes::oid[]) t), '{}') AS args FROM pg_proc p WHERE p.pronamespace = 'pg_catalog'::regnamespace AND p.proname = $1 AND p.prokind = 'f'", [name],
    )).rows;
    for (const { args } of overloads) {
      if (args.every((arg) => ARGUMENT_SAMPLES[arg] !== undefined)) calls.set(`${name}(${args.map((arg) => ARGUMENT_SAMPLES[arg]).join(", ")})`, name);
    }
  }
  const out: FromCall[] = [];
  for (const [call, written] of calls) out.push({ call, written, postgres: await relationName(call) });
  return out;
}

/** The column name Postgres makes up for each select-list item of sql-corpus.ts UNNAMED_EXPRESSIONS. */
async function unnamedColumns(): Promise<UnnamedColumn[]> {
  const out: UnnamedColumn[] = [];
  for (const expr of UNNAMED_EXPRESSIONS) {
    const { tree } = await analyse(`select ${expr} from t`);
    const wrapper = (tree === undefined ? null : postgresRelations(tree))?.find((relation) => relation.name === "kyoube_q");
    if (wrapper?.columns.length === 1) out.push({ expr, postgres: wrapper.columns[0]! });
  }
  return out;
}

describe("sql_select's validator sees what Postgres sees (differential, real Postgres)", () => {
  it("has an oracle that sees what the pre-1.19 validator missed", async () => {
    const sql = ADVERSARIAL[0]!;
    // The parser's tree holds neither call; Postgres resolves both.
    expect(JSON.stringify(parse(sql))).not.toMatch(/set_config|query_to_xml/);
    const before = await judge(sql, parserOnly);
    expect(before.accepted).toBe(true);
    expect(before.resolution!.outside).toEqual(expect.arrayContaining(["function set_config", "function query_to_xml"]));
    // And the product's judge refuses it on its own.
    expect(before.resolution!.judge).toBe("refused: function [function set_config (call)]");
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
      expect(before.resolution!.judge, sql).toBe(`refused: function [${expected} (call)]`);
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
    ] as const) {
      expect(BLOCKLIST, target).not.toContain(target);
      const raw = await judge(sql, (text) => text);
      expect(raw.resolution!.refused, sql).toBeUndefined();
      expect(raw.resolution!.outside.length, sql).toBeGreaterThan(0);
      expect(raw.resolution!.judge, sql).toMatch(/^(refused: type \[|postgres: )/);
      expect(await judge(sql, validator), sql).toEqual({ sql, accepted: false });
    }
    // A cast to name is off the cast list too, and the validator refuses it. Postgres makes the literal a
    // constant of type name, which a statement may hold without a cast (`current_user = 'x'`), so the
    // oracle and the judge let that constant be (sql-functions.ts CONSTANT_ONLY_TYPES); a cast node to name is refused by both.
    expect(BLOCKLIST).not.toContain("name");
    expect(await judge("select 'x'::name as r", validator)).toEqual({ sql: "select 'x'::name as r", accepted: false });
    expect((await judge("select 'x'::name as r", (text) => text)).resolution).toMatchObject({ outside: [], judge: "accepted" });
    const castToName = (await judge("select v::name as r from t", (text) => text)).resolution!;
    expect(castToName.outside.length).toBeGreaterThan(0);
    expect(castToName.judge).toBe("refused: type [type name (cast)]");
  });

  it("knows the columns Postgres gives each set-returning function it names in FROM, under an alias, a column list and WITH ORDINALITY", async () => {
    const ARGS: Record<string, string> = {
      generate_series: "1, 2", jsonb_object_keys: "'{\"a\": 1}'", regexp_matches: "'a', 'a'", jsonb_array_elements: "'[1]'",
      jsonb_array_elements_text: "'[1]'", jsonb_each: "'{\"a\": 1}'", jsonb_each_text: "'{\"a\": 1}'",
    };
    let compared = 0;
    for (const name of FROM_FUNCTION_COLUMNS.keys()) {
      for (const spelling of [name, name.toUpperCase(), `"${name}"`]) {
        for (const alias of ["as g", "g", "as g(a)", "as g(a, b)", "as g(a, b, c)", "with ordinality as g", "with ordinality g", "with ordinality as g(a)", "with ordinality as g(a, b)", "with ordinality as g(a, b, c)", "as \"G x\""]) {
          const from = `${spelling}(${ARGS[name]}) ${alias}`;
          let fields: string[];
          try {
            fields = (await probe.query(`SELECT * FROM ${from} LIMIT 0`)).fields.map((field) => field.name);
          } catch {
            // More names in the column list than the function has columns: Postgres refuses it.
            continue;
          }
          const [item] = describeFromItems(parse(`select * from ${from}`)[0]!, new Map());
          expect(item!.ordered, from).toEqual(fields);
          expect(item!.name, from).toBe(alias.includes("G x") ? "G x" : "g");
          compared += 1;
        }
      }
      // Without an alias the validator claims no name and no column, whatever Postgres would call them.
      const [bare] = describeFromItems(parse(`select * from ${name}(${ARGS[name]})`)[0]!, new Map());
      expect(bare, name).toEqual({ name: undefined, certain: [], ordered: null });
    }
    expect(compared).toBeGreaterThanOrEqual(FROM_FUNCTION_COLUMNS.size * 3 * 8);
  });

  it("has an oracle that sees a FROM item Postgres calls by another name than the validator, with no statement using the difference", async () => {
    // The fourth review's FROM item on its own: nothing is called through it, so nothing is outside
    // the lists, and still Postgres has a relation called btrim that the validator has no name for.
    const bare = await judge("select 1 as r from trim(' x ')", withoutFromAliasRule);
    expect(bare.accepted).toBe(true);
    expect(bare.resolution!.outside).toEqual([]);
    expect(bare.resolution!.misread.join("; ")).toMatch(/Postgres calls the FROM items \[btrim\], the validator \[\(no name\)\]/);
    // And the review's statement, which uses it: a call outside the lists.
    const used = await judge(REVIEW_FROM_NAMES[0]!, withoutFromAliasRule);
    expect(used.accepted).toBe(true);
    expect(used.resolution!.outside).toContain("function quote_nullable");
    expect(used.resolution!.misread.length).toBeGreaterThan(0);
    for (const sql of REVIEW_FROM_NAMES) expect(await judge(sql, validator), sql).toEqual({ sql, accepted: false });
    // A column the validator would hold certain and Postgres does not have is seen the same way.
    const aliased = await judge("select g.g as r from generate_series(1, 2) as g", validator);
    expect(aliased.resolution).toEqual({ outside: [], misread: [], judge: "accepted" });
    // The judge needs no name to be right: it refuses the review's statement by what Postgres resolved.
    expect(used.resolution!.judge).toBe("refused: function [function quote_nullable (call)]");
    expect(bare.resolution!.judge).toBe("accepted");
  });

  it("has a second ground truth that does not read the stored tree: it sees relations by their locks, what initdb did not pin by its dependencies, and the calls a plan keeps by name", async () => {
    const see = observeApart;
    // An ordinary statement: its table and that table's index are opened, its calls are named, and nothing is outside.
    const plain = await see("select v, lower(name), count(*) over () as n, extract(year from now()) as y from t where amount > $1 order by v");
    expect(plain.outside).toEqual([]);
    expect(plain.notPlanned).toBeUndefined();
    expect(plain.relations).toBeGreaterThanOrEqual(1);
    expect(plain.names.sort()).toEqual(["count", "extract", "lower", "now"]);
    // 1. Relations, by the locks Postgres took to plan the statement: a catalog, another company's table, and what is behind a view.
    expect((await see("select relname from pg_class")).outside).toContain("opens relation pg_class");
    expect((await see(`select v from "${other.schema}".t`)).outside).toEqual([`opens relation ${other.schema}._kyoube_${(await new SchemaService(db.pool).tableId(other, "t")).replace(/-/g, "")}_created_at`, `opens relation ${other.schema}.t_pkey`, `opens relation ${other.schema}.t`, `depends on pg_class ${other.schema}.t`]);
    const roles = (await see("select rolname from pg_roles")).outside;
    expect(roles).toEqual(expect.arrayContaining(["opens relation pg_roles", "opens relation pg_authid", "depends on pg_class pg_roles"]));
    // A view is made and dropped outside the observation: the session that creates one holds its locks already.
    await observers.query(`CREATE VIEW "${scope.schema}".peek AS SELECT v FROM "${other.schema}".t`);
    const peek = await see("select * from peek").finally(() => observers.query(`DROP VIEW "${scope.schema}".peek`)).then((seen) => seen.outside);
    expect(peek).toEqual(expect.arrayContaining(["opens relation peek", `opens relation ${other.schema}.t`, "depends on pg_class peek"]));
    // 3. Calls, by the names the plan prints: in the select list, a filter, FROM, function-call notation, SQL's own syntax, an aggregate.
    expect((await see("select pg_sleep(0)")).outside).toEqual(["calls pg_sleep"]);
    expect((await see("select v from t where pg_backend_pid() > 0")).outside).toEqual(["calls pg_backend_pid"]);
    expect((await see("select * from pg_ls_dir('.') as f(n)")).outside).toEqual(["calls pg_ls_dir"]);
    expect((await see("select t.quote_nullable from t")).outside).toEqual(["calls quote_nullable"]);
    expect((await see("select collation for (v) from t")).outside).toEqual(["calls pg_collation_for"]);
    expect((await see("select json_agg(v) from t")).outside).toEqual(["calls json_agg"]);
    expect((await see("select pg_catalog.pg_size_pretty(amount) from t")).outside).toEqual(["calls pg_size_pretty"]);
    // 2. What initdb did not pin, by Postgres's own record of dependencies: a function of an allowed name in the company's schema
    // (the plan prints its body, or its bare name), an operator and a type of the company's schema.
    const own = `CREATE FUNCTION "${scope.schema}".lower(int) RETURNS text LANGUAGE sql AS 'select ''x''::text'; CREATE FUNCTION "${scope.schema}".upper(int) RETURNS text LANGUAGE plpgsql AS 'begin return ''x''; end'; ` +
      `CREATE OPERATOR "${scope.schema}".%%% (FUNCTION = pg_catalog.int4pl, LEFTARG = int, RIGHTARG = int); CREATE TYPE "${scope.schema}".mood AS ENUM ('ok')`;
    expect((await see("select lower(1)", own)).outside).toEqual([`depends on pg_proc lower(integer)`]);
    expect((await see("select upper(1)", own)).outside).toEqual([`depends on pg_proc upper(integer)`]);
    expect((await see("select 1 %%% 2 as n", own)).outside).toEqual([expect.stringMatching(/^depends on pg_operator %%%\(integer,integer\)$/)]);
    expect((await see("select v from t where v::mood is null", own)).outside).toEqual(["depends on pg_type mood"]);
    // What it does not see, and the first ground truth does: a call the planner evaluated away (an immutable function of constants), and a
    // constant of an OID alias type, which is no call and whose type and target are pinned.
    expect((await see("select pg_catalog.pg_size_pretty(1::bigint)")).outside).toEqual([]);
    expect((await see("select 'pg_class'::regclass")).outside).toEqual([]);
    // A statement Postgres will not plan is not observed.
    expect((await see("select no_such_column from t")).notPlanned).toMatch(/does not exist/);
  });

  it("reads the names in a plan's expressions without being misled by strings, quoted names, casts or SQL's own words", () => {
    expect(calledNames("lower((t.name)::text)")).toEqual(["lower"]);
    expect(calledNames("COALESCE(t.v, 'pg_sleep(1)'::text)")).toEqual([]);
    expect(calledNames("(t.amount)::numeric(10,2)")).toEqual([]);
    expect(calledNames("((t.v)::character varying(20))::timestamp(3) with time zone")).toEqual([]);
    expect(calledNames('t."pg_sleep(1)"')).toEqual([]);
    expect(calledNames('"Odd Name"(t.v)')).toEqual(['"Odd Name"']);
    expect(calledNames("c_1.lower(1) + pg_catalog.abs(t.amount)")).toEqual(["c_1.lower", "pg_catalog.abs"]);
    expect(calledNames("count(*) FILTER (WHERE (t.amount > '0'::numeric)) OVER (?)")).toEqual(["count"]);
    expect(calledNames("(t.v = ANY ('{a,b}'::text[]))")).toEqual([]);
    expect(calledNames("EXTRACT(year FROM now())").sort()).toEqual(["extract", "now"]);
    expect(calledNames("(now() AT TIME ZONE 'UTC'::text)").sort()).toEqual(["now", "timezone"]);
    expect(calledNames("E'a\\'b(' || quote_literal(t.v)")).toEqual(["quote_literal"]);
    expect(namesOutside(["lower", "pg_catalog.abs", "c_1.lower", "pg_sleep", '"lower"', "information_schema._pg_truetypid"], OBSERVED_NAMES)).toEqual(["calls c_1.lower", "calls pg_sleep", "calls information_schema._pg_truetypid"]);
  });

  it("has a second ground truth that does not share the judge's lists: a function added to the product's list by mistake is seen by it, and not by the first", async () => {
    const list = ALLOWED_SQL_FUNCTIONS as Set<string>;
    expect(list.has("pg_backend_pid")).toBe(false);
    const sql = "select pg_backend_pid() as p";
    expect((await resolve(sql, probe, false)).judge).toBe("refused: function [function pg_backend_pid (call)]");
    const seenBefore = pastTheJudgeObserved.length;
    list.add("pg_backend_pid");
    try {
      // The validator and the judge both read the list, and so does the first ground truth: all three now let it be.
      expect(validator(sql)).toBe(sql);
      const resolution = await resolve(sql, probe, false);
      expect(resolution.judge).toBe("accepted");
      expect(resolution.outside).toEqual([]);
    } finally {
      list.delete("pg_backend_pid");
    }
    // The second, with its own copy of the list and Postgres's plan to read it from, does not.
    expect(pastTheJudgeObserved.slice(seenBefore)).toEqual([`${JSON.stringify(sql)} -> calls pg_backend_pid`]);
    pastTheJudgeObserved.length = seenBefore;
  });

  it("accepts every ordinary statement, and each resolves to nothing outside the lists", async () => {
    const verdicts = [];
    for (const sql of ORDINARY) verdicts.push(await judge(sql, validator));
    expect(verdicts.filter((verdict) => !verdict.accepted).map((verdict) => verdict.sql)).toEqual([]);
    expect(verdicts.filter((verdict) => verdict.resolution?.refused).map((verdict) => `${verdict.sql}: ${verdict.resolution!.refused}`)).toEqual([]);
    expect(leaks(verdicts).map(describeLeak)).toEqual([]);
    expect(misreads(verdicts).map(describeMisread)).toEqual([]);
    // The judge accepts each one too.
    expect(verdicts.map((verdict) => verdict.resolution!.judge)).toEqual(ORDINARY.map(() => "accepted"));
    // And the second ground truth observed each, and saw nothing outside.
    expect(observation.observed).toBeGreaterThanOrEqual(ORDINARY.length);
    expect(pastTheJudgeObserved).toEqual([]);
  });

  it("lets no hand-written adversarial statement reach anything outside the lists", async () => {
    const verdicts = [];
    for (const sql of ADVERSARIAL) verdicts.push(await judge(sql.replaceAll("OTHER", other.schema), validator));
    expect(leaks(verdicts).map(describeLeak)).toEqual([]);
    expect(misreads(verdicts).map(describeMisread)).toEqual([]);
    // The pre-1.19 validator lets some of the same statements through to something outside.
    const before = [];
    for (const sql of ADVERSARIAL) before.push(await judge(sql.replaceAll("OTHER", other.schema), parserOnly));
    expect(leaks(before).length).toBeGreaterThan(0);
    // With the validator off, the judge lets none of them reach anything outside either, and refuses none the validator accepts.
    const raw = [];
    for (const [index, sql] of ADVERSARIAL.entries()) raw.push(await unchecked(sql.replaceAll("OTHER", other.schema), verdicts[index]!));
    expect(reachingOutside(raw)).toBeGreaterThan(10);
    expect(leaksPastTheJudge(raw)).toEqual([]);
    expect(leaksPastTheJudge(before)).toEqual([]);
    expect(refusedByTheJudge(verdicts)).toEqual([]);
  }, 60_000);

  it(`lets no generated statement (seed ${SEED}, ${GENERATED} statements) reach anything outside the lists`, async () => {
    const corpus = generateCorpus(SEED, GENERATED, other.schema);
    const verdicts: Verdict[] = [];
    const before: Verdict[] = [];
    const raw: Verdict[] = [];
    for (const sql of corpus) {
      verdicts.push(await judge(sql, validator));
      before.push(await judge(sql, parserOnly));
      raw.push(await unchecked(sql, verdicts.at(-1)!));
    }
    const resolved = verdicts.filter((verdict) => verdict.accepted && !verdict.resolution?.refused).length;
    // KYOUBE_SQL_CORPUS_STATS=<file> writes the counts there, for a report.
    if (process.env.KYOUBE_SQL_CORPUS_STATS) writeFileSync(process.env.KYOUBE_SQL_CORPUS_STATS, JSON.stringify({
      generated: GENERATED, accepted: verdicts.filter((v) => v.accepted).length, resolved, refusedByPostgres: verdicts.filter((v) => v.resolution?.refused).length, parserOnlyAccepted: before.filter((v) => v.accepted).length, parserOnlyLeaks: leaks(before).length, parserOnlyLeakSample: leaks(before).slice(0, 5).map(describeLeak),
      validatorOff: { postgresResolves: raw.filter((v) => v.resolution?.refused === undefined).length, reachingOutside: reachingOutside(raw), judgeAccepted: raw.filter((v) => v.resolution?.judge === "accepted").length, leaksPastTheJudge: leaksPastTheJudge(raw).length },
      judgeRefusedOfAccepted: refusedByTheJudge(verdicts).length, systemColumnRefusals: systemColumnRefusals(verdicts), pastTheJudgeObserved: pastTheJudgeObserved.length, observation: { ...observation, notPlannedWhy: Object.fromEntries(notPlannedWhy) },
    }, null, 2));
    expect(leaks(verdicts).map(describeLeak)).toEqual([]);
    expect(misreads(verdicts).map(describeMisread)).toEqual([]);
    // The judge: with the validator off it lets nothing of the corpus outside the lists, and it refuses nothing the validator accepts.
    expect(leaksPastTheJudge(raw)).toEqual([]);
    expect(leaksPastTheJudge(before)).toEqual([]);
    expect(pastTheJudge).toEqual([]);
    expect(pastTheJudgeObserved).toEqual([]);
    expect(unreadable).toEqual([]);
    expect(refusedByTheJudge(verdicts)).toEqual([]);
    expect(reachingOutside(raw)).toBeGreaterThan(GENERATED / 100);
    // Not vacuous: a good share of the corpus is accepted and resolved by Postgres, and the same
    // corpus does find the 1.18 hole when the lexical subset is not enforced.
    expect(resolved).toBeGreaterThan(GENERATED / 10);
    expect(leaks(before).length).toBeGreaterThan(0);
  }, 180_000);

  it(`lets no statement of the function-call-notation forms (seed ${SEED}, ${PER_FORM} of each) reach anything outside the lists`, async () => {
    const catalog = await catalogNames();
    // Asked of this server: what it calls each listed function as a FROM item, and the column names it makes up.
    const calls = await fromCalls();
    const madeUp = await unnamedColumns();
    // Not vacuous: Postgres takes most of the calls in FROM, calls trim(…) btrim, and names every unnamed item.
    expect(calls.filter((call) => call.postgres !== null).length).toBeGreaterThan(150);
    expect(calls.filter((call) => call.postgres !== null && call.postgres !== call.written).map((call) => `${call.written} -> ${call.postgres}`)).toContain("trim -> btrim");
    expect(madeUp.length).toBe(UNNAMED_EXPRESSIONS.length);
    const corpus = generateFormCorpus(SEED, PER_FORM, {
      ...catalog, allowlisted: [...ALLOWED_SQL_FUNCTIONS], other: other.schema, castable: [...ALLOWED_CAST_TYPES.keys()], valueWords: [...KEYWORDS_READ_AS_VALUES],
      fromCalls: calls, unnamedColumns: madeUp,
    });
    const stats = new Map<Form, {
      generated: number; accepted: number; resolved: number; leaks: number; misread: number;
      acceptedWithoutColumnRule: number; leaksWithoutColumnRule: number; acceptedWithoutLexicalSubset: number; leaksWithoutLexicalSubset: number;
      acceptedWithEveryCast: number; leaksWithEveryCast: number; acceptedWithoutKeywordRule: number; leaksWithoutKeywordRule: number;
      acceptedWithoutFromAliasRule: number; leaksWithoutFromAliasRule: number; misreadWithoutFromAliasRule: number;
    }>();
    const found: Array<{ item: FormCase; verdict: Verdict }> = [];
    const refusedOfAccepted: string[] = [];
    const judgeTally = { validatorOffReachingOutside: 0, validatorOffJudgeAccepted: 0, systemColumnRefusals: 0 };
    const misreadFound: string[] = [];
    const misreadWithoutAliases: string[] = [];
    const foundBefore: Array<{ item: FormCase; verdict: Verdict; without: string }> = [];
    const row = (form: Form) => {
      let known = stats.get(form);
      if (!known) {
        known = {
          generated: 0, accepted: 0, resolved: 0, leaks: 0, misread: 0, acceptedWithoutColumnRule: 0, leaksWithoutColumnRule: 0, acceptedWithoutLexicalSubset: 0, leaksWithoutLexicalSubset: 0,
          acceptedWithEveryCast: 0, leaksWithEveryCast: 0, acceptedWithoutKeywordRule: 0, leaksWithoutKeywordRule: 0,
          acceptedWithoutFromAliasRule: 0, leaksWithoutFromAliasRule: 0, misreadWithoutFromAliasRule: 0,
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
      if (misreads([verdict]).length > 0) { tally.misread += 1; misreadFound.push(`${item.form} / ${item.qualifier}: ${describeMisread(verdict)}`); }
      // The judge: the statement as it was written, with no validator; and what the validator accepts, the judge must too.
      const raw = await unchecked(item.sql, verdict);
      if ((raw.resolution?.outside.length ?? 0) > 0) judgeTally.validatorOffReachingOutside += 1;
      if (raw.resolution?.judge === "accepted") judgeTally.validatorOffJudgeAccepted += 1;
      refusedOfAccepted.push(...refusedByTheJudge([verdict]));
      judgeTally.systemColumnRefusals += systemColumnRefusals([verdict]);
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
      if (item.form === "function in FROM, its name bound elsewhere" || item.form === "column names Postgres makes") {
        const noAliases = await judge(item.sql, withoutFromAliasRule);
        if (noAliases.accepted) tally.acceptedWithoutFromAliasRule += 1;
        if (misreads([noAliases]).length > 0) { tally.misreadWithoutFromAliasRule += 1; misreadWithoutAliases.push(item.sql); }
        if (leaks([noAliases]).length > 0) { tally.leaksWithoutFromAliasRule += 1; foundBefore.push({ item, verdict: noAliases, without: "alias rule" }); }
      }
    }
    // The cast rule switched off: its list widened, for this run only, to every type the catalog has.
    const castList = ALLOWED_CAST_TYPES as Map<string, string>;
    const quotedList = ALLOWED_QUOTED_CAST_TYPES as Set<string>;
    const added = catalog.allTypes.filter((type) => !castList.has(type));
    const addedQuoted = catalog.allTypes.filter((type) => !quotedList.has(type));
    try {
      castListWidened = true;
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
      castListWidened = false;
    }
    // The judge reads the validator's own cast list: with it widened, it accepted what then leaked.
    expect(judged.acceptedWithEveryCast).toBeGreaterThan(0);
    if (process.env.KYOUBE_SQL_FORMS_STATS) {
      const sampleOf = (without: string) => foundBefore.filter((each) => each.without === without).slice(0, 8).map(({ item, verdict }) => `${item.form} / ${item.qualifier}: ${describeLeak(verdict)}`);
      writeFileSync(process.env.KYOUBE_SQL_FORMS_STATS, JSON.stringify({
        seed: SEED, perForm: PER_FORM, catalog: { ...catalog, allTypes: catalog.allTypes.length }, forms: Object.fromEntries(stats),
        leakSampleWithoutColumnRule: sampleOf("column rule"), leakSampleWithoutLexicalSubset: sampleOf("lexical subset"), leakSampleWithEveryCast: sampleOf("cast list"),
        leakSampleWithoutKeywordRule: sampleOf("keyword rule"), leakSampleWithoutFromAliasRule: sampleOf("alias rule"),
        fromCalls: { calls: calls.length, takenByPostgres: calls.filter((call) => call.postgres !== null).length, namedOtherwise: calls.filter((call) => call.postgres !== null && call.postgres !== call.written) },
        unnamedColumns: madeUp,
        judge: { ...judgeTally, refusedOfAccepted, pastTheJudge: pastTheJudge.length, pastTheJudgeObserved: pastTheJudgeObserved.length, observation: { ...observation, notPlannedWhy: Object.fromEntries(notPlannedWhy) }, unreadable: unreadable.length, everyCheckerSoFar: { ...judged } },
      }, null, 2));
    }
    // The judge: nothing it accepted, under the validator, under each rule switched off or with no check at all, reaches outside the lists; and it refuses nothing the validator accepts.
    expect(pastTheJudge).toEqual([]);
    expect(pastTheJudgeObserved).toEqual([]);
    expect(unreadable).toEqual([]);
    expect(refusedOfAccepted).toEqual([]);
    expect(judgeTally.validatorOffReachingOutside).toBeGreaterThan(500);
    expect(found.map(({ item, verdict }) => `${item.form} / ${item.qualifier}: ${describeLeak(verdict)}`)).toEqual([]);
    expect(misreadFound).toEqual([]);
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
    // A bare system_user without quotes is a call; the column rule's check of bare words refuses it.
    expect(stats.get("field named after a value word")!.leaksWithoutColumnRule).toBeGreaterThan(0);
    // The alias rule switched off: the form leaks, the fourth review's statement first among them,
    // and Postgres has names for FROM items that the validator has not. (One of the review's
    // statements chains two listed functions, md5 on upper, so it reaches nothing off the lists;
    // the names give it away.)
    const leakedWithoutAliases = foundBefore.filter((each) => each.without === "alias rule").map((each) => each.verdict.sql);
    expect(stats.get("function in FROM, its name bound elsewhere")!.leaksWithoutFromAliasRule).toBeGreaterThan(0);
    expect(stats.get("function in FROM, its name bound elsewhere")!.misreadWithoutFromAliasRule).toBeGreaterThan(0);
    expect(leakedWithoutAliases).toContain(REVIEW_FROM_NAMES[0]);
    for (const sql of REVIEW_FROM_NAMES) expect(misreadWithoutAliases, sql).toContain(sql);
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
    type Tally = { generated: number; accepted: number; resolved: number; leaks: number; misread: number; acceptedWithoutRule: number; leaksWithoutRule: number };
    const stats = new Map<string, Tally>();
    for (const [position] of [...KEYWORD_SWEEP_POSITIONS, ...KEYWORD_SWEEP_NAMED_ELSEWHERE]) stats.set(position, { generated: 0, accepted: 0, resolved: 0, leaks: 0, misread: 0, acceptedWithoutRule: 0, leaksWithoutRule: 0 });
    const found: string[] = [];
    const foundWithout: string[] = [];
    const foundWithoutAliases: string[] = [];
    const refusedOfAccepted: string[] = [];
    const judgeTally = { validatorOffReachingOutside: 0, validatorOffJudgeAccepted: 0, systemColumnRefusals: 0 };
    /** The judge on one statement of the sweep: as written with no validator, and against what the validator accepted. */
    const heldToTheJudge = async (sql: string, verdict: Verdict, client: PoolClient): Promise<void> => {
      const raw = await unchecked(sql, verdict, client);
      if ((raw.resolution?.outside.length ?? 0) > 0) judgeTally.validatorOffReachingOutside += 1;
      if (raw.resolution?.judge === "accepted") judgeTally.validatorOffJudgeAccepted += 1;
      refusedOfAccepted.push(...refusedByTheJudge([verdict]));
      judgeTally.systemColumnRefusals += systemColumnRefusals([verdict]);
    };
    let calls: SweepCall[] = [];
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
          if (misreads([verdict]).length > 0) { tally.misread += 1; found.push(`${item.position}: ${describeMisread(verdict)}`); }
          await heldToTheJudge(item.sql, verdict, client);
          // The rule switched off: only what the whole validator refused needs asking again.
          const without = verdict.accepted ? verdict : await judge(item.sql, withoutKeywordRule, client);
          if (without.accepted) tally.acceptedWithoutRule += 1;
          if (leaks([without]).length > 0) { tally.leaksWithoutRule += 1; foundWithout.push(`${item.position}: ${describeLeak(without)}`); }
        }
      }));

      // The second word (fix round 4): each word as a function in FROM, in lower case, upper case and
      // quoted, with each argument list; where Postgres takes it, the name it gives the relation is
      // bound elsewhere in the statement. With the alias rule switched off these leak.
      const candidates = words.flatMap((word) => [word, word.toUpperCase(), `"${word}"`].flatMap((spelling) => KEYWORD_SWEEP_CALL_ARGUMENTS.map((args) => ({ word, from: `${spelling}${args}` }))));
      next = 0;
      await Promise.all(sessions.map(async (client) => {
        for (;;) {
          const candidate = candidates[next];
          next += 1;
          if (!candidate) return;
          const postgres = await relationName(candidate.from, client);
          if (postgres !== null) calls.push({ ...candidate, postgres });
        }
      }));
      calls = calls.sort((left, right) => left.from.localeCompare(right.from));
      const named = keywordSweepNamedElsewhere(calls);
      next = 0;
      await Promise.all(sessions.map(async (client) => {
        for (;;) {
          const item = named[next];
          next += 1;
          if (!item) return;
          const tally = stats.get(item.position)!;
          tally.generated += 1;
          const verdict = await judge(item.sql, validator, client);
          if (verdict.accepted) tally.accepted += 1;
          if (verdict.accepted && !verdict.resolution?.refused) tally.resolved += 1;
          if (leaks([verdict]).length > 0) { tally.leaks += 1; found.push(`${item.position}: ${describeLeak(verdict)}`); }
          if (misreads([verdict]).length > 0) { tally.misread += 1; found.push(`${item.position}: ${describeMisread(verdict)}`); }
          await heldToTheJudge(item.sql, verdict, client);
          const without = verdict.accepted ? verdict : await judge(item.sql, withoutFromAliasRule, client);
          if (without.accepted) tally.acceptedWithoutRule += 1;
          if (leaks([without]).length > 0) { tally.leaksWithoutRule += 1; foundWithoutAliases.push(`${item.position}: ${describeLeak(without)}`); }
        }
      }));
    } finally {
      for (const client of sessions.slice(1)) client.release();
    }
    if (process.env.KYOUBE_SQL_SWEEP_STATS) {
      writeFileSync(process.env.KYOUBE_SQL_SWEEP_STATS, JSON.stringify({
        words: words.length, statements: sweep.length, positions: Object.fromEntries(stats), leakSampleWithoutKeywordRule: foundWithout.slice(0, 12),
        callsPostgresTakesInFrom: calls.length, namedOtherwise: calls.filter((call) => call.postgres !== call.word), leakSampleWithoutFromAliasRule: foundWithoutAliases.slice(0, 12),
        judge: { ...judgeTally, refusedOfAccepted: refusedOfAccepted.slice(0, 50), refusedOfAcceptedCount: refusedOfAccepted.length, pastTheJudge: pastTheJudge.length, pastTheJudgeObserved: pastTheJudgeObserved.length, observation: { ...observation, notPlannedWhy: Object.fromEntries(notPlannedWhy) }, unreadable: unreadable.length, everyCheckerSoFar: { ...judged } },
      }, null, 2));
    }
    expect(found).toEqual([]);
    // The judge, over every key word in every position: with no validator nothing it accepts reaches outside the lists, and it refuses nothing the validator accepts.
    expect(pastTheJudge).toEqual([]);
    expect(pastTheJudgeObserved).toEqual([]);
    expect(unreadable).toEqual([]);
    expect(refusedOfAccepted).toEqual([]);
    expect(judgeTally.validatorOffReachingOutside).toBeGreaterThan(100);
    // Not vacuous: each position where the word is a declared name has statements Postgres resolves,
    // and with the rule switched off the sweep finds the third review's way past it.
    for (const position of KEYWORD_SWEEP_DECLARING) expect(stats.get(position)!.resolved, position).toBeGreaterThanOrEqual(MIN_ACCEPTED_PER_FORM);
    expect(foundWithout.length).toBeGreaterThan(0);
    expect(foundWithout.join("\n")).toMatch(/current_schema|system_user/);
    // The second word: Postgres takes key words as functions in FROM, calls one of them (trim) by
    // another name, the aliased statements resolve, and with the alias rule off the review's leaks.
    expect(calls.length).toBeGreaterThan(MIN_ACCEPTED_PER_FORM);
    expect([...new Set(calls.filter((call) => call.postgres !== call.word).map((call) => `${call.word} -> ${call.postgres}`))]).toContain("trim -> btrim");
    expect(stats.get("from-call-aliased")!.resolved).toBeGreaterThanOrEqual(MIN_ACCEPTED_PER_FORM);
    expect(foundWithoutAliases.join("\n")).toMatch(/select btrim\.quote_nullable as r from trim\(' x '\) where exists/);
  }, 900_000);
});
