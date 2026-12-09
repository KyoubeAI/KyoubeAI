import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { DataError } from "../../src/data/errors.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, withCompany, type CompanyScope } from "../../src/db/company-scope.js";
import { DataIndexGate, dataIndexBuilds, dataIndexName, startDataIndexes, type DataIndexBuilds, type DataIndexLog, type DataIndexRun, type DataIndexTarget } from "../../src/db/data-indexes.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { createTestDatabase } from "./setup.js";

const C = "d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1";
const GONE = "d2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2";
const LATE = "d3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3";
const NEAR = "d4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4";
const by = { kind: "user", id: "u1" };
const refund = { type: "check", statement: "The ticket asks for a refund." };
const aiField = (name: string) => ({ name, kind: "boolean", options: { decision: { question: refund, sourceFields: ["body"] } } });
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let scope: CompanyScope;
let schema: SchemaService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/data-indexes.spec.ts", "src/db/migrate.ts")));
  scope = await ensureCompany(db.pool, C);
  schema = new SchemaService(db.pool);
});
afterAll(async () => { await db.close(); });

interface IndexRow { name: string; table: string; valid: boolean; definition: string }

/** Every index in a company's schema, from the catalog. */
async function indexesOf(schemaName: string): Promise<IndexRow[]> {
  return (await db.pool.query<IndexRow>(
    `SELECT c.relname AS name, t.relname AS table, i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS definition
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 ORDER BY c.relname`, [schemaName])).rows;
}

async function tableId(name: string, companyScope = scope): Promise<string> {
  return schema.tableId(companyScope, name);
}

/** The plugin's own indexes of one table: kind → valid, from the catalog. */
async function ownIndexes(table: string, companyScope = scope): Promise<Record<string, { valid: boolean; definition: string }>> {
  const id = await tableId(table, companyScope);
  const out: Record<string, { valid: boolean; definition: string }> = {};
  for (const row of await indexesOf(companyScope.schema)) {
    for (const kind of ["created_at", "updated_at_id"] as const) {
      if (row.name === dataIndexName(id, kind)) out[kind] = { valid: row.valid, definition: row.definition.replace(/^.* USING /, "USING ") };
    }
  }
  return out;
}

/** An instance upgraded from before these indexes: the table has none of the plugin's own. */
async function dropOwnIndexes(companyScope = scope): Promise<void> {
  await withCompany(db.pool, companyScope, async ({ client }) => {
    for (const row of await indexesOf(companyScope.schema)) {
      if (row.name.startsWith("_kyoube_")) await client.query(`DROP INDEX "${row.name}"`);
    }
  });
}

function recordingLog(): DataIndexLog & { lines: Array<{ level: string; message: string; meta?: Record<string, unknown> }> } {
  const lines: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
  return { lines, info: (message, meta) => void lines.push({ level: "info", message, meta }), warn: (message, meta) => void lines.push({ level: "warn", message, meta }) };
}

/** The build connection's opener, giving connections that record every statement they run, after `before` (if given) has run. */
function recordingConnect(before?: (sql: string, client: pg.Client) => Promise<void>): { connect: () => Promise<pg.Client>; statements: string[] } {
  const statements: string[] = [];
  return {
    statements,
    async connect() {
      const client = new pg.Client({ connectionString: db.url });
      await client.connect();
      const query = client.query.bind(client);
      (client as { query: unknown }).query = async (text: unknown, ...rest: unknown[]) => {
        const sql = typeof text === "string" ? text : (text as { text: string }).text;
        statements.push(sql);
        if (before) await before(sql, client);
        return (query as (...args: unknown[]) => unknown)(text, ...rest);
      };
      return client;
    },
  };
}

