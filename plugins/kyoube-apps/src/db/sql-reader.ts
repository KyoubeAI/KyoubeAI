import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import pg, { type Pool, type QueryConfig, type QueryResult } from "pg";
import { DataError } from "../data/errors.js";
import { quoteIdent } from "../data/identifiers.js";
import { JudgeRefusal, SUPPORTED_POSTGRES_MAJORS, unsupportedVersionMessage } from "../data/sql-judge.js";
import { roleNameFor, schemaNameFor, type CompanyScope } from "./company-scope.js";
import { ANALYSIS_TIMEOUT_MS, probeStatement } from "./sql-probe.js";
import { PROBE_BASE_CHARGE, ProbeBudget, probeReservation, unknownProbeCharge, type ProbeBudgetOptions } from "./sql-probe-budget.js";

/**
 * Who is waiting for a call's answer, which decides how long the call may take. `tool`: an agent's
 * tool call, which reaches the plugin through the core's tool gateway; the gateway answers the
 * agent itself (504 `tool_timeout`) after 10 seconds, while the worker carries on. `host`: the REST
 * route, a UI action and the MCP route, which the core's host-to-worker RPC gives 30 seconds.
 * (Core 2026.1117.0: `DEFAULT_TOOL_TIMEOUT_MS` in server/dist/services/tool-gateway.js, and
 * `DEFAULT_RPC_TIMEOUT_MS` in server/dist/services/plugin-worker-manager.js.)
 */
export type CallerKind = "tool" | "host";

/**
 * Layer two of sql_select's isolation (1.19.0): the session a caller's statement runs in.
 *
 * Every release before 1.19.0 ran the statement on the plugin's shared pool, as the login role
 * (`kyoube`) under `SET LOCAL ROLE <company>`. Postgres checks a change of role against the
 * session's login role, so a statement that got a call past the validator could switch, with
 * `set_config('role', …)`, to any company's role (the login role is a member of all of them) or to
 * none (the login role itself, which owns kyoube_meta). And with no parameters node-pg sent the
 * text in one simple-protocol message, so `…; COMMIT; INSERT …` ran as separate commands.
 *
 * Here the statement runs in a session of its own whose login role is the company's reader,
 * `kyoube_r_<hex>`: a LOGIN role with no attribute beyond LOGIN, a member of exactly the company's
 * role (SET, not INHERIT) and of nothing else. From inside the statement the role can then change
 * only to the company's role or to none, and none is the reader, which holds no privilege on any
 * schema of the database. The session is opened for one statement and closed after it, so nothing
 * the statement leaves in it (a setting, an advisory lock) outlives the call, and the statement
 * goes in the extended protocol, which takes exactly one command.
 *
 * This never falls back to the shared pool: if the reader cannot be provisioned, cannot log in or
 * is not what it should be, the call fails.
 *
 * Layer three is called from here (src/db/sql-probe.ts, src/data/sql-judge.ts): a statement the
 * caller builds in the session (RecordsService.sqlSelect) is analysed by Postgres in this same
 * transaction, after its tables are locked, and what Postgres says it refers to is judged before
 * the transaction is made read-only and the statement runs. The transaction therefore begins
 * read-write (Postgres will not create the probe's temporary function in a read-only one), and
 * says so (`BEGIN READ WRITE`), so that a database or a role whose transactions are read-only by
 * default (`default_transaction_read_only`) changes nothing; it is
 * switched with `SET LOCAL transaction_read_only = on` before the statement runs; Postgres lets no
 * statement switch it back once the transaction has run a query. Until the switch the session runs
 * only this file's own commands and Postgres's analysis of the statement, never the statement.
 * A server whose major version the judge does not know is refused outright, with no fallback.
 *
 * One deadline covers the whole call (CALL_BUDGET_MS, by who is calling): waiting for a session,
 * provisioning and logging in, the table locks, the probe and the statement each draw on what is
 * left of it, and a step that runs out answers a retryable `provider_unavailable`. The deadline
 * counts from where the caller says the call began (RecordsService.sqlSelect: before it read the
 * tables' names and the statement), so what comes before a session is inside it. Postgres's own
 * analysis of the statement has a limit of its own besides, far below the statement's
 * (sql-probe.ts ANALYSIS_TIMEOUT_MS), though Postgres does not stop at it while it expands the
 * statement (a review measured 10.5 s and 8.9 GB past it), nor while it plans it: what bounds both
 * is layer one's expanded size (src/data/sql-shape.ts), which refuses, before any session, a
 * statement whose analysis and planning it counts at more than MAX_EXPANDED_BYTES (1.5 MB), with
 * its bounds on the join search, and behind it the database's cap of 2 GiB a backend
 * (docker-compose.yml). A call whose deadline passes keeps its session slot and its company's turn
 * until Postgres has ended its backend (outlives(), CUT_BACKEND_WAIT_MS at most). The tree Postgres stores is read only within
 * MAX_TREE_BYTES, which the judge walks in 41 to 46 ms at most measured, holding the event loop.
 * What a company's probes make Postgres write is bounded on its own: one probe of a company at a
 * time (ProbeTurns), its charge reserved from the expanded size before it runs and settled after,
 * 16 MB in any minute (sql-probe-budget.ts), and a probe cut at the deadline keeps its company's
 * turn until Postgres is done with it, charged at the worst rate. Before any of that, the statement's text is bounded,
 * and the validator reads it whole (parse, rules, shape count) in a thread of its own under a time
 * and a memory limit, the event loop making single passes over the text only
 * (src/data/sql-structure.ts, sql-parse-pool.ts, sql-thread.ts). So nothing a statement makes this process do
 * holds its event loop for longer than the tests measure (under 50 ms for layer one, and for the
 * check), and a call has
 * answered, and its session is closed, before the core stops waiting for it: nine seconds for an
 * agent's tool call (the core's tool gateway waits ten), twenty-five for the REST route, an action
 * and the MCP route (the core's RPC waits thirty).
 */

/**
 * How long the statement's transaction waits for a lock: behind a schema change of a table it reads
 * (which takes ACCESS EXCLUSIVE), most often. Past it the caller hears a retryable error, well
 * before the statement's own time limit.
 */
const LOCK_TIMEOUT_MS = 2000;
/**
 * How long a call whose session was cut (its deadline passed, its connection was lost) is still
 * counted as under way, at most, while its backend may still be at work: Postgres does not stop the
 * analysis or the planning of a statement when its client goes, at its statement_timeout, at a cancel
 * or at pg_terminate_backend, until it is done (1.19.0's fix rounds 4 and 5: a statement layer one
 * admits is analysed and planned in well under a second, but this does not count on it). The call
 * keeps its session slot (ReaderSlots) and its company's turn (ProbeTurns) until the backend has
 * ended, and its company is charged at the unknown rate (sql-probe-budget.ts) for the time.
 */
const CUT_BACKEND_WAIT_MS = 60_000;
/** How often the reader asks whether a cut call's backend is still there. */
const CUT_BACKEND_POLL_MS = 100;
/** How long the connection that asks may take to open, and each question to be answered: it is the reader's own, never the plugin's pool. */
const CUT_BACKEND_ASK_MS = 2_000;
/**
 * How long a whole call may take, from the moment it asks for a session to its answer: less than
 * its caller waits (CallerKind), so that a call has answered, and has given its session back,
 * before the core answers in its place. A call the core has given up on would otherwise still take
 * a session and run its statement for nobody. One second is left to a tool call for the way to the
 * worker and back, five to a host call.
 */
const CALL_BUDGET_MS: Readonly<Record<CallerKind, number>> = { tool: 9_000, host: 25_000 };
/**
 * What a call keeps for itself once it has a session: its statement's five seconds and one more
 * for the login, the locks and the probe. A call waits for a session only as long as leaves it
 * that (and a third of its time at least: tests give a call less than this).
 */
