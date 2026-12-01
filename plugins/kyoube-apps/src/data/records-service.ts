import type { FieldDef, Pool, PoolClient } from "pg";
import { withCompany, type CompanyScope, type ScopedClient, type WithCompanyOptions } from "../db/company-scope.js";
import { SqlReader, type CallerKind } from "../db/sql-reader.js";
import type { AuditPlan } from "./audit.js";
import { DataError, mapPgError, type MapPgErrorOptions } from "./errors.js";
import { coerceValue, columnType, type FieldSpec } from "./field-kinds.js";
import { compileQuery, compileWhere, type QuerySpec } from "./filter.js";
import { assertRowId, quoteIdent, SYSTEM_COLUMNS, UUID_RE } from "./identifiers.js";
import type { FieldInfo, SchemaService, TableInfo } from "./schema-service.js";
import { sharedSqlParsePool, type SqlParsePool } from "./sql-parse-pool.js";
import { parameterBytesOf, validateOffLoop, type ValidatedSelect } from "./sql-select.js";
import { SQL_SELECT_ROW_LIMIT, WRAPPER_COLUMNS } from "./sql-wrapper.js";

export type Row = Record<string, unknown>;

export interface RowTarget {
  ids?: string[];
  where?: unknown;
}

const MAX_INSERT = 500;
const MAX_AFFECTED = 1000;
const SQL_LIMIT = SQL_SELECT_ROW_LIMIT;
/**
 * The least `work_mem` a `sql_select` runs with. Each of the wrapper's windows (sql-wrapper.ts
 * cappedSelect) holds the rows its frame still needs, two at a time, in memory while they fit in
 * `work_mem`; once they do not, it moves them to a temporary file and from then on reads the rest of
 * its input into that file in one go (Postgres' spool_tuples does so once a window's store is on
 * disk), so the scan no longer stops at the cut: on the default 4 MB, 1,001 rows of 2.1 MB wrote
 * 4 GB of temporary files in 12 s. No row over SQL_MAX_BYTES reaches a window with its data, so
 * 16 MB, twice two rows at the cap, keeps them in memory (measured: 4 MB holds rows up to 2 MiB,
 * 8 MB up to 3.9 MiB). It raises the caller's own sorts and hashes to the same for the call's 5 s; a
 * server set higher keeps its own value. `temp_file_limit`, which would bound the files instead,
 * only a superuser may set.
 */
const SQL_WORK_MEM = 16 * 1024 * 1024;
const MAX_TARGET_IDS = 500;
const MAX_BIND_PARAMS = 5000;

/**
 * Ruling P4-R14: the row caps alone do not bound the *statement* — 500 rows on a 100-column
 * table is 51,000 bound values, close to Postgres' own 65,535 limit and a lot of memory to
 * parse. So the assembled parameter list is capped as well, and the caller is told to split the
 * call rather than being handed a driver-level failure.
 */
/** Whether two lists of a table's columns are the same, in the same order; a table missing on either side is not. */
function sameColumns(before: readonly string[] | undefined, now: readonly string[] | undefined): boolean {
  if (!before || !now || before.length !== now.length) return false;
  return before.every((column, at) => column === now[at]);
}

function assertBindLimit(params: readonly unknown[]): void {
  if (params.length > MAX_BIND_PARAMS) {
    throw new DataError("limit", `this call needs ${params.length} bound values; at most ${MAX_BIND_PARAMS} bound values are allowed per call — send fewer rows (or narrower ones) at a time`);
  }
}

/**
 * A cell as it is bound to its statement. node-pg turns a JS array into a Postgres array literal and
 * sends a string as it is, so a json cell holding `[1,2,3]` or `"hello"` would reach jsonb as
 * something it cannot parse, and `"123"` would come back as the number 123. A json cell is bound
 * as its JSON text instead. `coerceValue` itself is left alone: its output is also decision state.
 */
function bindValue(field: FieldSpec, value: unknown): unknown {
  return field.kind === "json" && value !== null && value !== undefined ? JSON.stringify(value) : value;
}

/**
 * A soft-removed field's column is renamed `_trash_<name>_<stamp>` and kept for 30 days
 * (schema-service.ts); identifiers.ts reserves the prefix, so no live field or system column has it.
 */
