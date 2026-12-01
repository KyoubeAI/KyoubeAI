import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import pg, { type Pool, type QueryConfig, type QueryResult } from "pg";
import { DataError } from "../data/errors.js";
import { quoteIdent } from "../data/identifiers.js";
import { roleNameFor, schemaNameFor, type CompanyScope } from "./company-scope.js";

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
 */

/**
 * How long the statement's transaction waits for a lock: behind a schema change of a table it reads
 * (which takes ACCESS EXCLUSIVE), most often. Past it the caller hears a retryable error, well
 * before the statement's own time limit.
 */
const LOCK_TIMEOUT_MS = 2000;

/** How many reader sessions one plugin process opens at a time; further calls wait, by company in turn (ReaderSlots). */
const MAX_CONCURRENT = 4;
/**
 * How long a call waits for one of those sessions before it is answered busy. The core gives a call
 * into the plugin 30 seconds (its host-to-worker RPC, for a tool, the REST route and an action
 * alike) and then answers the caller itself, while the worker carries on. A call given a session
 * needs at most 10 s to log in (the connection timeout), 2 s for a table lock and 5 s for the
 * statement, so with 10 s of waiting it has answered, or been withdrawn from the queue, before the
 * core gives up: a call nobody is waiting for never takes a session.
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

/** Every role the session's role can SET ROLE to, and every role whose privileges it has, other than itself. */
const SESSION_CHECK_SQL =
  "SELECT session_user::text AS s, " +
  "coalesce((SELECT array_agg(rolname::text ORDER BY rolname) FROM pg_roles WHERE rolname <> session_user AND pg_has_role(session_user, oid, 'SET')), '{}') AS can_set, " +
  "coalesce((SELECT array_agg(rolname::text ORDER BY rolname) FROM pg_roles WHERE rolname <> session_user AND pg_has_role(session_user, oid, 'USAGE')), '{}') AS inherits, " +
  "(SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname = session_user) AS powers";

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

/** The statement to run, or how to build it in the session that runs it. */
export type ReaderStatement = string | ((session: ReaderSession) => Promise<string>);

const LOCKED_COLUMNS_SQL =
  "SELECT c.relname::text AS name, a.attname::text AS column FROM pg_catalog.pg_class c " +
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

export class SqlReader {
  private readonly slots: ReaderSlots;
  /** Readers this process has provisioned and logged in as; dropped again when a login fails. */
  private readonly ready = new Map<string, Promise<void>>();
  private readonly secret: string;

  constructor(private readonly pool: Pool, private readonly options: SqlReaderOptions) {
    this.slots = new ReaderSlots(options.maxConcurrent ?? MAX_CONCURRENT, { maxWaitingPerCompany: options.maxWaitingPerCompany ?? MAX_WAITING_PER_COMPANY });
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

  /**
   * Runs `statement` (one statement, as RecordsService.sqlSelect wraps it, or a function that builds
   * it in the session) with `params` as the company, in a read-only transaction of a session of the
   * company's reader. Postgres errors reach the caller unchanged, for mapPgError, except a lock the
   * transaction waited for in vain (55P03) or a deadlock it lost (40P01), each a retryable
   * `provider_unavailable`; a call that could not be given a session in time (ReaderSlots) is
   * answered the same way, without having opened one.
   */
  async select(scope: CompanyScope, statement: ReaderStatement, params: unknown[], opts: { timeoutMs: number }): Promise<QueryResult> {
    if (scope.schema !== schemaNameFor(scope.companyId) || scope.role !== roleNameFor(scope.companyId)) {
      throw new DataError("invalid", `company scope for "${scope.companyId}" does not match its derived schema/role`);
    }
    if (!this.options.connectionString) throw new Error("sql_select needs the database's connection string (KYOUBE_DATABASE_URL) to open its own session");
    const timeout = Math.max(100, Math.floor(opts.timeoutMs));
    // Rejects with a retryable error when no session came free in time: the call then opens none.
    const release = await this.slots.take(scope.companyId, { deadlineMs: this.options.queueDeadlineMs ?? QUEUE_DEADLINE_MS });
    try {
      let client: pg.Client;
      try {
        client = await this.open(scope);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === "string" && NO_SLOT_CODES.has(code)) {
          const why = code === "57P03" ? "the database is starting up or shutting down" : "the database has no free connection";
          throw new DataError("provider_unavailable", `sql_select could not open a database session just now: ${why}; try again in a moment`, { cause: error });
        }
        throw error;
      }
      try {
        return await this.run(client, scope, statement, params, timeout);
      } catch (error) {
        // 55P03: a lock waited for past LOCK_TIMEOUT_MS. 40P01: Postgres ended a deadlock (the call's
        // locks and a schema change's, taken in opposite orders) by cancelling the call.
        const code = (error as { code?: unknown }).code;
        if (code === "55P03" || code === "40P01") {
          throw new DataError("provider_unavailable", "sql_select waited too long for a table it reads, which is being changed just now (a field added, renamed or removed, or the table moved to the trash); try again in a moment", { cause: error });
        }
        throw error;
      } finally {
        await client.end().catch(() => {});
      }
    } finally {
      release();
    }
  }