const RESERVED_AFTER_QUEUE_MS = 6_000;
/** How long a login may take to connect, within what is left of the call. */
const CONNECT_TIMEOUT_MS = 10_000;

/** How many reader sessions one plugin process opens at a time; further calls wait, by company in turn (ReaderSlots). */
const MAX_CONCURRENT = 4;
/**
 * How long a call waits for one of those sessions before it is answered busy: at most this, and
 * no longer than leaves it time to run (RESERVED_AFTER_QUEUE_MS): ten seconds for a host call,
 * three for a tool call. A call that has waited that long is withdrawn, so one the core has
 * stopped waiting for is no longer in the queue and never takes a session.
 */
const QUEUE_DEADLINE_MS = 10_000;
/**
 * How many calls of one company may wait at a time. More than this cannot all be served before
 * their deadline unless every statement is quick, and each waiting call holds its statement (up to
 * 20 KB) and parameters; one more is answered busy at once.
 */
const MAX_WAITING_PER_COMPANY = 64;
/** Per reader role, at the database, whatever the plugin's processes do. */
const CONNECTION_LIMIT = 8;
const SCRAM_ITERATIONS = 4096;

export function readerRoleFor(companyId: string): string {
  return roleNameFor(companyId).replace(/^kyoube_c_/, "kyoube_r_");
}

export interface SqlReaderOptions {
  /**
   * The login role's connection string (KYOUBE_DATABASE_URL). The reader's sessions use the same
   * server, database and options, with the reader's own name and password.
   */
  connectionString: string | undefined;
  maxConcurrent?: number;
  /** How long a call waits for a session, and how many of one company may wait (tests shorten both). */
  queueDeadlineMs?: number;
  maxWaitingPerCompany?: number;
  /** How long a whole call may take, whoever calls (tests shorten it). */
  callBudgetMs?: number;
  /** What one company's probes may make Postgres write in a minute (sql-probe-budget.ts); tests make it smaller. */
  probeBudget?: ProbeBudgetOptions;
  /** Where the lines about refused statements go (the plugin's logger); the default is the process's stderr. */
  log?: (message: string, meta?: Record<string, unknown>) => void;
  /**
   * For tests only; nothing in the plugin sets these, and no setting or environment variable reaches them.
   * `serverVersionNum` stands in for the server's answer to `server_version_num`.
   */
  testSeams?: { serverVersionNum?: number };
}

