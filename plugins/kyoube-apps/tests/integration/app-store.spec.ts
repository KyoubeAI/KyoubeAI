import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateAppManifest } from "../../src/apps/manifest.js";
import { AppStore } from "../../src/apps/store.js";
import type { AuditEntry } from "../../src/data/audit.js";
import { ensureCompany, resetCompanyCache } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { createTestDatabase } from "./setup.js";

const C = "77777777-7777-4777-8777-777777777777";
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let store: AppStore;
const by = { kind: "agent", id: "agent-1" };
const manifest = validateAppManifest({ name: "CRM", slug: "crm", tables: [{ name: "contacts", access: "readwrite" }] });

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/app-store.spec.ts", "src/db/migrate.ts")));
  await ensureCompany(db.pool, C);
  store = new AppStore(db.pool);
});
afterAll(async () => { await db.close(); });

describe("AppStore", () => {
  it("creates drafts, adds versions, publishes, and rolls back", async () => {
    const created = await store.create(C, manifest, "<html>v1</html>", by, "first");
    expect(created.app).toMatchObject({ slug: "crm", status: "draft", currentVersion: null, latestVersion: 1 });
    expect(created.version).toMatchObject({ version: 1, source: "<html>v1</html>", notes: "first", createdByKind: "agent" });
    await expect(store.create(C, manifest, "<html>dup</html>", by)).rejects.toThrow("conflict");
    const v2 = await store.addVersion(C, "crm", manifest, "<html>v2</html>", by);
    // `addVersion` answers with the app row as well, so a caller building an
    // audit row does not have to read it back.
    expect(v2.version.version).toBe(2);
    expect(v2.app).toMatchObject({ id: created.app.id, latestVersion: 2, currentVersion: null });
    expect(await store.getVersion(C, "crm", "current")).toBeNull();
    expect((await store.getVersion(C, "crm", "latest"))?.version).toBe(2);
    const published = await store.setCurrent(C, "crm", 2);
    expect(published).toMatchObject({ status: "published", currentVersion: 2 });
    expect((await store.getVersion(C, "crm", "current"))?.source).toBe("<html>v2</html>");
    await store.setCurrent(C, "crm", 1);
    expect((await store.getVersion(C, "crm", "current"))?.version).toBe(1);
    await expect(store.setCurrent(C, "crm", 9)).rejects.toThrow("not_found");
  });
  it("lists and archives", async () => {
    expect((await store.list(C)).map((app) => app.slug)).toEqual(["crm"]);
    await store.setStatus(C, "crm", "archived");
    expect(await store.list(C)).toEqual([]);
    expect((await store.list(C, { includeArchived: true }))[0]?.status).toBe("archived");
    expect(await store.get("88888888-8888-4888-8888-888888888888", "crm")).toBeNull();
  });
  it("reuses an archived app's slug for a new app (ruling P3-R10)", async () => {
    const archived = (await store.list(C, { includeArchived: true })).find((app) => app.slug === "crm" && app.status === "archived")!;
    expect(await store.get(C, "crm")).toBeNull();
    const recreated = await store.create(C, manifest, "<html>v1-again</html>", by);
    expect(recreated.app).toMatchObject({ slug: "crm", status: "draft", currentVersion: null, latestVersion: 1 });
    expect(recreated.app.id).not.toBe(archived.id);
    expect(await store.get(C, "crm")).toMatchObject({ id: recreated.app.id, status: "draft" });
    const live = await store.list(C);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ id: recreated.app.id, status: "draft" });
    const all = await store.list(C, { includeArchived: true });
    expect(all.map((app) => app.id).sort()).toEqual([archived.id, recreated.app.id].sort());
  });
  // The gallery reads its name, description and icon off the app row, so
  // whatever is on that row is what every viewer sees — including viewers who
  // cannot see drafts at all. Writing a draft's manifest onto it published the
  // rename without publishing the version it came from.
  it("shows a new name in the gallery only once the version carrying it is published", async () => {
    const v1 = validateAppManifest({ name: "Orders", slug: "orders", icon: "📦", description: "Open orders", tables: [] });
    const created = await store.create(C, v1, "<html>v1</html>", by);
    expect(created.app).toMatchObject({ name: "Orders", icon: "📦", description: "Open orders" });

    const renamed = validateAppManifest({ name: "Order Book", slug: "orders", icon: "📕", description: "Everything", tables: [] });
    await store.addVersion(C, "orders", renamed, "<html>v2</html>", by);
    // Still the published metadata — the draft's is only in the version row.
    const gallery = (await store.list(C)).find((app) => app.slug === "orders");
    expect(gallery).toMatchObject({ name: "Orders", icon: "📦", description: "Open orders", latestVersion: 2, currentVersion: null });
    expect((await store.getVersion(C, "orders", 2))?.manifest.name).toBe("Order Book");

    const published = await store.setCurrent(C, "orders", 2);
    expect(published).toMatchObject({ name: "Order Book", icon: "📕", description: "Everything", currentVersion: 2 });
    // ...and a rollback takes the metadata back with it.
    expect(await store.setCurrent(C, "orders", 1)).toMatchObject({ name: "Orders", icon: "📦", description: "Open orders", currentVersion: 1 });
  });

  // Ruling P4-R12, extended to app lifecycle changes (P4-R28): the audit row is
  // written on the store's own client, inside the transaction that makes the
  // change, so a change is never committed unrecorded — and a record never
  // outlives a change that rolled back.
  it("writes each lifecycle audit row inside the change's own transaction", async () => {
    const entry = (operation: string): AuditEntry => ({ companyId: C, actor: { kind: "agent", id: "agent-1", runId: null }, operation, table: null, details: { app: "audited" } });
    const created = await store.create(C, validateAppManifest({ name: "Audited", slug: "audited", tables: [] }), "<html>v1</html>", by, null, () => entry("app_create"));
    const rows = await db.pool.query<{ operation: string }>("SELECT operation FROM kyoube_meta.audit WHERE company_id = $1 AND details->>'app' = 'audited' ORDER BY id", [C]);
    expect(rows.rows.map((row) => row.operation)).toEqual(["app_create"]);

    // A row Postgres refuses — `operation` is NOT NULL — is the failure that
    // matters: the INSERT fails after the change, on the same client.
    const broken = () => ({ ...entry("x"), operation: null as unknown as string });
    await expect(store.addVersion(C, "audited", validateAppManifest({ name: "Audited", slug: "audited", tables: [] }), "<html>v2</html>", by, null, broken)).rejects.toThrow();
    expect((await store.get(C, "audited"))?.latestVersion).toBe(1);
    expect(await store.getVersion(C, "audited", 2)).toBeNull();

    await expect(store.setStatus(C, "audited", "archived", broken)).rejects.toThrow();
    expect((await store.get(C, "audited"))?.status).toBe("draft");

    await store.setCurrent(C, "audited", 1, () => entry("app_publish"));
    await expect(store.setCurrent(C, "audited", 1, broken)).rejects.toThrow();

    // Only the two changes that committed left a row, and only they happened.
    const after = await db.pool.query<{ operation: string }>("SELECT operation FROM kyoube_meta.audit WHERE company_id = $1 AND details->>'app' = 'audited' ORDER BY id", [C]);
    expect(after.rows.map((row) => row.operation)).toEqual(["app_create", "app_publish"]);
    expect(await store.get(C, "audited")).toMatchObject({ status: "published", currentVersion: 1, latestVersion: 1 });

    // A plan that throws rolls the change back the same way.
    await expect(store.setStatus(C, "audited", "archived", () => { throw new Error("audit exploded"); })).rejects.toThrow("audit exploded");
    expect((await store.get(C, "audited"))?.status).toBe("published");
  });

  it("writes a version's task agents in the publish's own transaction", async () => {
    const entry = (operation: string): AuditEntry => ({ companyId: C, actor: { kind: "user", id: "u1", runId: null }, operation, table: null, details: { app: "mapped" } });
    const created = await store.create(C, validateAppManifest({ name: "Mapped", slug: "mapped", tables: [] }), "<html>v1</html>", by);
    const agents = async () => (await db.pool.query<{ task_agents: unknown }>("SELECT task_agents FROM kyoube_meta.app_versions WHERE id = $1", [created.version.id])).rows[0]!.task_agents;
    // An audit row Postgres refuses rolls the mapping back with the publish.
    await expect(store.setCurrent(C, "mapped", 1, () => ({ ...entry("x"), operation: null as unknown as string }), { a: "agent-1" })).rejects.toThrow();
    expect(await agents()).toBeNull();
    expect((await store.get(C, "mapped"))?.currentVersion).toBeNull();
    await store.setCurrent(C, "mapped", 1, () => entry("app_publish"), { a: "agent-1" });
    expect(await agents()).toEqual({ a: "agent-1" });
    // Omitted, the mapping is left alone; null clears it.
    await store.setCurrent(C, "mapped", 1);
    expect(await agents()).toEqual({ a: "agent-1" });
    await store.setCurrent(C, "mapped", 1, undefined, null);
    expect(await agents()).toBeNull();
  });
});

