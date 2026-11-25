// The four handlers that answer an app's tasks to a person — the `apps.task_list` and `apps.task_get`
// actions and the assistant's `kyoubeai_apps_task_list` and `kyoubeai_apps_task_get` — under
// need-to-know (SECURITY.md, Visibility, "an app's tasks are filtered by the plugin"). The whole
// plugin runs on a real database: the groups service switches the company to need-to-know, the
// plugin's own writer writes the policy files and the task handlers read them, as the core does.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginApiRequestInput } from "@paperclipai/plugin-sdk";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { createPolicyReader } from "@kyoube/visibility";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetCompanyCache } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import manifest from "../../src/manifest.js";
import { createAppsPlugin } from "../../src/plugin.js";
import { AppTaskStore } from "../../src/tasks/store.js";
import { createTestDatabase } from "./setup.js";

const C = "66666666-6666-4666-8666-666666666601";
const OPEN_C = "66666666-6666-4666-8666-666666666602";
const ROLES: Record<string, string> = { "owner-1": "owner", "admin-1": "admin", "member-1": "operator", "member-2": "operator" };
const MIGRATIONS = migrationsDirFrom(import.meta.url.replace("tests/integration/app-task-visibility.spec.ts", "src/db/migrate.ts"));
const SLUG = "help-desk";
const MISSING = "00000000-0000-4000-8000-00000000dead";
/** The host keys agents by id, so each company has its own. */
const AGENT_OF: Record<string, string> = { [C]: "agent-acme", [OPEN_C]: "agent-beta" };

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let dir: string;
let harness: ReturnType<typeof createTestHarness>;
let plugin: ReturnType<typeof createAppsPlugin>;
let store: AppTaskStore;
const appIds = new Map<string, string>();
/** Every task seeded per company, oldest first. */
const seeded = new Map<string, string[]>();
let sequence = 0;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const asUser = (userId: string, companyId = C) => ({ actor: { type: "user" as const, userId }, companyId });

/** One app task as the host would hold it: started by `startedBy`, who made the issue and answers for it. */
async function seedTask(companyId: string, startedBy: string, over: { assigneeUserId?: string; status?: string; reply?: string } = {}): Promise<string> {
  sequence += 1;
  const id = uuid(sequence);
  const at = new Date(Date.UTC(2026, 10, 1) + sequence * 1000).toISOString();
  harness.seed({
    issues: [{
      id, companyId, projectId: null, parentId: null, identifier: `HD-${sequence}`, title: "Reply", description: null, status: over.status ?? "todo",
      assigneeAgentId: AGENT_OF[companyId], assigneeUserId: over.assigneeUserId ?? null, createdByUserId: startedBy, responsibleUserId: startedBy, createdAt: at, updatedAt: at,
    } as never],
    issueComments: over.reply === undefined ? [] : [{ id: uuid(100_000 + sequence), companyId, issueId: id, body: over.reply, authorType: "agent", authorAgentId: AGENT_OF[companyId], createdAt: at, updatedAt: at, deletedAt: null } as never],
  });
  await store.insert(
    { issueId: id, companyId, appId: appIds.get(companyId)!, appSlug: SLUG, appVersion: 1, template: "reply", agentId: AGENT_OF[companyId]!, tableName: "tickets", rowId: null, startedBy },
    { companyId, actor: { kind: "user", id: startedBy, runId: null }, operation: "app_task_start", table: "tickets", details: { issueId: id } },
  );
  // Rows are ordered by start time; keep them apart so the order is the seeding order.
  await new Promise((resolve) => setTimeout(resolve, 2));
  seeded.set(companyId, [...(seeded.get(companyId) ?? []), id]);
  return id;
}

type Task = { id: string; startedBy: { userId: string }; result: string | null };

const actionList = (userId: string, companyId = C) => harness.performAction<Task[]>("apps.task_list", { slug: SLUG }, asUser(userId, companyId));
const actionGet = (userId: string, id: string, companyId = C) => harness.performAction<Task>("apps.task_get", { slug: SLUG, id }, asUser(userId, companyId));
async function actionRefusal(userId: string, id: string): Promise<string> {
  return actionGet(userId, id).then(() => "answered", (error: unknown) => (error instanceof Error ? error.message : String(error)));
}

async function mcp(userId: string, tool: string, args: Record<string, unknown>, companyId = C) {
  const input = {
    routeKey: "mcp.call", method: "POST", path: "/mcp/call", params: {}, query: {},
    body: { companyId, tool, arguments: args }, actor: { actorType: "user", actorId: userId, userId }, companyId, headers: {},
  } as PluginApiRequestInput;
  return (await plugin.definition.onApiRequest!(input)) as { status: number; body: { outcome: string; data?: unknown; code?: string; message?: string; status?: number } };
}
const mcpList = async (userId: string, companyId = C) => {
  const response = await mcp(userId, "kyoubeai_apps_task_list", { app: SLUG }, companyId);
  expect(response.body.outcome).toBe("completed");
  return response.body.data as Task[];
};
const mcpGet = (userId: string, taskId: string) => mcp(userId, "kyoubeai_apps_task_get", { app: SLUG, taskId });