/** A SCRAM-SHA-256 verifier, so the password itself never travels to the server or its log. */
function scramVerifier(password: string): string {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** Codes a login can fail with that provisioning again can mend: a password or role this process did not set, or a missing CONNECT grant. */
const MENDABLE_LOGIN_CODES = new Set(["28P01", "28000", "42501", "3D000"]);
/**
 * The server would not take one more session just now: 53300 when every connection slot is taken
 * (`max_connections`, shared with the core and the plugin's own pool) or the reader is at its
 * CONNECTION LIMIT, 57P03 while the server starts or stops. Each call opens one session, so the
 * caller hears a retryable `provider_unavailable` instead of a driver error.
 */
const NO_SLOT_CODES = new Set(["53300", "57P03"]);
/** The answer to a statement whose backend ran out of memory (53200), most likely at the database's cap on one process. */
const OUT_OF_MEMORY =
  "the statement is too large for sql_select: the database ran out of the memory one of its processes may hold while it analysed, planned or ran it. " +
  "Shorten it, join fewer or narrower tables and subqueries, or split it into several statements";

/** Every role the session's role can SET ROLE to, and every role whose privileges it has, other than itself. */
const SESSION_CHECK_SQL =
  "SELECT session_user::text AS s, " +
  "coalesce((SELECT array_agg(rolname::text ORDER BY rolname) FROM pg_roles WHERE rolname <> session_user AND pg_has_role(session_user, oid, 'SET')), '{}') AS can_set, " +
  "coalesce((SELECT array_agg(rolname::text ORDER BY rolname) FROM pg_roles WHERE rolname <> session_user AND pg_has_role(session_user, oid, 'USAGE')), '{}') AS inherits, " +
  "(SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname = session_user) AS powers, " +
  "current_setting('server_version_num')::int AS version";

/**
 * The reader's session, inside the statement's transaction and as the company's role, for a caller
 * that builds the statement there (RecordsService.sqlSelect).
 */
export interface ReaderSession {
  /**
   * Takes ACCESS SHARE on each of the company's tables in `names` (the lock every SELECT takes, and
   * one that conflicts only with the ACCESS EXCLUSIVE of a schema change), and then reads their
   * columns, in physical order. The locks are held to the end of the call, so a schema change of
   * these tables waits for it, and these are the columns Postgres will analyse the statement with.
   * A table that is not there fails the call as the statement would (42P01).
   */
  lockTables(names: readonly string[]): Promise<Map<string, string[]>>;
}

/**
 * The statement to run, or how to build it in the session that runs it.
 *
 * A function is how sql_select calls this (RecordsService.sqlSelect): it returns the caller's
 * statement, as the validator accepted it. The reader puts that into the plugin's wrapper
 * (src/data/sql-wrapper.ts, the one place a statement is wrapped), Postgres analyses the result and
 * the judge decides (layer three), against the tables the function locked, and then it runs. A
 * string is run as it stands, in the reader's session and under every rule of layer two, but
 * unwrapped and unjudged: that form is for the tests of layer two alone, and nothing in the plugin
 * passes one.
 *
 * The function may say, beside the statement, its expanded size (sql-shape.ts, as the validator
 * counted it): what the probe is reserved by in the company's budget before it runs
 * (sql-probe-budget.ts probeReservation). Without it (the validator switched off in a test) the
 * probe is reserved its base charge only.
 */
export type ReaderStatement = string | ((session: ReaderSession) => Promise<string | BuiltStatement>);

/** A statement the caller built in the session, with its expanded size. */
export interface BuiltStatement { text: string; expandedBytes: number }

/** How the session runs the statement: its time limit and who waits for it, and what a caller may ask beyond them (sql_select's byte cap asks both, records-service.ts). */
export interface ReaderSelectOptions {
  /** The statement's own time limit (`SET LOCAL statement_timeout`). */
  timeoutMs: number;
  caller?: CallerKind;
  startedAt?: number;
  /**
   * "array": the rows come back as arrays of their values in column order (node-pg's rowMode), so a
   * caller can read a column by its position and a repeated name keeps each of its values. Without
   * it, objects keyed by column name, as node-pg builds them.
   */
  rowMode?: "array";
  /**
   * The least work_mem the statement runs with, in bytes: raised to this for the statement's
   * transaction alone (`SET LOCAL`), after the preamble and before the statement is built, and never
   * lowered, so a server, database or role that gives the reader more keeps its own. `SET` is a
   * command any role may run for a setting of this kind; `set_config`, the function, is one that
   * kyoube harden-apps-db takes from PUBLIC.
   */
  minWorkMemBytes?: number;
}

/** A memory setting as SHOW gives it (`4MB`, `1536kB`, a bare number in work_mem's unit, kB), in bytes; 0 when it reads otherwise. */
function settingBytes(shown: string): number {
  const match = /^(\d+)\s*(B|kB|MB|GB|TB)?$/.exec(shown.trim());
  if (!match) return 0;
  const unit = { B: 1, kB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[match[2] ?? "kB"]!;
  return Number(match[1]) * unit;
}

/** Raises the transaction's work_mem to `options.minWorkMemBytes` when the session has less (ReaderSelectOptions). */
async function raiseWorkMem(client: pg.Client, options: ReaderSelectOptions): Promise<void> {
  const least = options.minWorkMemBytes;
  if (least === undefined) return;
  if (!Number.isSafeInteger(least) || least <= 0) throw new Error(`minWorkMemBytes must be a positive whole number of bytes, not ${least}`);
  const shown = (await client.query<{ work_mem: string }>("SHOW work_mem")).rows[0]?.work_mem ?? "";
  if (settingBytes(shown) >= least) return;
  await client.query(`SET LOCAL work_mem = '${Math.ceil(least / 1024)}kB'`);
}

const LOCKED_COLUMNS_SQL =
  "SELECT c.oid::int8 AS oid, c.relname::text AS name, a.attname::text AS column FROM pg_catalog.pg_class c " +
  "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = $1 " +
  "LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped " +
  "WHERE c.relkind = 'r' AND c.relname = ANY($2::text[]) ORDER BY c.relname, a.attnum";

/**
 * The reader sessions one plugin process opens at a time, shared by every company it serves, and
 * who gets the next one. Until fix round 3 of 1.19.0 this was one queue in arrival order, so one
 * company's calls held every slot and every other company's waited behind all of them: the third
 * review measured a `select 1` waiting 5.1 s behind four 5 s statements of another company, and
 * 15.6 s behind twelve. Round 3's rule ranked a company with nothing running by the arrival of its
 * oldest waiting call, so a company that held one slot and had older calls waiting took its own slot
 * back each time, and with four such companies a fifth company's first call waited for a whole
 * backlog to drain (the fourth review: 3, 8 and 48 slots came free first, 25 s with 1.5 s statements).
 *
 * The rule (fix round 4). At most `total` calls run at once, and no company runs more than
 * `total - 1` of them. A slot that is free goes to a company that has a call waiting and nothing
 * running, and among those to the one that has been in that state longest: since its call arrived
 * while it had nothing running, or since its last running call ended with calls still waiting. Only
 * when there is no such company does the slot go to one that already has a call running and is below
 * its share, the one given a slot longest ago first. A call that has waited for `deadlineMs` is
 * withdrawn and answered busy, and a call whose company already has `maxWaitingPerCompany` waiting
 * is answered busy at once.
 *
 * What follows, and what tests/unit/sql-reader-slots.spec.ts holds it to:
 * - No company ever holds every slot.
 * - A company that comes to have a call waiting and nothing running, when m other companies are
 *   already waiting with nothing running, is given a slot no later than the (m + 1)th slot to come
 *   free: each slot goes to one of those m or to it, never to a company that came to wait later, nor
 *   to one that has a call running, however many calls anyone has queued. With m = 0 that is the
 *   first slot to come free. m counts companies, never calls, so no company can be starved.
 * - There is no bound of one slot when more companies wait than slots come free: a running call is
 *   never stopped to make room, so the (m + 1)th company waits for m + 1 of them.
 * - A call that was withdrawn never takes a slot, and no call waits longer than its deadline.
 */
export interface ReaderSlotsOptions {
  /** How many calls of one company may wait at a time; one more is refused at once. */
  maxWaitingPerCompany?: number;
}

interface Waiter { arrived: number; grant: () => void; timer?: ReturnType<typeof setTimeout> }

function busy(message: string): DataError {
  return new DataError("provider_unavailable", `${message}; try again in a moment`);
}

export class ReaderSlots {
  private readonly perCompany: number;
  private readonly maxWaiting: number;
  private running = 0;
  private readonly runningBy = new Map<string, number>();
  /** Calls waiting, per company, in arrival order. */
  private readonly waiting = new Map<string, Waiter[]>();
  /** Since when each company with a call waiting and nothing running has been so. */
  private readonly waitingSince = new Map<string, number>();
  /** When each company with a call running or waiting was last given a slot. */
  private readonly lastServed = new Map<string, number>();
  /** Orders arrivals, grants and releases. */
  private clock = 0;

  constructor(private readonly total: number, options: ReaderSlotsOptions = {}) {
    this.perCompany = Math.max(1, total - 1);
    this.maxWaiting = options.maxWaitingPerCompany ?? Number.POSITIVE_INFINITY;
  }

  /**
   * Waits for a slot for a call of `companyId`; the function it resolves to gives the slot back
   * (once). Rejects with a retryable DataError when the company has too many calls waiting already,
   * or when `deadlineMs` passes first: the call has then left the queue for good.
   */
  take(companyId: string, options: { deadlineMs?: number } = {}): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const queue = this.waiting.get(companyId) ?? [];
      if (queue.length >= this.maxWaiting) {
        reject(busy(`${queue.length} sql_select calls of this company are already waiting for a database session`));
        return;
      }
      const waiter: Waiter = {
        arrived: this.clock++,
        grant: () => {
          if (waiter.timer !== undefined) clearTimeout(waiter.timer);
          resolve(this.releaser(companyId));
        },
      };
      queue.push(waiter);
      this.waiting.set(companyId, queue);
      if (!this.runningBy.has(companyId) && !this.waitingSince.has(companyId)) this.waitingSince.set(companyId, waiter.arrived);
      this.dispatch();
      const { deadlineMs } = options;
      if (deadlineMs !== undefined && queue.includes(waiter)) {
        waiter.timer = setTimeout(() => {
          this.withdraw(companyId, waiter);
          const seconds = Math.round(deadlineMs / 100) / 10;
          reject(busy(`sql_select could not get a database session within ${seconds} second${seconds === 1 ? "" : "s"}: every session it may use was busy with other calls`));
        }, deadlineMs);
        waiter.timer.unref?.();
      }
    });
  }

  /** Takes a call that will not be served out of the queue; its company keeps its place while other calls of it wait. */
  private withdraw(companyId: string, waiter: Waiter): void {
    const queue = this.waiting.get(companyId);
    const index = queue?.indexOf(waiter) ?? -1;
    if (!queue || index < 0) return;
    queue.splice(index, 1);
    if (queue.length > 0) return;
    this.waiting.delete(companyId);
    this.waitingSince.delete(companyId);
    if (!this.runningBy.has(companyId)) this.lastServed.delete(companyId);
  }

  private releaser(companyId: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running -= 1;
      const left = (this.runningBy.get(companyId) ?? 1) - 1;
      if (left > 0) this.runningBy.set(companyId, left);
      else {
        this.runningBy.delete(companyId);
        // Nothing running now: with calls waiting, the company waits from this moment, behind
        // every company that was already waiting with nothing running.
        if (this.waiting.has(companyId)) this.waitingSince.set(companyId, this.clock++);
        else this.lastServed.delete(companyId);
      }
      this.dispatch();
    };
  }

  private dispatch(): void {
    while (this.running < this.total) {
      const company = this.next();
      if (company === undefined) return;
      const queue = this.waiting.get(company)!;
      const call = queue.shift()!;
      if (queue.length === 0) this.waiting.delete(company);
      this.running += 1;
      this.runningBy.set(company, (this.runningBy.get(company) ?? 0) + 1);
      this.waitingSince.delete(company);
      this.lastServed.set(company, this.clock++);
      call.grant();
    }
  }

  /** The company whose call gets the next slot, by the rule above; undefined when none may have one. */
  private next(): string | undefined {
    let best: string | undefined;
    let bestKey: readonly number[] | undefined;
    for (const [company, queue] of this.waiting) {
      const running = this.runningBy.get(company) ?? 0;
      if (running >= this.perCompany) continue;
      const key = running === 0 ? [0, this.waitingSince.get(company) ?? queue[0]!.arrived, 0] : [1, this.lastServed.get(company) ?? -1, queue[0]!.arrived];
      if (bestKey === undefined || key[0]! < bestKey[0]! || (key[0] === bestKey[0] && (key[1]! < bestKey[1]! || (key[1] === bestKey[1] && key[2]! < bestKey[2]!)))) {
        best = company;
        bestKey = key;
      }
    }
    return best;
  }
}