const TRASH_PREFIX = "_trash_";

/** The columns a row is read with: the system columns and the table's live fields, never `*`, which would include trashed ones. */
function rowColumns(info: TableInfo): string[] {
  return [...SYSTEM_COLUMNS, ...info.fields.map((field) => field.name)];
}

function selectList(info: TableInfo, alias?: string): string {
  return rowColumns(info).map((column) => `${alias ? `${alias}.` : ""}${quoteIdent(column)}`).join(", ");
}

/** `sql_select` names its own columns, so a `select *` there can still reach a trashed column: it is dropped here. */
function normalizeRow(row: Row): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith(TRASH_PREFIX)) continue;
    out[key] = value instanceof Date ? value.toISOString() : value;
  }
  return out;
}

/** The most columns a statement may select: Postgres' 1,664 less the wrapper's own (sql-wrapper.ts cappedSelect). */
export const SQL_MAX_COLUMNS = 1664 - WRAPPER_COLUMNS;

/** A row read with `rowMode: "array"`, made into the object node-pg itself builds: one key per name, in first-seen order, the last value of a repeated name winning. */
function rowObject(fields: readonly FieldDef[], template: Row, values: readonly unknown[]): Row {
  const row: Row = { ...template };
  fields.forEach((field, index) => { row[field.name] = values[index]; });
  return row;
}

/** A row as the AI-column fill job reads it: its id, its exact `updated_at` text, and the source fields. */
export interface AiSourceRow { id: string; updatedAt: string; values: Record<string, unknown> }

/** Never a user field name: identifiers start with a letter (identifiers.ts). */
const SCAN_AT = "_kyoube_scan_at";
/** The same, for the values an update replaced (`update`'s `previousOf`): the CTE, and its columns' prefix. */
const BEFORE_CTE = "_kyoube_before";
const BEFORE = "_kyoube_before_";

/**
 * For tests only; nothing in the plugin passes these, and no setting or environment variable
 * reaches them. `withoutValidator` runs sql_select with layer one switched off (the statement goes
 * to the reader as it was sent, with every one of the company's tables locked), to show what
 * layers two and three do on their own.
 */
export interface RecordsServiceTestSeams {
  withoutValidator?: boolean;
  /** The parser's thread to use in place of the process's own (sql-parse-pool.ts): a test's, with its own limits. */
  sqlParsePool?: SqlParsePool;
}

export class RecordsService {
  private readonly reader: SqlReader;

  /**
   * `reader` runs sql_select's statements (src/db/sql-reader.ts). By default it opens its sessions
   * on the pool's own server and database, as each company's reader role.
   */
  constructor(private readonly pool: Pool, private readonly schema: SchemaService, reader?: SqlReader, private readonly testSeams: RecordsServiceTestSeams = {}) {
    this.reader = reader ?? new SqlReader(pool, { connectionString: (pool as { options?: { connectionString?: string } }).options?.connectionString });
  }

  /**
   * Runs `fn` as `withCompany`, mapping any raw Postgres error it throws (by
   * SQLSTATE) to a `DataError` so callers never see a driver error escape the
   * `DataError` contract. Mirrors SchemaService's private run() helper: an
   * error this file already threw as a `DataError` (whose `code` is never a
   * 5-character SQLSTATE) maps to null and passes through unchanged.
   */
  private async run<T>(
    scope: CompanyScope,
    fn: (scoped: ScopedClient) => Promise<T>,
    opts: WithCompanyOptions<T> = {},
    errors: MapPgErrorOptions = {},
  ): Promise<T> {
    try {
      return await withCompany(this.pool, scope, fn, opts);
    } catch (error) {
      throw mapPgError(error, errors) ?? error;
    }
  }

