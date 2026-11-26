// What the Apps plugin's hot paths ask Postgres for, per call: how many statements, and how many
// bytes of rows come back (the rows as JSON text, after node-pg has parsed them). The whole plugin
// runs on a real database behind a pool that records every statement it is handed, through
// `pool.query` and through the clients `pool.connect` lends out, as the plugin uses both.
//
// The numbers are recorded, not asserted, unless a budget below says otherwise: set
// KYOUBE_QUERY_REPORT to a file path and the run writes every measurement there as JSON.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type pg from "pg";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { createPolicyReader } from "@kyoube/visibility";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppStore } from "../../src/apps/store.js";
import type { DataActor } from "../../src/data/permissions.js";
import { DataService } from "../../src/data/service.js";
import { resetCompanyCache } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import type { FetchResponse } from "../../src/decisions/client.js";
import { DecisionService } from "../../src/decisions/service.js";
import { setDecisionSettings } from "../../src/decisions/store.js";
import manifest from "../../src/manifest.js";
import { createAppsPlugin } from "../../src/plugin.js";
import { AppTaskStore } from "../../src/tasks/store.js";
import { createTestDatabase } from "./setup.js";

// ---- the counting pool ---------------------------------------------------

interface Statement { sql: string; rows: number; bytes: number }
interface Measurement { queries: number; bytes: number; ms: number; statements: Statement[] }

/**
 * Wraps a pool so every statement it runs is recorded while `measure` is running: the pool's own
 * `query`, and `query` on every client `connect` hands out (transactions: BEGIN, SET LOCAL, the
 * work, COMMIT each count once). A statement that fails counts too, with no rows.
 */
