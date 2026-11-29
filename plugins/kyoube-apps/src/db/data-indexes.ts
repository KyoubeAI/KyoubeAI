import { AsyncLocalStorage } from "node:async_hooks";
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
 * `CREATE INDEX` for one of the plugin's indexes on a table being made, inside the transaction that
 * makes it, as its owner (the company role): the table is empty and no one else can reach it yet, so
 * nothing waits on the build. An existing table's index is built concurrently instead (`buildOne`).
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
  /** Indexes another session built, or was building, after the list was read (an AI column's build after its add, say). */
  already: number;
  /** The run was stopped (the worker is shutting down) before it got through its list. */
  stopped: boolean;
  /**
   * A build waited past the lock timeout at each of its tries, for a writer or for an older snapshot
   * (a long transaction anywhere in the database), and the rest of the list was left for the next start.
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
  /** Test seam: the pause before a build's second try after a lock conflict, doubled before its third (default 2 s; `retried`). */
  retryPauseMs?: number;
  /**
   * What keeps the builds apart from the plugin's schema changes on the same table. The plugin gives
   * the start-up run and the builds after a change one gate between them; on its own each makes one.
   */
  gate?: DataIndexGate;
}

/** How long a schema change waits for a build of its table's index before it is refused (DataIndexGate.change). */
const CHANGE_WAIT_MS = 15_000;

/** A shorter wait than the gate's own, for the schema changes made inside one call (`withIndexWait`). */
const callWait = new AsyncLocalStorage<number>();

/**
 * Runs `work` with every schema change in it waiting at most `ms` for a build of its table's index
 * (and never longer than the gate's own bound): for a call whose host gives up sooner than the gate
 * would, so that its caller hears the gate's conflict and not the host's timeout.
 */
export function withIndexWait<T>(ms: number, work: () => Promise<T>): Promise<T> {
  return callWait.run(ms, work);
}

/** The wait `withIndexWait` set for the call this runs in, if any. */
export function indexWaitBound(): number | undefined {
  return callWait.getStore();
}

/** A schema change refused because a build of its table's index was still running at the gate's bound. */
export class DataIndexBusy extends Error {
  constructor(readonly tableId: string) {
    super(`an index of table ${tableId} is still being built`);
    this.name = "DataIndexBusy";
  }
}

/**
 * Keeps this process's index builds and its schema changes apart, table by table (keyed by the
 * table's id in kyoube_meta.tables), so that the two never meet in the database. They would
 * deadlock there: a change waits for the concurrent build's lock on the table, and the build's last
 * step waits for every transaction older than its own snapshot to end, the change's among them.
 * Postgres then cancels one of the two after a second (deadlock_timeout), and until it does every
 * reader and writer of the table waits behind the change's lock.
 *
 * A change waits while a build of any table it names is running, for up to `waitMs` (15 s, about
 * the time a build takes on a table of 20 million rows; 5 s in an agent's tool call, whose host
 * gives the whole call 10 s: `withIndexWait`, TOOL_INDEX_WAIT_MS); at the bound it is refused
 * (`DataIndexBusy`), having taken no lock and sent nothing, rather than queued behind the build's
 * lock with the table's readers behind it. A build waits, without a bound, while a change to its
 * table, or another build of it, is running: a change is a few statements under a statement timeout.
 * The test and the entry happen in one step, with no await between them, so a change and a build
 * can never both go in. Only this process's changes are covered, those made through its SchemaService;
 * a build that meets a change from elsewhere (another worker, an operator) is tried again (`retried`).
 */
export class DataIndexGate {
  private readonly builds = new Map<string, Set<Promise<unknown>>>();
  private readonly changes = new Map<string, Set<Promise<unknown>>>();

  constructor(private readonly waitMs = CHANGE_WAIT_MS) {}