/** How long provisioning a reader waits for a connection of the shared pool, and for each of its statements. */
const PROVISION_TIMEOUT_MS = 10_000;

/** A connection of `pool` within `ms`, or a retryable error; one that arrives later goes straight back to the pool. */
async function connectWithin(pool: Pool, ms: number): Promise<pg.PoolClient> {
  const pending = pool.connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(busy("sql_select could not get a connection of the plugin's own pool to prepare the company's reader role: every one was busy"));
    }, ms);
  });
  pending.then((client) => { if (expired) client.release(); }, () => {});
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parameter type OIDs as node-pg's query takes them: `types` is both the list it writes into the
 * Parse message and the object it asks for result parsers, so this is an array that also answers
 * `getTypeParser`, with the process's own parsers (src/db/pool.ts).
 */
function parameterTypes(oids: readonly number[]): number[] {
  return Object.assign([...oids], { getTypeParser: (oid: number, format?: string) => pg.types.getTypeParser(oid, format as "text") });
}

/** Which step a call is at (a Postgres error means different things in each), and, once its probe was cut, the end of its backend. */
interface CallState { step: "lock" | "check" | "run"; ending?: Promise<number> }

/**
 * Asks the server to cancel what `client`'s backend is doing: the protocol's cancel request, on a
 * connection of its own, with the backend's key (no login, so no role needs a right to signal the
 * reader's backends). Best effort, and given up after CUT_BACKEND_ASK_MS.
 */
function cancelBackend(client: pg.Client): void {
  const target = client as unknown as { processID?: unknown; secretKey?: unknown; host?: unknown; port?: unknown };
  const pid = target.processID;
  const key = target.secretKey;
  if (typeof pid !== "number" || typeof key !== "number") return;
  const host = typeof target.host === "string" && target.host.length > 0 ? target.host : "localhost";
  const port = typeof target.port === "number" ? target.port : Number(target.port ?? 5432);
  type CancelConnection = { connect(...args: unknown[]): void; cancel(pid: number, key: number): void; on(event: string, listener: () => void): void; stream?: { destroy(): void } };
  const Connection = (pg as unknown as { Connection: new () => CancelConnection }).Connection;
  try {
    const connection = new Connection();
    const timer = setTimeout(() => connection.stream?.destroy(), CUT_BACKEND_ASK_MS);
    timer.unref?.();
    connection.on("error", () => {});
    connection.on("end", () => clearTimeout(timer));
    connection.on("connect", () => connection.cancel(pid, key));
    if (host.startsWith("/")) connection.connect(`${host}/.s.PGSQL.${port}`);
    else connection.connect(port, host);
  } catch {
    // Nothing more to do: the call answers at its deadline, and its slot waits for the backend.
  }
}

/** What a call that ran out of its time hears: retryable, like every other way a call can find the database busy. */
function outOfTime(doing: string): DataError {
  return busy(`sql_select ran out of time while ${doing}: the database or its sessions were slow to answer`);
}

/** The time one call has left; every step of the call draws on it. */
class Deadline {
  private readonly end: number;
  constructor(budgetMs: number, startedAt: number = performance.now()) {
    this.end = startedAt + budgetMs;
  }
  left(): number {
    return this.end - performance.now();
  }
  /** `capMs` or what is left, whichever is less, in whole milliseconds; throws the retryable error when nothing is left. */
  cap(capMs: number, doing: string): number {
    const left = Math.floor(this.left());
    if (left < 1) throw outOfTime(doing);
    return Math.max(1, Math.min(Math.floor(capMs), left));
  }
  /** `promise`, or the retryable error once nothing is left; `late` is told when the promise settles afterwards. */
  async within<T>(promise: Promise<T>, doing: string, late?: (value: T) => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    // First of all: the promise is already running, and must not reject unheard if this gives up on it.
    promise.then((value) => { if (expired) late?.(value); }, () => {});
    const ms = Math.floor(this.left());
    if (ms < 1) {
      expired = true;
      throw outOfTime(doing);
    }
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(outOfTime(doing));
      }, ms);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A failure to reach or keep the database connection, as node-pg and Node report one: no SQLSTATE, or one of connection_exception's. */
function isConnectionFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null || error instanceof DataError) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
    // 08P01 is a protocol violation, which is how Postgres answers params that do not match the statement's $n.
    return (code.startsWith("08") && code !== "08P01") || code === "57P01" || code === "57P02";
  }
  if (typeof code === "string") return /^(ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_)/.test(code);
  const message = String((error as { message?: unknown }).message ?? "");
  return /Connection terminated|timeout expired|connection timeout|Client has encountered a connection error|socket/i.test(message);
}

function unreachable(error: unknown): DataError {
  return new DataError("provider_unavailable", "sql_select could not reach the database just now; try again in a moment", { cause: error });
}

const TABLE_BUSY = "sql_select waited too long for a table it reads, which is being changed just now (a field added, renamed or removed, or the table moved to the trash); try again in a moment";

/** What sql_select's third layer has refused in this process: how many statements, and which kinds of reference. */
export interface ReaderCounters {
  /** Statements Postgres analysed and the judge accepted. */
  judged: number;
  /** Statements the judge refused. Each had passed the validator (layer one); but for those refused for their size (`refusedBy.size`), each is a gap in it. */
  refused: number;
  /** Statements handed to Postgres to run. */
  ran: number;
  /** The refusals by kind of reference (sql-judge.ts JudgeRefusalKind). */
  refusedBy: Record<string, number>;
  /** The largest stored tree read from Postgres, in bytes: never over sql-probe.ts MAX_TREE_BYTES. */
  largestTree: number;
  /** Calls answered busy because their company's probes had been charged its budget for the minute (sql-probe-budget.ts). */
  overBudget: number;
  /** Probes whose session was cut while Postgres analysed (the call's deadline, a lost connection): each kept its company's turn until its backend finished. */
  cutProbes: number;
  /** Calls whose session was cut after the probe, while Postgres planned or ran the statement: each kept its session slot and its company's turn until its backend finished, and was charged for the time. */
  cutRuns: number;
  /** Cut calls whose backend was still there after CUT_BACKEND_WAIT_MS: their slot was given back all the same, and the line logged. */
  outlived: number;
}

/**
 * One probe of a company at a time (1.19.0, fix round 4): Postgres's analysis of a statement is the
 * one part of a call that nothing interrupts once it has begun, so a company's calls take turns at
 * it, and a probe whose session was cut keeps its turn until its backend has finished.
 */
class ProbeTurns {
  private readonly last = new Map<string, Promise<void>>();

  /**
   * Waits, through `wait`, until no other probe of `companyId` is under way; returns the function
   * that ends this one's turn, to be called once. A call that gives up waiting hands its turn on as
   * soon as the one before it ends.
   */
  async take(companyId: string, wait: (before: Promise<void>) => Promise<void>): Promise<() => void> {
    const before = this.last.get(companyId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const turn = before.then(() => mine);
    this.last.set(companyId, turn);
    void turn.then(() => { if (this.last.get(companyId) === turn) this.last.delete(companyId); });
    try {
      await wait(before);
    } catch (error) {
      void before.then(release);
      throw error;
    }
    return release;
  }
}

export class SqlReader {
  private readonly slots: ReaderSlots;
  /** Readers this process has provisioned and logged in as; dropped again when a login fails. */
  private readonly ready = new Map<string, Promise<void>>();
  private readonly secret: string;
  /** What the judge refused, for the operator's log and for tests. */
  readonly counters: ReaderCounters = { judged: 0, refused: 0, ran: 0, refusedBy: {}, largestTree: 0, overBudget: 0, cutProbes: 0, cutRuns: 0, outlived: 0 };
  /** What each company's probes made Postgres write in the last minute, and the bound on it. */
  readonly probeBudget: ProbeBudget;
  private readonly probeTurns = new ProbeTurns();
  /** The backends of cut calls being waited for, by pid: when each ended (performance.now()). */
  private readonly endings = new Map<number, Promise<number>>();
  /** Kinds of refusal already logged: one line per kind and subject per process. */
  private readonly logged = new Set<string>();

