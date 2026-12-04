import { createServer, type Server, type Socket } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RecordsService } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { createTestDatabase } from "./setup.js";

/**
 * One deadline for a whole sql_select call (src/db/sql-reader.ts CALL_BUDGET_MS): waiting for a
 * session, provisioning the reader, logging in, the table locks, Postgres's analysis of the
 * statement and the statement itself each draw on what is left of it. Here each step is held in
 * turn, and then several at once, and the call must answer within its deadline with the tool's
 * retryable `provider_unavailable`, leaving no session behind. Before 1.19.0's third layer each
 * step had a limit of its own (or none), and a call could outlast the 30 seconds the core waits.
 */
const A = "9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a";
const B = "9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b";
/** A statement that takes far longer than any limit here on any machine, and reads no table. */
const SLOW = "select count(*) as n from generate_series(1, 600000000) as g(n)";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let a: CompanyScope;
let b: CompanyScope;
let schema: SchemaService;
let admin: pg.Client;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-reader-deadline.spec.ts", "src/db/migrate.ts")));
  schema = new SchemaService(db.pool);
  a = await ensureCompany(db.pool, A);
  b = await ensureCompany(db.pool, B);
  for (const name of ["first", "second", "third"]) await schema.createTable(a, { name, fields: [{ name: "v", kind: "text" }] }, { kind: "user", id: "u1" });
  admin = new pg.Client({ connectionString: (() => { const url = new URL(process.env.KYOUBE_TEST_DATABASE_URL!); url.pathname = new URL(db.url).pathname; return url.toString(); })() });
  await admin.connect();
  // Both companies' readers exist, as after each one's first sql_select.
  const warm = new SqlReader(db.pool, { connectionString: db.url });
  for (const scope of [a, b]) await warm.select(scope, "SELECT 1 AS one", [], { timeoutMs: 5000 });
}, 60_000);
afterAll(async () => {
  await Promise.all(holders);
  await admin?.end();
  await db.close();
});

interface Timed { ms: number; ok?: unknown; error?: { code?: string; message?: string } }
async function timed(promise: Promise<unknown>): Promise<Timed> {
  const started = performance.now();
  try {
    return { ok: await promise, ms: performance.now() - started };
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return { error: { code: e.code, message: e.message }, ms: performance.now() - started };
  }
}

/** Holds ACCESS EXCLUSIVE on one of A's tables for `ms`, as a schema change does. */
async function holdTable(name: string, ms: number): Promise<{ released: Promise<void> }> {
  const holder = new pg.Client({ connectionString: db.url });
  holder.on("error", () => {});
  await holder.connect();
  await holder.query(`BEGIN; SET LOCAL ROLE "${a.role}"; LOCK TABLE "${a.schema}"."${name}" IN ACCESS EXCLUSIVE MODE`);
  const released = new Promise<void>((resolve) => setTimeout(() => { void holder.query("ROLLBACK").catch(() => {}).then(() => holder.end().catch(() => {})).then(() => resolve()); }, ms));
  holders.push(released);
  return { released };
}
const holders: Array<Promise<void>> = [];