/** Resolves once a session runs `CREATE INDEX CONCURRENTLY` and waits on a lock. */
async function buildWaiting(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const waiting = await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE 'CREATE INDEX CONCURRENTLY%' AND wait_event_type = 'Lock'");
    if (waiting.rows[0]!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("no index build waited on a lock");
}

describe("the plugin's indexes on company tables", () => {
  it("are made with a new table: created_at always, and (updated_at, id) when it has an AI column", async () => {
    await schema.createTable(scope, { name: "plain", fields: [{ name: "body", kind: "text" }] }, by);
    await schema.createTable(scope, { name: "triaged", fields: [{ name: "body", kind: "text" }, aiField("refund")] }, by);
    expect(await ownIndexes("plain")).toEqual({ created_at: { valid: true, definition: "USING btree (created_at)" } });
    expect(await ownIndexes("triaged")).toEqual({
      created_at: { valid: true, definition: "USING btree (created_at)" },
      updated_at_id: { valid: true, definition: "USING btree (updated_at, id)" },
    });
  });

  it("gain (updated_at, id) with their first AI column, once", async () => {
    await schema.createTable(scope, { name: "tickets", fields: [{ name: "body", kind: "long_text" }] }, by);
    await schema.addField(scope, "tickets", { name: "note", kind: "text" });
    expect(Object.keys(await ownIndexes("tickets"))).toEqual(["created_at"]);
    await schema.addField(scope, "tickets", aiField("refund"));
    await schema.indexBuilds.idle();
    await schema.addField(scope, "tickets", aiField("urgent"));
    await schema.indexBuilds.idle();
    expect(await ownIndexes("tickets")).toEqual({
      created_at: { valid: true, definition: "USING btree (created_at)" },
      updated_at_id: { valid: true, definition: "USING btree (updated_at, id)" },
    });
  });

  it("are named from the table's id, fit Postgres' 63 bytes and can meet no name a person can give", async () => {
    const long = "t".repeat(63);
    await schema.createTable(scope, { name: long, fields: [{ name: "body", kind: "text" }, aiField("refund")] }, by);
    const id = await tableId(long);
    for (const kind of ["created_at", "updated_at_id"] as const) {
      const name = dataIndexName(id, kind);
      expect(name).toBe(`_kyoube_${id.replace(/-/g, "")}_${kind}`);
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
    }
    // A person's own index on the same column has its own name, beside the plugin's.
    expect(await schema.createIndex(scope, "plain", ["created_at"], false)).toEqual({ name: "plain_created_at_idx" });
    expect((await indexesOf(scope.schema)).filter((row) => row.table === "plain").map((row) => row.name).sort())
      .toEqual([dataIndexName(await tableId("plain"), "created_at"), "plain_created_at_idx", "plain_pkey"].sort());
  });

  it("for an AI column added to a table, are built after the add commits, and a build that fails leaves the column added for the next start to index", async () => {
    const late = await ensureCompany(db.pool, LATE);
    // The add's own transaction makes no index: it hands the build on, with the table it was made for.
    const handed: DataIndexTarget[] = [];
    const recorded: DataIndexBuilds = { gate: new DataIndexGate(), build: (target) => void handed.push(target), idle: async () => {}, stop: async () => {} };
    const handing = new SchemaService(db.pool, recorded);
    await handing.createTable(late, { name: "inbox", fields: [{ name: "body", kind: "long_text" }] }, by);
    await handing.addField(late, "inbox", aiField("refund"));
    expect(Object.keys(await ownIndexes("inbox", late))).toEqual(["created_at"]);
    const inbox = await tableId("inbox", late);
    const oid = (await db.pool.query<{ oid: string }>("SELECT to_regclass($1)::oid::text AS oid", [`${late.schema}.inbox`])).rows[0]!.oid;
    expect(handed).toEqual([{ companyId: LATE, schema: late.schema, role: late.role, tableId: inbox, table: "inbox", tableOid: oid, kind: "updated_at_id", index: dataIndexName(inbox, "updated_at_id") }]);

    // A build that fails is logged; the column stays, and the next start's run builds the index.
    const log = recordingLog();
    const failing = dataIndexBuilds(db.pool, log, { connect: async () => { throw new Error("database down"); } });
    const failed = new SchemaService(db.pool, failing);
    await failed.createTable(late, { name: "outbox", fields: [{ name: "body", kind: "long_text" }] }, by);
    await failed.addField(late, "outbox", aiField("refund"));
    await failing.idle();
    expect((await failed.getTable(late, "outbox")).fields.map((field) => field.name)).toEqual(["body", "refund"]);
    expect(Object.keys(await ownIndexes("outbox", late))).toEqual(["created_at"]);
    expect(log.lines).toEqual([{ level: "warn", message: "data index not built; it is tried again at the next start", meta: { companyId: LATE, table: "outbox", index: dataIndexName(await tableId("outbox", late), "updated_at_id"), error: "Error: database down" } }]);
    expect(await (await startDataIndexes(db.pool, recordingLog())).done).toMatchObject({ built: 2, failed: 0 });
    for (const table of ["inbox", "outbox"]) {
      expect(await ownIndexes(table, late), table).toEqual({
        created_at: { valid: true, definition: "USING btree (created_at)" },
        updated_at_id: { valid: true, definition: "USING btree (updated_at, id)" },
      });
    }
  });

  it("follow a renamed table, and a table made again under a trashed one's name gets its own", async () => {
    const before = await ownIndexes("plain");
    await schema.renameTable(scope, "plain", "plain_renamed");
    expect(await ownIndexes("plain_renamed")).toEqual(before);
    await schema.dropTable(scope, "triaged", false);
    await schema.createTable(scope, { name: "triaged", fields: [{ name: "body", kind: "text" }, aiField("refund")] }, by);
    expect(Object.keys(await ownIndexes("triaged"))).toEqual(["created_at", "updated_at_id"]);
  });
});

describe("the start-up backfill", () => {
  it("builds what an upgraded instance lacks, concurrently and one table per statement, rebuilds an invalid one, and then has nothing to do", async () => {
    await dropOwnIndexes();
    // A build that failed half-way, leaving an INVALID index of the plugin's name behind (a unique
    // build over two rows made in one statement, which share their created_at).
    await withCompany(db.pool, scope, async ({ client }) => {
      await client.query(`INSERT INTO "tickets" ("body") SELECT 'Row ' || i FROM generate_series(1, 2) AS i`);
    });
    const ticketsIndex = dataIndexName(await tableId("tickets"), "created_at");
    const client = await db.pool.connect();
    try {
      await client.query(`SET ROLE "${scope.role}"`);
      await expect(client.query(`CREATE UNIQUE INDEX CONCURRENTLY "${ticketsIndex}" ON "${scope.schema}"."tickets" ("created_at")`)).rejects.toThrow();
    } finally {
      client.release(true);
    }
    expect((await indexesOf(scope.schema)).find((row) => row.name === ticketsIndex)).toMatchObject({ valid: false });

    const recording = recordingConnect();
    const log = recordingLog();
    const run = await startDataIndexes(db.pool, log, { connect: recording.connect });
    // plain_renamed, tickets, triaged, t×63: created_at each; tickets, triaged, t×63: (updated_at, id).
    expect(run.planned).toBe(7);
    expect(await run.done).toMatchObject({ built: 6, rebuilt: 1, failed: 0, gone: 0, stopped: false, skipped: false });
    for (const table of ["plain_renamed", "tickets", "triaged", "t".repeat(63)]) {
      expect(Object.values(await ownIndexes(table)).every((index) => index.valid), table).toBe(true);
    }
    expect(await ownIndexes("plain_renamed")).toEqual({ created_at: { valid: true, definition: "USING btree (created_at)" } });
    expect(await ownIndexes("tickets")).toEqual({
      created_at: { valid: true, definition: "USING btree (created_at)" },
      updated_at_id: { valid: true, definition: "USING btree (updated_at, id)" },
    });
    const builds = recording.statements.filter((sql) => /^(CREATE|DROP) INDEX/.test(sql));
    expect(builds).toHaveLength(8);
    for (const sql of builds) expect(sql).toMatch(/^(CREATE INDEX CONCURRENTLY IF NOT EXISTS "_kyoube_[0-9a-f]{32}_(created_at|updated_at_id)" ON "c_[0-9a-f]{32}"\."[a-z_]+" \(|DROP INDEX CONCURRENTLY IF EXISTS "c_[0-9a-f]{32}"\."_kyoube_[0-9a-f]{32}_created_at"$)/);
    expect(log.lines.filter((line) => line.level === "warn")).toEqual([]);

    const again = await startDataIndexes(db.pool, recordingLog());
    expect(again.planned).toBe(0);
    expect(await again.done).toMatchObject({ built: 0, rebuilt: 0, failed: 0 });
  });

  it("goes on past a table or a company schema that is gone, and logs them", async () => {
    const gone = await ensureCompany(db.pool, GONE);
    await schema.createTable(gone, { name: "lost", fields: [{ name: "body", kind: "text" }] }, by);
    await schema.createTable(scope, { name: "vanishing", fields: [{ name: "body", kind: "text" }] }, by);
    await dropOwnIndexes(gone);
    await dropOwnIndexes();
    // Dropped behind the plugin's back: the kyoube_meta rows still say they are there.
    await withCompany(db.pool, gone, async ({ client }) => { await client.query(`DROP SCHEMA "${gone.schema}" CASCADE`); });
    await withCompany(db.pool, scope, async ({ client }) => { await client.query('DROP TABLE "vanishing"'); });
    const log = recordingLog();
    const run = await startDataIndexes(db.pool, log);
    const report = await run.done;
    expect(report).toMatchObject({ gone: 2, failed: 0, stopped: false });
    expect(report.built).toBe(run.planned - 2);
    expect(log.lines.filter((line) => line.message.startsWith("data index skipped")).map((line) => line.meta?.table).sort()).toEqual(["lost", "vanishing"]);
    for (const table of ["plain_renamed", "tickets", "triaged"]) expect(Object.values(await ownIndexes(table)).every((index) => index.valid), table).toBe(true);
    await withCompany(db.pool, scope, async ({ asOwner, client }) => {
      await asOwner();
      await client.query("DELETE FROM kyoube_meta.tables WHERE name = 'vanishing' OR company_id = $1", [GONE]);
    });
  });

  it("goes on past a build the database refuses, and stops at once when its connection fails", async () => {
    await dropOwnIndexes();
    const creates = (statements: string[]) => statements.filter((sql) => sql.startsWith("CREATE INDEX CONCURRENTLY"));
    // A refusal from the database (a SQLSTATE of its own) fails that one build.
    const refused = Object.assign(new pg.DatabaseError("permission denied for table tickets", 0, "error"), { code: "42501" });
    let first = true;
    const refusing = recordingConnect(async (sql) => {
      if (first && sql.startsWith("CREATE INDEX CONCURRENTLY")) {
        first = false;
        throw refused;
      }
    });
    const refusedRun = await startDataIndexes(db.pool, recordingLog(), { connect: refusing.connect });
    expect(refusedRun.planned).toBeGreaterThan(2);
    expect(await refusedRun.done).toMatchObject({ built: refusedRun.planned - 1, failed: 1 });
    expect(creates(refusing.statements)).toHaveLength(refusedRun.planned);

    // A connection that fails carries a code too (ECONNRESET), but no SQLSTATE: every build after it would fail.
    await dropOwnIndexes();
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const resetting = recordingConnect(async (sql) => {
      if (sql.startsWith("CREATE INDEX CONCURRENTLY")) throw reset;
    });
    const log = recordingLog();
    const resetRun = await startDataIndexes(db.pool, log, { connect: resetting.connect });
    expect(resetRun.planned).toBeGreaterThan(2);
    expect(await resetRun.done).toMatchObject({ built: 0, failed: 1 });
    expect(creates(resetting.statements)).toHaveLength(1);
    expect(log.lines.filter((line) => line.level === "warn").map((line) => [line.message, line.meta?.error])).toEqual([["data index not built; it is tried again at the next start", "Error: read ECONNRESET"]]);
  });

  it("drops what a build left when it waited past its lock timeout, and leaves the other builds for the next start", async () => {
    await dropOwnIndexes();
    const holder = new pg.Client({ connectionString: db.url });
    await holder.connect();
    try {
      // A long transaction anywhere in the database (a pg_dump, say): a concurrent build waits for its snapshot to go.
      await holder.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await holder.query("SELECT 1");
      const recording = recordingConnect();
      const log = recordingLog();
      const run = await startDataIndexes(db.pool, log, { connect: recording.connect, lockTimeout: "200ms", retryPauseMs: 10 });
      expect(run.planned).toBeGreaterThan(2);
      expect(await run.done).toMatchObject({ built: 0, failed: 1, timedOut: true });
      // Tried three times in all, the transaction still open at each.
      expect(recording.statements.filter((sql) => sql.startsWith("CREATE INDEX CONCURRENTLY"))).toHaveLength(3);
      // Not left INVALID, for every write to the table to keep up until the next start.
      expect((await indexesOf(scope.schema)).filter((row) => row.name.startsWith("_kyoube_"))).toEqual([]);
      expect(log.lines.filter((line) => line.level === "warn").map((line) => [line.message, line.meta?.error])).toEqual([
        ["data index not built; it is tried again at the next start", "error: canceling statement due to lock timeout"],
      ]);
    } finally {
      await holder.query("COMMIT");
      await holder.end();
    }
    const next = await startDataIndexes(db.pool, recordingLog());
    expect(await next.done).toMatchObject({ built: next.planned, failed: 0, timedOut: false });
  });

  it("takes its index off a table that took the planned one's name while the list was built, and builds it on the renamed one next time", async () => {
    await schema.createTable(scope, { name: "swapme", fields: [{ name: "body", kind: "text" }] }, by);
    const planned = await tableId("swapme");
    await dropOwnIndexes();
    let swapped = false;
    const recording = recordingConnect(async (sql) => {
      if (swapped || !sql.startsWith("CREATE INDEX CONCURRENTLY") || !sql.includes('."swapme"')) return;
      swapped = true;
      // Between the list and the build: renamed, and a new table made under the old name.
      await schema.renameTable(scope, "swapme", "swapped");
      await schema.createTable(scope, { name: "swapme", fields: [{ name: "body", kind: "text" }] }, by);
    });
    const log = recordingLog();
    const run = await startDataIndexes(db.pool, log, { connect: recording.connect });
    const report = await run.done;
    expect(swapped).toBe(true);
    expect(report).toMatchObject({ gone: 1, failed: 0, built: run.planned - 1 });
    expect(log.lines.filter((line) => line.message === "data index skipped: its table was replaced while it was built").map((line) => line.meta?.table)).toEqual(["swapme"]);
    const name = dataIndexName(planned, "created_at");
    expect((await indexesOf(scope.schema)).filter((row) => row.name === name)).toEqual([]);
    expect(Object.keys(await ownIndexes("swapme"))).toEqual(["created_at"]);
    expect(await (await startDataIndexes(db.pool, recordingLog())).done).toMatchObject({ built: 1, gone: 0, failed: 0 });
    expect(await ownIndexes("swapped")).toEqual({ created_at: { valid: true, definition: "USING btree (created_at)" } });
  });

  it("builds on a connection of its own, so the pool it is given stays free while a build waits", async () => {
    await dropOwnIndexes();
    const pool = new pg.Pool({ connectionString: db.url, max: 1 });
    const holder = new pg.Client({ connectionString: db.url });
    await holder.connect();
    try {
      // A writer's open transaction on tickets: a concurrent build waits for it to end.
      await holder.query(`SET ROLE "${scope.role}"`);
      await holder.query("BEGIN");
      await holder.query(`LOCK TABLE "${scope.schema}"."tickets" IN ROW EXCLUSIVE MODE`);
      const run = await startDataIndexes(pool, recordingLog());
      expect(run.planned).toBeGreaterThan(1);
      await buildWaiting();
      const free = await Promise.race([pool.query("SELECT 1 AS one").then(() => "free"), new Promise((resolve) => setTimeout(() => resolve("taken"), 5000))]);
      expect(free).toBe("free");
      await holder.query("COMMIT");
      expect(await run.done).toMatchObject({ built: run.planned, failed: 0 });
    } finally {
      await holder.end();
      await pool.end();
    }
  });

  it("leaves the work to the worker already doing it", async () => {
    await dropOwnIndexes();
    const holder = await db.pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(7245902)");
      const log = recordingLog();
      const run = await startDataIndexes(db.pool, log);
      expect(run.planned).toBe(0);
      expect(await run.done).toMatchObject({ skipped: true, built: 0 });
      expect(log.lines.map((line) => line.message)).toEqual(["data indexes are being checked by another worker"]);
      expect(await ownIndexes("tickets")).toEqual({});
    } finally {
      await holder.query("SELECT pg_advisory_unlock(7245902)");
      holder.release();
    }
  });

  it("stops between builds and lets go of its connection, and the next start finishes the work", async () => {
    const log = recordingLog();
    const run = await startDataIndexes(db.pool, log);
    expect(run.planned).toBeGreaterThan(1);
    await run.stop();
    const report = await run.done;
    expect(report.stopped).toBe(true);
    expect(report.built + report.rebuilt).toBeLessThan(run.planned);
    // A build cut off by the stop finishes (or fails) on the server, holding the lock until it does.
    let next = await startDataIndexes(db.pool, recordingLog());
    for (let attempt = 0; attempt < 50 && (await next.done).skipped; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      next = await startDataIndexes(db.pool, recordingLog());
    }
    expect(await next.done).toMatchObject({ skipped: false, failed: 0 });
    for (const table of ["plain_renamed", "tickets", "triaged", "t".repeat(63)]) {
      expect(Object.keys(await ownIndexes(table)).length, table).toBeGreaterThan(0);
      expect(Object.values(await ownIndexes(table)).every((index) => index.valid), table).toBe(true);
    }
  });

  it("never fails the plugin's start: a database it cannot reach is logged and left for the next start", async () => {
    const log = recordingLog();
    const down = async () => { throw new Error("database down"); };
    const run = await startDataIndexes({ query: down, connect: down } as unknown as Pool, log);
    expect(run.planned).toBe(0);
    expect(await run.done).toMatchObject({ skipped: true, built: 0 });
    await run.stop();
    expect(log.lines).toEqual([{ level: "warn", message: "data indexes not checked; they are checked again at the next start", meta: { error: "Error: database down" } }]);
  });
});

describe("a schema change on a table while its index is built", () => {
  let near: CompanyScope;
  beforeAll(async () => {
    near = await ensureCompany(db.pool, NEAR);
  });

  /** A table of NEAR's with rows, its indexes made with it. */
  async function filled(name: string, changes: SchemaService): Promise<void> {
    await changes.createTable(near, { name, fields: [{ name: "body", kind: "long_text" }] }, by);
    await withCompany(db.pool, near, async ({ client }) => {
      await client.query(`INSERT INTO ${JSON.stringify(name)} ("body") SELECT 'Row ' || i FROM generate_series(1, 1000) AS i`);
    });
  }

  /** A writer's open transaction on the table, which keeps a concurrent build of its index waiting. */
  async function writer(table: string): Promise<pg.Client> {
    const holder = new pg.Client({ connectionString: db.url });
    await holder.connect();
    await holder.query(`SET ROLE "${near.role}"`);
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE "${near.schema}".${JSON.stringify(table)} IN ROW EXCLUSIVE MODE`);
    return holder;
  }

  /** Holds a build's `CREATE INDEX` back until `open`, for the writer to take its lock first (the add before it waits for no writer). */
  function afterWriter(): { before: (sql: string) => Promise<void>; open: () => void } {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { open, before: async (sql) => { if (sql.startsWith("CREATE INDEX CONCURRENTLY")) await opened; } };
  }

  async function sentAlters(): Promise<number> {
    return (await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE 'ALTER TABLE%' AND pid <> pg_backend_pid()")).rows[0]!.n;
  }

  it("waits for the build, then goes ahead: a second AI column added while the first one's index is built", async () => {
    const log = recordingLog();
    const late = afterWriter();
    const recording = recordingConnect(late.before);
    const builds = dataIndexBuilds(db.pool, log, { connect: recording.connect });
    const changes = new SchemaService(db.pool, builds);
    await filled("queue", changes);
    await changes.addField(near, "queue", aiField("refund"));
    const holder = await writer("queue");
    late.open();
    try {
      await buildWaiting();
      let added = false;
      const second = changes.addField(near, "queue", aiField("urgent")).then((info) => { added = true; return info; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(added).toBe(false);
      // Not sent, to wait in the database behind the build's lock, with every reader of the table
      // queued behind it until the build's last step and the deadlock between the two.
      expect(await sentAlters()).toBe(0);
      await holder.query("COMMIT");
      expect((await second).fields.map((field) => field.name)).toEqual(["body", "refund", "urgent"]);
      await builds.idle();
    } finally {
      await holder.end();
    }
    expect(await ownIndexes("queue", near)).toEqual({
      created_at: { valid: true, definition: "USING btree (created_at)" },
      updated_at_id: { valid: true, definition: "USING btree (updated_at, id)" },
    });
    expect(log.lines.filter((line) => line.level === "warn")).toEqual([]);
    // Built once, by the first add's build: the second add found it valid and asked for none.
    expect(recording.statements.filter((sql) => sql.startsWith("CREATE INDEX"))).toHaveLength(1);
  });

  it("waits for the start-up run's build of the table too", async () => {
    const gate = new DataIndexGate();
    const changes = new SchemaService(db.pool, dataIndexBuilds(db.pool, recordingLog(), { gate }));
    await filled("backlog", changes);
    await dropOwnIndexes(near);
    const holder = await writer("backlog");
    let run: DataIndexRun | null = null;
    try {
      run = await startDataIndexes(db.pool, recordingLog(), { gate });
      await buildWaiting();
      let added = false;
      const change = changes.addField(near, "backlog", { name: "note", kind: "text" }).then(() => { added = true; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(added).toBe(false);
      expect(await sentAlters()).toBe(0);
      await holder.query("COMMIT");
      await change;
    } finally {
      await holder.end();
    }
    expect(await run!.done).toMatchObject({ failed: 0, timedOut: false });
    expect((await changes.getTable(near, "backlog")).fields.map((field) => field.name)).toEqual(["body", "note"]);
  });

  it("waits only so long: at the bound the change is refused, having taken no lock, and goes ahead once the build is done", async () => {
    const gate = new DataIndexGate(200);
    const late = afterWriter();
    const builds = dataIndexBuilds(db.pool, recordingLog(), { gate, connect: recordingConnect(late.before).connect });
    const changes = new SchemaService(db.pool, builds);
    await filled("slow", changes);
    await changes.addField(near, "slow", aiField("refund"));
    const holder = await writer("slow");
    late.open();
    try {
      await buildWaiting();
      const started = Date.now();
      const refused = await changes.renameTable(near, "slow", "slower").catch((error: unknown) => error);
      expect(Date.now() - started).toBeGreaterThanOrEqual(200);
      expect(refused).toBeInstanceOf(DataError);
      expect(refused).toMatchObject({ code: "conflict", message: 'conflict: an index of table "slow" is still being built; try the change again in a minute' });
      expect(await sentAlters()).toBe(0);
      expect((await changes.listTableNames(near))).toContain("slow");
      await holder.query("COMMIT");
      await builds.idle();
    } finally {
      await holder.end();
    }
    await changes.renameTable(near, "slow", "slower");
    expect(Object.values(await ownIndexes("slower", near)).map((index) => index.valid)).toEqual([true, true]);
  });

  it("purging the trash goes past a table whose index is being built, leaving its trashed column for the next purge, and drops the rest", async () => {
    const gate = new DataIndexGate(200);
    const late = afterWriter();
    const builds = dataIndexBuilds(db.pool, recordingLog(), { gate, connect: recordingConnect(late.before).connect });
    const changes = new SchemaService(db.pool, builds);
    await filled("binned", changes);
    await changes.createTable(near, { name: "spare", fields: [{ name: "body", kind: "text" }] }, by);
    for (const table of ["binned", "spare"]) {
      await changes.addField(near, table, { name: "old_note", kind: "text" });
      await changes.removeField(near, table, "old_note", false);
    }
    await changes.createTable(near, { name: "discard", fields: [] }, by);
    await changes.dropTable(near, "discard", false);
    await changes.addField(near, "binned", aiField("refund"));
    const holder = await writer("binned");
    late.open();
    try {
      await buildWaiting();
      const started = Date.now();
      // The purge runs in the background: past the bound it leaves that table for its next run
      // rather than failing, or queueing its ALTER behind the build with the table's readers behind it.
      const purged = await changes.purgeTrash(near, 0, Date.now() + 5000);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(purged.droppedTables).toEqual([expect.stringMatching(/^_trash_discard_\d+$/)]);
      expect(purged.droppedColumns).toEqual([expect.stringMatching(/^spare\._trash_old_note_\d+$/)]);
      expect(await sentAlters()).toBe(0);
      await holder.query("COMMIT");
      await builds.idle();
    } finally {
      await holder.end();
    }
    expect(await changes.purgeTrash(near, 0, Date.now() + 5000)).toEqual({ droppedTables: [], droppedColumns: [expect.stringMatching(/^binned\._trash_old_note_\d+$/)] });
    expect((await ownIndexes("binned", near)).updated_at_id).toEqual({ valid: true, definition: "USING btree (updated_at, id)" });
  });

  it("from elsewhere, deadlocks with the build, which is tried again once the change is done, and the index is built", async () => {
    const log = recordingLog();
    const late = afterWriter();
    const recording = recordingConnect(late.before);
    const builds = dataIndexBuilds(db.pool, log, { connect: recording.connect, retryPauseMs: 100 });
    const changes = new SchemaService(db.pool, builds);
    await filled("relay", changes);
    await changes.addField(near, "relay", aiField("refund"));
    const holder = await writer("relay");
    // Another worker's change, or an operator's: not through this process's gate. Its own deadlock
    // check is put off, so that the build's is the one that finds the deadlock.
    const admin = new URL(process.env.KYOUBE_TEST_DATABASE_URL!);
    admin.pathname = new URL(db.url).pathname;
    const elsewhere = new pg.Client({ connectionString: admin.toString() });
    await elsewhere.connect();
    try {
      await elsewhere.query("SET deadlock_timeout = '10s'");
      await elsewhere.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await elsewhere.query("SELECT 1");
      late.open();
      await buildWaiting();
      const altered = elsewhere.query(`ALTER TABLE "${near.schema}"."relay" ADD COLUMN "elsewhere" integer`);
      await holder.query("COMMIT");
      await altered;
      await elsewhere.query("COMMIT");
      await builds.idle();
    } finally {
      await elsewhere.end();
      await holder.end();
    }
    expect(log.lines.filter((line) => line.level === "warn")).toEqual([]);
    expect(log.lines.filter((line) => line.message.startsWith("data index build met a lock conflict")).map((line) => [line.meta?.attempt, line.meta?.error])).toEqual([[1, "error: deadlock detected"]]);
    expect(recording.statements.filter((sql) => sql.startsWith("CREATE INDEX"))).toHaveLength(2);
    expect(await ownIndexes("relay", near)).toEqual({
      created_at: { valid: true, definition: "USING btree (created_at)" },
      updated_at_id: { valid: true, definition: "USING btree (updated_at, id)" },
    });
  });

  it("a build asked for while another session holds the index's lock waits for it to let go, and builds the index if that session dropped it", async () => {
    const changes = new SchemaService(db.pool, dataIndexBuilds(db.pool, recordingLog()));
    await filled("handoff", changes);
    const id = await tableId("handoff", near);
    const index = dataIndexName(id, "updated_at_id");
    // Another session's build of the same index, cut off: it left the index INVALID (a unique build
    // over two rows made in one statement, which share their created_at) and, holding the index's
    // lock, is about to drop it.
    await withCompany(db.pool, near, async ({ client }) => { await client.query(`INSERT INTO "handoff" ("body") SELECT 'Twin ' || i FROM generate_series(1, 2) AS i`); });
    const other = new pg.Client({ connectionString: db.url });
    await other.connect();
    const log = recordingLog();
    const recording = recordingConnect();
    const builds = dataIndexBuilds(db.pool, log, { connect: recording.connect });
    try {
      // As a build does: the lock as the login role, the index as the table's owner.
      await other.query("SELECT pg_advisory_lock(7245902, hashtext($1))", [`"${near.schema}"."${index}"`]);
      await other.query(`SET ROLE "${near.role}"`);
      await expect(other.query(`CREATE UNIQUE INDEX CONCURRENTLY "${index}" ON "${near.schema}"."handoff" ("created_at")`)).rejects.toThrow();
      const oid = (await db.pool.query<{ oid: string }>("SELECT to_regclass($1)::oid::text AS oid", [`${near.schema}.handoff`])).rows[0]!.oid;
      builds.build({ companyId: NEAR, schema: near.schema, role: near.role, tableId: id, table: "handoff", tableOid: oid, kind: "updated_at_id", index });
      let idle = false;
      const done = builds.idle().then(() => { idle = true; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(idle).toBe(false);
      await other.query(`DROP INDEX CONCURRENTLY "${near.schema}"."${index}"`);
      await other.query("RESET ROLE");
      await other.query("SELECT pg_advisory_unlock(7245902, hashtext($1))", [`"${near.schema}"."${index}"`]);
      await done;
    } finally {
      await other.end();
    }
    expect((await ownIndexes("handoff", near)).updated_at_id).toEqual({ valid: true, definition: "USING btree (updated_at, id)" });
    expect(log.lines.map((line) => [line.level, line.message])).toEqual([["info", "data index built"]]);
    // It looked again once it had the lock: no INVALID index of its name was left to drop.
    expect(recording.statements.filter((sql) => /^(CREATE|DROP) INDEX/.test(sql))).toEqual([expect.stringMatching(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS /)]);
  });

  it("a burst of builds after changes runs one at a time, on one connection, and an index asked for again while queued is queued once", async () => {
    let opened = 0;
    let open = 0;
    let most = 0;
    const recording = recordingConnect();
    const connect = async () => {
      const client = await recording.connect();
      opened += 1;
      open += 1;
      most = Math.max(most, open);
      const end = client.end.bind(client);
      (client as { end: unknown }).end = async () => {
        open -= 1;
        return end();
      };
      return client;
    };
    const log = recordingLog();
    const builds = dataIndexBuilds(db.pool, log, { connect });
    const changes = new SchemaService(db.pool, builds);
    const tables = ["burst_a", "burst_b", "burst_c", "burst_d"];
    for (const table of tables) await filled(table, changes);
    // First AI columns added on four tables at once: four builds asked for together.
    await Promise.all(tables.map((table) => changes.addField(near, table, aiField("refund"))));
    await builds.idle();
    expect(most).toBe(1);
    expect(opened).toBe(4);
    for (const table of tables) expect((await ownIndexes(table, near)).updated_at_id, table).toEqual({ valid: true, definition: "USING btree (updated_at, id)" });
    expect(log.lines.filter((line) => line.message === "data index built").map((line) => line.meta?.table).sort()).toEqual(tables);

    // The same index asked for three times while a build of another runs: queued once.
    await withCompany(db.pool, near, async ({ client }) => {
      for (const table of ["burst_a", "burst_b"]) await client.query(`DROP INDEX "${dataIndexName(await tableId(table, near), "updated_at_id")}"`);
    });
    const target = async (table: string): Promise<DataIndexTarget> => {
      const id = await tableId(table, near);
      const oid = (await db.pool.query<{ oid: string }>("SELECT to_regclass($1)::oid::text AS oid", [`${near.schema}.${table}`])).rows[0]!.oid;
      return { companyId: NEAR, schema: near.schema, role: near.role, tableId: id, table, tableOid: oid, kind: "updated_at_id", index: dataIndexName(id, "updated_at_id") };
    };
    const [a, b] = [await target("burst_a"), await target("burst_b")];
    opened = 0;
    builds.build(a);
    builds.build(b);
    builds.build(b);
    builds.build(b);
    await builds.idle();
    expect(opened).toBe(2);
    expect(Object.values(await ownIndexes("burst_b", near)).every((index) => index.valid)).toBe(true);
  });

  /** A build's own target, as a change hands it on, for a table of NEAR's. */
  async function targetOf(table: string): Promise<DataIndexTarget> {
    const id = await tableId(table, near);
    const oid = (await db.pool.query<{ oid: string }>("SELECT to_regclass($1)::oid::text AS oid", [`${near.schema}.${table}`])).rows[0]!.oid;
    return { companyId: NEAR, schema: near.schema, role: near.role, tableId: id, table, tableOid: oid, kind: "updated_at_id", index: dataIndexName(id, "updated_at_id") };
  }

  async function dropIndexOf(table: string): Promise<void> {
    await withCompany(db.pool, near, async ({ client }) => { await client.query(`DROP INDEX IF EXISTS "${dataIndexName(await tableId(table, near), "updated_at_id")}"`); });
  }

  const deadlocked = () => Object.assign(new pg.DatabaseError("deadlock detected", 0, "error"), { code: "40P01" });

  it("a shutdown during a retry's pause starts no further build, after a change or in the start-up run", async () => {
    for (const table of ["burst_c", "burst_d"]) await dropIndexOf(table);
    let creates = 0;
    let opened = 0;
    const recording = recordingConnect(async (sql) => {
      if (sql.startsWith("CREATE INDEX CONCURRENTLY")) {
        creates += 1;
        throw deadlocked();
      }
    });
    const connect = async () => {
      opened += 1;
      return recording.connect();
    };
    const pausing = async (log: ReturnType<typeof recordingLog>) => {
      for (let attempt = 0; !log.lines.some((line) => line.message === "data index build met a lock conflict; it is tried again"); attempt += 1) {
        if (attempt > 200) throw new Error("no retry was paused for");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };

    // After changes: the first build pauses before its second try, the second waits its turn.
    const log = recordingLog();
    const builds = dataIndexBuilds(db.pool, log, { connect, retryPauseMs: 60_000 });
    builds.build(await targetOf("burst_c"));
    builds.build(await targetOf("burst_d"));
    await pausing(log);
    const stopping = Date.now();
    await builds.stop();
    expect(Date.now() - stopping).toBeLessThan(1000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([creates, opened]).toEqual([1, 1]);
    expect(log.lines.filter((line) => line.message !== "data index build met a lock conflict; it is tried again")).toEqual([]);

    // The start-up run: stopped in the pause, it ends there, with the rest of its list left.
    creates = 0;
    const runLog = recordingLog();
    const run = await startDataIndexes(db.pool, runLog, { connect: recording.connect, retryPauseMs: 60_000 });
    expect(run.planned).toBeGreaterThan(1);
    await pausing(runLog);
    const ending = Date.now();
    await run.stop();
    expect(Date.now() - ending).toBeLessThan(1000);
    expect(await run.done).toMatchObject({ stopped: true, built: 0, failed: 0 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(creates).toBe(1);
  });

  it("in the start-up run, a build that deadlocks at every try fails that table only, and the run goes on with the next", async () => {
    const recording = recordingConnect(async (sql) => {
      if (sql.startsWith("CREATE INDEX CONCURRENTLY") && sql.includes('."burst_c"')) throw deadlocked();
    });
    const log = recordingLog();
    const run = await startDataIndexes(db.pool, log, { connect: recording.connect, retryPauseMs: 10 });
    expect(run.planned).toBe(2);
    expect(await run.done).toMatchObject({ built: 1, failed: 1, timedOut: false, stopped: false });
    expect(recording.statements.filter((sql) => sql.startsWith("CREATE INDEX CONCURRENTLY") && sql.includes('."burst_c"'))).toHaveLength(3);
    expect(log.lines.filter((line) => line.level === "warn").map((line) => [line.meta?.table, line.meta?.error])).toEqual([["burst_c", "error: deadlock detected"]]);
    expect((await ownIndexes("burst_d", near)).updated_at_id).toEqual({ valid: true, definition: "USING btree (updated_at, id)" });
    expect(await (await startDataIndexes(db.pool, recordingLog())).done).toMatchObject({ built: 1, failed: 0 });
  });

  it("lets a build of a table through once a change to it has failed", async () => {
    const log = recordingLog();
    const builds = dataIndexBuilds(db.pool, log);
    const changes = new SchemaService(db.pool, builds);
    await changes.createIndex(near, "spare", ["body"], false);
    // The same index again fails inside the gate, in the database.
    await expect(changes.createIndex(near, "spare", ["body"], false)).rejects.toMatchObject({ code: "conflict" });
    builds.build(await targetOf("spare"));
    const settled = await Promise.race([builds.idle().then(() => "built"), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 5000))]);
    expect(settled).toBe("built");
    expect(log.lines.map((line) => line.message)).toEqual(["data index built"]);
    expect((await ownIndexes("spare", near)).updated_at_id).toEqual({ valid: true, definition: "USING btree (updated_at, id)" });
    await dropIndexOf("spare");
  });

  it("in the start-up run, a build that waited past its lock timeout is tried again, and built once the long transaction is over", async () => {
    await dropOwnIndexes(near);
    const holder = new pg.Client({ connectionString: db.url });
    await holder.connect();
    await holder.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await holder.query("SELECT 1");
    let creates = 0;
    const recording = recordingConnect(async (sql) => {
      // The long transaction ends while the first build is paused before its second try.
      if (sql.startsWith("CREATE INDEX CONCURRENTLY") && ++creates === 2) await holder.query("COMMIT");
    });
    const log = recordingLog();
    try {
      const run = await startDataIndexes(db.pool, log, { connect: recording.connect, lockTimeout: "200ms", retryPauseMs: 10 });
      expect(await run.done).toMatchObject({ built: run.planned, failed: 0, timedOut: false });
    } finally {
      await holder.end();
    }
    expect(log.lines.filter((line) => line.level === "warn")).toEqual([]);
    expect(log.lines.filter((line) => line.message.startsWith("data index build met a lock conflict")).map((line) => line.meta?.error)).toEqual(["error: canceling statement due to lock timeout"]);
  });
});
