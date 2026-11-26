import pg from "pg";
import type { Pool, PoolClient } from "pg";
import { quoteIdent } from "../data/identifiers.js";

/**
 * The indexes the plugin keeps on every company table, for the orders it reads them in itself:
 * `created_at` for row lists (data_query's default order, the Data page's newest-first pages), and
 * `(updated_at, id)` on a table with an AI column, for the fill job's keyset scan.
 */
export type DataIndexKind = "created_at" | "updated_at_id";

const COLUMNS: Record<DataIndexKind, string> = { created_at: '("created_at")', updated_at_id: '("updated_at", "id")' };

/**
 * Named after the table's id in kyoube_meta.tables, never its name: a rename keeps the id (and the
 * index), a table made again under a trashed table's name has an id of its own, and the name is
 * as long whatever the table is called (51 and 54 bytes, under Postgres' 63). The leading
 * underscore keeps it apart from every name a person or agent can give anything in the schema:
 * table and field names start with a letter, and so do the names `createIndex` gives and the ones
 * Postgres picks for a table's key.
 */
export function dataIndexName(tableId: string, kind: DataIndexKind): string {
  const hex = tableId.toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error(`table id "${tableId}" is not a uuid`);
  return `_kyoube_${hex}_${kind}`;
}

/**
 * `CREATE INDEX` for one of the plugin's indexes, inside a transaction, as the table's owner (the
 * company role). `IF NOT EXISTS`: a table that already has it (an AI column added after another)
 * keeps the one it has.
 */
export function dataIndexStatement(tableId: string, table: string, kind: DataIndexKind): string {
  return `CREATE INDEX IF NOT EXISTS ${quoteIdent(dataIndexName(tableId, kind))} ON ${quoteIdent(table)} ${COLUMNS[kind]}`;
}

export interface DataIndexLog {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface DataIndexReport {
  /** Indexes made. */
  built: number;
  /** Indexes found INVALID (a build cut off before) and made again. */
  rebuilt: number;
  /** Builds that failed; each is tried again at the next start. */
  failed: number;
  /** Builds skipped because their table, its schema or its company role was gone by then. */
  gone: number;
  /** The run was stopped (the worker is shutting down) before it got through its list. */
  stopped: boolean;
  /**
   * A build waited past the lock timeout, for a writer or for an older snapshot (a long
   * transaction anywhere in the database), and the rest of the list was left for the next start.
   */
  timedOut: boolean;
  /** Nothing was checked: another worker holds the work, or the database could not be read. */
  skipped: boolean;
}

export interface DataIndexRun {
  /** Indexes found missing or INVALID, which the run builds in the background. */
  planned: number;
  /** Settles when the run is over; never rejects. */
  done: Promise<DataIndexReport>;
  /** Ends the run between builds, lets go of its connection, and waits for `done`. */
  stop(): Promise<void>;
}

export interface DataIndexOptions {
  /** Test seam: opens the connection the builds run on (default `ownConnection`). */
  connect?: () => Promise<pg.Client>;
  /** Test seam: how long a build waits for a lock or an older snapshot (default one minute). */
  lockTimeout?: string;
}

/**
 * A connection of the builds' own, with the pool's settings (its URL and application name) but
 * outside it: a build can wait or run for as long as it needs without holding one of the
 * connections the plugin's calls are served from.
 */
async function ownConnection(pool: Pool): Promise<pg.Client> {
  const client = new pg.Client(pool.options);
  // A connection that drops fails the query in flight; without a listener its error event would throw.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => {});
    throw error;
  }
  return client;
}

/** Held for the whole run by the one worker doing it; the migrations hold 7245901. */
const LOCK = 7245902;

interface Build {
  companyId: string;
  schema: string;
  role: string;
  tableId: string;
  table: string;
  /** The table's oid when the run was planned, or null if it was already gone. */
  tableOid: string | null;
  kind: DataIndexKind;
  index: string;
  invalid: boolean;
}

interface Queryable { query: PoolClient["query"] }

/**
 * What is missing: every active table's `created_at` index, and the `(updated_at, id)` one of every
 * active table with an AI column (`options ? 'decision'`, as the fill job finds them), less the
 * valid indexes of those names already in the table's schema.
 */
