import type pg from "pg";
import { withPg } from "./pg.js";
import type { Check } from "./commands/doctor.js";

/**
 * The Apps plugin's database (the `kyoube` database, KYOUBE_DATABASE_URL) as sql_select's isolation
 * needs it (1.19.0, SECURITY.md "Read-only SQL").
 *
 * The plugin itself runs each caller's statement in a session of the company's own reader role
 * (plugins/kyoube-apps/src/db/sql-reader.ts). This adds what only a superuser can do, and the
 * plugin's login role is not one: built-in functions belong to the bootstrap superuser, so only a
 * superuser can take EXECUTE on them away from PUBLIC. `kyoube harden-apps-db` runs at every start,
 * before the server, with the core's DATABASE_URL (the cluster's superuser in the shipped compose
 * file), and revokes from PUBLIC, in the kyoube database only, the built-in functions below. The
 * login role is granted each one back first, in the same transaction, so the plugin's own code
 * (advisory locks, kyoube_meta's bigserial columns) never loses one, and a company's role or
 * reader can call none of them, from a statement or from SQL a statement hands to another function.
 *
 * The list was taken from pg_proc on Postgres 17: every function PUBLIC may run that is not on
 * sql_select's allowlist and runs SQL it is given, reads every table it may see, changes the
 * session or the server, waits, locks, signals or notifies another session, or writes (WAL, a
 * large object, a sequence, an index summary) even in a read-only transaction. The rest of what
 * PUBLIC may run reads only (settings, sizes, statistics, privileges) or checks a privilege of its
 * own (replication, binary upgrade, superuser); SECURITY.md lists what that still shows.
 *
 * Two things the start step leaves as Postgres makes them, and checks: PUBLIC's TEMPORARY on the
 * database and its USAGE on the language sql. sql_select's third layer has Postgres analyse every
 * statement as the body of a temporary function before it runs (plugins/kyoube-apps/src/db/sql-probe.ts),
 * which needs both; without them sql_select refuses every call, and so it does on a Postgres major
 * version its judge does not know (SQL_JUDGE_POSTGRES_MAJORS). Doctor's line says which holds.
 */
export const REVOKED_FUNCTION_NAMES: readonly string[] = [
  // Change the session's settings, the role among them.
  "set_config",
  // Run SQL they are given, or every table the caller may read.
  "query_to_xml", "query_to_xml_and_xmlschema", "query_to_xmlschema",
  "cursor_to_xml", "cursor_to_xmlschema",
  "table_to_xml", "table_to_xml_and_xmlschema", "table_to_xmlschema",
  "schema_to_xml", "schema_to_xml_and_xmlschema", "schema_to_xmlschema",
  "database_to_xml", "database_to_xml_and_xmlschema", "database_to_xmlschema",
  "ts_stat",
  // Wait, or hold a lock other sessions wait on.
  "pg_sleep", "pg_sleep_for", "pg_sleep_until",
  "pg_advisory_lock", "pg_advisory_lock_shared", "pg_advisory_unlock", "pg_advisory_unlock_shared", "pg_advisory_unlock_all",
  "pg_advisory_xact_lock", "pg_advisory_xact_lock_shared",
  "pg_try_advisory_lock", "pg_try_advisory_lock_shared", "pg_try_advisory_xact_lock", "pg_try_advisory_xact_lock_shared",
  // Reach other sessions.
  "pg_cancel_backend", "pg_terminate_backend", "pg_notify", "pg_export_snapshot",
  // Write, some of them in a read-only transaction too (pg_logical_emit_message, pg_notify).
  "pg_logical_emit_message", "nextval", "setval",
  "lo_creat", "lo_create", "lo_from_bytea", "lo_open", "lo_close", "lo_get", "lo_put", "loread", "lowrite",
  "lo_lseek", "lo_lseek64", "lo_tell", "lo_tell64", "lo_truncate", "lo_truncate64", "lo_unlink",
  "brin_summarize_new_values", "brin_summarize_range", "brin_desummarize_range", "gin_clean_pending_list",
];
/** One overload only: ts_rewrite(tsquery, text) runs the query it is given; the other overloads do not. */
export const REVOKED_FUNCTION_SIGNATURES: readonly string[] = ["ts_rewrite(tsquery,text)"];