function countingPool(pool: pg.Pool) {
  let log: Statement[] | null = null;
  const record = (text: unknown, result: { rows?: unknown[] } | null) => {
    if (!log) return;
    const sql = typeof text === "string" ? text : String((text as { text?: unknown } | null)?.text ?? "");
    const rows = result?.rows ?? [];
    log.push({ sql, rows: rows.length, bytes: rows.length > 0 ? Buffer.byteLength(JSON.stringify(rows)) : 0 });
  };
  const counted = (target: { query: (...args: never[]) => Promise<unknown> }) => async (...args: unknown[]) => {
    try {
      const result = await (target.query as (...a: unknown[]) => Promise<{ rows?: unknown[] }>)(...args);
      record(args[0], result);
      return result;
    } catch (error) {
      record(args[0], null);
      throw error;
    }
  };
  const proxied = new Proxy(pool, {
    get(target, prop) {
      if (prop === "query") return counted(target);
      if (prop === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(inner, key) {
              if (key === "query") return counted(inner);
              const value = Reflect.get(inner, key, inner);
              return typeof value === "function" ? value.bind(inner) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    pool: proxied as pg.Pool,
    async measure(fn: () => Promise<unknown>): Promise<Measurement> {
      const statements: Statement[] = [];
      log = statements;
      const started = performance.now();
      try {
        await fn();
      } finally {
        log = null;
      }
      const ms = Math.round((performance.now() - started) * 10) / 10;
      return { queries: statements.length, bytes: statements.reduce((sum, entry) => sum + entry.bytes, 0), ms, statements };
    },
  };
}

// ---- the company --------------------------------------------------------

const C = "66666666-6666-4666-8666-666666666611";
/** A second company, for the table list: it starts with no tables. */
const C2 = "66666666-6666-4666-8666-666666666612";
const OPERATORS = Array.from({ length: 12 }, (_, i) => `op-${i + 1}`);
const ROLES: Record<string, string> = { "owner-1": "owner", "admin-1": "admin", "viewer-1": "viewer", ...Object.fromEntries(OPERATORS.map((id) => [id, "operator"])) };
const MIGRATIONS = migrationsDirFrom(import.meta.url.replace("tests/integration/hot-path-queries.spec.ts", "src/db/migrate.ts"));
/** An app page of 64 KiB: the size the runtime calls that never show the page should not pay for. */
const SOURCE = `<!doctype html><html><body><script>${"/* page */".padEnd(64 * 1024, "x")}</script></body></html>`;
const APPS_WITH_CONNECTIONS = 10;
const DONE_TASKS = 20;
const AGENT = "agent-1";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let counting: ReturnType<typeof countingPool>;
let dir: string;
let harness: ReturnType<typeof createTestHarness>;
let commentReads = 0;
let memberReads = 0;
let taskId = "";
const ticketIds: string[] = [];
const report: Record<string, unknown> = {};

const asUser = (userId: string, companyId = C) => ({ actor: { type: "user" as const, userId }, companyId });
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const summary = (m: Measurement) => ({ queries: m.queries, bytes: m.bytes, ms: m.ms });

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  counting = countingPool(db.pool);
  dir = mkdtempSync(path.join(os.tmpdir(), "kyoube-apps-hot-paths-"));
  harness = createTestHarness({ manifest });
  harness.seed({
    companies: [{ id: C, name: "Acme", issuePrefix: "HD" } as never, { id: C2, name: "Beta", issuePrefix: "BT" } as never],
    accessMembers: [C, C2].flatMap((companyId) => Object.entries(ROLES).map(([userId, role]) => ({
      id: `${companyId}-${userId}`, companyId, principalType: "user", principalId: userId, status: "active", membershipRole: role, grants: [], createdAt: "2026-01-01", updatedAt: "2026-01-01",
    } as never))),
    agents: [{ id: AGENT, companyId: C, name: "Mailer", status: "idle" } as never],
  });
  // The plugin reads an issue's comments through the host; counted to show what the result text costs.
  const listComments = harness.ctx.issues.listComments.bind(harness.ctx.issues);
  harness.ctx.issues.listComments = (async (...args: Parameters<typeof listComments>) => {
    commentReads += 1;
    return listComments(...args);
  }) as typeof listComments;
  // The same for the company's member listing, which every fresh role check and the people table read.
  const listMembers = harness.ctx.access.members.list.bind(harness.ctx.access.members);
  harness.ctx.access.members.list = (async (...args: Parameters<typeof listMembers>) => {
    memberReads += 1;
    return listMembers(...args);
  }) as typeof listMembers;
  const plugin = createAppsPlugin({
    loadKyoubeConfig: async () => ({ home: "/kyoubeai", hermesHome: "/kyoubeai/.hermes", dataDatabaseUrl: db.url, publicUrl: "http://localhost:3100", paperclipApiUrl: "http://127.0.0.1:3100" }),
    migrationsDir: MIGRATIONS,
    createPool: () => counting.pool,
    migrate: (pool, migrations) => runMetaMigrations(pool, migrations),
    licence: { unlocked: async () => true },
    rulesTokenPath: path.join(dir, "rules-token"),
    visibilityDir: dir,
    policyReader: createPolicyReader({ dir, checkMs: 0 }),
  });
  await plugin.definition.setup(harness.ctx);
  const owner = asUser("owner-1");

  // Data: one table of 50 tickets.
  await harness.performAction("data.create_table", { name: "tickets", fields: [{ name: "subject", kind: "text" }, { name: "body", kind: "long_text" }] }, owner);
  await harness.performAction("data.set_agent_grant", { agentId: AGENT, level: "read" }, owner);
  const inserted = await harness.performAction<Array<{ id: string }>>("data.insert", {
    table: "tickets", rows: Array.from({ length: 50 }, (_, i) => ({ subject: `Ticket ${i}`, body: `Please refund order ${i}` })),
  }, owner);
  ticketIds.push(...inserted.map((row) => row.id));

  // Groups with data levels: the people table's sources.
  const group = (name: string, dataLevel: string | null, members: string[]) =>
    harness.performAction("groups.save", { group: { name, dataLevel, members, agents: [], apps: [] } }, owner);
  await group("Writers", "write", ["op-1", "op-2", "op-3", "op-4"]);
  await group("Readers", "read", ["op-5", "op-6", "op-7", "op-8"]);
  await group("Builders", "schema", ["op-8", "op-9", "viewer-1", "admin-1"]);
  await group("Plain", null, ["op-10"]);

  // Apps: ten published apps that each declare a connection, and one with a task template. Published
  // through the store, as a person's confirmed publish leaves them, without the connection settings.
  const store = new AppStore(db.pool);
  for (let i = 0; i < APPS_WITH_CONNECTIONS; i += 1) {
    const slug = `app-${String(i).padStart(2, "0")}`;
    await harness.performAction("apps.create", { manifest: { name: `App ${i}`, slug, tables: [{ name: "tickets" }], connections: [{ name: "stripe" }] }, source: SOURCE }, owner);
    await store.setCurrent(C, slug, 1);
  }
  const helpDesk = await harness.performAction<{ app: { id: string } }>("apps.create", {
    manifest: { name: "Help Desk", slug: "help-desk", tables: [{ name: "tickets", access: "readwrite" }], tasks: { reply: { agent: "Mailer", title: "Reply", instructions: "Write a reply.", table: "tickets", fields: ["subject"], inputs: {}, writes: [] } } },
    source: SOURCE,
  }, owner);
  await store.setCurrent(C, "help-desk", 1, undefined, { reply: AGENT });

  // Tasks: DONE_TASKS finished ones, each with the agent's reply.
  const tasks = new AppTaskStore(db.pool);
  for (let n = 1; n <= DONE_TASKS; n += 1) {
    const id = uuid(n);
    const at = new Date(Date.UTC(2026, 10, 1) + n * 1000).toISOString();
    harness.seed({
      issues: [{
        id, companyId: C, projectId: null, parentId: null, identifier: `HD-${n}`, title: "Reply", description: null, status: "done",
        assigneeAgentId: AGENT, assigneeUserId: null, createdByUserId: "op-1", responsibleUserId: "op-1", createdAt: at, updatedAt: at,
      } as never],
      issueComments: [{ id: uuid(100_000 + n), companyId: C, issueId: id, body: `REPLY-${n}`, authorType: "agent", authorAgentId: AGENT, createdAt: at, updatedAt: at, deletedAt: null } as never],
    });
    await tasks.insert(
      { issueId: id, companyId: C, appId: helpDesk.app.id, appSlug: "help-desk", appVersion: 1, template: "reply", agentId: AGENT, tableName: "tickets", rowId: ticketIds[n]!, startedBy: "op-1" },
      { companyId: C, actor: { kind: "user", id: "op-1", runId: null }, operation: "app_task_start", table: "tickets", details: { issueId: id } },
    );
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  taskId = uuid(1);
});

afterAll(async () => {
  if (process.env.KYOUBE_QUERY_REPORT) writeFileSync(process.env.KYOUBE_QUERY_REPORT, `${JSON.stringify(report, null, 2)}\n`);
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("what the Apps hot paths ask Postgres for", () => {
  it("apps.task_get", async () => {
    // The first read of a finished task marks it closed; the second is the steady state.
    await harness.performAction("apps.task_get", { slug: "help-desk", id: taskId }, asUser("op-1"));
    const before = commentReads;
    const measured = await counting.measure(() => harness.performAction("apps.task_get", { slug: "help-desk", id: taskId }, asUser("op-1")));
    report["apps.task_get"] = { ...summary(measured), commentReads: commentReads - before, statements: measured.statements.map((entry) => entry.sql) };
    // Budget: a task read never loads the app's page source. By name, and by size, so that a
    // `SELECT *` or any other way of reading the 64 KiB page fails as well.
    expect(measured.statements.filter((entry) => /\bsource\b/.test(entry.sql)).map((entry) => entry.sql)).toEqual([]);
    expect(Buffer.byteLength(SOURCE)).toBeGreaterThanOrEqual(64 * 1024);
    expect(measured.bytes).toBeLessThan(64 * 1024);
  });

  it("apps.task_list of finished tasks, read twice", async () => {
    await harness.performAction("apps.task_list", { slug: "help-desk" }, asUser("owner-1"));
    const before = commentReads;
    const measured = await counting.measure(() => harness.performAction("apps.task_list", { slug: "help-desk" }, asUser("owner-1")));
    report["apps.task_list"] = { ...summary(measured), tasks: DONE_TASKS, commentReads: commentReads - before };
  });

  it("apps.uses", async () => {
    let uses: Record<string, unknown> = {};
    const measured = await counting.measure(async () => { uses = await harness.performAction("apps.uses", {}, asUser("op-1")); });
    expect(Object.keys(uses)).toHaveLength(APPS_WITH_CONNECTIONS);
    report["apps.uses"] = { ...summary(measured), apps: APPS_WITH_CONNECTIONS + 1 };
  });

  it("tasks.overview", async () => {
    let overview: unknown[] = [];
    const measured = await counting.measure(async () => { overview = await harness.performAction("tasks.overview", {}, asUser("owner-1")); });
    expect(overview).toEqual([{ slug: "help-desk", name: "Help Desk", templates: [{ key: "reply", agentId: AGENT, agentName: "Mailer", table: "tickets", writes: [], status: "ready" }] }]);
    report["tasks.overview"] = { ...summary(measured), apps: APPS_WITH_CONNECTIONS + 1 };
  });

  it("data.tables for 1, 4 and 12 tables", async () => {
    const owner = asUser("owner-1", C2);
    const counts: Record<number, Measurement> = {};
    let made = 0;
    let tables: Array<{ name: string }> = [];
    for (const target of [1, 4, 12]) {
      for (; made < target; made += 1) {
        // Tables of different shapes, and the first one widened later, so each table's fields come back in its own order.
        const extra = Array.from({ length: made % 3 }, (_, k) => ({ name: `x${k}`, kind: "integer" }));
        await harness.performAction("data.create_table", { name: `t_${String(made).padStart(2, "0")}`, fields: [{ name: "b", kind: "text" }, { name: "a", kind: "integer" }, ...extra] }, owner);
        if (made === 2) await harness.performAction("data.add_field", { table: "t_00", field: { name: "late", kind: "boolean" } }, owner);
      }
      counts[target] = await counting.measure(async () => { tables = await harness.getData("data.tables", { companyId: C2, userId: "owner-1" }); });
      expect(tables).toHaveLength(target);
    }
    // Each table as the list gives it is the table as reading it alone gives it.
    expect(tables).toEqual(await Promise.all(tables.map((table) => harness.getData("data.table", { companyId: C2, userId: "owner-1", table: table.name }))));
    report["data.tables"] = Object.fromEntries(Object.entries(counts).map(([tables, measured]) => [tables, summary(measured)]));
    // Budget: the tables, then all their fields, whatever the number of tables.
    expect(Object.fromEntries(Object.entries(counts).map(([tables, measured]) => [tables, measured.queries]))).toEqual({ 1: 2, 4: 2, 12: 2 });
  });

  it("groups.people_levels", async () => {
    let people: Array<{ userId: string }> = [];
    const before = memberReads;
    const measured = await counting.measure(async () => { people = await harness.performAction("groups.people_levels", {}, asUser("owner-1")); });
    const reads = memberReads - before;
    // What each person's level is and where it comes from, whatever the path computes it by.
    expect([...people].sort((a, b) => a.userId.localeCompare(b.userId))).toEqual([
      { userId: "admin-1", role: "admin", level: "schema", source: "role: admin" },
      { userId: "op-1", role: "operator", level: "write", source: "group: Writers" },
      { userId: "op-10", role: "operator", level: "write", source: "role: operator" },
      { userId: "op-11", role: "operator", level: "write", source: "role: operator" },
      { userId: "op-12", role: "operator", level: "write", source: "role: operator" },
      { userId: "op-2", role: "operator", level: "write", source: "group: Writers" },
      { userId: "op-3", role: "operator", level: "write", source: "group: Writers" },
      { userId: "op-4", role: "operator", level: "write", source: "group: Writers" },
      { userId: "op-5", role: "operator", level: "read", source: "group: Readers" },
      { userId: "op-6", role: "operator", level: "read", source: "group: Readers" },
      { userId: "op-7", role: "operator", level: "read", source: "group: Readers" },
      { userId: "op-8", role: "operator", level: "schema", source: "group: Builders, Readers" },
      { userId: "op-9", role: "operator", level: "schema", source: "group: Builders" },
      { userId: "owner-1", role: "owner", level: "schema", source: "role: owner" },
      { userId: "viewer-1", role: "viewer", level: "read", source: "role: viewer (groups cannot raise a viewer)" },
    ]);
    report["groups.people_levels"] = { ...summary(measured), people: people.length, memberReads: reads };
  });

  it("groups.options", async () => {
    let options: { apps: unknown[] } = { apps: [] };
    const before = memberReads;
    const measured = await counting.measure(async () => { options = await harness.performAction("groups.options", {}, asUser("owner-1")); });
    const reads = memberReads - before;
    expect(options.apps).toHaveLength(APPS_WITH_CONNECTIONS + 1);
    await expect(harness.performAction("groups.options", {}, asUser("op-1"))).rejects.toThrow("only company owners and admins manage groups");
    report["groups.options"] = { ...summary(measured), memberReads: reads };
  });

  it("decideRows over 50 rows", async () => {
    await setDecisionSettings(db.pool, C, { agents: true, columns: false, apps: false, guardrail: false, dailyCap: 1000 });
    const data = new DataService({ pool: counting.pool, resolveUserRole: async (_c, id) => ROLES[id] ?? null });
    const ok: FetchResponse = { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ model: "jev-1.13.0", answers: { refund: { noul: 0.97 } } }) };
    const decisions = new DecisionService({
      pool: counting.pool, data,
      providers: {
        settings: async () => ({ provider: "typesafe" as const, baseUrl: "https://api.typesafe.ai", model: "jev-1.13.0", apiKeyRef: {} }),
        resolve: async () => ({ provider: "typesafe", baseUrl: "https://api.typesafe.ai", model: "jev-1.13.0", apiKey: "k" }),
      } as never,
      fetch: async () => ok, sleep: async () => {},
    });
    const agent: DataActor = { kind: "agent", id: AGENT, runId: "run-1" };
    let results: Array<{ rowId: string; result?: unknown }> = [];
    const measured = await counting.measure(async () => {
      ({ results } = await decisions.decideRows(C, agent, "agents", { table: "tickets", ids: ticketIds }, { refund: { type: "check", statement: "Asks for a refund." } }, { quiet: true }));
    });
    expect(results).toHaveLength(50);
    expect(results.every((entry) => "result" in entry)).toBe(true);
    report["decideRows(50)"] = summary(measured);

    // Each row answers for itself, however the rows are read: an id in capitals finds its row, a
    // missing row and an id that is no uuid are that row's own error.
    const missing = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const mixed = await decisions.decideRows(C, agent, "agents", { table: "tickets", ids: [ticketIds[0]!, ticketIds[1]!.toUpperCase(), missing, "not-a-uuid"] }, { refund: { type: "check", statement: "Asks for a refund." } }, { quiet: true });
    expect(mixed.results.map((entry) => ("result" in entry ? { rowId: entry.rowId, answered: true } : entry))).toEqual([
      { rowId: ticketIds[0], answered: true },
      { rowId: ticketIds[1]!.toUpperCase(), answered: true },
      { rowId: missing, error: { code: "not_found", message: `not_found: row ${missing} was not found` } },
      { rowId: "not-a-uuid", error: { code: "invalid", message: "invalid: id must be a uuid" } },
    ]);
  });
});