async function plan(db: Queryable): Promise<Build[]> {
  const tables = await db.query<{ company_id: string; schema_name: string; role_name: string; table_id: string; table_name: string; table_oid: string | null; has_ai: boolean }>(
    `SELECT c.company_id, c.schema_name, c.role_name, t.id::text AS table_id, t.name AS table_name,
            to_regclass(format('%I.%I', c.schema_name, t.name))::oid::text AS table_oid,
            EXISTS (SELECT 1 FROM kyoube_meta.fields f WHERE f.table_id = t.id AND f.options ? 'decision') AS has_ai
       FROM kyoube_meta.tables t JOIN kyoube_meta.companies c ON c.company_id = t.company_id
      WHERE t.status = 'active'
      ORDER BY c.company_id, t.name`,
  );
  if (tables.rows.length === 0) return [];
  const indexes = await db.query<{ schema_name: string; index_name: string; valid: boolean }>(
    `SELECT n.nspname AS schema_name, c.relname AS index_name, i.indisvalid AS valid
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relkind = 'i' AND c.relname LIKE '\\_kyoube\\_%'`,
  );
  const existing = new Map(indexes.rows.map((row) => [`${row.schema_name}.${row.index_name}`, row.valid]));
  const builds: Build[] = [];
  for (const row of tables.rows) {
    for (const kind of (row.has_ai ? ["created_at", "updated_at_id"] : ["created_at"]) as DataIndexKind[]) {
      const index = dataIndexName(row.table_id, kind);
      const valid = existing.get(`${row.schema_name}.${index}`);
      if (valid === true) continue;
      builds.push({ companyId: row.company_id, schema: row.schema_name, role: row.role_name, tableId: row.table_id, table: row.table_name, tableOid: row.table_oid, kind, index, invalid: valid === false });
    }
  }
  return builds;
}

/** The table (42P01), its schema (3F000) or its company role (42704, at SET ROLE) is not there. */
const GONE_STATES = new Set(["42P01", "3F000", "42704"]);
/**
 * SQLSTATE classes after which no later build can do better: a connection exception (08), the
 * server short of disk, memory or connections (53), an operator's cancel or shutdown (57), a system
 * error (58) and an internal one (XX).
 */
const STOP_CLASSES = new Set(["08", "53", "57", "58", "XX"]);

/**
 * What a failed build means for the run. Only an error the database sent (`pg.DatabaseError`) has a
 * SQLSTATE; anything else (`ECONNRESET`, a connection ended) is the connection failing, after which
 * every build would fail too, so the run stops at once, whatever `code` the error carries.
 */
function afterFailure(error: unknown): "gone" | "next" | "stop" | "timeout" {
  if (!(error instanceof pg.DatabaseError) || typeof error.code !== "string") return "stop";
  if (GONE_STATES.has(error.code)) return "gone";
  // lock_not_available: what keeps one build waiting (a long transaction, say) keeps the next waiting too.
  if (error.code === "55P03") return "timeout";
  return STOP_CLASSES.has(error.code.slice(0, 2)) ? "stop" : "next";
}

/**
 * A concurrent build that fails part-way leaves its index behind, INVALID, and every write to the
 * table keeps it up until it is dropped; it is dropped now rather than at the next start, if the
 * connection can still do it (a drop that fails leaves it for that start, which drops and rebuilds it).
 */