/** Every overload of the functions above that this server has, as `pg_catalog.name(args)`. */
export const REVOKED_FUNCTIONS_SQL =
  "SELECT 'pg_catalog.' || p.oid::regprocedure::text AS fn, " +
  "(p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public " +
  "FROM pg_proc p WHERE p.pronamespace = 'pg_catalog'::regnamespace " +
  "AND (p.proname = ANY($1::text[]) OR replace(p.oid::regprocedure::text, ' ', '') = ANY($2::text[])) ORDER BY 1";

/**
 * The Postgres major versions sql_select's judge reads a statement's analysed tree on: the plugin's
 * own list (plugins/kyoube-apps/src/data/sql-judge.ts SUPPORTED_POSTGRES_MAJORS), which this package
 * cannot import; tests/apps-db.spec.ts holds the two equal.
 */
export const SQL_JUDGE_POSTGRES_MAJORS: readonly number[] = [16, 17];

/** The server's version, and whether PUBLIC holds what the probe needs in this database. */
const JUDGE_SQL =
  "SELECT current_setting('server_version_num')::int AS version, current_setting('server_version') AS name, current_database()::text AS database, " +
  "has_database_privilege('public', current_database(), 'TEMPORARY') AS temp, has_language_privilege('public', 'sql', 'USAGE') AS sql";

interface JudgeRow { version: number; name: string; database: string; temp: boolean; sql: boolean }

/**
 * Why sql_select's check of every statement cannot run in this database, as plain sentences (none
 * when it can), and the server's version as it names itself.
 */
export async function judgeProblems(client: AppsDbClient): Promise<{ problems: string[]; version: string }> {
  const row = (await client.query<JudgeRow>(JUDGE_SQL)).rows[0];
  if (!row) return { problems: ["the server did not say which Postgres version it is, so sql_select's check of every statement cannot be confirmed"], version: "?" };
  const problems: string[] = [];
  const major = Math.floor(Number(row.version) / 10000);
  if (!SQL_JUDGE_POSTGRES_MAJORS.includes(major)) {
    problems.push(`this database runs Postgres ${row.name}, and sql_select can check statements against Postgres's own analysis on Postgres ${SQL_JUDGE_POSTGRES_MAJORS.join(" and ")} only: it refuses every call until the database runs one of those or KyoubeAI is updated to a release that supports ${major} (docs/upgrading.md)`);
  }
  if (!row.temp) {
    problems.push(`PUBLIC may not create temporary objects in ${row.database}, which sql_select's check of every statement needs: it refuses every call until a superuser runs GRANT TEMPORARY ON DATABASE ${quoteIdent(row.database)} TO PUBLIC`);
  }
  if (!row.sql) {
    problems.push("PUBLIC may not use the language sql, which sql_select's check of every statement needs: it refuses every call until a superuser runs GRANT USAGE ON LANGUAGE sql TO PUBLIC");
  }
  return { problems, version: row.name };
}