const ids = (tasks: Task[]) => tasks.map((task) => task.id);
/** What anyone who sees everything is answered: the newest 50 of every task the app started. */
const everyTask = (companyId = C) => [...(seeded.get(companyId) ?? [])].reverse().slice(0, 50);

let mine: string[];
let given: string;
let theirs: string[];
let openTheirs: string;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  dir = mkdtempSync(path.join(os.tmpdir(), "kyoube-apps-task-visibility-"));
  harness = createTestHarness({ manifest });
  harness.seed({
    companies: [{ id: C, name: "Acme", issuePrefix: "HD" } as never, { id: OPEN_C, name: "Beta", issuePrefix: "HD" } as never],
    accessMembers: [C, OPEN_C].flatMap((companyId) => Object.entries(ROLES).map(([userId, role]) => ({
      id: `${companyId}-${userId}`, companyId, principalType: "user", principalId: userId, status: "active", membershipRole: role, grants: [], createdAt: "2026-01-01", updatedAt: "2026-01-01",
    } as never))),
    agents: [C, OPEN_C].map((companyId) => ({ id: AGENT_OF[companyId], companyId, name: "Mailer", status: "idle" } as never)),
  });
  plugin = createAppsPlugin({
    loadKyoubeConfig: async () => ({ home: "/kyoubeai", hermesHome: "/kyoubeai/.hermes", dataDatabaseUrl: db.url, publicUrl: "http://localhost:3100", paperclipApiUrl: "http://127.0.0.1:3100" }),
    migrationsDir: MIGRATIONS,
    createPool: () => db.pool,
    migrate: (pool, migrations) => runMetaMigrations(pool, migrations),
    licence: { unlocked: async () => true },
    rulesTokenPath: path.join(dir, "rules-token"),
    visibilityDir: dir,
    // The plugin's reader re-checks the files every two seconds; this one at every read, so the test
    // that breaks the policy file sees it at once.
    policyReader: createPolicyReader({ dir, checkMs: 0 }),
  });
  await plugin.definition.setup(harness.ctx);
  store = new AppTaskStore(db.pool);
  for (const companyId of [C, OPEN_C]) {
    const owner = asUser("owner-1", companyId);
    await harness.performAction("data.create_table", { name: "tickets", fields: [{ name: "subject", kind: "text" }] }, owner);
    await harness.performAction("data.set_agent_grant", { agentId: AGENT_OF[companyId], level: "read" }, owner);
    const created = await harness.performAction<{ app: { id: string } }>("apps.create", {
      manifest: { name: "Help Desk", slug: SLUG, tables: [{ name: "tickets", access: "readwrite" }], tasks: { reply: { agent: "Mailer", title: "Reply", instructions: "Write a reply.", table: "tickets", fields: ["subject"], inputs: {}, writes: [] } } },
      source: "<!doctype html><html><body></body></html>",
    }, owner);
    await harness.performAction("apps.publish", { slug: SLUG, tasksConfirmed: true }, owner);
    appIds.set(companyId, created.app.id);
  }
  await harness.performAction("groups.set_visibility", { mode: "need_to_know" }, asUser("owner-1"));

  mine = [await seedTask(C, "member-1", { status: "done", reply: "MINE-REPLY-1" })];
  theirs = [await seedTask(C, "member-2", { status: "done", reply: "THEIR-REPLY-1" })];
  given = await seedTask(C, "member-2", { assigneeUserId: "member-1" });
  theirs.push(await seedTask(C, "member-2", { status: "in_review", reply: "THEIR-REPLY-2" }));
  mine.push(await seedTask(C, "member-1"));
  openTheirs = await seedTask(OPEN_C, "member-2", { status: "done", reply: "OPEN-REPLY" });
});

