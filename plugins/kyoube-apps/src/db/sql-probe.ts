import type { ClientBase, QueryConfig } from "pg";
import { DataError, mapPgError } from "../data/errors.js";
import { catalogQuery, collectReferences, judgeReferences, JudgeRefusal, NOT_THIS_COMPANYS, type CatalogRow, type TreeReferences } from "../data/sql-judge.js";
import { wrapStatement } from "../data/sql-wrapper.js";
import { PROBE_BASE_CHARGE, probeCharge, unknownProbeCharge } from "./sql-probe-budget.js";

/**
 * Layer three of sql_select's isolation (1.19.0), the part that asks Postgres: before a statement
 * runs, Postgres analyses it in the session that will run it, and the tree it builds is judged
 * (src/data/sql-judge.ts).
 *
 * How Postgres is asked, in the statement's own transaction, after its tables are locked and
 * before the transaction is made read-only (src/db/sql-reader.ts):
 *   1. `PREPARE` the caller's statement on its own. Postgres parses it, refuses more than one
 *      command, and infers the type of each `$n` as it does for an unnamed statement; the types are
 *      read from pg_prepared_statements and the statement is deallocated. That Postgres took it as
 *      one whole statement is also what keeps it inside the wrapper's parentheses in step 2
 *      (src/data/sql-wrapper.ts).
 *   2. Under a savepoint, `CREATE FUNCTION pg_temp.kyoube_probe(<those types>) RETURNS void
 *      LANGUAGE sql BEGIN ATOMIC <the statement in the plugin's wrapper, the text that will run>;
 *      END`. Postgres analyses the body as it analyses a statement to run it and stores the result
 *      (`pg_proc.prosqlbody`); nothing of the statement is planned or executed. The arguments have
 *      no names, so `$n` is the only way the body can refer to one, and a name in it resolves as it
 *      does at the top level.
 *   3. Ask how large the stored tree is, read it only if it is within MAX_TREE_BYTES, and roll back
 *      to the savepoint: the function, its catalog rows and the session's temporary schema, if this
 *      made it, are gone before the statement runs, whatever happens next.
 *   4. Read the tree (sql-judge.ts collectReferences), look every OID it holds up in the catalog,
 *      in the same transaction, and hold each to the rules (judgeReferences).
 * The wrapped statement then runs with the same parameter types given to Postgres outright, so the
 * analysis that runs is the analysis that was judged: same text, same types, same search_path,
 * same role, same transaction, the tables locked throughout.
 *
 * What it needs: TEMP on the database and USAGE on the language sql, which PUBLIC holds by default
 * and `kyoube harden-apps-db` leaves alone (`kyoube doctor` checks both). What it costs: five round
 * trips, and catalog rows written and rolled back (docs/operations.md has the measurements).
 *
 * What bounds that cost. The tree is not as long as the statement: Postgres writes out every
 * column of everything a JOIN joins, so a chain of joins stores a tree that grows with the square
 * of its length (650 tables, 16 kB of text: 513 MB), and it copies the left of BETWEEN and of IN
 * before it analyses it, so nesting them doubles what it builds at every level (BETWEEN 22 deep,
 * 593 bytes of text, held a backend 10.5 s and 8.9 GB). Postgres's analysis cannot be stopped while
 * it builds: statement_timeout is checked only after. So the bound that matters comes first:
 *   - the validator refuses a statement whose shape or expanded size would make a large tree, before
 *     any session is opened (src/data/sql-shape.ts: at most MAX_EXPANDED_BYTES, 1.5 MB, which is an
 *     upper bound on what Postgres builds). Of everything it admits in the generated sweeps, on 16
 *     and 17, the largest tree Postgres stores is 0.97 MB, the most WAL it writes
 *     0.30 MB, both steps of the analysis take 27 ms at most and the backend grows
 *     6.2 MB at most;
 *   - the tree is read only when it is within MAX_TREE_BYTES: Postgres is asked for its size in
 *     the statement that would fetch it, and a larger one is refused without being sent;
 *   - Postgres's own analysis (steps 1 and 2) is given ANALYSIS_TIMEOUT_MS by the reader, not the
 *     statement's five seconds, and a statement that outlasts it is refused as too large. This
 *     limits what Postgres does once it has built the tree (storing it, and so its WAL), not the
 *     building, which the first bound is for.
 * And whatever those say, each probe is reserved before it runs and charged after to its company
 * what it made Postgres write (src/db/sql-probe-budget.ts: from the stored size and the
 * dependencies, which step 3 reads with the tree's size), a company has one probe at a time, and a
 * company charged 16 MB in a minute is answered busy until it frees.
 * The judge reads a tree in one go, without yielding: MAX_TREE_BYTES is what keeps that short
 * (trees of about 1 MB were read and judged in 41 to 46 ms in a review, in 17 to 19 ms in fix
 * round 4's runs; tests/integration/sql-judge-size.spec.ts holds it under 50), and the trees of
 * calls that arrive together are read one at a time with a turn of the event loop between two
 * (`inTurn`), so that several large ones do not add up to one long halt.
 *
 * It must run after the validator (layer one), not instead of it: analysing a statement is not
 * inert. A constant's text goes through its type's input function while Postgres analyses it, and
 * the validator's cast list is what keeps that to types whose input function reads only the text
 * (`'pg_class'::regclass` would look the catalog up before this could refuse it).
 */