/** The subset of a pool these need; a test passes a fake. */
export interface AppsDbClient {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** The kyoube database's name and login role, from KYOUBE_DATABASE_URL. */
export function appsDatabase(kyoubeUrl: string): { database: string; loginRole: string } {
  const url = new URL(kyoubeUrl);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  const loginRole = decodeURIComponent(url.username);
  if (!database || !loginRole) throw new Error("KYOUBE_DATABASE_URL names no database or no user");
  return { database, loginRole };
}

/** DATABASE_URL (the core's, a superuser's), pointed at the kyoube database instead. */
export function superuserUrlForAppsDb(coreUrl: string, database: string): string {
  const url = new URL(coreUrl);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

/**
 * Grants every function above to `loginRole` and then revokes it from PUBLIC, in one transaction
 * (so `client` must be one connection: withPg's pool has exactly one).
 * Idempotent; touches only pg_proc's ACLs, so no table is locked. Returns how many functions it
 * holds back from PUBLIC.
 */
export async function hardenAppsDb(client: AppsDbClient, loginRole: string): Promise<number> {
  const superuser = (await client.query<{ s: boolean }>("SELECT rolsuper AS s FROM pg_roles WHERE rolname = current_user")).rows[0]?.s === true;
  if (!superuser) throw new Error("DATABASE_URL's role is not a superuser, and only a superuser can revoke a built-in function from PUBLIC");
  const exists = (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1", [loginRole])).rows[0]?.n === 1;
  if (!exists) throw new Error(`the kyoube database's login role ${loginRole} does not exist`);
  const fns = (await client.query<{ fn: string }>(REVOKED_FUNCTIONS_SQL, [REVOKED_FUNCTION_NAMES, REVOKED_FUNCTION_SIGNATURES])).rows.map((row) => row.fn);
  if (fns.length === 0) throw new Error("found none of the functions to revoke; is this a Postgres server?");
  await client.query("BEGIN");
  try {
    // The login role first: at no point is a function revoked from PUBLIC that the plugin's own
    // code (which runs as the login role) has not been granted directly.
    await client.query(`GRANT EXECUTE ON FUNCTION ${fns.join(", ")} TO ${quoteIdent(loginRole)}`);
    await client.query(`REVOKE EXECUTE ON FUNCTION ${fns.join(", ")} FROM PUBLIC`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
  return fns.length;
}

/** sql_select's reader roles (plugins/kyoube-apps/src/db/sql-reader.ts) that have a password. pg_authid: a superuser's only. */
const READERS_WITH_A_PASSWORD_SQL =
  "SELECT rolname::text AS name FROM pg_authid WHERE rolname ~ '^kyoube_r_[0-9a-f]{32}$' AND rolpassword IS NOT NULL ORDER BY 1";

/**
 * Removes the password of every sql_select reader role. The plugin derives each reader's password
 * from KYOUBE_DB_PASSWORD and sets it when a process first provisions that reader, so at every
 * start this leaves no reader with a password derived from a secret the deployment no longer uses
 * (a rotated KYOUBE_DB_PASSWORD, SECURITY.md "Secrets and rotation"). Returns how many it removed.
 */
export async function clearReaderPasswords(client: AppsDbClient): Promise<number> {
  const readers = (await client.query<{ name: string }>(READERS_WITH_A_PASSWORD_SQL)).rows.map((row) => row.name);
  for (const name of readers) await client.query(`ALTER ROLE ${quoteIdent(name)} PASSWORD NULL`);
  return readers.length;
}

export interface HardenDeps {
  log(line: string): void;
  connect<T>(url: string, fn: (client: AppsDbClient) => Promise<T>): Promise<T>;
}

/**
 * `kyoube harden-apps-db`, run by the entrypoint before the server starts: revokes the functions
 * above from PUBLIC, then removes every reader's password (clearReaderPasswords). Never fails the
 * start: on a failure it logs one line, and `kyoube doctor`'s "apps sql isolation" line fails until
 * a start revokes the functions.
 */
export async function runHardenAppsDb(env: NodeJS.ProcessEnv, overrides: Partial<HardenDeps> = {}): Promise<number> {
  const deps: HardenDeps = {
    log: (line) => console.log(line),
    connect: (url, fn) => withPg(url, (pool) => fn(pool)),
    ...overrides,
  };
  try {
    const kyoubeUrl = env.KYOUBE_DATABASE_URL?.trim();
    const coreUrl = env.DATABASE_URL?.trim();
    if (!kyoubeUrl || !coreUrl) throw new Error("DATABASE_URL and KYOUBE_DATABASE_URL must both be set");
    const { database, loginRole } = appsDatabase(kyoubeUrl);
    await deps.connect(superuserUrlForAppsDb(coreUrl, database), async (client) => {
      const count = await hardenAppsDb(client, loginRole);
      deps.log(`kyoube: apps database: ${count} built-in functions sql_select must not reach are revoked from PUBLIC in ${database} (the login role ${loginRole} keeps them)`);
      // What sql_select's check of every statement needs is left as Postgres makes it, and said when it is not there.
      try {
        const { problems, version } = await judgeProblems(client);
        if (problems.length === 0) deps.log(`kyoube: apps database: sql_select checks every statement against Postgres's own analysis of it (Postgres ${version})`);
        else for (const problem of problems) deps.log(`kyoube: apps database: ${problem}`);
      } catch (error) {
        deps.log(`kyoube: apps database: could not confirm that sql_select can check statements here (${error instanceof Error ? error.message : String(error)}); \`kyoube doctor\` says`);
      }
      try {
        const cleared = await clearReaderPasswords(client);
        deps.log(`kyoube: apps database: removed the passwords of ${cleared} sql_select reader roles; each gets the one derived from KYOUBE_DB_PASSWORD at its company's next sql_select`);
      } catch (error) {
        deps.log(`kyoube: apps database: could not remove the sql_select readers' passwords (${error instanceof Error ? error.message : String(error)}); a reader keeps its old password until its company's next sql_select`);
      }
    });
  } catch (error) {
    deps.log(`kyoube: apps database: could not revoke built-in functions from PUBLIC (${error instanceof Error ? error.message : String(error)}); sql_select still runs as each company's reader role, and \`kyoube doctor\` fails its "apps sql isolation" line until a start succeeds`);
  }
  return 0;
}

const ROLES_SQL =
  "SELECT r.rolname::text AS name, r.rolcanlogin AS login, " +
  "array_remove(ARRAY[CASE WHEN r.rolsuper THEN 'SUPERUSER' END, CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END, CASE WHEN r.rolcreatedb THEN 'CREATEDB' END, " +
  "CASE WHEN r.rolreplication THEN 'REPLICATION' END, CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END], NULL) AS powers, " +
  "coalesce((SELECT array_agg(g.rolname::text || CASE WHEN m.inherit_option THEN ' (inherited)' ELSE '' END ORDER BY g.rolname) " +
  "FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid), '{}') AS member_of " +
  "FROM pg_roles r WHERE r.rolname ~ '^kyoube_[cr]_[0-9a-f]{32}$' ORDER BY 1";

/** Every company role or reader with USAGE or CREATE on a schema that is not its company's own (the reader has none at all). */
const SCHEMA_GRANTS_SQL =
  "SELECT r.rolname::text AS role, n.nspname::text AS schema FROM pg_roles r CROSS JOIN pg_namespace n " +
  "WHERE r.rolname ~ '^kyoube_[cr]_[0-9a-f]{32}$' AND (n.nspname ~ '^c_[0-9a-f]{32}$' OR n.nspname = 'kyoube_meta') " +
  "AND r.rolname <> 'kyoube_c_' || substr(n.nspname, 3) " +
  "AND (has_schema_privilege(r.oid, n.oid, 'USAGE') OR has_schema_privilege(r.oid, n.oid, 'CREATE')) ORDER BY 1, 2 LIMIT 50";

interface RoleRow { name: string; login: boolean; powers: string[]; member_of: string[] }

/** What is wrong with the company roles and readers, as plain sentences. */
export function roleProblems(rows: RoleRow[]): string[] {
  const problems: string[] = [];
  for (const row of rows) {
    const hex = row.name.slice("kyoube_c_".length);
    if (row.name.startsWith("kyoube_c_")) {
      if (row.login) problems.push(`${row.name} can log in`);
      for (const power of row.powers) problems.push(`${row.name} has ${power}`);
      for (const role of row.member_of) problems.push(`${row.name} is a member of ${role}`);
    } else {
      const company = `kyoube_c_${hex}`;
      for (const power of row.powers) problems.push(`${row.name} has ${power}`);
      for (const role of row.member_of) if (role !== company) problems.push(`${row.name} is a member of ${role}`);
    }
  }
  return problems;
}

function listed(items: string[], max = 5): string {
  return items.length <= max ? items.join("; ") : `${items.slice(0, max).join("; ")}; and ${items.length - max} more`;
}

/**
 * Doctor's "apps sql isolation" line, read as the login role: fails when a built-in function
 * above is still PUBLIC's in the kyoube database, when a company role can log in or belongs to
 * another role, when a reader holds more than its own company's role (and that without
 * inheriting it), when either kind has any privilege on another company's schema or on
 * kyoube_meta, or when sql_select's check of every statement cannot run here (a Postgres major
 * version its judge does not know, or PUBLIC without TEMPORARY on the database or USAGE on the
 * language sql). When it passes it says that the check is active, and on which version.
 */
export async function appsSqlIsolationCheck(client: AppsDbClient): Promise<Check> {
  const name = "apps sql isolation";
  const ready = (await client.query<{ ready: boolean }>("SELECT to_regnamespace('kyoube_meta') IS NOT NULL AS ready")).rows[0]?.ready === true;
  if (!ready) return { name, ok: true, detail: "no Apps data yet (the plugin has not started)" };
  const functions = (await client.query<{ fn: string; public: boolean }>(REVOKED_FUNCTIONS_SQL, [REVOKED_FUNCTION_NAMES, REVOKED_FUNCTION_SIGNATURES])).rows;
  // In the list's order, so the line names set_config and query_to_xml first.
  const rank = (fn: string): number => { const index = REVOKED_FUNCTION_NAMES.indexOf(fn.replace(/\(.*$/, "")); return index < 0 ? REVOKED_FUNCTION_NAMES.length : index; };
  const open = functions.filter((row) => row.public).map((row) => row.fn.replace(/^pg_catalog\./, "")).sort((x, y) => rank(x) - rank(y) || x.localeCompare(y));
  const roles = (await client.query<RoleRow>(ROLES_SQL)).rows;
  const grants = (await client.query<{ role: string; schema: string }>(SCHEMA_GRANTS_SQL)).rows.map((row) => `${row.role} may use schema ${row.schema}`);
  const problems = [...roleProblems(roles), ...grants];
  const judge = await judgeProblems(client);
  const failures: string[] = [];
  if (open.length > 0) {
    failures.push(`${open.length} built-in functions sql_select must not reach are still PUBLIC's in this database (${listed(open, 3)}): the start step \`kyoube harden-apps-db\` has not run or could not (it needs DATABASE_URL's superuser; see the app container's log), so restart the app container`);
  }
  if (problems.length > 0) failures.push(`roles hold more than KyoubeAI grants them, so sql_select refuses to run for those companies: ${listed(problems)}`);
  failures.push(...judge.problems);
  if (failures.length > 0) return { name, ok: false, detail: failures.join(". ") };
  const companies = roles.filter((row) => row.name.startsWith("kyoube_c_")).length;
  const readers = roles.length - companies;
  return { name, ok: true, detail: `${functions.length} built-in functions revoked from PUBLIC; ${companies} company roles, ${readers} readers (made at each company's first sql_select), none with more than its own company; every statement is checked against Postgres's own analysis of it (Postgres ${judge.version})` };
}

/** Doctor's line, with the connection; an error reading the database fails the line. */
export async function appsSqlIsolationDoctorCheck(kyoubeUrl: string, connect: HardenDeps["connect"] = (url, fn) => withPg(url, (pool) => fn(pool))): Promise<Check> {
  try {
    return await connect(kyoubeUrl, (client) => appsSqlIsolationCheck(client));
  } catch (error) {
    return { name: "apps sql isolation", ok: false, detail: `could not read the kyoube database (${error instanceof Error ? error.message : String(error)})` };
  }
}