  async insert(scope: CompanyScope, table: string, rows: unknown[], createdBy: { kind: string; id: string | null }, audit?: AuditPlan<Row[]>): Promise<Row[]> {
    if (!Array.isArray(rows) || rows.length === 0) throw new DataError("invalid", "insert needs at least one row");
    if (rows.length > MAX_INSERT) throw new DataError("limit", `insert at most ${MAX_INSERT} rows per call`);
    const info = await this.schema.getTable(scope, table);
    const columns = info.fields.map((field) => field.name);
    const values: unknown[] = [];
    const tuples = rows.map((raw) => {
      const cells = this.coerceRow(info, raw, { requireAll: true });
      const placeholders = info.fields.map((field) => { values.push(bindValue(field, cells[field.name] ?? null)); return `$${values.length}`; });
      values.push(createdBy.kind, createdBy.id);
      placeholders.push(`$${values.length - 1}`, `$${values.length}`);
      return `(${placeholders.join(", ")})`;
    });
    assertBindLimit(values);
    const columnList = [...columns, "created_by_kind", "created_by_id"].map(quoteIdent).join(", ");
    const sql = `INSERT INTO ${quoteIdent(info.name)} (${columnList}) VALUES ${tuples.join(", ")} RETURNING ${selectList(info)}`;
    return this.run(scope, async ({ client }) => (await client.query(sql, values)).rows.map(normalizeRow), { audit });
  }

  async get(scope: CompanyScope, table: string, id: string): Promise<Row | null> {
    const info = await this.schema.getTable(scope, table);
    assertRowId(id);
    return this.run(scope, async ({ client }) => {
      const result = await client.query(`SELECT ${selectList(info)} FROM ${quoteIdent(info.name)} WHERE "id" = $1`, [id]);
      return result.rows[0] ? normalizeRow(result.rows[0]) : null;
    }, { readOnly: true });
  }

  /**
   * Several rows by id, each as `get` reads it, in one statement. Keyed by the row's id as Postgres
   * writes a uuid (lower case); an id with no row has no entry. Every id must be a uuid.
   */
  async getMany(scope: CompanyScope, table: string, ids: string[]): Promise<Map<string, Row>> {
    const info = await this.schema.getTable(scope, table);
    for (const id of ids) assertRowId(id);
    if (ids.length === 0) return new Map();
    return this.run(scope, async ({ client }) => {
      const result = await client.query(`SELECT ${selectList(info)} FROM ${quoteIdent(info.name)} WHERE "id" = ANY($1::uuid[])`, [ids]);
      return new Map(result.rows.map((row: Row) => [String(row.id), normalizeRow(row)]));
    }, { readOnly: true });
  }

  async query(scope: CompanyScope, table: string, spec: QuerySpec): Promise<{ rows: Row[]; limit: number; offset: number }> {
    const info = await this.schema.getTable(scope, table);
    // Without a field list compileQuery would select `*`; the row's own columns are named instead.
    const compiled = compileQuery(info.name, this.schema.fieldTypeMap(info), spec.fields && spec.fields.length > 0 ? spec : { ...spec, fields: rowColumns(info) });
    assertBindLimit(compiled.params);
    const rows = await this.run(scope, async ({ client }) => (await client.query(compiled.sql, compiled.params)).rows, { readOnly: true });
    return { rows: rows.map(normalizeRow), limit: compiled.limit, offset: compiled.offset };
  }

  async count(scope: CompanyScope, table: string, where?: unknown): Promise<number> {
    const info = await this.schema.getTable(scope, table);
    const params: unknown[] = [];
    const clause = compileWhere(where, this.schema.fieldTypeMap(info), params);
    assertBindLimit(params);
    const sql = `SELECT count(*)::int AS n FROM ${quoteIdent(info.name)}${clause ? ` WHERE ${clause}` : ""}`;
    return this.run(scope, async ({ client }) => (await client.query<{ n: number }>(sql, params)).rows[0]!.n, { readOnly: true });
  }

