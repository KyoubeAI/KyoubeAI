import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppService } from "../../src/apps/service.js";
import { APP_TOOL_DEFINITIONS } from "../../src/apps/tools.js";
import { DataService, type MutationEvent } from "../../src/data/service.js";
import { resetCompanyCache } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { runTool } from "../../src/tool-runtime.js";
import { createTestDatabase } from "./setup.js";

const C = "99999999-9999-4999-8999-999999999999";
const OWNER = { kind: "user" as const, id: "owner-1" };
const MEMBER = { kind: "user" as const, id: "member-1" };
const VIEWER = { kind: "user" as const, id: "viewer-1" };
const AGENT = { kind: "agent" as const, id: "agent-1", runId: "run-1" };
const ROLES: Record<string, string> = { "owner-1": "owner", "member-1": "member", "viewer-1": "viewer" };
const SOURCE = "<!doctype html><html><body><script>kyoube.ready()</script></body></html>";
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let data: DataService;
let apps: AppService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/app-service.spec.ts", "src/db/migrate.ts")));
  data = new DataService({ pool: db.pool, resolveUserRole: async (_companyId, userId) => ROLES[userId] ?? null });
  apps = new AppService({ pool: db.pool, data });
  await data.createTable(C, OWNER, { name: "contacts", fields: [{ name: "name", kind: "text", required: true }] });
  await data.createTable(C, OWNER, { name: "notes", fields: [{ name: "body", kind: "text" }] });
  await data.setAgentGrant(C, OWNER, "agent-1", "write");
});
afterAll(async () => { await db.close(); });

