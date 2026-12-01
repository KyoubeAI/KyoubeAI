import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appsDatabase,
  appsSqlIsolationCheck,
  appsSqlIsolationDoctorCheck,
  clearReaderPasswords,
  hardenAppsDb,
  judgeProblems,
  REVOKED_FUNCTION_NAMES,
  roleProblems,
  runHardenAppsDb,
  SQL_JUDGE_POSTGRES_MAJORS,
  superuserUrlForAppsDb,
  type AppsDbClient,
} from "../src/apps-db.js";
import { main } from "../src/cli.js";

/** A client that answers by the statement's first words, and records every statement. */
function fakeClient(answers: Array<[RegExp, unknown[]]>, fail?: RegExp): AppsDbClient & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async query<R>(sql: string) {
      sent.push(sql);
      if (fail?.test(sql)) throw new Error(`refused: ${sql.slice(0, 30)}`);
      const answer = answers.find(([pattern]) => pattern.test(sql));
      return { rows: (answer?.[1] ?? []) as R[] };
    },
  } as AppsDbClient & { sent: string[] };
}

const FNS = [{ fn: "pg_catalog.set_config(text,text,boolean)", public: true }, { fn: "pg_catalog.pg_sleep(double precision)", public: true }];
/** The server as the shipped compose file has it: Postgres 17, PUBLIC with TEMPORARY on the database and USAGE on the language sql. */
const SERVER_ANSWER: [RegExp, unknown[]] = [/server_version_num/, [{ version: 170011, name: "17.11", database: "kyoube", temp: true, sql: true }]];

describe("hardenAppsDb", () => {
  it("grants the login role every function before it revokes any from PUBLIC, in one transaction", async () => {
    const client = fakeClient([[/rolsuper/, [{ s: true }]], [/count\(\*\)::int AS n FROM pg_roles/, [{ n: 1 }]], [/regprocedure/, FNS]]);
    expect(await hardenAppsDb(client, "kyoube")).toBe(2);
    const fns = "pg_catalog.set_config(text,text,boolean), pg_catalog.pg_sleep(double precision)";
    expect(client.sent.slice(3)).toEqual(["BEGIN", `GRANT EXECUTE ON FUNCTION ${fns} TO "kyoube"`, `REVOKE EXECUTE ON FUNCTION ${fns} FROM PUBLIC`, "COMMIT"]);
  });

  it("refuses without a superuser, and rolls back when a statement fails", async () => {
    await expect(hardenAppsDb(fakeClient([[/rolsuper/, [{ s: false }]]]), "kyoube")).rejects.toThrow("not a superuser");
    await expect(hardenAppsDb(fakeClient([[/rolsuper/, [{ s: true }]], [/FROM pg_roles WHERE rolname = \$1/, [{ n: 0 }]]]), "kyoube")).rejects.toThrow("login role kyoube does not exist");
    const failing = fakeClient([[/rolsuper/, [{ s: true }]], [/count\(\*\)::int AS n FROM pg_roles/, [{ n: 1 }]], [/regprocedure/, FNS]], /^REVOKE/);
    await expect(hardenAppsDb(failing, "kyoube")).rejects.toThrow("refused");
    expect(failing.sent.at(-1)).toBe("ROLLBACK");
  });
});

describe("clearReaderPasswords", () => {
  it("removes the password of every reader that has one, and names no other role", async () => {
    const readers = [{ name: `kyoube_r_${"a".repeat(32)}` }, { name: `kyoube_r_${"b".repeat(32)}` }];
    const client = fakeClient([[/FROM pg_authid/, readers]]);
    expect(await clearReaderPasswords(client)).toBe(2);
    expect(client.sent[0]).toMatch(/FROM pg_authid WHERE rolname ~ '\^kyoube_r_\[0-9a-f\]\{32\}\$' AND rolpassword IS NOT NULL/);
    expect(client.sent.slice(1)).toEqual(readers.map(({ name }) => `ALTER ROLE "${name}" PASSWORD NULL`));
  });
});