  /** Runs a build of the table's index once no change to the table, and no other build of it, is running. */
  async build<T>(tableId: string, work: () => Promise<T>): Promise<T> {
    for (let ahead = this.running([this.changes, this.builds], [tableId]); ahead.length > 0; ahead = this.running([this.changes, this.builds], [tableId])) {
      await Promise.allSettled(ahead);
    }
    return this.enter(this.builds, [tableId], work);
  }

  /** Runs a schema change on these tables once no build of theirs is running, or throws `DataIndexBusy` at the bound. */
  async change<T>(tableIds: readonly string[], work: () => Promise<T>): Promise<T> {
    await this.untilFree(tableIds);
    const busy = tableIds.find((id) => this.builds.has(id));
    if (busy !== undefined) throw new DataIndexBusy(busy);
    return this.enter(this.changes, tableIds, work);
  }

  /**
   * For work in the background (purging the trash): waits as `change` does, then runs `work` on the
   * tables of these that no build is running on, counted in for those, and tells it which they are;
   * the rest are left for its next run.
   */
  async changeFree<T>(tableIds: readonly string[], work: (free: ReadonlySet<string>) => Promise<T>): Promise<T> {
    await this.untilFree(tableIds);
    const free = new Set(tableIds.filter((id) => !this.builds.has(id)));
    return this.enter(this.changes, [...free], () => work(free));
  }

  /** Waits until no build of these tables is running, or the bound has passed (the call's own, if shorter). */
  private async untilFree(tableIds: readonly string[]): Promise<void> {
    const until = Date.now() + Math.min(this.waitMs, callWait.getStore() ?? Infinity);
    for (let ahead = this.running([this.builds], tableIds); ahead.length > 0; ahead = this.running([this.builds], tableIds)) {
      const left = until - Date.now();
      if (left <= 0) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled(ahead), new Promise((resolve) => { timer = setTimeout(resolve, left); })]);
      clearTimeout(timer);
    }
  }

  private running(maps: Array<Map<string, Set<Promise<unknown>>>>, tableIds: readonly string[]): Array<Promise<unknown>> {
    return maps.flatMap((map) => tableIds.flatMap((id) => [...(map.get(id) ?? [])]));
  }

  private enter<T>(into: Map<string, Set<Promise<unknown>>>, tableIds: readonly string[], work: () => Promise<T>): Promise<T> {
    const running = (async () => work())();
    const ids = [...new Set(tableIds)];
    for (const id of ids) {
      const set = into.get(id) ?? new Set<Promise<unknown>>();
      set.add(running);
      into.set(id, set);
    }
    const leave = () => {
      for (const id of ids) {
        const set = into.get(id);
        set?.delete(running);
        if (set?.size === 0) into.delete(id);
      }
    };
    running.then(leave, leave);
    return running;
  }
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

/**
 * Held for the whole run by the one worker doing it; the migrations hold 7245901. With a second key,
 * the index's name hashed, it is also each build's own lock, taken by the start-up run and by a build
 * after an AI column's add alike, so that no two sessions build one index at once.
 */
const LOCK = 7245902;

/** One of the plugin's indexes on one company table, as a build is asked for it. */
export interface DataIndexTarget {
  companyId: string;
  schema: string;
  role: string;
  tableId: string;
  table: string;
  /** The table's oid when the build was asked for (null if it was already gone), to tell it from a table made under its name since. */
  tableOid: string | null;
  kind: DataIndexKind;
  index: string;
}

type Build = DataIndexTarget;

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
      builds.push({ companyId: row.company_id, schema: row.schema_name, role: row.role_name, tableId: row.table_id, table: row.table_name, tableOid: row.table_oid, kind, index });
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
function afterFailure(error: unknown): "gone" | "next" | "stop" | "timeout" | "deadlock" {
  if (!(error instanceof pg.DatabaseError) || typeof error.code !== "string") return "stop";
  if (GONE_STATES.has(error.code)) return "gone";
  // lock_not_available: what keeps one build waiting (a long transaction, say) keeps the next waiting too.
  if (error.code === "55P03") return "timeout";
  // deadlock_detected: a change to the table met the build, and Postgres cancelled the build.
  if (error.code === "40P01") return "deadlock";
  return STOP_CLASSES.has(error.code.slice(0, 2)) ? "stop" : "next";
}