const PROBE_NAME = "kyoube_probe";

/**
 * The largest stored tree the probe reads, in bytes of its text. Sized for the plugin's own time:
 * reading and judging a tree of about a megabyte took 41 to 46 ms in a review and 17 to 19 ms in fix
 * round 4's runs, in one go, during which no other company's call moves; the test holds it under
 * 50 ms. It is
 * generous for a statement: the fifteen realistic ones of the test suite store 5 to 14 kB each, a
 * join of ten tables of fifteen columns 0.14 MB, of ten tables of a hundred columns 0.86 MB.
 */
export const MAX_TREE_BYTES = 1_048_576;

/**
 * How long Postgres may take over each of its own steps of the analysis (PREPARE, and creating
 * the function), in ms. Storing a tree of one megabyte takes it about 12 ms, and both steps for the
 * statements the validator admits 27 ms at most, so this is far more than an accepted
 * statement needs. It is a statement_timeout, which Postgres checks only between the steps of its
 * work: it does not stop the analysis while it expands a statement (BETWEEN nested 22 deep ran 10.5 s
 * past it), which layer one's expanded size bounds before Postgres is asked. It also bounds what such a
 * statement can make Postgres write before it is refused: 13.5 MB of WAL at most measured, an
 * analysis cancelled at the limit while it stored its tree, which ran on for 10 ms past it (Postgres
 * writes a tree's WAL at up to 12.8 MB a second; sql-probe-budget.ts charges what such a probe
 * may have written by the time it ran).
 */
export const ANALYSIS_TIMEOUT_MS = 1_000;

const TOO_LARGE_ADVICE = "Join fewer tables, join subqueries that select only the columns needed, and name columns instead of *";

/** What a probe found, for the caller that runs the statement and for tests. */
export interface ProbeResult {
  /** The statement in the plugin's wrapper: the text Postgres analysed, and the text to run. */
  text: string;
  /** The type of each `$n`, as Postgres inferred it: given back to Postgres when the statement runs. */
  parameterTypes: number[];
  references: TreeReferences;
  /** How large the stored tree was, in bytes of its text. */
  treeBytes: number;
}

/** One command per message. node-pg has the option; its type definitions do not. */
const extended = (text: string, values?: unknown[]): QueryConfig => ({ text, values, queryMode: "extended" }) as QueryConfig;

function parseOidArray(text: string): number[] {
  const inner = text.trim().replace(/^\{/, "").replace(/\}$/, "");
  if (inner === "") return [];
  return inner.split(",").map((part) => {
    if (!/^\d+$/.test(part)) throw new Error(`pg_prepared_statements gave a parameter type that is not an OID: ${part}`);
    return Number(part);
  });
}