  /**
   * `opts.previousOf` picks patched fields whose values from just before the write come back in
   * `previous`, by row id. They are read in the same statement, from the rows it locks, so they
   * are exactly what the write replaced. The lock is FOR NO KEY UPDATE, the one the UPDATE itself
   * takes: it waits for other writes to the row, but not for a foreign key check (FOR KEY SHARE)
   * from a row elsewhere that refers to it. A patch that sets none of them runs the plain
   * statement and `previous` is null.
   */
  async update(
    scope: CompanyScope,
    table: string,
    target: RowTarget,
    patch: Row,
    audit?: AuditPlan<{ affected: number; rows: Row[] }>,
    opts: { previousOf?: (field: FieldInfo) => boolean } = {},
  ): Promise<{ affected: number; rows: Row[]; previous: Map<string, Row> | null }> {
    const info = await this.schema.getTable(scope, table);
    const { keys, params, sets, where } = this.updateParts(info, target, patch);
    const name = quoteIdent(info.name);
    const targets = `SELECT "id" FROM ${name} WHERE ${where} LIMIT ${MAX_AFFECTED + 1}`;
    const kept = opts.previousOf ? info.fields.filter((field) => keys.includes(field.name) && opts.previousOf!(field)).map((field) => field.name) : [];
    // The old values travel under positional aliases (`_kyoube_before_0`, …): never a user field
    // name (identifiers start with a letter) and never too long, whatever the field is called.
    const before = (index: number) => quoteIdent(`${BEFORE}${index}`);
    const sql = kept.length === 0
      ? `UPDATE ${name} SET ${sets.join(", ")} WHERE "id" IN (${targets}) RETURNING ${selectList(info)}`
      : `WITH ${quoteIdent(BEFORE_CTE)} AS MATERIALIZED (
          SELECT "id"${kept.map((field, index) => `, ${quoteIdent(field)} AS ${before(index)}`).join("")} FROM ${name} WHERE "id" IN (${targets}) FOR NO KEY UPDATE)
        UPDATE ${name} AS t SET ${sets.join(", ")} FROM ${quoteIdent(BEFORE_CTE)} AS b WHERE t."id" = b."id"
        RETURNING ${selectList(info, "t")}${kept.map((_, index) => `, b.${before(index)}`).join("")}`;
    return this.run(scope, async ({ client }) => {
      const result = await client.query(sql, params);
      if (result.rowCount !== null && result.rowCount > MAX_AFFECTED) throw new DataError("limit", `update would affect more than ${MAX_AFFECTED} rows; narrow the filter`);
      if (kept.length === 0) return { affected: result.rowCount ?? 0, rows: result.rows.map(normalizeRow), previous: null };
      const previous = new Map<string, Row>();
      const rows = result.rows.map((raw: Row) => {
        const row = { ...raw };
        const old: Row = {};
        kept.forEach((field, index) => {
          old[field] = raw[`${BEFORE}${index}`] ?? null;
          delete row[`${BEFORE}${index}`];
        });
        previous.set(String(row.id), normalizeRow(old));
        return normalizeRow(row);
      });
      return { affected: result.rowCount ?? 0, rows, previous };
    }, { audit });
  }

  async delete(scope: CompanyScope, table: string, target: RowTarget, audit?: AuditPlan<{ affected: number }>): Promise<{ affected: number }> {
    const info = await this.schema.getTable(scope, table);
    const params: unknown[] = [];
    const where = this.targetClause(info, target, params);
    assertBindLimit(params);
    const sql = `DELETE FROM ${quoteIdent(info.name)} WHERE "id" IN (SELECT "id" FROM ${quoteIdent(info.name)} WHERE ${where} LIMIT ${MAX_AFFECTED + 1})`;
    return this.run(scope, async ({ client }) => {
      const result = await client.query(sql, params);
      if (result.rowCount !== null && result.rowCount > MAX_AFFECTED) throw new DataError("limit", `delete would affect more than ${MAX_AFFECTED} rows; narrow the filter`);
      return { affected: result.rowCount ?? 0 };
    }, { audit });
  }