/** A build that fails on a lock conflict is tried this many times in all (`retried`). */
const ATTEMPTS = 3;

/** Pauses that end at once, resolving false, when `stop` is called (or was). */
function pauses(): { pause(ms: number): Promise<boolean>; stop(): void } {
  let stopped = false;
  const ends = new Set<() => void>();
  return {
    pause(ms) {
      if (stopped) return Promise.resolve(false);
      return new Promise((resolve) => {
        const end = () => {
          clearTimeout(timer);
          ends.delete(end);
          resolve(false);
        };
        const timer = setTimeout(() => {
          ends.delete(end);
          resolve(true);
        }, ms);
        ends.add(end);
      });
    },
    stop() {
      stopped = true;
      for (const end of [...ends]) end();
    },
  };
}

/**
 * Runs a build, and runs it again when it fails on a lock conflict: a deadlock with a change to its
 * table made elsewhere (another worker, an operator, a change this process's gate let through), which
 * Postgres settles by cancelling the build, or a wait past the lock timeout, for a writer, another
 * session's change or a long transaction's snapshot. Before each new try it pauses, `pauseMs` and
 * then twice that, so the transaction it met can end (a change commits within its statement
 * timeout); the new try waits for the table's lock itself too, and goes through the gate again.
 * Three tries in all; the last failure is thrown, as is any other failure, and a pause cut short
 * by a stop throws the failure before it.
 */
async function retried<T>(attempt: () => Promise<T>, pause: (ms: number) => Promise<boolean>, pauseMs: number, onRetry: (error: unknown, tried: number) => void): Promise<T> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await attempt();
    } catch (error) {
      const next = afterFailure(error);
      if ((next !== "timeout" && next !== "deadlock") || tried >= ATTEMPTS) throw error;
      onRetry(error, tried);
      if (!(await pause(pauseMs * tried))) throw error;
    }
  }
}

const RETRY_PAUSE_MS = 2000;

const retryMessage = "data index build met a lock conflict; it is tried again";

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

/** No statement timeout (a first build can take as long as the table needs) and the lock timeout given. */
async function prepare(session: pg.Client, options: DataIndexOptions): Promise<void> {
  await session.query("SET statement_timeout = 0");
  await session.query("SELECT set_config('lock_timeout', $1, false)", [options.lockTimeout ?? "1min"]);
}

type Outcome = "built" | "rebuilt" | "already" | "replaced" | "invalid";

/** How long a build after a change waits for another session's build of the same index to let go of its lock, and how often it looks. */
const HOLDER_WAIT_MS = 60_000;
const HOLDER_POLL_MS = 100;

/**
 * Builds one index with `CREATE INDEX CONCURRENTLY`, on a session already in the table owner's role,
 * under the index's own lock. A valid index of its name is `already`; an INVALID one (a build cut off
 * before) is dropped and made again. The index made must be on the table the build was asked for,
 * and valid. A failed build throws what the database or the connection threw, after dropping what it
 * left (`dropIfInvalid`).
 *
 * With the lock held elsewhere, another session is building the index, or has just failed to and is
 * dropping what it left. With `holderWaitMs` 0 (the start-up run) that is `already`. Otherwise (a
 * build after a change) the build waits up to `holderWaitMs` for the lock and then looks for a valid
 * index, as above; still held at the bound, the other build is a long one under way, and it is
 * `already`. The lock is tried every 100 ms rather than waited for in one statement: a statement
 * waiting keeps its snapshot, and the other session's build ends by waiting for every older snapshot
 * to go, which would deadlock the two.
 */