  constructor(private readonly pool: Pool, private readonly options: SqlReaderOptions) {
    this.slots = new ReaderSlots(options.maxConcurrent ?? MAX_CONCURRENT, { maxWaitingPerCompany: options.maxWaitingPerCompany ?? MAX_WAITING_PER_COMPANY });
    this.probeBudget = new ProbeBudget(options.probeBudget);
    // The reader's password is derived from the login role's, so every process of the plugin
    // derives the same one and none of them has to store it. A process sets it when it first
    // provisions a reader, and again when a login fails: `kyoube harden-apps-db` removes every
    // reader's password at each start, so one derived from a KYOUBE_DB_PASSWORD since rotated
    // never outlives the restart. Without a password in the URL (a socket or trust login), each
    // process picks its own.
    let loginPassword = "";
    try {
      loginPassword = decodeURIComponent(new URL(options.connectionString ?? "").password);
    } catch {
      loginPassword = "";
    }
    this.secret = loginPassword.length > 0 ? loginPassword : randomBytes(32).toString("base64url");
  }

  private passwordFor(reader: string): string {
    return createHmac("sha256", this.secret).update(`kyoube-apps sql reader ${reader}`).digest("base64url");
  }

  private log(message: string, meta: Record<string, unknown>): void {
    if (this.options.log) this.options.log(message, meta);
    else console.warn(`kyoube-apps: ${message} ${JSON.stringify(meta)}`);
  }

  /**
   * Runs `statement` (one statement, as RecordsService.sqlSelect wraps it, or a function that builds
   * it in the session) with `params` as the company, in a transaction of a session of the company's
   * reader that is read-only by the time the statement runs. A statement a function built is first
   * analysed by Postgres and judged (layer three); one the judge refuses is answered `invalid`.
   * Postgres errors of the statement itself reach the caller unchanged, for mapPgError. Everything
   * that keeps the call from running in time is a retryable `provider_unavailable`: no session free
   * (ReaderSlots), no connection, a lock waited for in vain (55P03) or a deadlock lost (40P01), or
   * the call's deadline passing in any step but the statement's own full allowance.
   */
  async select(scope: CompanyScope, statement: ReaderStatement, params: unknown[], opts: ReaderSelectOptions): Promise<QueryResult> {
    if (scope.schema !== schemaNameFor(scope.companyId) || scope.role !== roleNameFor(scope.companyId)) {
      throw new DataError("invalid", `company scope for "${scope.companyId}" does not match its derived schema/role`);
    }
    if (!this.options.connectionString) throw new Error("sql_select needs the database's connection string (KYOUBE_DATABASE_URL) to open its own session");
    // A statement to be checked costs Postgres writes: none while the company has spent its minute's budget (sql-probe-budget.ts).
    if (typeof statement !== "string") this.withinBudget(scope.companyId);
    const timeout = Math.max(100, Math.floor(opts.timeoutMs));
    // Every way into sql_select says who is waiting (the tool runtime, the REST route, the MCP route, the
    // action); a call that does not is the host's.
    const budget = this.options.callBudgetMs ?? CALL_BUDGET_MS[opts.caller ?? "host"];
    // From when the call began, where the caller says (RecordsService: before it read the statement), so that what came before the session is inside the deadline too.
    const deadline = new Deadline(budget, opts.startedAt);
    // Rejects with a retryable error when no session came free in time: the call then opens none.
    const queue = Math.min(this.options.queueDeadlineMs ?? QUEUE_DEADLINE_MS, Math.max(budget - RESERVED_AFTER_QUEUE_MS, budget / 3));
    const release = await this.slots.take(scope.companyId, { deadlineMs: deadline.cap(queue, "waiting for a database session") });
    /** When the call's session was cut while its backend may still be at work: the end of that backend, which the slot waits for. */
    let held: Promise<unknown> | undefined;
    try {
      let session: { client: pg.Client; major: number };
      try {
        session = await this.open(scope, deadline);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === "string" && NO_SLOT_CODES.has(code)) {
          const why = code === "57P03" ? "the database is starting up or shutting down" : "the database has no free connection";
          throw new DataError("provider_unavailable", `sql_select could not open a database session just now: ${why}; try again in a moment`, { cause: error });
        }
        if (isConnectionFailure(error)) throw unreachable(error);
        throw error;
      }
      const { client, major } = session;
      const pid = (client as unknown as { processID?: unknown }).processID;
      /** What the call is doing, and, once its probe was cut, the end of its backend (run() sets it). */
      const call: CallState = { step: "check" };
      // Whatever the server is doing when the deadline passes, the call answers then and its session is closed;
      // and the server is asked to cancel what the backend is doing (it stops a running statement at once, though
      // not Postgres's analysis or planning of one).
      let expired = false;
      let cutAt = 0;
      const guard = setTimeout(() => {
        expired = true;
        cutAt = performance.now();
        cancelBackend(client);
        (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
      }, Math.max(1, Math.ceil(deadline.left())));
      try {
        return await this.run(client, scope, major, statement, params, timeout, deadline, call, opts);
      } catch (error) {
        const lost = isConnectionFailure(error);
        if ((expired || lost) && typeof pid === "number") held = this.outlives(scope.companyId, pid, call, cutAt || performance.now());
        if (expired) throw outOfTime("running the call");
        if (lost) throw unreachable(error);
        throw error;
      } finally {
        clearTimeout(guard);
        await client.end().catch(() => {});
      }
    } finally {
      // A cut call's slot is given back when its backend has ended, so that cut calls never hold more backends than slots.
      if (held) void held.then(release, release);
      else release();
    }
  }

  /**
   * A call's session was cut (its deadline, a lost connection) while its backend `pid` may still be at
   * work: what it waits for before its slot is given back. A probe that was cut is waited for already
   * (run() keeps its turn and charges it); after the probe, the company's turn is taken again until the
   * backend has ended, and the company charged at the unknown rate for the time from the cut to that end.
   */
  private outlives(companyId: string, pid: number, call: CallState, cutAt: number): Promise<unknown> {
    if (call.ending) return call.ending;
    const ending = this.backendEnds(pid, cutAt);
    if (call.step === "run") {
      this.counters.cutRuns += 1;
      void this.probeTurns.take(companyId, async () => {}).then((done) => ending.then((endedAt) => {
        this.probeBudget.charge(companyId, unknownProbeCharge(endedAt - cutAt));
        done();
      }));
    }
    return ending;
  }

  /** When the backend `pid` of a cut call has ended (performance.now()), asked on a connection of the reader's own; one watch per backend. */
  private backendEnds(pid: number, since: number): Promise<number> {
    let ending = this.endings.get(pid);
    if (!ending) {
      ending = this.watchBackend(pid, since).finally(() => this.endings.delete(pid));
      this.endings.set(pid, ending);
    }
    return ending;
  }