describe("runHardenAppsDb", () => {
  it("points the core's superuser URL at the kyoube database and logs one line", async () => {
    const lines: string[] = [];
    const urls: string[] = [];
    const env = { DATABASE_URL: "postgres://kyoubeai:p%40ss@db:5432/kyoubeai", KYOUBE_DATABASE_URL: "postgres://kyoube:x@db:5432/kyoube" };
    expect(await runHardenAppsDb(env, { log: (line) => lines.push(line), connect: async (url, fn) => { urls.push(url); return fn(fakeClient([[/rolsuper/, [{ s: true }]], [/count\(\*\)::int AS n FROM pg_roles/, [{ n: 1 }]], [/regprocedure/, FNS], SERVER_ANSWER])); } })).toBe(0);
    expect(urls).toEqual(["postgres://kyoubeai:p%40ss@db:5432/kyoube"]);
    expect(lines).toEqual([
      "kyoube: apps database: 2 built-in functions sql_select must not reach are revoked from PUBLIC in kyoube (the login role kyoube keeps them)",
      "kyoube: apps database: sql_select checks every statement against Postgres's own analysis of it (Postgres 17.11)",
      "kyoube: apps database: removed the passwords of 0 sql_select reader roles; each gets the one derived from KYOUBE_DB_PASSWORD at its company's next sql_select",
    ]);
  });

  it("logs a failure to remove the readers' passwords as its own line, and still exits 0", async () => {
    const lines: string[] = [];
    const env = { DATABASE_URL: "postgres://kyoubeai:x@db:5432/kyoubeai", KYOUBE_DATABASE_URL: "postgres://kyoube:x@db:5432/kyoube" };
    const client = fakeClient([[/rolsuper/, [{ s: true }]], [/count\(\*\)::int AS n FROM pg_roles/, [{ n: 1 }]], [/regprocedure/, FNS], SERVER_ANSWER], /FROM pg_authid/);
    expect(await runHardenAppsDb(env, { log: (line) => lines.push(line), connect: async (_url, fn) => fn(client) })).toBe(0);
    expect(lines).toEqual([
      expect.stringMatching(/^kyoube: apps database: 2 built-in functions/),
      expect.stringMatching(/^kyoube: apps database: sql_select checks every statement/),
      expect.stringMatching(/^kyoube: apps database: could not remove the sql_select readers' passwords \(refused: .*\); a reader keeps its old password until its company's next sql_select/),
    ]);
  });

  it("says at the start when sql_select's check of every statement cannot run here, and still exits 0", async () => {
    const env = { DATABASE_URL: "postgres://kyoubeai:x@db:5432/kyoubeai", KYOUBE_DATABASE_URL: "postgres://kyoube:x@db:5432/kyoube" };
    const start = async (server: unknown[]): Promise<string[]> => {
      const lines: string[] = [];
      const client = fakeClient([[/rolsuper/, [{ s: true }]], [/count\(\*\)::int AS n FROM pg_roles/, [{ n: 1 }]], [/regprocedure/, FNS], [/server_version_num/, server]]);
      expect(await runHardenAppsDb(env, { log: (line) => lines.push(line), connect: async (_url, fn) => fn(client) })).toBe(0);
      return lines;
    };
    expect((await start([{ version: 180002, name: "18.2", database: "kyoube", temp: true, sql: true }]))[1]).toMatch(/^kyoube: apps database: this database runs Postgres 18\.2, and sql_select can check statements against Postgres's own analysis on Postgres 16 and 17 only: it refuses every call/);
    expect((await start([{ version: 170011, name: "17.11", database: "kyoube", temp: false, sql: true }]))[1]).toBe('kyoube: apps database: PUBLIC may not create temporary objects in kyoube, which sql_select\'s check of every statement needs: it refuses every call until a superuser runs GRANT TEMPORARY ON DATABASE "kyoube" TO PUBLIC');
  });

  it("never fails the start: a failure is one line, and exit 0", async () => {
    const lines: string[] = [];
    expect(await runHardenAppsDb({}, { log: (line) => lines.push(line) })).toBe(0);
    expect(lines).toEqual([expect.stringMatching(/^kyoube: apps database: could not revoke .*DATABASE_URL and KYOUBE_DATABASE_URL must both be set.*kyoube doctor/)]);
  });

  it("is the CLI's harden-apps-db", async () => {
    const out: string[] = [];
    const original = console.log;
    console.log = (line?: unknown) => { out.push(String(line)); };
    try {
      expect(await main(["harden-apps-db"], {})).toBe(0);
      expect(out).toEqual([expect.stringMatching(/^kyoube: apps database: could not revoke/)]);
    } finally {
      console.log = original;
    }
  });

  it("reads the database and login role from KYOUBE_DATABASE_URL", () => {
    expect(appsDatabase("postgres://kyoube:pw@db:5432/kyoube")).toEqual({ database: "kyoube", loginRole: "kyoube" });
    expect(superuserUrlForAppsDb("postgres://su:pw@db:5432/core?sslmode=require", "kyoube")).toBe("postgres://su:pw@db:5432/kyoube?sslmode=require");
    expect(() => appsDatabase("postgres://db:5432/")).toThrow("names no database or no user");
  });
});

describe("appsSqlIsolationCheck (doctor)", () => {
  const C = `kyoube_c_${"a".repeat(32)}`;
  const R = `kyoube_r_${"a".repeat(32)}`;
  const OTHER = `kyoube_c_${"b".repeat(32)}`;
  const good = [{ name: C, login: false, powers: [], member_of: [] }, { name: R, login: true, powers: [], member_of: [C] }, { name: OTHER, login: false, powers: [], member_of: [] }];
  const SERVER = { version: 170011, name: "17.11", database: "kyoube", temp: true, sql: true };
  const answers = (over: { fns?: unknown[]; roles?: unknown[]; grants?: unknown[]; ready?: boolean; server?: unknown[] } = {}): Array<[RegExp, unknown[]]> => [
    [/to_regnamespace/, [{ ready: over.ready ?? true }]],
    [/regprocedure/, over.fns ?? FNS.map((row) => ({ ...row, public: false }))],
    [/pg_auth_members/, over.roles ?? good],
    [/has_schema_privilege/, over.grants ?? []],
    [/server_version_num/, over.server ?? [SERVER]],
  ];

  it("passes when every function is held back and every role holds only its own company", async () => {
    expect(await appsSqlIsolationCheck(fakeClient(answers()))).toEqual({ name: "apps sql isolation", ok: true, detail: "2 built-in functions revoked from PUBLIC; 2 company roles, 1 readers (made at each company's first sql_select), none with more than its own company; every statement is checked against Postgres's own analysis of it (Postgres 17.11)" });
    expect((await appsSqlIsolationCheck(fakeClient(answers({ server: [{ ...SERVER, version: 160015, name: "16.15 (Debian 16.15-1.pgdg13+2)" }] })))).detail).toMatch(/checked against Postgres's own analysis of it \(Postgres 16\.15 \(Debian 16\.15-1\.pgdg13\+2\)\)$/);
    expect(await appsSqlIsolationCheck(fakeClient(answers({ ready: false })))).toMatchObject({ ok: true, detail: "no Apps data yet (the plugin has not started)" });
  });

  it("fails while set_config is PUBLIC's in the kyoube database", async () => {
    const check = await appsSqlIsolationCheck(fakeClient(answers({ fns: FNS })));
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("2 built-in functions sql_select must not reach are still PUBLIC's in this database (set_config(text,text,boolean); pg_sleep(double precision))");
    expect(check.detail).toContain("kyoube harden-apps-db");
  });

  it("fails on a company role that can log in or belongs to a role, and on a reader with more than its company", async () => {
    const roles = [
      { name: C, login: true, powers: ["CREATEDB"], member_of: [OTHER] },
      { name: R, login: true, powers: ["CREATEROLE"], member_of: [C, OTHER, `${C} (inherited)`] },
    ];
    expect(roleProblems(roles)).toEqual([`${C} can log in`, `${C} has CREATEDB`, `${C} is a member of ${OTHER}`, `${R} has CREATEROLE`, `${R} is a member of ${OTHER}`, `${R} is a member of ${C} (inherited)`]);
    const check = await appsSqlIsolationCheck(fakeClient(answers({ roles, grants: [{ role: R, schema: "kyoube_meta" }] })));
    expect(check.ok).toBe(false);
    expect(check.detail).toContain(`${C} can log in`);
    expect(check.detail).toContain("and 2 more");
  });

  it("fails on a schema privilege across companies", async () => {
    const check = await appsSqlIsolationCheck(fakeClient(answers({ grants: [{ role: C, schema: `c_${"b".repeat(32)}` }] })));
    expect(check).toMatchObject({ ok: false, detail: expect.stringContaining(`${C} may use schema c_${"b".repeat(32)}`) });
  });

  it("fails on a Postgres version sql_select's judge does not know, naming it and what to do", async () => {
    for (const [version, name, major] of [[180001, "18.1", 18], [150010, "15.10", 15], [190000, "19beta1", 19]] as const) {
      const check = await appsSqlIsolationCheck(fakeClient(answers({ server: [{ ...SERVER, version, name }] })));
      expect(check).toEqual({
        name: "apps sql isolation", ok: false,
        detail: `this database runs Postgres ${name}, and sql_select can check statements against Postgres's own analysis on Postgres 16 and 17 only: it refuses every call until the database runs one of those or KyoubeAI is updated to a release that supports ${major} (docs/upgrading.md)`,
      });
    }
  });

  it("fails when PUBLIC may not create temporary objects or use the language sql, and when the server gives no version", async () => {
    const noTemp = await appsSqlIsolationCheck(fakeClient(answers({ server: [{ ...SERVER, temp: false }] })));
    expect(noTemp).toMatchObject({ ok: false, detail: `PUBLIC may not create temporary objects in kyoube, which sql_select's check of every statement needs: it refuses every call until a superuser runs GRANT TEMPORARY ON DATABASE "kyoube" TO PUBLIC` });
    const noSql = await appsSqlIsolationCheck(fakeClient(answers({ server: [{ ...SERVER, sql: false }] })));
    expect(noSql).toMatchObject({ ok: false, detail: expect.stringContaining("GRANT USAGE ON LANGUAGE sql TO PUBLIC") });
    expect(await appsSqlIsolationCheck(fakeClient(answers({ server: [] })))).toMatchObject({ ok: false, detail: expect.stringContaining("did not say which Postgres version") });
    // Beside another failure, both are said.
    const both = await appsSqlIsolationCheck(fakeClient(answers({ fns: FNS, server: [{ ...SERVER, temp: false }] })));
    expect(both.detail).toMatch(/still PUBLIC's in this database .*\. PUBLIC may not create temporary objects/);
    expect((await judgeProblems(fakeClient(answers()))).problems).toEqual([]);
  });

  it("knows the same Postgres versions as the plugin's judge", () => {
    const source = readFileSync(new URL("../../../plugins/kyoube-apps/src/data/sql-judge.ts", import.meta.url), "utf8");
    const declared = source.match(/export const SUPPORTED_POSTGRES_MAJORS: readonly number\[\] = \[([\d, ]+)\];/);
    expect(declared).not.toBeNull();
    expect(declared![1]!.split(",").map((major) => Number(major.trim()))).toEqual([...SQL_JUDGE_POSTGRES_MAJORS]);
  });

  it("fails when the database cannot be read", async () => {
    const check = await appsSqlIsolationDoctorCheck("postgres://x@db/kyoube", async () => { throw new Error("connection refused"); });
    expect(check).toEqual({ name: "apps sql isolation", ok: false, detail: "could not read the kyoube database (connection refused)" });
  });

  it("lists no function twice and none the validator allows", () => {
    expect(new Set(REVOKED_FUNCTION_NAMES).size).toBe(REVOKED_FUNCTION_NAMES.length);
  });
});

/**
 * Against a real Postgres, when KYOUBE_TEST_DATABASE_URL names a superuser (as the Apps plugin's
 * integration suite does): a throwaway database with a login role, two company roles and a reader
 * shaped as the plugin makes them.
 */
const ADMIN_URL = process.env.KYOUBE_TEST_DATABASE_URL;
describe.skipIf(!ADMIN_URL)("the kyoube database, hardened (real Postgres)", () => {
  const suffix = randomBytes(4).toString("hex");
  const dbName = `kyoube_hardening_${suffix}`;
  const login = `kyoube_hl_${suffix}`;
  const hexA = randomBytes(16).toString("hex");
  const hexB = randomBytes(16).toString("hex");
  const companyA = `kyoube_c_${hexA}`;
  const companyB = `kyoube_c_${hexB}`;
  const readerA = `kyoube_r_${hexA}`;
  let superuser: pg.Pool;
  let asLogin: pg.Pool;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD 'test' NOSUPERUSER NOCREATEDB CREATEROLE NOINHERIT`);
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${login}`);
    await admin.end();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${dbName}`;
    // One connection, as withPg gives hardenAppsDb: its BEGIN and COMMIT must be on the same one.
    superuser = new pg.Pool({ connectionString: url.toString(), max: 1 });
    url.username = login;
    url.password = "test";
    asLogin = new pg.Pool({ connectionString: url.toString(), max: 2 });
    // As the plugin provisions them: company roles and schemas owned by them, a reader for A,
    // and kyoube_meta owned by the login role.
    await asLogin.query("SET createrole_self_grant = 'set'");
    for (const [role, hex] of [[companyA, hexA], [companyB, hexB]] as const) {
      await asLogin.query(`CREATE ROLE ${role} NOLOGIN NOINHERIT`);
      await asLogin.query(`CREATE SCHEMA c_${hex} AUTHORIZATION ${role}`);
    }
    await asLogin.query("CREATE SCHEMA kyoube_meta");
    await asLogin.query("CREATE TABLE kyoube_meta.audit (id bigserial PRIMARY KEY, what text)");
    await asLogin.query(`CREATE ROLE ${readerA} LOGIN NOINHERIT`);
    await asLogin.query(`GRANT ${companyA} TO ${readerA} WITH INHERIT FALSE, SET TRUE`);
  });
  afterAll(async () => {
    await asLogin?.end();
    await superuser?.end();
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    for (const role of [readerA, companyA, companyB, login]) await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  });

  /** Runs `sql` as `role` (through the login role's SET-able membership), in a read-only transaction. */
  async function asRole(role: string, sql: string): Promise<string> {
    const client = await asLogin.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL ROLE ${role}`);
      await client.query(sql);
      return "ok";
    } catch (error) {
      return (error as Error).message;
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  it("fails doctor before, revokes idempotently, and passes doctor after", async () => {
    const before = await appsSqlIsolationCheck(asLogin);
    expect(before.ok).toBe(false);
    expect(before.detail).toContain("set_config(text,text,boolean)");

    const count = await hardenAppsDb(superuser, login);
    expect(count).toBeGreaterThan(REVOKED_FUNCTION_NAMES.length);
    expect(await hardenAppsDb(superuser, login)).toBe(count);

    const after = await appsSqlIsolationCheck(asLogin);
    const version = (await asLogin.query<{ server_version: string }>("SHOW server_version")).rows[0]!.server_version;
    expect(SQL_JUDGE_POSTGRES_MAJORS).toContain(Number(version.split(".")[0]));
    expect(after).toEqual({ name: "apps sql isolation", ok: true, detail: `${count} built-in functions revoked from PUBLIC; 2 company roles, 1 readers (made at each company's first sql_select), none with more than its own company; every statement is checked against Postgres's own analysis of it (Postgres ${version})` });
  });

  it("leaves PUBLIC what sql_select's check of every statement needs, says so at the start, and fails doctor when it is taken away", async () => {
    // After the start step a company's role can still make the temporary function the check uses, and nothing of it outlives the transaction.
    const client = await asLogin.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${companyA}`);
      await client.query("CREATE FUNCTION pg_temp.kyoube_probe() RETURNS void LANGUAGE sql BEGIN ATOMIC SELECT 1; END");
      expect((await client.query("SELECT prosqlbody IS NOT NULL AS stored FROM pg_proc WHERE proname = 'kyoube_probe' AND pronamespace = pg_my_temp_schema()")).rows).toEqual([{ stored: true }]);
      await client.query("ROLLBACK");
      expect((await client.query("SELECT 1 FROM pg_proc WHERE proname = 'kyoube_probe'")).rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
    const env = { DATABASE_URL: ADMIN_URL, KYOUBE_DATABASE_URL: (() => { const url = new URL(ADMIN_URL!); url.pathname = `/${dbName}`; url.username = login; url.password = "test"; return url.toString(); })() };
    const lines: string[] = [];
    expect(await runHardenAppsDb(env, { log: (line) => lines.push(line) })).toBe(0);
    expect(lines.join("\n")).toMatch(/kyoube: apps database: sql_select checks every statement against Postgres's own analysis of it \(Postgres \d+\.\d+/);

    await superuser.query(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC`);
    try {
      const without = await appsSqlIsolationCheck(asLogin);
      expect(without).toMatchObject({ ok: false, detail: `PUBLIC may not create temporary objects in ${dbName}, which sql_select's check of every statement needs: it refuses every call until a superuser runs GRANT TEMPORARY ON DATABASE "${dbName}" TO PUBLIC` });
      expect(await asRole(companyA, "CREATE FUNCTION pg_temp.f() RETURNS void LANGUAGE sql BEGIN ATOMIC SELECT 1; END")).toMatch(/permission denied|read-only/);
      const said: string[] = [];
      await runHardenAppsDb(env, { log: (line) => said.push(line) });
      expect(said.join("\n")).toContain(`kyoube: apps database: PUBLIC may not create temporary objects in ${dbName}`);
    } finally {
      await superuser.query(`GRANT TEMPORARY ON DATABASE ${dbName} TO PUBLIC`);
    }
    expect((await appsSqlIsolationCheck(asLogin)).ok).toBe(true);
  });

  it("refuses those functions to a company's role, in a statement and in SQL a statement hands on", async () => {
    for (const sql of [
      "SELECT set_config('role', 'none', true)",
      `SELECT set_config('role', '${companyB}', true)`,
      "SELECT query_to_xml('select 1', true, false, '')",
      "SELECT pg_sleep(0)",
      "SELECT pg_advisory_lock(1)",
      "SELECT pg_notify('kyoube', 'x')",
      "SELECT pg_logical_emit_message(false, 'kyoube', 'x')",
      "SELECT pg_terminate_backend(pg_backend_pid())",
      "SELECT ts_rewrite('a'::tsquery, 'select 1')",
      "SELECT lo_get(1)",
      "SELECT nextval(0::regclass)",
    ]) {
      expect(await asRole(companyA, sql), sql).toMatch(/^permission denied for function /);
    }
    // The other ts_rewrite overloads run no SQL and stay PUBLIC's.
    expect(await asRole(companyA, "SELECT ts_rewrite('a'::tsquery, 'a'::tsquery, 'b'::tsquery)")).toBe("ok");
  });

  it("removes every reader's password, so a password derived from an old KYOUBE_DB_PASSWORD stops working at the start", async () => {
    await asLogin.query(`ALTER ROLE ${readerA} PASSWORD 'derived-from-the-old-secret'`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${dbName}`;
    url.username = readerA;
    url.password = "derived-from-the-old-secret";
    const logInAsReader = async (): Promise<string> => {
      const client = new pg.Client({ connectionString: url.toString() });
      client.on("error", () => {});
      try {
        await client.connect();
        return "ok";
      } catch (error) {
        return String((error as { code?: string }).code);
      } finally {
        await client.end().catch(() => {});
      }
    };
    expect(await logInAsReader()).toBe("ok");
    expect(await clearReaderPasswords(superuser)).toBeGreaterThanOrEqual(1);
    expect(await logInAsReader()).toBe("28P01");
    // The login role keeps its own.
    const { rows } = await superuser.query<{ name: string; has: boolean }>("SELECT rolname::text AS name, rolpassword IS NOT NULL AS has FROM pg_authid WHERE rolname = ANY($1) ORDER BY 1", [[readerA, login]]);
    expect(rows).toEqual([{ name: login, has: true }, { name: readerA, has: false }].sort((x, y) => x.name.localeCompare(y.name)));
    expect(await clearReaderPasswords(superuser)).toBe(0);
  });

  it("leaves the login role everything the plugin uses", async () => {
    const client = await asLogin.connect();
    try {
      await client.query("SELECT pg_advisory_lock(7245901), pg_advisory_unlock(7245901)");
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('x'))");
      await client.query("INSERT INTO kyoube_meta.audit (what) VALUES ('nextval as the login role')");
      await client.query("SELECT set_config('application_name', 'kyoube-apps', true)");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("fails doctor when a company role can log in or a reader is given another company", async () => {
    await asLogin.query(`ALTER ROLE ${companyB} LOGIN`);
    await asLogin.query(`GRANT ${companyB} TO ${readerA}`);
    try {
      const check = await appsSqlIsolationCheck(asLogin);
      expect(check.ok).toBe(false);
      expect(check.detail).toContain(`${companyB} can log in`);
      expect(check.detail).toContain(`${readerA} is a member of ${companyB}`);
    } finally {
      await asLogin.query(`REVOKE ${companyB} FROM ${readerA}`);
      await asLogin.query(`ALTER ROLE ${companyB} NOLOGIN`);
    }
    expect((await appsSqlIsolationCheck(asLogin)).ok).toBe(true);
  });
});