async function dropIfInvalid(session: pg.Client, schema: string, index: string): Promise<void> {
  try {
    const left = await session.query<{ valid: boolean }>("SELECT i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass($1)", [`${quoteIdent(schema)}.${quoteIdent(index)}`]);
    if (left.rows[0] && !left.rows[0].valid) await session.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(schema)}.${quoteIdent(index)}`);
  } catch {
    // Best effort, as above.
  }
}

const finished = (report: Partial<DataIndexReport>): DataIndexReport => ({ built: 0, rebuilt: 0, failed: 0, gone: 0, stopped: false, timedOut: false, skipped: false, ...report });
const idle = (report: Partial<DataIndexReport>): DataIndexRun => ({ planned: 0, done: Promise.resolve(finished(report)), stop: async () => {} });

/**
 * Builds the plugin's indexes that a company table lacks: tables made before the plugin made them
 * itself, and any build cut off half-way (an INVALID index, dropped and made again). Run at every
 * start, after the migrations; a start with nothing missing costs two reads on the pool and takes no
 * connection of its own.
 *
 * Each index is its own `CREATE INDEX CONCURRENTLY`, one table per statement, so writers are never
 * blocked; that is also why this is not a migration, since the migration runner wraps every file in
 * a transaction, where a concurrent build cannot run. It runs on a connection of its own, outside
 * the pool (`ownConnection`), so a long first build never holds one of the connections the plugin's
 * calls are served from. It builds as the company's role (the table's owner), with no statement
 * timeout and a one-minute lock timeout, while holding an advisory lock so two workers never build
 * at once (the second one skips; the list is read again under the lock, so a build the first one
 * finished is never redone).
 *
 * An index only makes reads faster, so nothing here may stop the plugin from starting: a database
 * it cannot read, a build that fails and a table dropped meanwhile are logged and left for the next
 * start. A failed build's INVALID index is dropped at once (`dropIfInvalid`). The lock timeout also
 * bounds a build's wait for older snapshots, which any long transaction holds (a `pg_dump` running
 * over a restart): a build that waits past it ends the run, as a failing connection does, since every
 * build after it would wait or fail the same way. The returned promise settles once the work is
 * planned; the builds go on in `done`.
 */
export async function startDataIndexes(pool: Pool, log: DataIndexLog, options: DataIndexOptions = {}): Promise<DataIndexRun> {
  let client: pg.Client | null = null;
  let released = false;
  const letGo = () => {
    if (client && !released) {
      released = true;
      // Closing it is what ends the advisory lock; a build in flight is cut off on this side.
      void client.end().catch(() => {});
    }
  };
  let builds: Build[];
  try {
    if ((await plan(pool)).length === 0) return idle({});
    client = await (options.connect ?? (() => ownConnection(pool)))();
    client.on("error", () => {});
    await client.query("SET statement_timeout = 0");
    await client.query("SELECT set_config('lock_timeout', $1, false)", [options.lockTimeout ?? "1min"]);
    const locked = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1) AS locked", [LOCK]);
    if (!locked.rows[0]?.locked) {
      letGo();
      log.info("data indexes are being checked by another worker");
      return idle({ skipped: true });
    }
    builds = await plan(client);
  } catch (error) {
    letGo();
    log.warn("data indexes not checked; they are checked again at the next start", { error: String(error) });
    return idle({ skipped: true });
  }
  if (builds.length === 0) {
    letGo();
    return idle({});
  }
  const session = client;
  let stopping = false;
  const started = Date.now();
  log.info("building data indexes", { indexes: builds.length });

  const run = async (): Promise<DataIndexReport> => {
    const report = finished({});
    let role: string | null = null;
    let roleError: unknown = null;
    for (const build of builds) {
      if (stopping) {
        report.stopped = true;
        break;
      }
      const meta = { companyId: build.companyId, table: build.table, index: build.index };
      try {
        if (build.role !== role) {
          role = build.role;
          roleError = null;
          try {
            await session.query(`SET ROLE ${quoteIdent(build.role)}`);
          } catch (error) {
            roleError = error;
          }
        }
        if (roleError) throw roleError;
        const qualified = `${quoteIdent(build.schema)}.${quoteIdent(build.index)}`;
        if (build.invalid) await session.query(`DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`);
        await session.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(build.index)} ON ${quoteIdent(build.schema)}.${quoteIdent(build.table)} ${COLUMNS[build.kind]}`);
        // The table renamed and another made under its name since the list was read: the index went
        // on the newcomer, which has its own. Taken off again; the renamed table gets it next start.
        const made = await session.query<{ table_oid: string; valid: boolean }>(
          "SELECT i.indrelid::oid::text AS table_oid, i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass($1)",
          [`${build.schema}.${build.index}`],
        );
        const index = made.rows[0];
        if (index && index.table_oid !== build.tableOid) {
          await session.query(`DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`);
          report.gone += 1;
          log.info("data index skipped: its table was replaced while it was built", meta);
        } else if (!index?.valid) {
          report.failed += 1;
          log.warn("data index not built; it is tried again at the next start", { ...meta, error: "the index is not valid" });
        } else if (build.invalid) report.rebuilt += 1;
        else report.built += 1;
      } catch (error) {
        if (stopping) {
          report.stopped = true;
          break;
        }
        const next = afterFailure(error);
        if (next === "gone") {
          report.gone += 1;
          log.info("data index skipped: its table is gone", meta);
          continue;
        }
        report.failed += 1;
        log.warn("data index not built; it is tried again at the next start", { ...meta, error: String(error) });
        await dropIfInvalid(session, build.schema, build.index);
        if (next === "timeout") report.timedOut = true;
        if (next !== "next") break;
      }
    }
    letGo();
    log.info("data indexes checked", { ...report, ms: Date.now() - started });
    return report;
  };

  const done = run().catch((error: unknown) => {
    letGo();
    log.warn("data indexes not checked; they are checked again at the next start", { error: String(error) });
    return finished({ failed: 1 });
  });
  return {
    planned: builds.length,
    done,
    async stop() {
      stopping = true;
      // A build in flight finishes (or fails) on the server, which keeps the lock until it does;
      // the next start reads the list again and finds it valid, or INVALID and builds it again.
      letGo();
      await done;
    },
  };
}