  private async open(scope: CompanyScope): Promise<pg.Client> {
    const reader = readerRoleFor(scope.companyId);
    let mended = false;
    for (;;) {
      let ready = this.ready.get(scope.companyId);
      if (!ready) {
        ready = this.provision(scope);
        this.ready.set(scope.companyId, ready);
        ready.catch(() => this.ready.delete(scope.companyId));
      }
      await ready;
      try {
        return await this.login(scope, reader);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        // A full server says nothing about the reader: keep it provisioned.
        if (typeof code === "string" && NO_SLOT_CODES.has(code)) throw error;
        this.ready.delete(scope.companyId);
        if (mended || typeof code !== "string" || !MENDABLE_LOGIN_CODES.has(code)) throw error;
        // A password set by another process (or a role dropped or restored since this process
        // provisioned it): provision again, setting the password, and log in once more.
        mended = true;
      }
    }
  }

  private async login(scope: CompanyScope, reader: string): Promise<pg.Client> {
    const url = new URL(this.options.connectionString ?? "");
    url.username = reader;
    url.password = this.passwordFor(reader);
    const client = new pg.Client({ connectionString: url.toString(), application_name: "kyoube-apps-sql", connectionTimeoutMillis: 10_000 });
    client.on("error", () => {});
    await client.connect();
    try {
      // Checked in the session itself, on every call, and not only when the reader was
      // provisioned: the URL could name the server in a way that ignores the user given here (a
      // socket path with a fixed user, say), and a grant made since would otherwise go unseen.
      // Whatever logged in, the statement runs only if the session's role can take exactly the
      // company's role, inherits no role's privileges, and has no attribute beyond LOGIN.
      const row = (await client.query<{ s: string; can_set: string[]; inherits: string[]; powers: boolean }>(SESSION_CHECK_SQL)).rows[0];
      if (row?.s !== reader) throw new Error(`sql_select's session logged in as ${row?.s ?? "nobody"}, not as ${reader}`);
      const wrong = [
        ...row.can_set.filter((role) => role !== scope.role).map((role) => `can take the role ${role}`),
        ...(row.can_set.includes(scope.role) ? [] : [`cannot take the role ${scope.role}`]),
        ...row.inherits.map((role) => `inherits the privileges of ${role}`),
        ...(row.powers ? ["has an attribute beyond LOGIN"] : []),
      ];
      if (wrong.length > 0) throw new Error(`sql_select will not run for company ${scope.companyId}: ${reader} ${wrong.join(", ")}. Run kyoube doctor.`);
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
    return client;
  }

  private async run(client: pg.Client, scope: CompanyScope, statement: ReaderStatement, params: unknown[], timeout: number): Promise<QueryResult> {
    // standard_conforming_strings on: the validator reads a backslash in a plain string as an
    // ordinary character, and Postgres does too only while this is on. pg_temp last, so a temp
    // table can never shadow one of the company's.
    await client.query(
      `BEGIN READ ONLY; SET LOCAL statement_timeout = ${timeout}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}; ` +
        `SET LOCAL standard_conforming_strings = on; SET LOCAL search_path TO "${scope.schema}", pg_temp; SET LOCAL ROLE "${scope.role}"`,
    );
    const session: ReaderSession = {
      lockTables: async (names) => {
        const columns = new Map<string, string[]>();
        if (names.length === 0) return columns;
        await client.query(`LOCK TABLE ${names.map((name) => `"${scope.schema}".${quoteIdent(name)}`).join(", ")} IN ACCESS SHARE MODE`);
        // Read after the lock is granted: Postgres takes a fresh catalog snapshot then, and no
        // schema change of these tables can commit until this transaction ends.
        const rows = (await client.query<{ name: string; column: string | null }>(LOCKED_COLUMNS_SQL, [scope.schema, [...names]])).rows;
        for (const row of rows) {
          const list = columns.get(row.name) ?? [];
          if (row.column !== null) list.push(row.column);
          columns.set(row.name, list);
        }
        return columns;
      },
    };
    const text = typeof statement === "string" ? statement : await statement(session);
    // The extended protocol takes exactly one command, with or without parameters. node-pg has
    // the option; its type definitions do not.
    const result = await client.query({ text, values: params, queryMode: "extended" } as QueryConfig);
    await client.query("COMMIT");
    return result;
  }

  /**
   * Creates the company's reader if it is missing, gives it what it needs and nothing more, and
   * then checks the company's role and the reader as they stand, failing if either holds more.
   * As the login role, on the shared pool, under a lock per reader so that two processes do not
   * race. No table is locked: roles and grants live in the cluster's own catalogs.
   */
  private async provision(scope: CompanyScope): Promise<void> {
    const reader = readerRoleFor(scope.companyId);
    const client = await this.pool.connect();
    let failed: unknown;
    try {
      await client.query("BEGIN");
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
      await client.query(`DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), '${reader}'); END $$`);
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