  private async open(scope: CompanyScope, deadline: Deadline): Promise<{ client: pg.Client; major: number }> {
    const reader = readerRoleFor(scope.companyId);
    let mended = false;
    for (;;) {
      let ready = this.ready.get(scope.companyId);
      if (!ready) {
        ready = this.provision(scope);
        this.ready.set(scope.companyId, ready);
        ready.catch(() => this.ready.delete(scope.companyId));
      }
      // The provisioning is shared by every call of the company that arrives meanwhile; each waits for it only as long as it has.
      await deadline.within(ready, "preparing the company's reader role");
      try {
        return await this.login(scope, reader, deadline);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        // A full server says nothing about the reader: keep it provisioned.
        if (typeof code === "string" && NO_SLOT_CODES.has(code)) throw error;
        if (error instanceof DataError || isConnectionFailure(error)) throw error;
        this.ready.delete(scope.companyId);
        if (mended || typeof code !== "string" || !MENDABLE_LOGIN_CODES.has(code)) throw error;
        // A password set by another process (or a role dropped or restored since this process
        // provisioned it): provision again, setting the password, and log in once more.
        mended = true;
      }
    }
  }

  private async login(scope: CompanyScope, reader: string, deadline: Deadline): Promise<{ client: pg.Client; major: number }> {
    const url = new URL(this.options.connectionString ?? "");
    url.username = reader;
    url.password = this.passwordFor(reader);
    // The connection gets what is left of the call, and so does every statement of the session until
    // the transaction sets its own limits: the session check below runs under it.
    const client = new pg.Client({
      connectionString: url.toString(), application_name: "kyoube-apps-sql",
      connectionTimeoutMillis: deadline.cap(CONNECT_TIMEOUT_MS, "logging in to the database"),
      statement_timeout: deadline.cap(CONNECT_TIMEOUT_MS, "logging in to the database"),
    });
    client.on("error", () => {});
    await client.connect();
    try {
      // Checked in the session itself, on every call, and not only when the reader was
      // provisioned: the URL could name the server in a way that ignores the user given here (a
      // socket path with a fixed user, say), and a grant made since would otherwise go unseen.
      // Whatever logged in, the statement runs only if the session's role can take exactly the
      // company's role, inherits no role's privileges, and has no attribute beyond LOGIN.
      const row = (await deadline.within(client.query<{ s: string; can_set: string[]; inherits: string[]; powers: boolean; version: number }>(SESSION_CHECK_SQL), "checking the database session")).rows[0];
      if (row?.s !== reader) throw new Error(`sql_select's session logged in as ${row?.s ?? "nobody"}, not as ${reader}`);
      const wrong = [
        ...row.can_set.filter((role) => role !== scope.role).map((role) => `can take the role ${role}`),
        ...(row.can_set.includes(scope.role) ? [] : [`cannot take the role ${scope.role}`]),
        ...row.inherits.map((role) => `inherits the privileges of ${role}`),
        ...(row.powers ? ["has an attribute beyond LOGIN"] : []),
      ];
      if (wrong.length > 0) throw new Error(`sql_select will not run for company ${scope.companyId}: ${reader} ${wrong.join(", ")}. Run kyoube doctor.`);
      // The version is read in the session that will run the statement. One the judge has no
      // inventory for refuses the call here, whatever the statement: never layer one alone.
      const major = Math.floor(Number(this.options.testSeams?.serverVersionNum ?? row.version) / 10000);
      if (!SUPPORTED_POSTGRES_MAJORS.includes(major)) {
        if (!this.logged.has(`version ${major}`)) {
          this.logged.add(`version ${major}`);
          this.log("sql_select refuses every call: this Postgres version is not one it can check statements on", { postgres: major, supported: SUPPORTED_POSTGRES_MAJORS.join(", ") });
        }
        throw new DataError("disabled", unsupportedVersionMessage(major));
      }
      return { client, major };
    } catch (error) {
      await client.end().catch(() => {});
      // 57014 here is the session check cut off by what was left of the call.
      if ((error as { code?: unknown }).code === "57014") throw outOfTime("checking the database session");
      throw error;
    }
  }