// Not the plugin's onShutdown: it would end the pool `db.close` needs to drop this run's roles.
afterAll(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("app tasks under need-to-know, through all four handlers", () => {
  it("a restricted person's list holds only the tasks they started or were given, and no one else's reply", async () => {
    const expected = [mine[1]!, given, mine[0]!];
    for (const tasks of [await actionList("member-1"), await mcpList("member-1")]) {
      expect(ids(tasks)).toEqual(expected);
      expect(tasks.find((task) => task.id === mine[0])).toMatchObject({ result: "MINE-REPLY-1", startedBy: { userId: "member-1" } });
      expect(JSON.stringify(tasks)).not.toContain("THEIR-REPLY");
    }
  });

  it("get of another person's task answers exactly as for an id no task has", async () => {
    const missing = await actionRefusal("member-1", MISSING);
    expect(missing).toContain("no task from this app has that id");
    const missingMcp = await mcpGet("member-1", MISSING);
    expect(missingMcp.body).toMatchObject({ outcome: "rejected", code: "not_found" });
    for (const id of theirs) {
      expect(await actionRefusal("member-1", id)).toBe(missing);
      expect((await mcpGet("member-1", id)).body).toEqual(missingMcp.body);
    }
    expect(await actionGet("member-1", given)).toMatchObject({ id: given });
    expect((await mcpGet("member-1", mine[0]!)).body).toMatchObject({ outcome: "completed", data: { id: mine[0], result: "MINE-REPLY-1" } });
  });

  it("cancel of another person's task answers exactly as for an id no task has, unless they may read it", async () => {
    const cancelAction = (userId: string, id: string) => harness.performAction("apps.task_cancel", { slug: SLUG, id }, asUser(userId)).then(
      () => "answered", (error: unknown) => (error instanceof Error ? error.message : String(error)));
    const cancelMcp = async (userId: string, taskId: string) => (await mcp(userId, "kyoubeai_apps_task_cancel", { app: SLUG, taskId })).body;
    const missing = await cancelAction("member-1", MISSING);
    expect(missing).toContain("no task from this app has that id");
    const missingMcp = await cancelMcp("member-1", MISSING);
    expect(missingMcp).toMatchObject({ outcome: "rejected", code: "not_found" });
    for (const id of theirs) {
      expect(await cancelAction("member-1", id)).toBe(missing);
      expect(await cancelMcp("member-1", id)).toEqual(missingMcp);
    }
    // Given to them: they may read it, so it is refused for what it is.
    expect(await cancelAction("member-1", given)).toContain("only the person who started this task or a company admin can cancel it");
    expect(await cancelMcp("member-1", given)).toMatchObject({ outcome: "rejected", code: "forbidden" });
    // Nothing was cancelled.
    expect(await actionGet("owner-1", theirs[1]!)).toMatchObject({ status: "needs_review" });
    expect(await actionGet("member-1", given)).toMatchObject({ status: "waiting" });
  });

  it("more hidden tasks change nothing in a restricted person's answers", async () => {
    const before = { action: await actionList("member-1"), mcp: await mcpList("member-1") };
    for (let i = 0; i < 55; i += 1) await seedTask(C, "member-2", { status: "done", reply: `MORE-HIDDEN-${i}` });
    expect(await actionList("member-1")).toEqual(before.action);
    expect(await mcpList("member-1")).toEqual(before.mcp);
  });

  it("owners, admins, agents and everyone in an open company get every task, as before", async () => {
    for (const userId of ["owner-1", "admin-1"]) {
      const listed = await actionList(userId);
      expect(ids(listed)).toEqual(everyTask());
      expect(ids(await mcpList(userId))).toEqual(everyTask());
      expect(await actionGet(userId, theirs[0]!)).toMatchObject({ id: theirs[0], result: "THEIR-REPLY-1" });
    }
    const agent = { actor: { type: "agent" as const, agentId: AGENT_OF[C], runId: "run-1" }, companyId: C };
    expect(ids(await harness.performAction<Task[]>("apps.task_list", { slug: SLUG }, agent))).toEqual(everyTask());
    expect(await harness.performAction<Task>("apps.task_get", { slug: SLUG, id: theirs[1]! }, agent)).toMatchObject({ id: theirs[1], result: "THEIR-REPLY-2" });
    expect(ids(await actionList("member-1", OPEN_C))).toEqual([openTheirs]);
    expect(ids(await mcpList("member-1", OPEN_C))).toEqual([openTheirs]);
    expect(await actionGet("member-1", openTheirs, OPEN_C)).toMatchObject({ result: "OPEN-REPLY" });
  });

  it("a policy file that cannot be read: a restricted person is told to try again, the same for every id; owners still get everything", async () => {
    writeFileSync(path.join(dir, `${C}.json`), "{ not json");
    const listRefusal = await actionList("member-1").then(() => "answered", (error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(listRefusal).toContain("provider_unavailable: who may see this app's tasks could not be checked just now; try again later");
    const undecided = await actionRefusal("member-1", MISSING);
    expect(undecided).toBe(listRefusal);
    // The assistant's route answers every 5xx error (`provider_unavailable` is a 503) with its one
    // internal error, which the assistant may retry; the same for every id.
    const undecidedMcp = await mcpGet("member-1", MISSING);
    expect(undecidedMcp).toEqual({ status: 500, body: { error: "error: internal error", code: "error" } });
    expect(await mcp("member-1", "kyoubeai_apps_task_list", { app: SLUG })).toEqual(undecidedMcp);
    for (const id of [mine[0]!, given, ...theirs]) {
      expect(await actionRefusal("member-1", id)).toBe(undecided);
      expect(await mcpGet("member-1", id)).toEqual(undecidedMcp);
    }
    expect(ids(await actionList("owner-1"))).toEqual(everyTask());
    // The open company is not affected.
    expect(ids(await actionList("member-1", OPEN_C))).toEqual([openTheirs]);
  });
});