const sessions = async (): Promise<number> => (await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name = 'kyoube-apps-sql'")).rowCount ?? 0;
const noSessionLeft = (): Promise<void> => vi.waitFor(async () => expect(await sessions()).toBe(0), { timeout: 8000, interval: 50 });

describe("a sql_select call's one deadline", () => {
  it("waits two seconds in all for the tables a statement names, however many are being changed one after another", async () => {
    const tool = new RecordsService(db.pool, schema, new SqlReader(db.pool, { connectionString: db.url }));
    // `first` is released after 1.2 s; `second` stays locked. A limit per table would wait 1.2 s and then 2 s more.
    const one = await holdTable("first", 1200);
    const two = await holdTable("second", 4500);
    const call = await timed(tool.sqlSelect(a, "select f.v from first f, second s, third t", []));
    expect(call.error?.code).toBe("provider_unavailable");
    expect(call.error?.message).toMatch(/sql_select waited too long for a table it reads, which is being changed just now/);
    expect(call.ms).toBeGreaterThan(1800);
    expect(call.ms).toBeLessThan(2700);
    await Promise.all([one.released, two.released]);
    expect((await tool.sqlSelect(a, "select count(*) as n from first f, second s, third t", [])).rows).toEqual([{ n: 0 }]);
    await noSessionLeft();
  }, 30_000);

  it("ends a call whose table stays locked at the call's deadline when that comes first", async () => {
    const tool = new RecordsService(db.pool, schema, new SqlReader(db.pool, { connectionString: db.url, callBudgetMs: 900 }));
    const held = await holdTable("first", 3000);
    const call = await timed(tool.sqlSelect(a, "select v from first", []));
    expect(call.error?.code).toBe("provider_unavailable");
    expect(call.ms).toBeLessThan(1500);
    await held.released;
    await noSessionLeft();
  }, 30_000);

  it("ends a call that waits for the plugin's own pool to provision its reader, and gives its session back", async () => {
    const small = new pg.Pool({ connectionString: db.url, max: 1 });
    const busy = await small.connect();
    try {
      const reader = new SqlReader(small, { connectionString: db.url, callBudgetMs: 700 });
      const call = await timed(reader.select(a, async () => "select 1 as one", [], { timeoutMs: 5000 }));
      expect(call.error?.code).toBe("provider_unavailable");
      expect(call.error?.message).toMatch(/ran out of time while preparing the company's reader role/);
      expect(call.ms).toBeGreaterThan(600);
      expect(call.ms).toBeLessThan(1300);
      // Four more, at once: every one answers at its deadline, so none of them kept a session of the four.
      const more = await Promise.all([1, 2, 3, 4, 5, 6].map(() => timed(reader.select(a, async () => "select 1 as one", [], { timeoutMs: 5000 }))));
      for (const each of more) {
        expect(each.error?.code).toBe("provider_unavailable");
        expect(each.ms).toBeLessThan(1600);
      }
      busy.release();
      await vi.waitFor(async () => expect(((await reader.select(a, async () => "select 1 as one", [], { timeoutMs: 5000 })).rows)).toEqual([{ one: 1 }]), { timeout: 15_000, interval: 200 });
    } finally {
      await small.end();
    }
    await noSessionLeft();
  }, 40_000);

  describe("with a database that does not answer", () => {
    let server: Server;
    let port: number;
    const open: Socket[] = [];
    beforeAll(async () => {
      // Accepts a connection and never says a word, as a server behind a dropped route does.
      server = createServer((socket) => { open.push(socket); socket.on("error", () => {}); });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as { port: number }).port;
    });
    afterAll(async () => {
      for (const socket of open) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("ends a login that hangs at the call's deadline, as a retryable answer", async () => {
      const url = new URL(db.url);
      url.host = `127.0.0.1:${port}`;
      const reader = new SqlReader(db.pool, { connectionString: url.toString(), callBudgetMs: 800 });
      const call = await timed(new RecordsService(db.pool, schema, reader).sqlSelect(a, "select 1 as one", []));
      expect(call.error?.code).toBe("provider_unavailable");
      expect(call.error?.message).toBe("provider_unavailable: sql_select could not reach the database just now; try again in a moment");
      expect(call.ms).toBeGreaterThan(700);
      expect(call.ms).toBeLessThan(1500);
    }, 20_000);

    it("answers a login the network refuses the same way, at once", async () => {
      const url = new URL(db.url);
      url.host = "127.0.0.1:1";
      const reader = new SqlReader(db.pool, { connectionString: url.toString() });
      const tool = new RecordsService(db.pool, schema, reader);
      const call = await timed(tool.sqlSelect(a, "select 1 as one", []));
      expect(call.error).toEqual({ code: "provider_unavailable", message: "provider_unavailable: sql_select could not reach the database just now; try again in a moment" });
      expect(call.ms).toBeLessThan(2000);
      // And every later call: each gave its session back.
      const more = await Promise.all([1, 2, 3, 4, 5].map(() => timed(tool.sqlSelect(a, "select 1 as one", []))));
      expect(more.map((each) => each.error?.code)).toEqual(Array.from({ length: 5 }, () => "provider_unavailable"));
    }, 20_000);
  });

  it("provisions the readers of several companies at once: each one's first call, together", async () => {
    // Each reader is granted CONNECT on the one database: eight such grants at once, in a process that has provisioned none of them.
    const ids = Array.from({ length: 8 }, (_, index) => `9c9c9c9c-9c9c-4c9c-8c9c-9c9c9c9c9c${String(index).padStart(2, "0")}`);
    const scopes = [];
    for (const id of ids) scopes.push(await ensureCompany(db.pool, id));
    const reader = new SqlReader(db.pool, { connectionString: db.url, maxConcurrent: 8 });
    const calls = await Promise.all(scopes.map((scope) => timed(reader.select(scope, async () => "select 1 as one", [], { timeoutMs: 5000 }))));
    expect(calls.map((call) => call.error?.message)).toEqual(ids.map(() => undefined));
  }, 30_000);

  it("cuts a statement short when the call's time runs out first, and says so, not that the statement was slow", async () => {
    const reader = new SqlReader(db.pool, { connectionString: db.url, callBudgetMs: 700 });
    const cut = await timed(reader.select(a, async () => SLOW, [], { timeoutMs: 5000 }));
    expect(cut.error?.code).toBe("provider_unavailable");
    expect(cut.error?.message).toMatch(/sql_select ran out of time while running the (statement|call)/);
    expect(cut.ms).toBeLessThan(1300);
    // With time to spare, the statement's own limit is what ends it, and the tool says the query was too slow.
    const roomy = new SqlReader(db.pool, { connectionString: db.url });
    const slow = await timed(roomy.select(a, async () => SLOW, [], { timeoutMs: 300 }));
    expect(slow.error?.code).toBe("57014");
    expect(slow.ms).toBeLessThan(1500);
    await noSessionLeft();
  }, 30_000);

  it("holds the whole call to its deadline when every step is slow at once: the queue, the locks and the statement", async () => {
    // One session for the process, so the call first waits for it; then its table is locked; then its statement is slow.
    const reader = new SqlReader(db.pool, { connectionString: db.url, maxConcurrent: 1, callBudgetMs: 3600 });
    const ahead = timed(reader.select(b, async () => SLOW, [], { timeoutMs: 1000 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const held = await holdTable("first", 1800);
    const call = await timed(reader.select(a, async (session) => {
      await session.lockTables(["first"]);
      return `${SLOW}, first f`;
    }, [], { timeoutMs: 5000 }));
    // About 0.9 s for the session, 0.8 s more for the table, and the statement gets the 1.9 s that are left, not its 5.
    expect(call.error?.code).toBe("provider_unavailable");
    expect(call.error?.message).toMatch(/ran out of time while running the (statement|call)/);
    expect(call.ms).toBeGreaterThan(3300);
    expect(call.ms).toBeLessThan(4200);
    expect((await ahead).error?.code).toBe("57014");
    await held.released;
    await noSessionLeft();
    // The session is free again.
    expect((await reader.select(a, async () => "select 1 as one", [], { timeoutMs: 5000 })).rows).toEqual([{ one: 1 }]);
  }, 30_000);

  it("gives an agent's tool call nine seconds and the host's calls twenty-five, and a wait for a session three and ten", async () => {
    // One session, held for 4.5 seconds by another company's statement.
    const reader = new SqlReader(db.pool, { connectionString: db.url, maxConcurrent: 1 });
    const holding = timed(reader.select(b, async () => SLOW, [], { timeoutMs: 4500, caller: "host" }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const [tool, host, unnamed] = await Promise.all([
      timed(reader.select(a, async () => "select 1 as one", [], { timeoutMs: 5000, caller: "tool" })),
      timed(reader.select(a, async () => "select 1 as one", [], { timeoutMs: 5000, caller: "host" })),
      timed(reader.select(a, async () => "select 1 as one", [], { timeoutMs: 5000 })),
    ]);
    // The tool call is withdrawn after three seconds, which leaves it six of its nine to run in, well inside the gateway's ten.
    expect(tool.error?.message).toBe("provider_unavailable: sql_select could not get a database session within 3 seconds: every session it may use was busy with other calls; try again in a moment");
    expect(tool.ms).toBeGreaterThan(2800);
    expect(tool.ms).toBeLessThan(3600);
    // The host's call may wait ten, and is served when the session comes free; so is one that does not say who it is for.
    for (const call of [host, unnamed]) {
      expect((call.ok as { rows: unknown[] }).rows).toEqual([{ one: 1 }]);
      expect(call.ms).toBeGreaterThan(4000);
    }
    expect((await holding).error?.code).toBe("57014");
    await noSessionLeft();
  }, 30_000);

  it("ends an agent's tool call within nine seconds whatever it waits for, and a host's call within twenty-five", async () => {
    const reader = new SqlReader(db.pool, { connectionString: db.url });
    // The table stays locked for as long as either call could wait; the lock's own two seconds end both first.
    const held = await holdTable("third", 2600);
    const tool = await timed(new RecordsService(db.pool, schema, reader).sqlSelect(a, "select v from third", [], { caller: "tool" }));
    expect(tool.error?.code).toBe("provider_unavailable");
    expect(tool.ms).toBeLessThan(2700);
    await held.released;
    // A login that never answers: the tool call ends at nine seconds, not at the connection's ten.
    const sockets: Socket[] = [];
    const server = createServer((socket) => { sockets.push(socket); socket.on("error", () => {}); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = new URL(db.url);
      url.host = `127.0.0.1:${(server.address() as { port: number }).port}`;
      const silent = new RecordsService(db.pool, schema, new SqlReader(db.pool, { connectionString: url.toString() }));
      const call = await timed(silent.sqlSelect(a, "select 1 as one", [], { caller: "tool" }));
      expect(call.error?.code).toBe("provider_unavailable");
      expect(call.ms).toBeGreaterThan(8500);
      expect(call.ms).toBeLessThan(9700);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 40_000);

  it("never lets a call outlast its deadline, whatever is held: a hundred calls against a locked table, a slow statement and a small budget", async () => {
    // The probe budget is out of the way: it charges a slow probe for its time, and on a slow machine company a's
    // probes against the locked table spent its minute, so the check below that the sessions are free was answered busy.
    const reader = new SqlReader(db.pool, { connectionString: db.url, callBudgetMs: 1200, queueDeadlineMs: 10_000, probeBudget: { bytes: 1024 ** 4 } });
    const tool = new RecordsService(db.pool, schema, reader);
    const held = await holdTable("second", 2500);
    const calls = await Promise.all(Array.from({ length: 100 }, (_, index) => timed(
      index % 3 === 0 ? tool.sqlSelect(a, "select v from second", []) : index % 3 === 1 ? reader.select(b, async () => SLOW, [], { timeoutMs: 5000 }) : tool.sqlSelect(b, "select 1 as one", []),
    )));
    const slowest = Math.max(...calls.map((call) => call.ms));
    expect(slowest).toBeLessThan(1900);
    expect([...new Set(calls.filter((call) => call.error).map((call) => `${call.error!.code}: ${call.error!.message}`.replace(/\d+ sql_select calls/, "N sql_select calls")))].filter((answer) => !answer.startsWith("provider_unavailable: "))).toEqual([]);
    await held.released;
    await noSessionLeft();
    // And the sessions are all free again: a quick call of each company is answered.
    expect((await tool.sqlSelect(a, "select count(*) as n from second", [])).rows).toEqual([{ n: 0 }]);
    expect((await tool.sqlSelect(b, "select 1 as one", [])).rows).toEqual([{ one: 1 }]);
  }, 40_000);
});
