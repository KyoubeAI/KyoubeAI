import { writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { assertParsedReadOnlySelect, assertReadOnlySelect } from "../../src/data/sql-select.js";
import { ensureCompany, resetCompanyCache, withCompany, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { readerRoleFor, SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";

/**
 * Layer two of sql_select's isolation (1.19.0), tested with layer one out of the picture: each
 * attack goes to `SqlReader` directly, as the text the validator would have had to let through,
 * and must fail at the database. The matrix at the end runs every attack three ways: through the
 * validator and the executor every release before 1.19.0 used (layer one only), through the
 * reader without the validator (layer two only), and through the tool (both).
 *
 * The reader is a login role of the company's own (`kyoube_r_<hex>`), a member of exactly the
 * company's role and of nothing else. Postgres checks a change of role against the session's
 * login role, so from inside a statement the role can change only to the company's role or to
 * none, which is the reader itself: a role with no privilege on any schema of the database.
 */
const A = "1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a";
const B = "2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b";
const C = "3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c";
const PIN = "OTHER-COMPANY-PIN-9191";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let b: CompanyScope;
let c: CompanyScope;
let records: RecordsService;
let reader: SqlReader;
let schema: SchemaService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-reader.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  reader = new SqlReader(db.pool, { connectionString: db.url });
  records = new RecordsService(db.pool, schema, reader);
  a = await ensureCompany(db.pool, A);
  b = await ensureCompany(db.pool, B);
  c = await ensureCompany(db.pool, C);
  await schema.createTable(a, { name: "deals", fields: [{ name: "title", kind: "text" }, { name: "amount", kind: "decimal" }] }, { kind: "user", id: "u1" });
  await schema.createTable(b, { name: "secrets", fields: [{ name: "pin", kind: "text" }] }, { kind: "user", id: "u2" });
  await schema.createTable(c, { name: "notes", fields: [{ name: "body", kind: "text" }] }, { kind: "user", id: "u3" });
  await records.insert(a, "deals", [{ title: "Big one", amount: 1200.5 }, { title: "Small", amount: 10 }], { kind: "user", id: "u1" });
  await records.insert(b, "secrets", [{ pin: PIN }], { kind: "user", id: "u2" });
  // Every company's reader exists from here on, as after each company's first sql_select.
  for (const scope of [a, b, c]) await reader.select(scope, "SELECT 1 AS one", [], { timeoutMs: 5000 });
}, 60_000);
afterAll(async () => { await db.close(); });

const wrap = (statement: string): string => `SELECT * FROM (\n${statement}\n) AS kyoube_q LIMIT 1001`;

/** The answer, or the error, as plain data, so a refusal and a leak are both visible in one assertion. */
async function settle(promise: Promise<unknown>): Promise<{ ok?: unknown; error?: { code?: string; message?: string } }> {
  try {
    return { ok: await promise };
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return { error: { code: e.code, message: e.message } };
  }
}

/** Layer two alone: the attack goes straight to the reader, as A, with no validator. */
const layerTwo = (sql: string, params: unknown[] = []) => settle(reader.select(a, wrap(sql), params, { timeoutMs: 5000 }));

async function auditCount(): Promise<number> {
  return (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM kyoube_meta.audit")).rows[0]!.n;
}

describe("SqlReader: a statement cannot leave its company at the database (layer two alone)", () => {
  it("runs the statement as the company's reader, in the company's role, read-only", async () => {
    const result = await reader.select(a, wrap("select session_user::text as s, current_user::text as u, current_setting('transaction_read_only') as ro, current_setting('standard_conforming_strings') as scs, title from deals order by title"), [], { timeoutMs: 5000 });
    expect(result.rows).toEqual([
      { s: readerRoleFor(A), u: a.role, ro: "on", scs: "on", title: "Big one" },
      { s: readerRoleFor(A), u: a.role, ro: "on", scs: "on", title: "Small" },
    ]);
  });

  it("refuses a switch to another company's role, so its rows cannot be read", async () => {
    const result = await layerTwo(`select set_config('role', '${b.role}', true) as r, query_to_xml('select pin from ${b.schema}.secrets', true, false, '')::text as x`);
    expect(JSON.stringify(result)).not.toContain(PIN);
    expect(result.error?.message).toMatch(`permission denied to set role "${b.role}"`);
  });

  it("refuses another company's schema outright", async () => {
    const result = await layerTwo(`select pin from ${b.schema}.secrets`);
    expect(JSON.stringify(result)).not.toContain(PIN);
    expect(result.error?.message).toMatch(`permission denied for schema ${b.schema}`);
  });

  it("lets role none become only the reader, which cannot read the plugin's metadata", async () => {
    const result = await layerTwo("select set_config('role', 'none', true) as r, current_user::text as u, query_to_xml('select company_id from kyoube_meta.companies', true, false, '')::text as x");
    expect(JSON.stringify(result)).not.toContain(B);
    expect(result.error?.message).toMatch("permission denied for schema kyoube_meta");
    const direct = await layerTwo("select company_id from kyoube_meta.companies");
    expect(direct.error?.message).toMatch("permission denied for schema kyoube_meta");
  });

  it("refuses a second command, so a hidden COMMIT cannot end the read-only transaction", async () => {
    const before = await auditCount();
    const result = await layerTwo("select 1 as a ) q; COMMIT; INSERT INTO kyoube_meta.audit (company_id, actor_kind, operation) VALUES ('x', 'attacker', 'forged'); select * from (select 1");
    expect(result.error?.message).toMatch("cannot insert multiple commands into a prepared statement");
    expect(await auditCount()).toBe(before);
  });

  it("refuses the same second command with parameters", async () => {
    const result = await layerTwo("select $1::text as a ) q; COMMIT; select * from (select 1", ["x"]);
    expect(result.error?.message).toMatch("cannot insert multiple commands into a prepared statement");
  });

  it("cannot lift read-only from inside the statement, nor write a large object", async () => {
    expect((await layerTwo("select set_config('transaction_read_only', 'off', true) as r")).error?.message).toMatch("transaction read-write mode must be set before any query");
    expect((await layerTwo("select lo_creat(-1) as o")).error?.message).toMatch("cannot execute lo_creat() in a read-only transaction");
    // pg_notify and pg_logical_emit_message do work in a read-only transaction: the start step
    // that revokes them from PUBLIC is what refuses them (docker/bootstrap, apps-db-hardening).
  });

  it("cannot lift its own statement timeout", async () => {
    const started = Date.now();
    const result = await settle(reader.select(a, wrap("select set_config('statement_timeout', '0', true) as t, pg_sleep(3) as s"), [], { timeoutMs: 500 }));
    expect(result.error?.message).toMatch("canceling statement due to statement timeout");
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it("cannot terminate or cancel the plugin's own connections", async () => {
    const pid = (await db.pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    for (const fn of ["pg_terminate_backend", "pg_cancel_backend"]) {
      expect((await layerTwo(`select ${fn}(${pid}) as k`)).error?.message, fn).toMatch("permission denied to");
      expect((await layerTwo(`select set_config('role', 'none', true) as r, ${fn}(${pid}) as k`)).error?.message, fn).toMatch("permission denied to");
    }
  });

  it("cannot read server files", async () => {
    expect((await layerTwo("select pg_read_file('/etc/hostname') as f")).error?.message).toMatch("permission denied for function pg_read_file");
  });

  it("leaves nothing behind in its session: an advisory lock, a setting and the role end with the call", async () => {
    expect((await layerTwo("select pg_advisory_lock(424242) as l, set_config('search_path', 'pg_catalog', false) as p")).ok).toBeDefined();
    // Each call has a connection of its own and closes it: the lock is free at once and the next
    // call starts from the same settings.
    expect((await db.pool.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(424242) AS ok")).rows[0]!.ok).toBe(true);
    await db.pool.query("SELECT pg_advisory_unlock(424242)");
    const after = (await layerTwo("select current_setting('search_path') as p")).ok as { rows: Array<{ p: string }> };
    expect(after.rows[0]!.p.replaceAll('"', "")).toBe(`${a.schema}, pg_temp`);
  });

  it("gives no company role and no reader any privilege on another company's schema or on kyoube_meta", async () => {
    const scopes = [a, b, c];
    const roles = scopes.flatMap((scope) => [scope.role, readerRoleFor(scope.companyId)]);
    const schemas = [...scopes.map((scope) => scope.schema), "kyoube_meta", "public"];
    const { rows } = await db.pool.query<{ role: string; schema: string; usage: boolean; create: boolean }>(
      `SELECT r AS role, s AS schema, has_schema_privilege(r, s, 'USAGE') AS usage, has_schema_privilege(r, s, 'CREATE') AS create
         FROM unnest($1::text[]) AS r CROSS JOIN unnest($2::text[]) AS s`,
      [roles, schemas],
    );
    expect(rows).toHaveLength(roles.length * schemas.length);
    const granted = rows.filter((row) => row.usage || row.create).map((row) => `${row.role} ${row.schema}${row.create ? " CREATE" : ""}`).sort();
    // Each company's role on its own schema, and public's USAGE (every role's, an empty schema).
    expect(granted).toEqual([...scopes.map((scope) => `${scope.role} ${scope.schema} CREATE`), ...roles.map((role) => `${role} public`)].sort());
    expect((await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace")).rows[0]!.n).toBe(0);
  });

  it("makes each reader a member of exactly its company's role, without inheriting it, and the company role a member of nothing", async () => {
    for (const scope of [a, b, c]) {
      const memberships = await db.pool.query<{ role: string; inherit: boolean; set: boolean }>(
        "SELECT g.rolname AS role, m.inherit_option AS inherit, m.set_option AS set FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1",
        [readerRoleFor(scope.companyId)],
      );
      expect(memberships.rows).toEqual([{ role: scope.role, inherit: false, set: true }]);
      const companyMemberships = await db.pool.query("SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1", [scope.role]);
      expect(companyMemberships.rows).toEqual([]);
      const attrs = await db.pool.query("SELECT rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = $1", [readerRoleFor(scope.companyId)]);
      expect(attrs.rows).toEqual([{ rolcanlogin: true, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false, rolinherit: false }]);
    }
  });

  it("still shows, through the catalog, that other companies and their tables exist (what remains)", async () => {
    // Postgres shows every role and every relation's name to everyone. The reader cannot read a
    // row of B's, but can learn that B exists, its table and column names, and roughly how many
    // rows they hold. SECURITY.md says so.
    const result = await layerTwo(`select relname::text as t from pg_class where relnamespace = '${b.schema}'::regnamespace and relkind = 'r'`);
    expect(result.ok).toMatchObject({ rows: [{ t: "secrets" }] });
  });
});

/** As a restore onto a fresh cluster leaves it: no reader, and no CONNECT grant for one. */
async function dropReader(companyId: string): Promise<void> {
  await db.pool.query(`DO $$ BEGIN EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM %I', current_database(), '${readerRoleFor(companyId)}'); END $$`);
  await db.pool.query(`DROP ROLE "${readerRoleFor(companyId)}"`);
}

describe("SqlReader: its own session is set up and checked", () => {
  it("creates a missing reader on first use, and recreates one dropped since", async () => {
    const fresh = new SqlReader(db.pool, { connectionString: db.url });
    await dropReader(C);
    expect((await fresh.select(c, "SELECT 1 AS one", [], { timeoutMs: 5000 })).rows).toEqual([{ one: 1 }]);
    // The first reader still holds C as provisioned: its connection fails, and it provisions again.
    await dropReader(C);
    expect((await reader.select(c, "SELECT 1 AS one", [], { timeoutMs: 5000 })).rows).toEqual([{ one: 1 }]);
  });

  it("sets the reader's password the first time a process provisions it, so a start that removed it costs no failed login", async () => {
    // kyoube harden-apps-db removes every reader's password at each start (SECURITY.md, "Read-only SQL").
    await db.pool.query(`ALTER ROLE "${readerRoleFor(C)}" PASSWORD NULL`);
    const fresh = new SqlReader(db.pool, { connectionString: db.url });
    const logins: Array<Promise<string>> = [];
    const connect = pg.Client.prototype.connect as (this: pg.Client) => Promise<pg.Client>;
    const spy = vi.spyOn(pg.Client.prototype, "connect").mockImplementation(function (this: pg.Client) {
      const attempt = connect.call(this);
      if (this.user?.startsWith("kyoube_r_")) logins.push(attempt.then(() => "ok", (error: { code?: string }) => String(error.code)));
      return attempt;
    } as typeof pg.Client.prototype.connect);
    try {
      expect((await fresh.select(c, "SELECT 1 AS one", [], { timeoutMs: 5000 })).rows).toEqual([{ one: 1 }]);
    } finally {
      spy.mockRestore();
    }
    expect(await Promise.all(logins)).toEqual(["ok"]);
  });

  it("sets a password another process does not know again, rather than failing", async () => {
    await db.pool.query(`ALTER ROLE "${readerRoleFor(C)}" PASSWORD 'something-else'`);
    expect((await reader.select(c, "SELECT 1 AS one", [], { timeoutMs: 5000 })).rows).toEqual([{ one: 1 }]);
  });

  it("refuses to run when the reader has been given more than its company's role", async () => {
    const fresh = new SqlReader(db.pool, { connectionString: db.url });
    await db.pool.query(`GRANT "${b.role}" TO "${readerRoleFor(C)}"`);
    try {
      const result = await settle(fresh.select(c, "SELECT 1 AS one", [], { timeoutMs: 5000 }));
      expect(result.error?.message).toMatch(`${readerRoleFor(C)} is a member of ${b.role}`);
    } finally {
      await db.pool.query(`REVOKE "${b.role}" FROM "${readerRoleFor(C)}"`);
    }
  });

  it("refuses, on the very next call, a grant made after the reader was provisioned", async () => {
    // `reader` provisioned C long ago; the check in the session itself sees the grant.
    await db.pool.query(`GRANT "${b.role}" TO "${readerRoleFor(C)}"`);
    try {
      const result = await settle(reader.select(c, "SELECT 1 AS one", [], { timeoutMs: 5000 }));
      expect(result.error?.message).toMatch(`${readerRoleFor(C)} can take the role ${b.role}`);
    } finally {
      await db.pool.query(`REVOKE "${b.role}" FROM "${readerRoleFor(C)}"`);
    }
    // A role the company's role can take reaches the reader too, through it. (The refusal above
    // also made this reader provision C again, whose own check names the membership.)
    await db.pool.query(`GRANT "${b.role}" TO "${c.role}"`);
    try {
      const result = await settle(reader.select(c, "SELECT 1 AS one", [], { timeoutMs: 5000 }));
      expect(result.error?.message).toMatch(new RegExp(`${c.role} is a member of ${b.role}|can take the role ${b.role}`));
    } finally {
      await db.pool.query(`REVOKE "${b.role}" FROM "${c.role}"`);
    }
    expect((await reader.select(c, "SELECT 1 AS one", [], { timeoutMs: 5000 })).rows).toEqual([{ one: 1 }]);
  });

  it("refuses to run when the company's role can log in", async () => {
    const fresh = new SqlReader(db.pool, { connectionString: db.url });
    await db.pool.query(`ALTER ROLE "${c.role}" LOGIN`);
    try {
      const result = await settle(fresh.select(c, "SELECT 1 AS one", [], { timeoutMs: 5000 }));
      expect(result.error?.message).toMatch(`${c.role} can log in`);
    } finally {
      await db.pool.query(`ALTER ROLE "${c.role}" NOLOGIN`);
    }
  });

  it("answers a $n without its params as the author's mistake, as 1.18 did", async () => {
    const result = await settle(records.sqlSelect(a, "select $1 as a", []));
    expect(result.error).toEqual({ code: "invalid", message: 'invalid: bind message supplies 0 parameters, but prepared statement "" requires 1' });
  });

  it("refuses a scope whose names do not match its company", async () => {
    const result = await settle(reader.select({ ...a, role: b.role }, "SELECT 1", [], { timeoutMs: 5000 }));
    expect(result.error?.code).toBe("invalid");
  });

  it("never runs on the shared pool: a database that refuses the reader's login refuses sql_select", async () => {
    const broken = new SqlReader(db.pool, { connectionString: db.url.replace(/:\/\/[^@]*@/, "://nobody:wrong@").replace(/@[^/]+\//, "@127.0.0.1:1/") });
    const result = await settle(broken.select(a, "SELECT 1", [], { timeoutMs: 5000 }));
    expect(result.error).toBeDefined();
    expect(result.ok).toBeUndefined();
  });
});

/**
 * The attack matrix: every attack, as an attacker would send it to get past the validator, run
 * three ways. "layer one only" is the validator with the executor every release before 1.19.0
 * used (the shared pool's login role, the simple protocol when there are no parameters).
 */
const COMMENTS = /comments are not accepted/;
const NOT_A_COLUMN = /is not a column sql_select can confirm/;

/**
 * SQL that takes `role` (`none`: the session's own login role) and then runs `sql` in a ts_stat of
 * its own, which checks its privileges as that role. ts_stat answers the lexemes of the tsvectors
 * its SQL returns; a quoted literal is one lexeme, so text comes back whole.
 */
function asRole(role: string, sql: string): string {
  return `select quote_literal(w::text)::tsvector from (select set_config('role', '${role}', true) as r) x, lateral ts_stat('${sql.replaceAll("'", "''")}') w`;
}
/** `sql` handed to ts_stat by function-call notation: `s.ts_stat` is ts_stat(s). */
function throughTsStat(sql: string): string {
  return `select s.ts_stat::text as x from unnest(array['${sql.replaceAll("'", "''")}']) s`;
}

const FUNCTION_NOTATION_ATTACKS = [
  {
    name: "another company's rows, through function-call notation (s.ts_stat runs SQL that takes B's role)",
    sql: throughTsStat(asRole(roleOf(B), `select quote_literal(pin)::tsvector from ${schemaOf(B)}.secrets`)),
    layerOne: NOT_A_COLUMN,
    layerTwo: /permission denied to set role/,
  },
  {
    name: "the plugin's metadata, through function-call notation (s.ts_stat runs SQL that takes role none)",
    sql: throughTsStat(asRole("none", "select quote_literal(string_agg(company_id::text, ' '))::tsvector from kyoube_meta.companies")),
    layerOne: NOT_A_COLUMN,
    layerTwo: /permission denied for schema kyoube_meta/,
  },
  {
    name: "terminating the plugin's own connection, through function-call notation and role none",
    sql: throughTsStat(asRole("none", "select to_tsvector(pg_terminate_backend(PID)::text)")),
    layerOne: NOT_A_COLUMN,
    layerTwo: /permission denied to terminate/,
  },
] as const;

const ATTACKS: ReadonlyArray<{ name: string; sql: string; layerOne: RegExp; layerTwo: RegExp }> = [
  {
    name: "another company's rows, through set_config('role') and query_to_xml",
    sql: `select 1 as a /* /* */ , '*/ , set_config('role', '${roleOf(B)}', true) as r, query_to_xml('select pin from ${schemaOf(B)}.secrets', true, false, '')::text as x --' as b`,
    layerOne: COMMENTS,
    layerTwo: /permission denied to set role/,
  },
  {
    name: "another company's schema, named directly",
    sql: `select 1 as a /* /* */ , '*/ , (select pin from ${schemaOf(B)}.secrets limit 1) as x --' as b`,
    layerOne: COMMENTS,
    layerTwo: /permission denied for schema/,
  },
  {
    name: "the plugin's metadata, through role none",
    sql: "select 1 as a /* /* */ , '*/ , set_config('role', 'none', true) as r, query_to_xml('select company_id from kyoube_meta.companies', true, false, '')::text as x --' as b",
    layerOne: COMMENTS,
    layerTwo: /permission denied for schema kyoube_meta/,
  },
  {
    name: "a write to the plugin's metadata, through a hidden COMMIT",
    sql: "select 1 as a /* /* */ , '*/ ) q; COMMIT; INSERT INTO kyoube_meta.audit (company_id, actor_kind, operation) VALUES ('x', 'attacker', 'forged'); select * from (select 1 --' as b",
    layerOne: COMMENTS,
    layerTwo: /cannot insert multiple commands/,
  },
  {
    name: "read-write, through set_config('transaction_read_only')",
    sql: "select 1 as a /* /* */ , '*/ , set_config('transaction_read_only', 'off', true) as r --' as b",
    layerOne: COMMENTS,
    layerTwo: /read-write mode must be set before any query/,
  },
  {
    name: "terminating the plugin's own connection",
    sql: "select 1 as a /* /* */ , '*/ , set_config('role', 'none', true) as r, pg_terminate_backend(PID) as k --' as b",
    layerOne: COMMENTS,
    layerTwo: /permission denied to terminate/,
  },
  // Function-call notation (1.19.0's fix round): Postgres reads `s.ts_stat` as ts_stat(s), and
  // ts_stat runs the SQL text it is given, which takes another role and runs a second ts_stat as
  // it. Before 1.19.0 the validator ACCEPTED these as they stand, with no comment at all (the
  // parser gives `s.ts_stat` as a column reference), and they ran: see the test after the matrix.
  ...FUNCTION_NOTATION_ATTACKS,
];

function roleOf(companyId: string): string { return `kyoube_c_${companyId.replace(/-/g, "")}`; }
function schemaOf(companyId: string): string { return `c_${companyId.replace(/-/g, "")}`; }

describe("the attack matrix: each attack with layer one only, layer two only, and both", () => {
  /** Layer one only: the validator, then the executor of every release before 1.19.0. */
  async function layerOne(sql: string): Promise<{ ok?: unknown; error?: { code?: string; message?: string } }> {
    return settle((async () => {
      const tableColumns = await schema.listTableColumns(a);
      const statement = assertReadOnlySelect(sql, { allowedTables: [...tableColumns.keys()], tableColumns });
      return withCompany(db.pool, a, async ({ client }) => (await client.query(wrap(statement), [])).rows, { readOnly: true, statementTimeoutMs: 5000 });
    })());
  }

  it.each(ATTACKS.map((attack) => [attack.name, attack] as const))("%s", async (_name, attack) => {
    const pid = (await db.pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    const sql = attack.sql.replaceAll("PID", String(pid));
    const before = await auditCount();

    const one = await layerOne(sql);
    expect(one.error?.code, "layer one only").toBe("invalid");
    expect(one.error?.message, "layer one only").toMatch(attack.layerOne);

    const two = await layerTwo(sql);
    expect(JSON.stringify(two), "layer two only").not.toContain(PIN);
    expect(JSON.stringify(two), "layer two only").not.toContain(B);
    expect(two.error?.message, "layer two only").toMatch(attack.layerTwo);

    const sent = vi.spyOn(reader, "select");
    const both = await settle(records.sqlSelect(a, sql, []));
    expect(both.error?.code, "both").toBe("invalid");
    expect(both.error?.message, "both").toMatch(attack.layerOne);
    // Refused before it reached the database.
    expect(sent, "both").not.toHaveBeenCalled();
    sent.mockRestore();

    expect(await auditCount()).toBe(before);
  });
});

describe("function-call notation as every release before 1.19.0 ran it", () => {
  /** The validator and executor of 1.0.0 to 1.18.3: the parse-only check, then the shared pool as the login role under SET LOCAL ROLE. */
  async function released(sql: string): Promise<{ ok?: unknown; error?: { code?: string; message?: string } }> {
    return settle((async () => {
      const statement = assertParsedReadOnlySelect(sql, { allowedTables: await schema.listTableNames(a) });
      return withCompany(db.pool, a, async ({ client }) => (await client.query(wrap(statement), [])).rows, { readOnly: true, statementTimeoutMs: 5000 });
    })());
  }

  it("read another company's rows and the plugin's metadata, and ended the plugin's own connections, with no comment trick", async () => {
    const [rows, meta, terminate] = FUNCTION_NOTATION_ATTACKS;
    expect(JSON.stringify((await released(rows.sql)).ok)).toContain(PIN);
    expect(JSON.stringify((await released(meta.sql)).ok)).toContain(B);
    const victim = await db.pool.connect();
    victim.on("error", () => {});
    try {
      const pid = (await victim.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      expect((await released(terminate.sql.replaceAll("PID", String(pid)))).ok).toBeDefined();
      await expect(victim.query("SELECT 1")).rejects.toThrow();
      expect((await db.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rowCount).toBe(0);
    } finally {
      victim.release(new Error("terminated"));
    }
    // It could not change data: the transaction stayed read-only, and ts_stat refuses a write.
    const write = await released(throughTsStat(asRole("none", "with i as (insert into kyoube_meta.audit (company_id, actor_kind, operation) values ('x', 'attacker', 'forged') returning to_tsvector(operation)) select * from i")));
    expect(write.error?.message).toMatch(/is not allowed in a non-volatile function|read-only transaction/);
    expect((await released(throughTsStat("select to_tsvector(set_config('transaction_read_only', 'off', true))"))).error?.message).toMatch("read-write mode must be set before any query");
    // 1.19.0 refuses each before it reaches the database.
    for (const attack of FUNCTION_NOTATION_ATTACKS) expect((await settle(records.sqlSelect(a, attack.sql.replaceAll("PID", "1"), []))).error?.message).toMatch(NOT_A_COLUMN);
  });
});

describe("function-call notation to an OID alias type (x.regclass)", () => {
  it("is refused by the tool, and with layer one off yields only a name, which the catalog shows every role", async () => {
    // The reviewer's form: an OID, cast by function-call notation; the name it prints is checked against no privilege.
    const oid = (await db.pool.query<{ oid: number }>(`SELECT '${schemaOf(B)}.secrets'::regclass::oid::int AS oid`)).rows[0]!.oid;
    const sql = `select g.regclass::text as r from generate_series(${oid}, ${oid}) g`;
    const both = await settle(records.sqlSelect(a, sql, []));
    expect(both.error?.code).toBe("invalid");
    expect(both.error?.message).toMatch(NOT_A_COLUMN);
    // Layer two does not hide names (SECURITY.md lists the catalog as what remains): the cast
    // succeeds and shows the other company's table name, and nothing of its rows.
    const two = await layerTwo(sql);
    expect(JSON.stringify(two)).toContain(`${schemaOf(B)}.secrets`);
    expect(JSON.stringify(two)).not.toContain(PIN);
  });
});

describe("SqlReader when the server will not take one more session", () => {
  it("answers provider_unavailable, a retryable error, and works again once a slot is free", async () => {
    // A reader at its CONNECTION LIMIT gets the same SQLSTATE (53300) as a server whose
    // max_connections are all taken; the second is in the fix round's report, on a server with 6.
    await db.pool.query(`ALTER ROLE ${readerRoleFor(C)} CONNECTION LIMIT 0`);
    try {
      const refused = await settle(reader.select(c, wrap("select 1 as one"), [], { timeoutMs: 5000 }));
      expect(refused.error?.code).toBe("provider_unavailable");
      expect(refused.error?.message).toMatch(/could not open a database session just now: the database has no free connection; try again in a moment/);
      const tool = await settle(records.sqlSelect(c, "select 1 as one", []));
      expect(tool.error?.code).toBe("provider_unavailable");
    } finally {
      await db.pool.query(`ALTER ROLE ${readerRoleFor(C)} CONNECTION LIMIT 8`);
    }
    expect((await reader.select(c, wrap("select 1 as one"), [], { timeoutMs: 5000 })).rows).toEqual([{ one: 1 }]);
  });

  it("says so when the server is starting or stopping (57P03), and keeps the reader provisioned", async () => {
    // What a server answers to a login while it starts, stops or recovers; produced here at the
    // driver, since this server is up.
    const connect = pg.Client.prototype.connect as (this: pg.Client) => Promise<pg.Client>;
    const spy = vi.spyOn(pg.Client.prototype, "connect").mockImplementation(function (this: pg.Client) {
      const user = (this as unknown as { user?: string }).user ?? "";
      if (user.startsWith("kyoube_r_")) return Promise.reject(Object.assign(new Error("the database system is starting up"), { code: "57P03" }));
      return connect.call(this);
    } as typeof pg.Client.prototype.connect);
    try {
      const refused = await settle(reader.select(c, wrap("select 1 as one"), [], { timeoutMs: 5000 }));
      expect(refused.error?.code).toBe("provider_unavailable");
      expect(refused.error?.message).toMatch(/the database is starting up or shutting down; try again in a moment/);
      expect(refused.error?.message).not.toMatch(/no free connection/);
    } finally {
      spy.mockRestore();
    }
    expect((await reader.select(c, wrap("select 1 as one"), [], { timeoutMs: 5000 })).rows).toEqual([{ one: 1 }]);
  });
});

describe("SqlReader's sessions, shared by every company the process serves, under a flood (fix round 3)", () => {
  // The third review's shapes, with a shorter statement time so the suite stays quick (set
  // KYOUBE_SQL_FLOOD_STATEMENT_MS=5000 for the tool's own). Each slow statement runs until its
  // statement_timeout cancels it.
  const STATEMENT_MS = Number(process.env.KYOUBE_SQL_FLOOD_STATEMENT_MS ?? 1500);
  const SLOW = "select count(*) as n from generate_series(1, 2000000000) g(n)";
  const measured: Record<string, number> = {};
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const slow = (scope: CompanyScope) => settle(reader.select(scope, wrap(SLOW), [], { timeoutMs: STATEMENT_MS }));
  async function timed(scope: CompanyScope): Promise<{ ms: number; rows: unknown[] }> {
    const start = performance.now();
    const result = await reader.select(scope, wrap("select 1 as one"), [], { timeoutMs: 5000 });
    return { ms: performance.now() - start, rows: result.rows };
  }
  /** The most sessions `role` had open at once while `until` was pending, from pg_stat_activity. */
  async function peakSessions(role: string, until: Promise<unknown>): Promise<number> {
    let done = false;
    void until.finally(() => { done = true; });
    let peak = 0;
    while (!done) {
      const row = (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1", [role])).rows[0]!;
      peak = Math.max(peak, row.n);
      await pause(25);
    }
    return peak;
  }
  afterAll(() => {
    if (process.env.KYOUBE_SQL_FLOOD_STATS) writeFileSync(process.env.KYOUBE_SQL_FLOOD_STATS, JSON.stringify({ statementMs: STATEMENT_MS, ...measured }, null, 2));
  });

  it("starts another company's call at once while one company floods with four or twelve slow statements, and never gives it every session", async () => {
    for (const flood of [4, 12]) {
      const calls = Promise.all(Array.from({ length: flood }, () => slow(a)));
      const peak = peakSessions(readerRoleFor(A), calls);
      await pause(300);
      const other = await timed(b);
      expect(other.rows).toEqual([{ one: 1 }]);
      measured[`flood${flood}OtherCompanyMs`] = Math.round(other.ms);
      expect(other.ms, `flood ${flood}`).toBeLessThan(STATEMENT_MS / 2);
      const results = await calls;
      // Each slow statement ran to its statement_timeout: the flood was real.
      expect(results.map((result) => result.error?.code)).toEqual(Array.from({ length: flood }, () => "57014"));
      measured[`flood${flood}PeakSessionsOfFlooder`] = await peak;
      expect(await peak, `flood ${flood}`).toBeLessThanOrEqual(3);
    }
  }, 120_000);

  it("starts the call of a company with nothing running within one statement's time while two others flood with twelve each", async () => {
    const calls = Promise.all([...Array.from({ length: 12 }, () => slow(a)), ...Array.from({ length: 12 }, () => slow(c))]);
    await pause(300);
    const other = await timed(b);
    expect(other.rows).toEqual([{ one: 1 }]);
    measured.twoFloodersOtherCompanyMs = Math.round(other.ms);
    // It waits for one slot to come free (each slot holds a statement of STATEMENT_MS, less the
    // 300 ms already run), and runs.
    expect(other.ms).toBeLessThan(STATEMENT_MS + 500);
    const results = await calls;
    expect(results.every((result) => result.error?.code === "57014")).toBe(true);
  }, 120_000);

  // Fix round 4: the fourth review's shapes. Four companies each hold one session and have a
  // backlog; under round 3's rule each took its own session back, and a fifth company's `select 1`
  // waited 6.2 s behind backlogs of 8 and 25.3 s behind backlogs of 20 (1.5 s statements).
  const MORE = ["4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d", "5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e", "6f6f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f", "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a"];
  let w: CompanyScope;
  let x: CompanyScope;
  let y: CompanyScope;
  let z: CompanyScope;
  beforeAll(async () => {
    [w, x, y, z] = await Promise.all(MORE.map((id) => ensureCompany(db.pool, id))) as [CompanyScope, CompanyScope, CompanyScope, CompanyScope];
    for (const scope of [w, x, y, z]) await reader.select(scope, "SELECT 1 AS one", [], { timeoutMs: 5000 });
  }, 60_000);
  /** Sessions open per reader role just now. */
  async function sessions(): Promise<number[]> {
    return (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename LIKE 'kyoube_r_%' GROUP BY usename ORDER BY 1")).rows.map((row) => row.n);
  }
  /** A flood call ran to its statement_timeout, or waited for a session past the queue's deadline and was withdrawn. */
  const floodOutcomes = (results: Array<{ error?: { code?: string } }>): string[] => [...new Set(results.map((result) => result.error?.code ?? "ok"))].sort();

  for (const backlog of [8, 20]) {
    it(`starts a fifth company's call within one statement's time while four companies each hold a session and a backlog of ${backlog}`, async () => {
      const calls = Promise.all([w, x, y, z].flatMap((scope) => Array.from({ length: backlog }, () => slow(scope))));
      // w's first three and x's first end, and from then on each of the four holds one session.
      await pause(STATEMENT_MS * 2 + 400);
      measured[`backlog${backlog}SessionsWhenFifthArrived`] = (await sessions()).join("+") as unknown as number;
      const other = await timed(b);
      expect(other.rows).toEqual([{ one: 1 }]);
      measured[`backlog${backlog}FifthCompanyMs`] = Math.round(other.ms);
      // It is the only company waiting with nothing running, so the first session to come free is its.
      expect(other.ms, `backlog ${backlog}`).toBeLessThan(STATEMENT_MS + 500);
      const results = await calls;
      // The flood was real: every call ran to its time limit, or waited ten seconds and was withdrawn.
      expect(floodOutcomes(results).every((code) => code === "57014" || code === "provider_unavailable"), floodOutcomes(results).join(",")).toBe(true);
      expect(results.filter((result) => result.error?.code === "57014").length).toBeGreaterThanOrEqual(8);
    }, 180_000);
  }

  it("starts every one of five companies that arrive together behind two flooding ones within one statement's time", async () => {
    const calls = Promise.all([...Array.from({ length: 12 }, () => slow(a)), ...Array.from({ length: 12 }, () => slow(c))]);
    await pause(300);
    // More companies with nothing running than sessions: the four sessions that come free go to four
    // of them, in the order they came, and the fifth takes the first of those to come free again.
    const arrived = await Promise.all([b, w, x, y, z].map((scope) => timed(scope)));
    measured.fiveTogetherMs = arrived.map((each) => Math.round(each.ms)) as unknown as number;
    for (const each of arrived) {
      expect(each.rows).toEqual([{ one: 1 }]);
      expect(each.ms).toBeLessThan(STATEMENT_MS + 500);
    }
    await calls;
  }, 120_000);

  it("never opens a session for a call that waited past the queue's deadline, and answers it busy", async () => {
    // One session and a short deadline, so the call behind a slow statement is withdrawn.
    const tight = new SqlReader(db.pool, { connectionString: db.url, maxConcurrent: 1, queueDeadlineMs: 300 });
    const logins: string[] = [];
    // Every login, the pool's own among them (which pass a callback), counted and let through.
    const connect = pg.Client.prototype.connect as (this: pg.Client, ...args: unknown[]) => unknown;
    const spy = vi.spyOn(pg.Client.prototype, "connect").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      logins.push((this as unknown as { user?: string }).user ?? "");
      return connect.apply(this, args);
    } as typeof pg.Client.prototype.connect);
    try {
      const holding = settle(tight.select(a, wrap(SLOW), [], { timeoutMs: STATEMENT_MS }));
      await pause(100);
      const start = performance.now();
      const abandoned = await settle(tight.select(b, wrap("select 1 as one"), [], { timeoutMs: 5000 }));
      const waited = performance.now() - start;
      expect(abandoned.error?.code).toBe("provider_unavailable");
      expect(abandoned.error?.message).toMatch(/sql_select could not get a database session within 0.3 seconds: every session it may use was busy with other calls; try again in a moment/);
      expect(waited).toBeGreaterThanOrEqual(290);
      expect(waited).toBeLessThan(STATEMENT_MS - 200);
      // The session comes free, and stays free: the withdrawn call does not take it.
      expect((await holding).error?.code).toBe("57014");
      await pause(500);
      expect(logins.filter((user) => user === readerRoleFor(B))).toEqual([]);
      expect(logins.filter((user) => user === readerRoleFor(A)).length).toBe(1);
      // The same through the tool, and the caller may simply try again.
      const viaTool = new RecordsService(db.pool, schema, tight);
      const blocking = settle(tight.select(a, wrap(SLOW), [], { timeoutMs: STATEMENT_MS }));
      await pause(100);
      const refused = await settle(viaTool.sqlSelect(b, "select 1 as one", []));
      expect(refused.error?.code).toBe("provider_unavailable");
      await blocking;
      expect((await viaTool.sqlSelect(b, "select 1 as one", [])).rows).toEqual([{ one: 1 }]);
      expect(logins.filter((user) => user === readerRoleFor(B)).length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
});