  private async run(client: pg.Client, scope: CompanyScope, major: number, statement: ReaderStatement, params: unknown[], timeout: number, deadline: Deadline, call: CallState, options: ReaderSelectOptions): Promise<QueryResult> {
    /** Which step a Postgres error belongs to: the same SQLSTATE means different things in each. */
    const at = call;
    /** Whether the statement was given its whole allowance, so that running out of it is the statement's own slowness. */
    let fullAllowance = false;
    /** Whether Postgres's analysis has its whole limit, so that outlasting it is the statement's own size. */
    let wholeAnalysis = false;
    /** The limit of this file's own commands and of Postgres's analysis of the statement, from now. */
    const analysisLimit = (doing: string): number => {
      const limit = deadline.cap(ANALYSIS_TIMEOUT_MS, doing);
      wholeAnalysis = limit === ANALYSIS_TIMEOUT_MS;
      return limit;
    };
    try {
      // standard_conforming_strings on: the validator reads a backslash in a plain string as an
      // ordinary character, and Postgres does too only while this is on. pg_temp last, so a temp
      // table can never shadow one of the company's. Not READ ONLY yet, whatever the default: see the header.
      // JIT off: compiling a statement's expressions is work Postgres does not interrupt either, and it grows with
      // them (fix round 5: 16,384 additions compiled for 2.5 s in 674 MB on 17.11), for statements that run 5 s at most.
      // The join search, bounded (fix round 5, measured on 17.11 over tables with their primary key): it is exhaustive
      // below geqo_threshold items, and an equivalence class makes every set of the items it spans a join to plan, so
      // eleven items in two chains on id planned in 186 MB; from 8 items the genetic search plans instead, and at
      // effort 1 it tries 100 orders, not 500 (six chains of 8 over 48 items: 885 ms at effort 5, 198 ms at 1). Long
      // chains are refused by layer one (MAX_EQUIVALENT_ITEMS). Merge joins off: for every set of items it joins, the
      // planner tries each merge condition as the first sort key, which grows with their square (ROW(a0.*) = ROW(a1.*)
      // over 8 tables of 100 columns: 1.6 s and 1.7 GB, and 21 ms and 29 MB without). Hash joins do the same joins; a
      // FULL JOIN that needs a merge join still gets one.
      await client.query(
        `BEGIN READ WRITE; SET LOCAL statement_timeout = ${analysisLimit("starting the statement's transaction")}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}; ` +
          `SET LOCAL standard_conforming_strings = on; SET LOCAL jit = off; SET LOCAL enable_mergejoin = off; SET LOCAL geqo_threshold = 8; SET LOCAL geqo_effort = 1; SET LOCAL search_path TO "${scope.schema}", pg_temp; SET LOCAL ROLE "${scope.role}"`,
      );
      await raiseWorkMem(client, options);
      /** The OIDs of the company tables this transaction holds a lock on: the only relations the statement may read. */
      const locked = new Set<number>();
      const session: ReaderSession = {
        lockTables: async (names) => {
          const columns = new Map<string, string[]>();
          if (names.length === 0) return columns;
          // One limit for the whole LOCK, however many tables it names (lock_timeout alone is per
          // table); then the check's limit again for what follows.
          at.step = "lock";
          await client.query(
            `SET LOCAL statement_timeout = ${deadline.cap(LOCK_TIMEOUT_MS, "waiting for a table")}; ` +
              `LOCK TABLE ${names.map((name) => `"${scope.schema}".${quoteIdent(name)}`).join(", ")} IN ACCESS SHARE MODE; ` +
              `SET LOCAL statement_timeout = ${analysisLimit("waiting for a table")}`,
          );
          at.step = "check";
          // Read after the lock is granted: Postgres takes a fresh catalog snapshot then, and no
          // schema change of these tables can commit until this transaction ends.
          const rows = (await client.query<{ oid: number | string; name: string; column: string | null }>(LOCKED_COLUMNS_SQL, [scope.schema, [...names]])).rows;
          for (const row of rows) {
            locked.add(Number(row.oid));
            const list = columns.get(row.name) ?? [];
            if (row.column !== null) list.push(row.column);
            columns.set(row.name, list);
          }
          return columns;
        },
      };
      let text: string;
      let types: number[] | undefined;
      if (typeof statement === "string") {
        text = statement;
      } else {
        const built = await statement(session);
        const { text: builtText, expandedBytes } = typeof built === "string" ? { text: built, expandedBytes: undefined } : built;
        // Layer three: Postgres analyses the statement here, inside the plugin's wrapper as it
        // will run, in the transaction that holds the locks, and the judge decides from what it
        // says. Nothing of the statement has run yet.
        // Again now: calls that waited for a session while the budget ran out do not probe either.
        this.withinBudget(scope.companyId);
        // One probe of the company at a time (ProbeTurns), and its charge reserved before it runs: the
        // most the statement's expanded size allows it to be charged (sql-probe-budget.ts), settled
        // with what it was charged once Postgres has said.
        const done = await this.probeTurns.take(scope.companyId, (before) => deadline.within(before, "waiting for the company's previous check to finish"));
        let handedOn = false;
        try {
          const settle = this.reserveProbe(scope.companyId, expandedBytes === undefined ? PROBE_BASE_CHARGE : probeReservation(expandedBytes));
          let charge = PROBE_BASE_CHARGE;
          const started = performance.now();
          try {
            const probe = await probeStatement(client, builtText, {
              major, lockedRelations: locked, analysisTimeoutIsWhole: wholeAnalysis,
              charge: (bytes) => { charge = bytes; },
            });
            settle(charge);
            text = probe.text;
            types = probe.parameterTypes;
            this.counters.judged += 1;
            this.counters.largestTree = Math.max(this.counters.largestTree, probe.treeBytes);
          } catch (error) {
            const pid = (client as unknown as { processID?: unknown }).processID;
            const ms = performance.now() - started;
            if ((isConnectionFailure(error) || deadline.left() < 1) && typeof pid === "number") {
              // The session is gone (the call's deadline, a lost connection), but its backend may still be
              // analysing: the company's turn is kept, and the probe charged at the unknown rate for all the
              // time it took, until Postgres is done with it.
              handedOn = true;
              this.counters.cutProbes += 1;
              call.ending = this.backendEnds(pid, started);
              void call.ending.then((endedAt) => {
                settle(Math.max(charge, unknownProbeCharge(endedAt - started)));
                done();
              });
            } else {
              // A probe that ran to the analysis limit (Postgres's analysis is not stopped by it while it
              // expands the statement, only after) is charged at the unknown rate for all of its time.
              settle(ms >= ANALYSIS_TIMEOUT_MS ? Math.max(charge, unknownProbeCharge(ms)) : charge);
            }
            if (error instanceof JudgeRefusal) throw this.refused(error);
            throw error;
          }
        } finally {
          if (!handedOn) done();
        }
      }
      // Read-only from here on, and it cannot be undone: Postgres refuses to make a transaction
      // read-write again once it has run a query. The statement's own time limit starts now.
      const allowance = deadline.cap(timeout, "starting the statement");
      fullAllowance = allowance === timeout;
      await client.query(`SET LOCAL transaction_read_only = on; SET LOCAL statement_timeout = ${allowance}`);
      at.step = "run";
      this.counters.ran += 1;
      // The extended protocol takes exactly one command, with or without parameters. The types
      // Postgres inferred when it analysed the statement are given back to it, so that it analyses
      // the same text with the same types now. node-pg takes them in `types`, the same option it
      // reads result parsers from, hence the array that is also one.
      const result = await client.query({ text, values: params, queryMode: "extended", ...(types && types.length > 0 ? { types: parameterTypes(types) } : {}), ...(options.rowMode === "array" ? { rowMode: "array" } : {}) } as QueryConfig);
      // Nothing to keep: the probe's catalog rows are rolled back already, and ending a transaction
      // that wrote them with ROLLBACK does not wait for the log to reach disk as COMMIT would.
      await client.query("ROLLBACK");
      return result;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      // 55P03: a lock waited for past LOCK_TIMEOUT_MS. 40P01: Postgres ended a deadlock (the call's
      // locks and a schema change's, taken in opposite orders) by cancelling the call.
      if (code === "55P03" || code === "40P01" || (code === "57014" && at.step === "lock")) throw new DataError("provider_unavailable", TABLE_BUSY, { cause: error });
      // 57014 anywhere but in a statement that had its whole allowance: the call's time ran out, not the statement's.
      if (code === "57014" && at.step === "check") throw outOfTime("checking the statement");
      if (code === "57014" && at.step === "run" && !fullAllowance) throw outOfTime("running the statement");
      // 53200: the backend ran out of the memory one process may hold (the database service's cap, docker-compose.yml)
      // while Postgres analysed, planned or ran the statement: the statement's own size, whatever the count said.
      if (code === "53200" && (at.step === "check" || at.step === "run")) throw new DataError("invalid", OUT_OF_MEMORY, { cause: error });
      // The probe could not make its temporary function: TEMP on the database is missing for this company's role,
      // or USAGE on the language its body is written in. Either is the operator's to give back, not the caller's.
      const denied = code === "42501" && at.step === "check" ? String((error as { message?: unknown }).message ?? "") : "";
      if (/temporary/i.test(denied)) {
        throw new DataError("disabled", "sql_select is switched off on this database: its roles may not create temporary objects, which the check of every statement needs (TEMP on the database, which PUBLIC holds by default); run kyoube doctor", { cause: error });
      }
      if (/\blanguage sql\b/i.test(denied)) {
        throw new DataError("disabled", "sql_select is switched off on this database: its roles may not use the language sql, which the check of every statement needs (USAGE on the language sql, which PUBLIC holds by default); run kyoube doctor", { cause: error });
      }
      throw error;
    }
  }