describe("AppService", () => {
  it("members create drafts, admins publish, viewers only see published apps", async () => {
    await expect(apps.list("not-a-uuid", OWNER)).rejects.toThrow("is not a uuid");
    await expect(apps.create(C, VIEWER, { name: "CRM", slug: "crm", tables: [] }, SOURCE)).rejects.toThrow("forbidden");
    const created = await apps.create(C, MEMBER, { name: "CRM", slug: "crm", tables: [{ name: "contacts", access: "readwrite" }, { name: "notes" }] }, SOURCE, "v1");
    expect(created.app.status).toBe("draft");
    expect(await apps.list(C, VIEWER)).toEqual([]);
    expect((await apps.list(C, MEMBER)).map((app) => app.slug)).toEqual(["crm"]);
    await expect(apps.publish(C, MEMBER, "crm")).rejects.toThrow("forbidden");
    await expect(apps.runtime(C, VIEWER, "crm", "V")).rejects.toThrow("not published");
    const published = await apps.publish(C, OWNER, "crm");
    expect(published).toMatchObject({ status: "published", currentVersion: 1 });
    expect((await apps.list(C, VIEWER)).map((app) => app.slug)).toEqual(["crm"]);
  });

  it("refuses to publish when a declared table is missing", async () => {
    await apps.create(C, OWNER, { name: "Broken", slug: "broken", tables: [{ name: "ghost" }] }, SOURCE);
    await expect(apps.publish(C, OWNER, "broken")).rejects.toThrow('table "ghost" not found');
    await expect(apps.rollback(C, OWNER, "broken", 1)).rejects.toThrow('table "ghost" not found');
    await expect(apps.get(C, VIEWER, "broken")).rejects.toThrow("not_found");
  });

  it("new versions stay draft until published; rollback re-points", async () => {
    const v2 = await apps.update(C, AGENT, "crm", { name: "CRM", slug: "crm", tables: [{ name: "contacts", access: "readwrite" }] }, SOURCE.replace("ready()", "ready() /*v2*/"), "v2");
    expect(v2.version).toBe(2);
    expect((await apps.get(C, MEMBER, "crm")).version?.version).toBe(2);
    expect((await apps.get(C, VIEWER, "crm")).version?.version).toBe(1);
    expect((await apps.runtime(C, VIEWER, "crm", "V")).context.app.version).toBe(1);
    await apps.publish(C, OWNER, "crm", 2);
    expect((await apps.runtime(C, VIEWER, "crm", "V")).source).toContain("/*v2*/");
    await apps.rollback(C, OWNER, "crm", 1);
    expect((await apps.runtime(C, VIEWER, "crm", "V")).context.app.version).toBe(1);
  });

  it("runtime data calls honour app-declared tables and the viewer's level", async () => {
    const runtime = await apps.runtime(C, VIEWER, "crm", "Vera");
    expect(runtime.context).toMatchObject({ companyId: C, viewer: { id: "viewer-1", name: "Vera", level: "read" }, app: { slug: "crm", version: 1 }, tables: ["contacts", "notes"] });
    await apps.runtimeData(C, MEMBER, "crm", "insert", { table: "contacts", rows: [{ name: "Ada" }] });
    const rows = await apps.runtimeData(C, VIEWER, "crm", "query", { table: "contacts", limit: 10 }) as { rows: unknown[] };
    expect(rows.rows).toHaveLength(1);
    await expect(apps.runtimeData(C, VIEWER, "crm", "insert", { table: "contacts", rows: [{ name: "x" }] })).rejects.toThrow("forbidden");
    await expect(apps.runtimeData(C, MEMBER, "crm", "insert", { table: "notes", rows: [{ body: "x" }] })).rejects.toThrow("read access to \"notes\"");
    await expect(apps.runtimeData(C, MEMBER, "crm", "query", { table: "deals" })).rejects.toThrow("does not declare");
    await expect(apps.runtimeData(C, MEMBER, "crm", "explode" as never, {})).rejects.toThrow("invalid");
    await apps.archive(C, OWNER, "crm");
    await expect(apps.runtime(C, VIEWER, "crm", "V")).rejects.toThrow("not published");
  });

  it("resolves the role freshly for publish, rollback and archive (P4-R13)", async () => {
    const asked: boolean[] = [];
    // Cached: still an owner. Fresh: demoted to member, who may edit but not publish.
    const demotedData = new DataService({
      pool: db.pool,
      resolveUserRole: async (_companyId, _userId, fresh) => { asked.push(fresh); return fresh ? "member" : "owner"; },
    });
    const demotedApps = new AppService({ pool: db.pool, data: demotedData });
    await demotedApps.create(C, OWNER, { name: "Fresh", slug: "fresh", tables: [] }, SOURCE);
    await expect(demotedApps.publish(C, OWNER, "fresh")).rejects.toThrow("forbidden");
    await expect(demotedApps.rollback(C, OWNER, "fresh", 1)).rejects.toThrow("forbidden");
    await expect(demotedApps.archive(C, OWNER, "fresh")).rejects.toThrow("forbidden");
    // create (a write) took the cached answer; the three lifecycle calls each asked freshly.
    expect(asked).toEqual([false, true, true, true]);
    // Reads stay on the cache, which still says owner.
    asked.length = 0;
    expect((await demotedApps.list(C, OWNER)).map((app) => app.slug)).toContain("fresh");
    expect(asked).toEqual([false]);
  });

  // M2: an archived slug is immediately reusable, so an audit row that named
  // the app by slug alone could not say *which* app it was about.
  it("names the app by id as well as by slug in every lifecycle audit row", async () => {
    const audit = await db.pool.query<{ operation: string; details: { app: string; appId: string } }>(
      "SELECT operation, details FROM kyoube_meta.audit WHERE company_id = $1 AND operation LIKE 'app%' ORDER BY id",
      [C],
    );
    expect(new Set(audit.rows.map((row) => row.operation))).toEqual(new Set(["app_create", "app_update", "app_publish", "app_rollback", "app_archive"]));
    for (const row of audit.rows) {
      expect(row.details.app).toEqual(expect.any(String));
      expect(row.details.appId).toMatch(/^[0-9a-f-]{36}$/);
    }
    // The same slug, one app id per app that ever held it.
    const crm = audit.rows.filter((row) => row.details.app === "crm");
    expect(new Set(crm.map((row) => row.details.appId)).size).toBe(1);
  });

  // Ruling P4-R21: the actor on the row is the viewer, because that is whose
  // access the write ran under. Which app it was made *through* is the fact
  // that would otherwise be lost — an app's writes are indistinguishable from
  // the same person's writes on the Data page without it.
  it("records the app a row mutation was made through", async () => {
    const inserts = await db.pool.query<{ actor_kind: string; actor_id: string; details: { via?: { app: string; version: number } } }>(
      "SELECT actor_kind, actor_id, details FROM kyoube_meta.audit WHERE company_id = $1 AND operation = 'insert' AND table_name = 'contacts' ORDER BY id",
      [C],
    );
    expect(inserts.rows).toHaveLength(1);
    expect(inserts.rows[0]).toMatchObject({ actor_kind: "user", actor_id: "member-1" });
    expect(inserts.rows[0]?.details.via).toEqual({ app: "crm", version: 1 });
  });
});