/**
 * SQLSTATE classes that say nothing about the statement: the session's limits and locks (57, 55,
 * 40), the server's resources and connection (53, 08, 58), and internal errors (XX). The reader
 * answers those (sql-reader.ts); 42501 is a privilege the probe itself lacks.
 */
const NOT_THE_STATEMENTS = new Set(["57", "55", "40", "53", "08", "58", "XX"]);

/**
 * An error Postgres raised while it analysed the statement. Nothing of the statement has run and
 * no row has been read at that point, so the message speaks of the statement's own text and of
 * names in it. Those mapPgError knows go through it as they always did (the caller maps them);
 * any other that is the statement's own is the tool's `invalid`, with Postgres's message.
 *
 * But for a relation or a schema: Postgres says "does not exist" of one that is not there and
 * "permission denied for schema" of another company's, and the judge refuses one that exists and
 * can be named. All three get the judge's one answer, so that none says which names exist. (With
 * the validator on, none of them comes this far.)
 */
function analysisError(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code) || NOT_THE_STATEMENTS.has(code.slice(0, 2))) return error;
  const text = String((error as { message?: unknown }).message ?? "");
  // 42501 for the probe's own function (TEMP on the database, USAGE on the language) is the reader's to answer.
  if (code === "42501" && !/^permission denied for schema /.test(text)) return error;
  if (code === "42P01" || code === "3F000" || code === "42501") return new JudgeRefusal("relation", "a name Postgres did not resolve", NOT_THIS_COMPANYS);
  if (mapPgError(error, { authoredSql: true })) return error;
  const message = (error as { message?: unknown }).message;
  return new DataError("invalid", typeof message === "string" && message.length > 0 ? message : "Postgres would not analyse the statement", { cause: error });
}

/** Postgres's analysis of a statement: the type it inferred for each `$n`, the tree it stored, and the text that tree is of (the statement in the wrapper: what runs). */
export interface Analysis { parameterTypes: number[]; body: string; text: string }

export interface AnalysisOptions {
  /**
   * Whether the session's statement_timeout is ANALYSIS_TIMEOUT_MS itself (the reader sets it), and
   * not less because the call's own deadline is nearer. Only then is a statement Postgres stops
   * analysing one that is too large; otherwise the call ran out of time, and the reader says so.
   */
  analysisTimeoutIsWhole?: boolean;
  /**
   * Told, once, what the probe made Postgres write, as sql-probe-budget.ts estimates it: from the
   * size of the stored tree and its dependencies when Postgres says them, and from how long the
   * analysis ran when it does not (it ran into its limit, or failed after storing the tree). The
   * reader charges it to the company (sql-probe-budget.ts ProbeBudget).
   */
  charge?: (bytes: number) => void;
}

/**
 * Whether `error` is one Postgres raised about the statement itself while it analysed it (a syntax
 * error, an unknown column): raised before the tree is stored. Not its time limit, the server's
 * resources, a lost connection or anything without a SQLSTATE.
 */
function isStatementsOwn(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) && !NOT_THE_STATEMENTS.has(code.slice(0, 2));
}

/** Postgres stopped at its time limit while it analysed the statement: with the whole limit, the statement is too large to check. */
function analysisTimeout(error: unknown, opts: AnalysisOptions): unknown {
  if ((error as { code?: unknown } | null)?.code !== "57014" || opts.analysisTimeoutIsWhole !== true) return error;
  return new JudgeRefusal("size", "analysis time", `the statement is too large for sql_select to check: Postgres had not finished analysing it after ${ANALYSIS_TIMEOUT_MS / 1000} s. ${TOO_LARGE_ADVICE}`);
}

/**
 * Steps 1 to 3 above, in `client`'s open transaction: has Postgres take `statement` (the caller's,
 * as the validator returned it) as one statement on its own, then analyse it inside the plugin's
 * wrapper, and returns what it stored. Nothing of it is left in the session or the catalog when
 * this returns; when it throws, the caller must roll the transaction back.
 */