async function buildOne(session: pg.Client, target: DataIndexTarget, holderWaitMs = 0): Promise<Outcome> {
  const qualified = `${quoteIdent(target.schema)}.${quoteIdent(target.index)}`;
  const key = [LOCK, qualified];
  const tryLock = async () => (await session.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked", key)).rows[0]?.locked === true;
  let locked = await tryLock();
  for (const until = Date.now() + holderWaitMs; !locked && Date.now() < until;) {
    await new Promise((resolve) => setTimeout(resolve, HOLDER_POLL_MS));
    locked = await tryLock();
  }
  if (!locked) return "already";
  try {
    const found = (await session.query<{ valid: boolean }>("SELECT i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass($1)", [qualified])).rows[0];
    if (found?.valid === true) return "already";
    if (found) await session.query(`DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`);
    try {
      await session.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(target.index)} ON ${quoteIdent(target.schema)}.${quoteIdent(target.table)} ${COLUMNS[target.kind]}`);
    } catch (error) {
      await dropIfInvalid(session, target.schema, target.index);
      throw error;
    }
    const index = (await session.query<{ table_oid: string; valid: boolean }>(
      "SELECT i.indrelid::oid::text AS table_oid, i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass($1)",
      [qualified],
    )).rows[0];
    // The table renamed and another made under its name since the build was asked for: the index
    // went on the newcomer, which has its own. Taken off again; the renamed table gets it next start.
    if (index && index.table_oid !== target.tableOid) {
      await session.query(`DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`);
      return "replaced";
    }
    if (!index?.valid) return "invalid";
    return found ? "rebuilt" : "built";
  } finally {
    await session.query("SELECT pg_advisory_unlock($1, hashtext($2))", key).catch(() => {});
  }
}

const finished = (report: Partial<DataIndexReport>): DataIndexReport => ({ built: 0, rebuilt: 0, failed: 0, gone: 0, already: 0, stopped: false, timedOut: false, skipped: false, ...report });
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
 * start. A failed build's INVALID index is dropped at once (`dropIfInvalid`). A build that deadlocks
 * with a change to its table, or waits past the lock timeout, is tried again, three times in all
 * (`retried`). The lock timeout also bounds a build's wait for older snapshots, which any long
 * transaction holds (a `pg_dump` running over a restart): a build that waits past it on its last try
 * ends the run, as a failing connection does, since every build after it would wait or fail the same
 * way. Each build goes through the gate it is given (DataIndexGate), so the plugin's own changes to
 * the table wait for it. The returned promise settles once the work is planned; the builds go on in
 * `done`.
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
    await prepare(client, options);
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
  const gate = options.gate ?? new DataIndexGate();
  const paused = pauses();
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
        const outcome = await retried(
          () => gate.build(build.tableId, () => buildOne(session, build)),
          paused.pause,
          options.retryPauseMs ?? RETRY_PAUSE_MS,
          (error, tried) => log.info(retryMessage, { ...meta, attempt: tried, error: String(error) }),
        );
        if (outcome === "replaced") {
          report.gone += 1;
          log.info("data index skipped: its table was replaced while it was built", meta);
        } else if (outcome === "invalid") {
          report.failed += 1;
          log.warn("data index not built; it is tried again at the next start", { ...meta, error: "the index is not valid" });
        } else report[outcome] += 1;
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
        // A deadlock is the one table's change; a wait past the timeout, tried three times, is not.
        if (next === "timeout") report.timedOut = true;
        if (next === "timeout" || next === "stop") break;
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
      paused.stop();
      // A build in flight finishes (or fails) on the server, which keeps the lock until it does;
      // the next start reads the list again and finds it valid, or INVALID and builds it again.
      letGo();
      await done;
    },
  };
}

export interface DataIndexBuilds {
  /** What a schema change on a table goes through, to wait for a build of that table's index (and the start-up run's, when given the same gate). */
  readonly gate: DataIndexGate;
  /** Builds one index in the background, on a connection of its own (`buildOne`), once the builds asked for before it are done; never throws. */
  build(target: DataIndexTarget): void;
  /** Settles once every build asked for so far is over. */
  idle(): Promise<void>;
  /** Drops the builds not yet started, closes the connection of the one in flight (it finishes or fails on the server) and waits for it. */
  stop(): Promise<void>;
}

/**
 * The builds asked for after a change commits: the `(updated_at, id)` index of a table that has just
 * gained its first AI column (SchemaService.addField). Built concurrently, as the start-up run builds
 * (the table's owner, no statement timeout, the lock timeout, the index's own lock), so neither the
 * add nor anyone writing to the table waits for it; until it exists the fill job reads the table
 * without it, only slower. A build that deadlocks with a change to its table from elsewhere, or waits
 * past the lock timeout, is tried again (`retried`); one that still fails is logged and left to the
 * next start's run. Each build goes through `gate`, so the plugin's own schema changes on its table
 * wait for it instead of deadlocking with it (DataIndexGate).
 *
 * The builds run one at a time, in the order asked for, and an index asked for again while it waits
 * its turn is queued once. Each build has a connection of its own outside the pool, and the server
 * gives it up to two parallel workers more (max_parallel_maintenance_workers): one at a time, a burst
 * of first AI columns on many tables costs the worker one such connection, beside the start-up run's,
 * instead of one per table at once against the server's connection limit, and finishes little later,
 * since builds side by side share the same disk and processors. Nothing waits for them but the fill
 * job's speed and a change to the very table being built.
 */
export function dataIndexBuilds(pool: Pool, log: DataIndexLog, options: DataIndexOptions = {}): DataIndexBuilds {
  const gate = options.gate ?? new DataIndexGate();
  const paused = pauses();
  const queue: DataIndexTarget[] = [];
  let draining: Promise<void> | null = null;
  const sessions = new Set<pg.Client>();
  let stopped = false;
  const close = (session: pg.Client) => {
    if (sessions.delete(session)) void session.end().catch(() => {});
  };
  const one = async (target: DataIndexTarget): Promise<void> => {
    const meta = { companyId: target.companyId, table: target.table, index: target.index };
    let session: pg.Client | null = null;
    try {
      session = await (options.connect ?? (() => ownConnection(pool)))();
      sessions.add(session);
      session.on("error", () => {});
      if (stopped) return;
      const started = Date.now();
      await prepare(session, options);
      await session.query(`SET ROLE ${quoteIdent(target.role)}`);
      const built = session;
      const outcome = await retried(
        () => gate.build(target.tableId, () => buildOne(built, target, HOLDER_WAIT_MS)),
        paused.pause,
        options.retryPauseMs ?? RETRY_PAUSE_MS,
        (error, tried) => log.info(retryMessage, { ...meta, attempt: tried, error: String(error) }),
      );
      if (outcome === "invalid") log.warn("data index not built; it is tried again at the next start", { ...meta, error: "the index is not valid" });
      else if (outcome === "replaced") log.info("data index skipped: its table was replaced while it was built", meta);
      else if (outcome !== "already") log.info("data index built", { ...meta, ms: Date.now() - started });
    } catch (error) {
      if (stopped) return;
      if (afterFailure(error) === "gone") log.info("data index skipped: its table is gone", meta);
      else log.warn("data index not built; it is tried again at the next start", { ...meta, error: String(error) });
    } finally {
      if (session) close(session);
    }
  };
  // `one` never throws, so the queue goes on past any build.
  const drain = async (): Promise<void> => {
    while (queue.length > 0 && !stopped) await one(queue.shift()!);
    draining = null;
  };
  return {
    gate,
    build(target) {
      if (stopped) return;
      if (queue.some((queued) => queued.schema === target.schema && queued.index === target.index)) return;
      queue.push(target);
      draining ??= drain();
    },
    async idle() {
      while (draining) await draining;
    },
    async stop() {
      stopped = true;
      queue.length = 0;
      paused.stop();
      for (const session of [...sessions]) close(session);
      await draining;
    },
  };
}