describe("categories and opens", () => {
  const events: MutationEvent[] = [];
  const logs: Array<{ message: string; meta: Record<string, unknown> }> = [];
  let service: AppService;
  let crmId = "";
  const categoryRows = async () => (await db.pool.query<{ details: Record<string, unknown> }>(
    "SELECT details FROM kyoube_meta.audit WHERE company_id = $1 AND operation = 'app_category' ORDER BY id",
    [C],
  )).rows.map((row) => row.details);
  const createDetails = async (slug: string) => (await db.pool.query<{ details: Record<string, unknown> }>(
    "SELECT details FROM kyoube_meta.audit WHERE company_id = $1 AND operation = 'app_create' AND details->>'app' = $2 ORDER BY id DESC LIMIT 1",
    [C, slug],
  )).rows[0]?.details;
  const opens = async (slug: string) => (await service.list(C, OWNER)).find((app) => app.slug === slug)!.opens30d;

  beforeAll(async () => {
    service = new AppService({
      pool: db.pool, data,
      onMutation: async (event) => { events.push(event); },
      log: (message, meta) => { logs.push({ message, meta }); },
    });
    // The first crm was archived above, which frees its slug (ruling P3-R10).
    await service.create(C, OWNER, { name: "Pipeline", slug: "pipeline", tables: [] }, SOURCE, null, "Sales");
    crmId = (await service.create(C, MEMBER, { name: "CRM", slug: "crm", tables: [] }, SOURCE)).app.id;
    await service.publish(C, OWNER, "crm");
    events.length = 0;
  });

  it("creates an app with no category when none is given, and keeps the category out of that create's audit row", async () => {
    expect((await service.get(C, OWNER, "crm")).app.category).toBeNull();
    expect(await createDetails("crm")).toEqual({ app: "crm", appId: crmId, version: 1 });
    expect(await createDetails("pipeline")).toMatchObject({ app: "pipeline", version: 1, category: "Sales" });
  });

  it("lets people and agents with write access set a category, and refuses a viewer", async () => {
    await expect(service.setCategory(C, VIEWER, "crm", "Sales")).rejects.toThrow("forbidden");
    expect(await categoryRows()).toEqual([]);
    expect(events).toEqual([]);
    // Another app already has "Sales", so "sales" is stored with that spelling.
    expect(await service.setCategory(C, MEMBER, "crm", "sales")).toMatchObject({ id: crmId, category: "Sales" });
    expect(await service.setCategory(C, AGENT, "crm", "  Field   ops ")).toMatchObject({ category: "Field ops" });
    expect((await service.get(C, OWNER, "crm")).app.category).toBe("Field ops");
  });

  it("clears the category with Other or null, and refuses a category that is too long or not a string", async () => {
    expect(await service.setCategory(C, MEMBER, "crm", "Other")).toMatchObject({ category: null });
    expect(await service.setCategory(C, MEMBER, "crm", "Sales")).toMatchObject({ category: "Sales" });
    expect(await service.setCategory(C, MEMBER, "crm", null)).toMatchObject({ category: null });
    await expect(service.setCategory(C, MEMBER, "crm", "x".repeat(33))).rejects.toThrow("category must be at most 32 characters");
    await expect(service.setCategory(C, MEMBER, "crm", 5)).rejects.toThrow("category must be a string or null");
    await expect(service.setCategory(C, MEMBER, "nope", "Sales")).rejects.toThrow("not_found");
    expect((await service.get(C, OWNER, "crm")).app.category).toBeNull();
  });

  it("records each change in the audit log and the activity feed", async () => {
    expect(await categoryRows()).toEqual([
      { app: "crm", appId: crmId, category: "Sales", previous: null },
      { app: "crm", appId: crmId, category: "Field ops", previous: "Sales" },
      { app: "crm", appId: crmId, category: null, previous: "Field ops" },
      { app: "crm", appId: crmId, category: "Sales", previous: null },
      { app: "crm", appId: crmId, category: null, previous: "Sales" },
    ]);
    expect(events.map((event) => event.summary)).toEqual([
      "set app crm's category to Sales",
      "set app crm's category to Field ops",
      "removed app crm's category",
      "set app crm's category to Sales",
      "removed app crm's category",
    ]);
    expect(events[0]).toMatchObject({ companyId: C, actor: MEMBER, operation: "app_category", table: null, entityId: crmId });
    expect(events[1]).toMatchObject({ actor: AGENT, operation: "app_category" });
  });

  it("writes no audit row and no activity when the value is the one the app already has", async () => {
    await service.setCategory(C, MEMBER, "crm", "Sales");
    await service.setCategory(C, MEMBER, "pipeline", null);
    const rows = (await categoryRows()).length;
    events.length = 0;
    await expect(service.setCategory(C, MEMBER, "crm", "Sales")).resolves.toMatchObject({ category: "Sales" });
    // A different case of the company's spelling is the same value.
    await expect(service.setCategory(C, AGENT, "crm", " SALES ")).resolves.toMatchObject({ category: "Sales" });
    await expect(service.setCategory(C, MEMBER, "pipeline", null)).resolves.toMatchObject({ category: null });
    await expect(service.setCategory(C, MEMBER, "pipeline", "other")).resolves.toMatchObject({ category: null });
    expect((await categoryRows()).length).toBe(rows);
    expect(events).toEqual([]);
  });

  it("creates an app with the company's existing spelling of its category, and refuses a bad one before anything is written", async () => {
    await service.setCategory(C, MEMBER, "pipeline", "Ops");
    const created = await service.create(C, MEMBER, { name: "Board", slug: "board", tables: [] }, SOURCE, null, "ops");
    expect(created.app.category).toBe("Ops");
    expect(await createDetails("board")).toEqual({ app: "board", appId: created.app.id, version: 1, category: "Ops" });
    expect((await service.create(C, MEMBER, { name: "Plain", slug: "plain", tables: [] }, SOURCE, null, null)).app.category).toBeNull();
    expect((await service.create(C, MEMBER, { name: "Shelf", slug: "shelf", tables: [] }, SOURCE, null, "Other")).app.category).toBeNull();
    await expect(service.create(C, MEMBER, { name: "Long", slug: "long", tables: [] }, SOURCE, null, "x".repeat(33))).rejects.toThrow("category must be at most 32 characters");
    await expect(service.get(C, OWNER, "long")).rejects.toThrow("not_found");
  });

  it("counts a person's opens of a published app once per hour, and never an agent's", async () => {
    expect(await opens("crm")).toBe(0);
    await service.runtime(C, VIEWER, "crm", "V");
    await service.runtime(C, VIEWER, "crm", "V");
    expect(await opens("crm")).toBe(1);
    await service.runtime(C, MEMBER, "crm", "M");
    expect(await opens("crm")).toBe(2);
    // Agents can call an app's actions too; the actor check keeps them out of the count.
    await service.runtime(C, AGENT, "crm", "A");
    expect(await opens("crm")).toBe(2);
  });

  it("counts no open for a person with no id", async () => {
    // A stand-in that lets anyone read, so the id check alone keeps this open out: without it, the
    // mark's NOT NULL user_id would refuse the open and the log below would say so.
    const notes: string[] = [];
    const anyone = new AppService({ pool: db.pool, data: { levelFor: async () => "read" } as unknown as DataService, log: (message) => { notes.push(message); } });
    const opened = await anyone.runtime(C, { kind: "user", id: null }, "crm", "");
    expect(opened.source).toBe(SOURCE);
    expect(await opens("crm")).toBe(2);
    expect(notes).toEqual([]);
  });

  it("creates an app with no category from apps_create with category null", async () => {
    const tool = APP_TOOL_DEFINITIONS.find((entry) => entry.name === "apps_create")!;
    const result = await runTool(tool, service, C, AGENT, { manifest: { name: "Loose", slug: "loose", tables: [] }, source: SOURCE, category: null });
    expect(result).not.toHaveProperty("error");
    expect((await service.get(C, OWNER, "loose")).app.category).toBeNull();
  });

  it("runs the app when its open cannot be recorded, and tells the operator log", async () => {
    await db.pool.query("ALTER TABLE kyoube_meta.app_open_marks RENAME TO app_open_marks_away");
    try {
      const opened = await service.runtime(C, OWNER, "crm", "O");
      expect(opened.source).toBe(SOURCE);
      expect(opened.context.app).toMatchObject({ slug: "crm", version: 1 });
    } finally {
      await db.pool.query("ALTER TABLE kyoube_meta.app_open_marks_away RENAME TO app_open_marks");
    }
    // The SQLSTATE says why: 42P01, the table is missing.
    expect(logs).toEqual([{ message: "app open not recorded", meta: { appId: crmId, code: "42P01" } }]);
    expect(await opens("crm")).toBe(2);
  });
});