export async function analyseStatement(client: ClientBase, statement: string, opts: AnalysisOptions = {}): Promise<Analysis> {
  /** What this probe is charged: the base until Postgres is asked to store anything. */
  let charge = PROBE_BASE_CHARGE;
  try {
    return await analyse(client, statement, opts, (bytes) => { charge = bytes; });
  } finally {
    opts.charge?.(charge);
  }
}

/** analyseStatement's steps; `charged` is told what the probe is charged as soon as it is known. */
async function analyse(client: ClientBase, statement: string, opts: AnalysisOptions, charged: (bytes: number) => void): Promise<Analysis> {
  const text = wrapStatement(statement);
  await client.query(extended(`PREPARE ${PROBE_NAME} AS ${statement}`)).catch((error: unknown) => { throw analysisError(analysisTimeout(error, opts)); });
  const prepared = (await client.query(
    "SELECT parameter_types::pg_catalog.oid[]::pg_catalog.text AS oids, parameter_types::pg_catalog.text[] AS names FROM pg_catalog.pg_prepared_statements " +
      `WHERE name OPERATOR(pg_catalog.=) '${PROBE_NAME}'; DEALLOCATE ${PROBE_NAME}; SAVEPOINT ${PROBE_NAME}`,
  )) as unknown as Array<{ rows: Array<{ oids: string; names: string[] }> }>;
  const row = prepared[0]?.rows[0];
  if (!row) throw new Error("sql_select's probe could not read the statement's parameter types");
  const parameterTypes = parseOidArray(row.oids);
  if (parameterTypes.length !== row.names.length) throw new Error("sql_select's probe read parameter types it cannot pair");
  // The type names are Postgres's own spelling of the types it inferred (regtype output), never the
  // caller's text. No argument has a name, so the body can refer to one only as $n.
  // From here until Postgres says what it stored, the probe is charged for the time it has run: an
  // analysis cut off at its limit, a connection lost or a deadline passed may each have stored a
  // tree first. An error of the statement's own is raised before anything is stored.
  const creating = performance.now();
  charged(unknownProbeCharge(ANALYSIS_TIMEOUT_MS));
  await client.query(extended(`CREATE FUNCTION pg_temp.${PROBE_NAME}(${row.names.join(", ")}) RETURNS void LANGUAGE sql BEGIN ATOMIC ${text}\n; END`)).catch((error: unknown) => {
    charged(isStatementsOwn(error) ? PROBE_BASE_CHARGE : unknownProbeCharge(performance.now() - creating));
    throw analysisError(analysisTimeout(error, opts));
  });
  charged(unknownProbeCharge(performance.now() - creating));
  // The tree's size first, and the tree only if it is within the bound: a larger one is never sent.
  // Its stored size is read without unpacking it (the catalog compresses it about tenfold), and one
  // whose stored size is already over the bound is not unpacked at all; `OFFSET 0` has the text made
  // once. With it, what the probe is charged: the size as stored and the dependencies recorded.
  const within = `OPERATOR(pg_catalog.<=) ${MAX_TREE_BYTES}`;
  const stored = (await client.query(
    `SELECT pg_catalog.octet_length(b.body) AS size, CASE WHEN pg_catalog.octet_length(b.body) ${within} THEN b.body END AS body, b.packed, b.dependencies ` +
      `FROM (SELECT CASE WHEN pg_catalog.pg_column_size(p.prosqlbody) ${within} THEN p.prosqlbody::pg_catalog.text END AS body, ` +
      `pg_catalog.pg_column_size(p.prosqlbody)::pg_catalog.int8 AS packed, ` +
      `(SELECT pg_catalog.count(*) FROM pg_catalog.pg_depend d WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) p.oid) AS dependencies ` +
      `FROM pg_catalog.pg_proc p ` +
      `WHERE p.proname OPERATOR(pg_catalog.=) '${PROBE_NAME}' AND p.pronamespace OPERATOR(pg_catalog.=) pg_catalog.pg_my_temp_schema() OFFSET 0) b; ` +
      `ROLLBACK TO SAVEPOINT ${PROBE_NAME}; RELEASE SAVEPOINT ${PROBE_NAME}`,
  )) as unknown as Array<{ rows: Array<{ size: number | null; body: string | null; packed: string | number | null; dependencies: string | number | null }> }>;
  const bodies = stored[0]?.rows ?? [];
  if (bodies.length !== 1) throw new Error("sql_select's probe could not read the statement's analysed tree");
  const packed = Number(bodies[0]!.packed);
  const dependencies = Number(bodies[0]!.dependencies);
  if (Number.isFinite(packed) && Number.isFinite(dependencies)) charged(probeCharge(packed, dependencies));
  if (typeof bodies[0]!.body !== "string") {
    throw new JudgeRefusal("size", "tree", `the statement is too large for sql_select to check: what Postgres makes of it is over 1 MB (${MAX_TREE_BYTES.toLocaleString("en-US")} bytes). ${TOO_LARGE_ADVICE}`);
  }
  return { parameterTypes, body: bodies[0]!.body, text };
}