describe("categories and opens", () => {
  // A company of its own, so categories() sees only the apps made here.
  const S = "99999999-9999-4999-8999-999999999999";
  const app = (slug: string) => validateAppManifest({ name: slug, slug, tables: [] });
  const opens = async (slug: string) => (await store.get(S, slug))!.opens30d;
  // Ruling R2: the same UTC expressions the store uses, so a test run near midnight cannot see two dates.
  const TODAY = "(now() AT TIME ZONE 'UTC')::date";
  const THIS_HOUR = "date_trunc('hour', now())";

  beforeAll(async () => { await ensureCompany(db.pool, S); });

  it("starts an app with no category and no opens, and stores the category create is given", async () => {
    const plain = await store.create(S, app("crm"), "<html>v1</html>", by);
    expect(plain.app).toMatchObject({ category: null, opens30d: 0 });
    const sales = await store.create(S, app("pipeline"), "<html>v1</html>", by, null, undefined, "Sales");
    expect(sales.app).toMatchObject({ category: "Sales", opens30d: 0 });
    expect(await store.get(S, "pipeline")).toMatchObject({ category: "Sales" });
  });

  it("sets a category on the app row, bumps updated_at, and lists the live apps' categories once each", async () => {
    await db.pool.query("UPDATE kyoube_meta.apps SET updated_at = now() - interval '1 day' WHERE company_id = $1 AND slug = 'crm'", [S]);
    const before = (await store.get(S, "crm"))!;
    const set = await store.setCategory(S, "crm", "Ops");
    expect(set).toMatchObject({ id: before.id, category: "Ops", opens30d: 0 });
    expect(Date.parse(set.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
    expect(await store.get(S, "crm")).toMatchObject({ category: "Ops" });
    expect((await store.list(S)).map((row) => [row.slug, row.category])).toEqual([["crm", "Ops"], ["pipeline", "Sales"]]);
    await store.create(S, app("deals"), "<html>v1</html>", by, null, undefined, "Sales");
    expect((await store.categories(S)).sort()).toEqual(["Ops", "Sales"]);
    expect(await store.setCategory(S, "deals", null)).toMatchObject({ category: null });
    expect((await store.categories(S)).sort()).toEqual(["Ops", "Sales"]);
    await expect(store.setCategory(S, "nope", "Ops")).rejects.toThrow("not_found");
  });

  it("leaves archived apps' categories out of categories()", async () => {
    await store.create(S, app("old-board"), "<html>v1</html>", by, null, undefined, "Legacy");
    expect((await store.categories(S)).sort()).toEqual(["Legacy", "Ops", "Sales"]);
    await store.setStatus(S, "old-board", "archived");
    expect((await store.categories(S)).sort()).toEqual(["Ops", "Sales"]);
  });

  it("writes a category's audit row inside the change's own transaction", async () => {
    const entry: AuditEntry = { companyId: S, actor: { kind: "user", id: "u1", runId: null }, operation: "app_category", table: null, details: { app: "deals" } };
    await expect(store.setCategory(S, "deals", "Finance", () => ({ ...entry, operation: null as unknown as string }))).rejects.toThrow();
    expect(await store.get(S, "deals")).toMatchObject({ category: null });
    await store.setCategory(S, "deals", "Finance", () => entry);
    expect(await store.get(S, "deals")).toMatchObject({ category: "Finance" });
    const rows = await db.pool.query<{ operation: string }>("SELECT operation FROM kyoube_meta.audit WHERE company_id = $1 AND details->>'app' = 'deals'", [S]);
    expect(rows.rows.map((row) => row.operation)).toEqual(["app_category"]);
  });

  it("counts an open once per person, per app, per hour", async () => {
    const crm = (await store.get(S, "crm"))!;
    await store.recordOpen(crm.id, "u1");
    await store.recordOpen(crm.id, "u1");
    expect(await opens("crm")).toBe(1);
    await store.recordOpen(crm.id, "u2");
    expect(await opens("crm")).toBe(2);
    expect((await store.list(S)).map((row) => [row.slug, row.opens30d])).toEqual([["crm", 2], ["deals", 0], ["pipeline", 0]]);
  });

  it("deletes marks from before the current hour at the next open of any app, and keeps the day counts", async () => {
    const crm = (await store.get(S, "crm"))!;
    const pipeline = (await store.get(S, "pipeline"))!;
    await db.pool.query(`INSERT INTO kyoube_meta.app_open_marks (app_id, user_id, opened_hour) VALUES ($1, 'u9', ${THIS_HOUR} - interval '2 hours')`, [crm.id]);
    await store.recordOpen(pipeline.id, "u3");
    const old = await db.pool.query(`SELECT 1 FROM kyoube_meta.app_open_marks WHERE opened_hour < ${THIS_HOUR}`);
    expect(old.rowCount).toBe(0);
    const kept = await db.pool.query<{ user_id: string }>("SELECT user_id FROM kyoube_meta.app_open_marks WHERE app_id = $1", [pipeline.id]);
    expect(kept.rows.map((row) => row.user_id)).toEqual(["u3"]);
    // Another app's marks from the current hour stay: u1 and u2 opened crm this hour, in the test above.
    const others = await db.pool.query<{ user_id: string }>("SELECT user_id FROM kyoube_meta.app_open_marks WHERE app_id = $1 ORDER BY user_id", [crm.id]);
    expect(others.rows.map((row) => row.user_id)).toEqual(["u1", "u2"]);
    expect(await opens("crm")).toBe(2);
    expect(await opens("pipeline")).toBe(1);
  });

  it("sums the opens of the last 30 days, today included, and prunes the app's older days at its next open", async () => {
    const pipeline = (await store.get(S, "pipeline"))!;
    await db.pool.query(`INSERT INTO kyoube_meta.app_open_days (app_id, day, opens) VALUES ($1, ${TODAY} - 29, 5), ($1, ${TODAY} - 30, 7)`, [pipeline.id]);
    expect(await opens("pipeline")).toBe(5 + 1);
    await store.recordOpen(pipeline.id, "u4");
    expect(await opens("pipeline")).toBe(5 + 2);
    const days = await db.pool.query<{ age: number }>(`SELECT (${TODAY} - day) AS age FROM kyoube_meta.app_open_days WHERE app_id = $1 ORDER BY day`, [pipeline.id]);
    expect(days.rows.map((row) => row.age)).toEqual([29, 0]);
  });

  it("carries the category and the opens on every record a change returns", async () => {
    const edit = await store.addVersion(S, "crm", app("crm"), "<html>v2</html>", by);
    expect(edit.app).toMatchObject({ category: "Ops", opens30d: 2 });
    expect(await store.setCurrent(S, "crm", 2)).toMatchObject({ status: "published", category: "Ops", opens30d: 2 });
    expect(await store.setStatus(S, "crm", "archived")).toMatchObject({ status: "archived", category: "Ops", opens30d: 2 });
    expect((await store.list(S, { includeArchived: true })).find((row) => row.id === edit.app.id)).toMatchObject({ category: "Ops", opens30d: 2 });
  });

  it("deletes an app's marks and day counts with the app", async () => {
    const crm = (await store.list(S, { includeArchived: true })).find((row) => row.slug === "crm")!;
    await db.pool.query("DELETE FROM kyoube_meta.apps WHERE id = $1", [crm.id]);
    for (const table of ["app_open_marks", "app_open_days"]) {
      const left = await db.pool.query(`SELECT 1 FROM kyoube_meta.${table} WHERE app_id = $1`, [crm.id]);
      expect(left.rowCount, table).toBe(0);
    }
  });
});