  /**
   * Waits until the backend `pid` has left pg_stat_activity, for CUT_BACKEND_WAIT_MS from `since` at
   * most, and says when (performance.now()). It asks on a connection of its own, as the login role,
   * opened within CUT_BACKEND_ASK_MS, each question answered within it too, and the whole wait cut at
   * its limit by a timer whatever the server does: never on the plugin's pool, which may be busy.
   */
  private async watchBackend(pid: number, since: number): Promise<number> {
    const limit = since + CUT_BACKEND_WAIT_MS;
    let asker: pg.Client | undefined;
    const ask = async (): Promise<boolean> => {
      if (!asker) {
        const next = new pg.Client({ connectionString: this.options.connectionString, application_name: "kyoube-apps-sql-watch", connectionTimeoutMillis: CUT_BACKEND_ASK_MS, query_timeout: CUT_BACKEND_ASK_MS, statement_timeout: CUT_BACKEND_ASK_MS });
        next.on("error", () => {});
        try {
          await next.connect();
        } catch (error) {
          await next.end().catch(() => {});
          throw error;
        }
        asker = next;
      }
      return (await asker.query("SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid OPERATOR(pg_catalog.=) $1", [pid])).rows.length > 0;
    };
    try {
      for (;;) {
        const left = limit - performance.now();
        if (left <= 0) break;
        let running = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          running = await Promise.race([ask(), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), left); })]);
        } catch {
          // No answer this time (no connection to be had, a question cut off): asked again, within the limit.
          await asker?.end().catch(() => {});
          asker = undefined;
        } finally {
          clearTimeout(timer);
        }
        if (!running) return performance.now();
        await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(CUT_BACKEND_POLL_MS, limit - performance.now()))));
      }
      this.counters.outlived += 1;
      this.log("a cut sql_select call's backend was still at work after its limit; its session slot is given back all the same", { pid, waitedMs: Math.round(performance.now() - since) });
      return performance.now();
    } finally {
      await asker?.end().catch(() => {});
    }
  }

  /** Reserves `bytes` of the company's budget for a probe (ProbeBudget.reserve): a refusal is counted and logged as withinBudget's is. */
  private reserveProbe(companyId: string, bytes: number): (charged: number) => void {
    return this.overBudget(companyId, () => this.probeBudget.reserve(companyId, bytes));
  }

  /** Throws a retryable `provider_unavailable` when the company's probes have been charged its budget for the minute; counted, and logged once per company. */
  private withinBudget(companyId: string): void {
    this.overBudget(companyId, () => this.probeBudget.check(companyId));
  }

  /** `work`, with a refusal for the company's budget counted, and logged once per company. */
  private overBudget<T>(companyId: string, work: () => T): T {
    try {
      return work();
    } catch (error) {
      this.counters.overBudget += 1;
      const key = `budget ${companyId}`;
      if (!this.logged.has(key) && this.logged.size < 500) {
        this.logged.add(key);
        this.log("sql_select answers a company's calls busy for now: checking its statements made the database store more than one company may in a minute", {
          company: companyId, spentBytes: this.probeBudget.spentBy(companyId), budgetBytes: this.probeBudget.bytes, windowMs: this.probeBudget.windowMs,
        });
      }
      throw error;
    }
  }

  /** A statement the judge refused: counted, logged once per kind (never with its text), and answered as the tool's ordinary `invalid`. */
  private refused(refusal: JudgeRefusal): DataError {
    this.counters.refused += 1;
    this.counters.refusedBy[refusal.kind] = (this.counters.refusedBy[refusal.kind] ?? 0) + 1;
    const key = `${refusal.kind} ${refusal.subject}`;
    if (!this.logged.has(key) && this.logged.size < 500) {
      this.logged.add(key);
      const unknown = refusal.kind === "unknown-node" || refusal.kind === "unknown-field" || refusal.kind === "malformed";
      this.log(
        refusal.kind === "size"
          ? "sql_select refused a statement because what Postgres makes of it is larger than it reads; it did not run"
          : unknown
            ? "sql_select refused a statement whose tree it cannot read: Postgres wrote a node or a field its judge does not know (a Postgres version or a construct it was not built for)"
            : "sql_select's validator accepted a statement that Postgres's own analysis shows to refer to something off its lists; the judge refused it and it did not run. This is a gap in the validator: please report it",
        { kind: refusal.kind, reference: refusal.subject, refusedSoFar: this.counters.refused },
      );
    }
    return new DataError("invalid", refusal.message, { cause: refusal });
  }

  /**
   * Creates the company's reader if it is missing, gives it what it needs and nothing more, and
   * then checks the company's role and the reader as they stand, failing if either holds more.
   * As the login role, on the shared pool, under a lock per reader so that two processes do not
   * race. No table is locked: roles and grants live in the cluster's own catalogs. It waits for a
   * pool connection, and each of its statements runs, for PROVISION_TIMEOUT_MS at most; a call
   * waits for it only as long as its own deadline allows (open()).
   */
  private async provision(scope: CompanyScope): Promise<void> {
    const reader = readerRoleFor(scope.companyId);
    const client = await connectWithin(this.pool, PROVISION_TIMEOUT_MS);
    let failed: unknown;
    try {
      await client.query(`BEGIN; SET LOCAL statement_timeout = ${PROVISION_TIMEOUT_MS}`);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [reader]);
      const exists = (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [reader])).rowCount === 1;
      const password = `PASSWORD '${scramVerifier(this.passwordFor(reader))}'`;
      if (!exists) {
        await client.query(`CREATE ROLE "${reader}" LOGIN NOINHERIT CONNECTION LIMIT ${CONNECTION_LIMIT} ${password}`);
      } else {
        // Only what the login role may set: CREATEDB and the superuser-only attributes cannot be
        // named by a role without them, even to turn them off. check() below refuses any of them.
        await client.query(`ALTER ROLE "${reader}" LOGIN NOINHERIT NOCREATEROLE CONNECTION LIMIT ${CONNECTION_LIMIT} ${password}`);
      }
      // SET, so the reader can take the company's role for the statement; not INHERIT, so the
      // reader on its own (role none) has none of the company's privileges.
      await client.query(`GRANT "${scope.role}" TO "${reader}" WITH INHERIT FALSE, SET TRUE`);
      // CONNECT is one row for the whole database (its ACL), so two readers' grants at once are two
      // updates of that row, and Postgres fails the second ("tuple concurrently updated"): the first
      // calls of two companies after a start. Granted only when missing, and one at a time.
      const connects = (await client.query<{ ok: boolean }>("SELECT has_database_privilege($1, current_database(), 'CONNECT') AS ok", [reader])).rows[0]?.ok === true;
      if (!connects) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('kyoube-apps sql readers: connect on the database'))");
        await client.query(`DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), '${reader}'); END $$`);
      }
      await this.check(client, scope, reader);
      await client.query("COMMIT");
    } catch (error) {
      failed = error;
      await client.query("ROLLBACK").catch(() => {});
    } finally {
      client.release(failed instanceof Error ? failed : undefined);
    }
    if (failed !== undefined) throw failed;
  }

  private async check(client: pg.PoolClient, scope: CompanyScope, reader: string): Promise<void> {
    const { rows } = await client.query<{ name: string; login: boolean; powers: string[]; member_of: string[] }>(
      `SELECT r.rolname::text AS name, r.rolcanlogin AS login,
              array_remove(ARRAY[CASE WHEN r.rolsuper THEN 'SUPERUSER' END, CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END,
                                 CASE WHEN r.rolcreatedb THEN 'CREATEDB' END, CASE WHEN r.rolreplication THEN 'REPLICATION' END,
                                 CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END, CASE WHEN r.rolinherit THEN 'INHERIT' END], NULL) AS powers,
              coalesce((SELECT array_agg(g.rolname::text || CASE WHEN m.inherit_option THEN ' (inherited)' ELSE '' END ORDER BY g.rolname)
                          FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid), '{}') AS member_of
         FROM pg_roles r WHERE r.rolname = ANY($1::text[])`,
      [[scope.role, reader]],
    );
    const company = rows.find((row) => row.name === scope.role);
    const own = rows.find((row) => row.name === reader);
    const wrong: string[] = [];
    if (!company) wrong.push(`${scope.role} does not exist`);
    else {
      if (company.login) wrong.push(`${scope.role} can log in`);
      // The company role is created NOINHERIT; INHERIT would matter only together with a
      // membership, and any membership is refused below.
      const powers = company.powers.filter((power) => power !== "INHERIT");
      if (powers.length > 0) wrong.push(`${scope.role} has ${powers.join(", ")}`);
      for (const role of company.member_of) wrong.push(`${scope.role} is a member of ${role}`);
    }
    if (!own) wrong.push(`${reader} does not exist`);
    else {
      if (own.powers.length > 0) wrong.push(`${reader} has ${own.powers.join(", ")}`);
      for (const role of own.member_of) if (role !== scope.role) wrong.push(`${reader} is a member of ${role}`);
      if (!own.member_of.includes(scope.role)) wrong.push(`${reader} is not a member of ${scope.role} (or inherits it)`);
    }
    if (wrong.length > 0) {
      throw new Error(`sql_select will not run for company ${scope.companyId}: ${wrong.join("; ")}. Run kyoube doctor.`);
    }
  }
}