/**
 * Runs `work` when every earlier call of this has finished and the event loop has turned once
 * since: answers from several sessions can arrive in one turn of the loop, and their trees read
 * back to back would hold it for the sum of them. Timers and other calls' I/O get their turn in
 * between.
 */
let turn: Promise<void> = Promise.resolve();
function inTurn<T>(work: () => T): Promise<T> {
  const result = turn.then(() => new Promise<void>((resolve) => { setImmediate(resolve); })).then(work);
  turn = result.then(() => undefined, () => undefined);
  return result;
}

/** Step 4: reads an analysis, looks up what it refers to in `client`'s transaction, and judges it. */
export async function judgeAnalysis(client: ClientBase, analysis: Analysis, opts: { major: number; lockedRelations: ReadonlySet<number> }): Promise<TreeReferences> {
  const references = await inTurn(() => collectReferences(analysis.body, opts.major));
  // The types Postgres is handed when the statement runs are held to the type rule too.
  for (const oid of analysis.parameterTypes) {
    const uses = references.types.get(oid) ?? new Set();
    uses.add("value");
    references.types.set(oid, uses);
  }
  const lookup = catalogQuery(references);
  const facts = (await client.query<CatalogRow>(extended(lookup.text, lookup.values))).rows;
  judgeReferences(references, facts, opts.lockedRelations);
  return references;
}

/**
 * Asks Postgres to analyse `statement` (the caller's, one statement) inside the plugin's wrapper in
 * `client`'s open transaction and judges the result. `major` is the server's major version,
 * `lockedRelations` the OIDs of the company tables this transaction holds a lock on.
 *
 * Throws JudgeRefusal when the statement refers to anything the rules do not allow, its tree
 * cannot be read, or it is too large to check (kind `size`: the tree is over MAX_TREE_BYTES, or
 * Postgres did not finish analysing it in ANALYSIS_TIMEOUT_MS). A Postgres error from analysing
 * the statement (its own syntax error, an unknown column) is thrown as it is, as running the
 * statement would have thrown it, but for a relation or a schema Postgres did not resolve, which
 * is the judge's one refusal; any other failure of the probe's own commands is thrown as it is
 * too, and the caller refuses the call.
 * On every path that throws, the transaction must be rolled back by the caller.
 */
export async function probeStatement(client: ClientBase, statement: string, opts: { major: number; lockedRelations: ReadonlySet<number> } & AnalysisOptions): Promise<ProbeResult> {
  const analysis = await analyseStatement(client, statement, opts);
  const references = await judgeAnalysis(client, analysis, opts);
  return { text: analysis.text, parameterTypes: analysis.parameterTypes, references, treeBytes: Buffer.byteLength(analysis.body) };
}