  /**
   * What `update` (given `patch`) or `delete` (without one) would refuse, checked without writing:
   * the table, the patch, the target, the bound values, and a target matching more than
   * MAX_AFFECTED rows. Returns how many rows the target names: its distinct ids, or the rows its
   * filter matches, counted no further than one past the limit. DataService asks this before the
   * guardrail, so a call the write would refuse anyway gets the same refusal and never a card.
   */
  async checkWrite(scope: CompanyScope, table: string, target: RowTarget, patch?: Row): Promise<number> {
    const info = await this.schema.getTable(scope, table);
    if (patch !== undefined) this.updateParts(info, target, patch);
    const params: unknown[] = [];
    const where = this.targetClause(info, target, params);
    assertBindLimit(params);
    const name = quoteIdent(info.name);
    const count = Array.isArray(target.ids) && target.ids.length > 0
      ? new Set(target.ids).size
      : await this.run(scope, async ({ client }) => (await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM (SELECT 1 FROM ${name} WHERE ${where} LIMIT ${MAX_AFFECTED + 1}) AS capped`, params)).rows[0]!.n, { readOnly: true });
    if (count > MAX_AFFECTED) throw new DataError("limit", `${patch === undefined ? "delete" : "update"} would affect more than ${MAX_AFFECTED} rows; narrow the filter`);
    return count;
  }

  /**
   * `opts.caller` says who is waiting for the answer (an agent's tool call, or the host: the REST
   * route, an action, the MCP route), and so how long the call may take (sql-reader.ts
   * CALL_BUDGET_MS). Every way into the tool says which (tests/unit/sql-caller.spec.ts); without it
   * the call is taken to be the host's.
   */
  async sqlSelect(scope: CompanyScope, sql: string, params: unknown[] = [], opts: { caller?: CallerKind } = {}): Promise<{ columns: string[]; rows: Row[]; truncated: boolean }> {
    // Ruling P2-R28: the statement may reference nothing but this company's active tables, so
    // the allowlist is loaded first, with the pool — the company role cannot read kyoube_meta.
    // Their columns come with them: `t.name` is accepted only when `name` is one (sql-columns.ts).
    // The call's time is counted from here: what comes before a session (the tables' names, reading the statement) is part of it.
    const startedAt = performance.now();
    const tableColumns = await this.schema.listTableColumns(scope);
    const allowedTables = [...tableColumns.keys()];
    // Layer one. This event loop makes one pass over the statement's text; the parse and every rule
    // over its tree run in the validator's own thread, under its limits (sql-parse-pool.ts), here
    // before a session is opened (most refusals need none). What comes back is where the statement
    // to run lies in the text and the tables it names (sql-select.ts validateOffLoop).
    const pool = this.testSeams.sqlParsePool ?? sharedSqlParsePool();
    let verdict: ValidatedSelect | undefined;
    if (!Array.isArray(params) || params.length > 50) throw new DataError("invalid", "params must be an array of at most 50 values");
    // The planner works out the statement with its parameters as constants: the validator counts what it makes of them.
    const parameterBytes = parameterBytesOf(params);
    if (!this.testSeams.withoutValidator) verdict = await validateOffLoop(sql, { allowedTables, tableColumns, parameterBytes }, pool, scope.companyId);
    const named = verdict ? verdict.tables : allowedTables;
    /**
     * The validator's verdict for the columns read under the locks: the one above when those are the
     * columns it was given for every table the statement names (the rules are a function of the
     * text, the table names and those columns), else the thread is asked again with these.
     */
    const validate = async (columns: ReadonlyMap<string, readonly string[]>): Promise<string | { text: string; expandedBytes: number }> => {
      if (!verdict) return sql;
      const final = named.every((name) => sameColumns(tableColumns.get(name), columns.get(name)))
        ? verdict
        : await validateOffLoop(sql, { allowedTables, tableColumns: columns, parameterBytes }, pool, scope.companyId);
      // With its expanded size (sql-shape.ts), which the reader reserves the probe's charge by.
      return { text: final.text, expandedBytes: final.expandedBytes };
    };
    // Layer two: not the shared pool, but a read-only session of the company's own reader role,
    // which can take no role but the company's (src/db/sql-reader.ts). It pins
    // standard_conforming_strings on, which the validator's reading of a backslash relies on.
    //
    // The validator's check that counts is made in that session (fix round 2 of 1.19.0): the tables the
    // statement names are locked there, their columns read under the lock, and the statement
    // validated against those, so a field removed or renamed since the first check cannot turn an
    // accepted `t.name` into the function call `name(t)`. The lock makes a schema change of those
    // tables wait for the call (sql-reader.ts LOCK_TIMEOUT_MS bounds the call's own wait).
    let result: Awaited<ReturnType<SqlReader["select"]>>;
    try {
      result = await this.reader.select(scope, async (session) => {
        const columns = await session.lockTables(named);
        // The caller's statement as the validator accepted it. The reader puts it into the plugin's
        // wrapper (sql-wrapper.ts: the row cap and the byte cap), has Postgres analyse that for the judge (layer
        // three, src/db/sql-probe.ts), and runs it.
        return await validate(columns);
      }, params, { timeoutMs: 5000, caller: opts.caller, startedAt, rowMode: "array", minWorkMemBytes: SQL_WORK_MEM });
    } catch (error) {
      throw mapPgError(error, { authoredSql: true, maxColumns: SQL_MAX_COLUMNS }) ?? error;
    }
    // Rows come as arrays because the last columns are the wrapper's.
    const rows = result.rows as unknown[][];
    const fields = result.fields.slice(0, -WRAPPER_COLUMNS);
    const template: Row = Object.fromEntries(fields.map((field) => [field.name, null]));
    const kept = rows.filter((values) => values[fields.length] !== null);
    // `truncated`: the rows are the statement's first ones, in its order, and there were more —
    // past the row limit, or past the byte cap (the crossing row came back as a marker, its size null).
    const truncated = kept.length < rows.length || kept.length > SQL_LIMIT;
    const columns = fields.map((field) => field.name).filter((column) => !column.startsWith(TRASH_PREFIX));
    return { columns, rows: kept.slice(0, SQL_LIMIT).map((values) => normalizeRow(rowObject(fields, template, values))), truncated };
  }

  // ---- the AI-column fill job (plugin-internal; see DataService.scanForAi) -------------------

  async scanForAi(scope: CompanyScope, table: string, columns: string[], after: { at: string; id: string } | null, limit: number): Promise<AiSourceRow[]> {
    const info = await this.schema.getTable(scope, table);
    const names = this.knownColumns(info, columns);
    // Keyset order on (updated_at, id). updated_at goes back to the caller as text: a JS Date
    // would drop its microseconds and the next page would re-read (or skip) rows at the boundary.
    const sql = `SELECT "id", "updated_at"::text AS ${quoteIdent(SCAN_AT)}${names.map((name) => `, ${quoteIdent(name)}`).join("")}
      FROM ${quoteIdent(info.name)}
      WHERE $1::timestamptz IS NULL OR ("updated_at", "id") > ($1::timestamptz, $2::uuid)
      ORDER BY "updated_at", "id" LIMIT $3`;
    const rows = await this.run(scope, async ({ client }) => (await client.query(sql, [after?.at ?? null, after?.id ?? null, limit])).rows, { readOnly: true });
    return rows.map((row) => this.sourceRow(row, names));
  }

  async rowsForAi(scope: CompanyScope, table: string, ids: string[], columns: string[]): Promise<AiSourceRow[]> {
    if (ids.length === 0) return [];
    const info = await this.schema.getTable(scope, table);
    const names = this.knownColumns(info, columns);
    const sql = `SELECT "id", "updated_at"::text AS ${quoteIdent(SCAN_AT)}${names.map((name) => `, ${quoteIdent(name)}`).join("")} FROM ${quoteIdent(info.name)} WHERE "id" = ANY($1::uuid[])`;
    const rows = await this.run(scope, async ({ client }) => (await client.query(sql, [ids])).rows, { readOnly: true });
    return rows.map((row) => this.sourceRow(row, names));
  }

  async existingIds(scope: CompanyScope, table: string, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const info = await this.schema.getTable(scope, table);
    const rows = await this.run(scope, async ({ client }) => (await client.query<{ id: string }>(`SELECT "id" FROM ${quoteIdent(info.name)} WHERE "id" = ANY($1::uuid[])`, [ids])).rows, { readOnly: true });
    return rows.map((row) => row.id);
  }

  /**
   * One statement for a whole batch of AI answers, each row its own value. Each value carries the
   * row's `updated_at` as the fill job read it (`AiSourceRow.updatedAt`), and a row written since
   * is left alone: the answer was about what the row said then, and the newer write may be a
   * person's value. `inMeta` runs on the same transaction after `asOwner()`, with the ids that
   * were written, so the cell bookkeeping commits (or rolls back) with the values it describes,
   * and so does the caller's audit row.
   */
  async setColumnValues(
    scope: CompanyScope,
    table: string,
    field: string,
    values: Array<{ id: string; value: string | boolean | null; at: string }>,
    opts: { audit?: AuditPlan<{ affected: number }>; inMeta?: (client: PoolClient, written: string[]) => Promise<void> } = {},
  ): Promise<{ affected: number }> {
    const info = await this.schema.getTable(scope, table);
    const spec = info.fields.find((candidate) => candidate.name === field);
    if (!spec) throw new DataError("not_found", `field "${field}" not found on "${info.name}"`);
    if (values.some((entry) => !UUID_RE.test(entry.id))) throw new DataError("invalid", "ids must be uuids");
    const texts = values.map((entry) => { const bound = bindValue(spec, coerceValue(spec, entry.value)); return bound === null ? null : String(bound); });
    const sql = `UPDATE ${quoteIdent(info.name)} AS t SET ${quoteIdent(spec.name)} = v.value::${columnType(spec.kind)}, "updated_at" = now()
      FROM unnest($1::uuid[], $2::text[], $3::timestamptz[]) AS v(id, value, at) WHERE t."id" = v.id AND t."updated_at" = v.at
      RETURNING t."id"`;
    return this.run(scope, async ({ client, asOwner }) => {
      const written = values.length > 0
        ? (await client.query<{ id: string }>(sql, [values.map((entry) => entry.id), texts, values.map((entry) => entry.at)])).rows.map((row) => row.id)
        : [];
      if (opts.inMeta) {
        await asOwner();
        await opts.inMeta(client, written);
      }
      return { affected: written.length };
    }, { audit: opts.audit });
  }

  private knownColumns(info: TableInfo, columns: string[]): string[] {
    const known = new Set(info.fields.map((field) => field.name));
    for (const column of columns) {
      if (!known.has(column)) throw new DataError("invalid", `unknown field "${column}" on "${info.name}"`);
    }
    return [...new Set(columns)];
  }

  private sourceRow(row: Row, names: string[]): AiSourceRow {
    const normal = normalizeRow(row);
    return { id: String(row.id), updatedAt: String(row[SCAN_AT]), values: Object.fromEntries(names.map((name) => [name, normal[name] ?? null])) };
  }

  private coerceRow(info: TableInfo, raw: unknown, opts: { requireAll: boolean }): Row {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new DataError("invalid", "each row must be an object");
    const input = raw as Row;
    const known = new Map(info.fields.map((field) => [field.name, field]));
    for (const key of Object.keys(input)) {
      if (!known.has(key)) throw new DataError("invalid", `unknown field "${key}" on "${info.name}"`);
    }
    const cells: Row = {};
    for (const field of info.fields) {
      if (!opts.requireAll && !Object.hasOwn(input, field.name)) continue;
      cells[field.name] = coerceValue(field, input[field.name]);
    }
    return cells;
  }

  /** An update's SET list and target, with every check it makes before writing. */
  private updateParts(info: TableInfo, target: RowTarget, patch: Row): { keys: string[]; params: unknown[]; sets: string[]; where: string } {
    const cells = this.coerceRow(info, patch, { requireAll: false });
    const keys = Object.keys(cells);
    if (keys.length === 0) throw new DataError("invalid", "update needs at least one field");
    const params: unknown[] = [];
    const fields = new Map(info.fields.map((field) => [field.name, field]));
    const sets = keys.map((key) => { params.push(bindValue(fields.get(key)!, cells[key])); return `${quoteIdent(key)} = $${params.length}`; });
    sets.push('"updated_at" = now()');
    const where = this.targetClause(info, target, params);
    assertBindLimit(params);
    return { keys, params, sets, where };
  }

  private targetClause(info: TableInfo, target: RowTarget, params: unknown[]): string {
    const hasIds = Array.isArray(target.ids) && target.ids.length > 0;
    const hasWhere = target.where !== undefined && target.where !== null && Object.keys(target.where as object).length > 0;
    if (hasIds === hasWhere) throw new DataError("invalid", "provide exactly one of ids or where");
    if (hasIds) {
      // Ruling P4-R14. The ids travel as one array parameter, so this bounds the work the
      // statement does (and what a caller can ask to be scanned), not the bind count.
      if (target.ids!.length > MAX_TARGET_IDS) throw new DataError("limit", `target at most ${MAX_TARGET_IDS} ids per call (got ${target.ids!.length}); split it into smaller calls`);
      if (target.ids!.some((id) => !UUID_RE.test(id))) throw new DataError("invalid", "ids must be uuids");
      params.push(target.ids);
      return `"id" = ANY($${params.length}::uuid[])`;
    }
    return compileWhere(target.where, this.schema.fieldTypeMap(info), params);
  }
}
