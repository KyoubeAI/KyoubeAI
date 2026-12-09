// The plugin's index builds on a database hardened as the image hardens it at every start (1.19.0):
// advisory locks are the login role's alone there, and a build runs as the company's role, the
// table's owner. On 1.20.0 to 1.21.0 every build there failed with "permission denied for function
// pg_try_advisory_lock": an upgraded instance's tables never got their indexes, and neither did a
// table's first AI column. data-indexes.spec.ts covers the builds themselves, on a database left
// as Postgres makes it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SchemaService } from "../../src/data/schema-service.js";
import { ensureCompany, resetCompanyCache, withCompany, type CompanyScope } from "../../src/db/company-scope.js";
import { dataIndexBuilds, dataIndexName, startDataIndexes, type DataIndexLog } from "../../src/db/data-indexes.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { createTestDatabase, hardenAsTheImageDoes } from "./setup.js";

const H = "d5d5d5d5-d5d5-4d5d-8d5d-d5d5d5d5d5d5";
const by = { kind: "user", id: "u1" };
const refund = { type: "check", statement: "The ticket asks for a refund." };
const aiField = (name: string) => ({ name, kind: "boolean", options: { decision: { question: refund, sourceFields: ["body"] } } });
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let scope: CompanyScope;

function recordingLog(): DataIndexLog & { lines: Array<{ level: string; message: string; meta?: Record<string, unknown> }> } {
  const lines: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
  return { lines, info: (message, meta) => void lines.push({ level: "info", message, meta }), warn: (message, meta) => void lines.push({ level: "warn", message, meta }) };
}

/** The plugin's own indexes of one table, by kind, with whether each is valid. */
async function ownIndexes(schema: SchemaService, table: string): Promise<Record<string, boolean>> {
  const id = await schema.tableId(scope, table);
  const rows = (await db.pool.query<{ name: string; valid: boolean }>(
    `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1`,
    [scope.schema],
  )).rows;
  const out: Record<string, boolean> = {};
  for (const kind of ["created_at", "updated_at_id"] as const) {
    const row = rows.find((each) => each.name === dataIndexName(id, kind));
    if (row) out[kind] = row.valid;
  }
  return out;
}

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/data-indexes-hardened.spec.ts", "src/db/migrate.ts")));
  scope = await ensureCompany(db.pool, H);
  expect(await hardenAsTheImageDoes(db.url)).toBeGreaterThan(0);
});
afterAll(async () => { await db.close(); });

describe("on a database hardened as the image hardens it", () => {
  it("a company's role may not take an advisory lock, and the login role may", async () => {
    await expect(withCompany(db.pool, scope, ({ client }) => client.query("SELECT pg_try_advisory_lock(1, 2)"))).rejects.toThrow("permission denied for function pg_try_advisory_lock");
    expect((await db.pool.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(1, 2) AS locked")).rows[0]?.locked).toBe(true);
    await db.pool.query("SELECT pg_advisory_unlock_all()");
  });

  it("the start-up run builds what an upgraded instance's tables lack", async () => {
    const schema = new SchemaService(db.pool);
    await schema.createTable(scope, { name: "leads", fields: [{ name: "body", kind: "text" }] }, by);
    await schema.createTable(scope, { name: "triaged", fields: [{ name: "body", kind: "text" }, aiField("refund")] }, by);
    // Tables made before the plugin made these indexes itself.
    await withCompany(db.pool, scope, async ({ client }) => {
      for (const table of ["leads", "triaged"]) {
        const id = await schema.tableId(scope, table);
        await client.query(`DROP INDEX IF EXISTS "${dataIndexName(id, "created_at")}", "${dataIndexName(id, "updated_at_id")}"`);
      }
    });
    const log = recordingLog();
    const run = await startDataIndexes(db.pool, log);
    expect(run.planned).toBe(3);
    expect(await run.done).toMatchObject({ built: 3, failed: 0, gone: 0, stopped: false, skipped: false });
    expect(log.lines.filter((line) => line.level === "warn")).toEqual([]);
    expect(await ownIndexes(schema, "leads")).toEqual({ created_at: true });
    expect(await ownIndexes(schema, "triaged")).toEqual({ created_at: true, updated_at_id: true });
    // The next start has nothing to do.
    expect((await startDataIndexes(db.pool, recordingLog())).planned).toBe(0);
  });

  it("a table's first AI column gets its (updated_at, id) index after the add", async () => {
    const log = recordingLog();
    const builds = dataIndexBuilds(db.pool, log);
    const schema = new SchemaService(db.pool, builds);
    await schema.createTable(scope, { name: "tickets", fields: [{ name: "body", kind: "long_text" }] }, by);
    await schema.addField(scope, "tickets", aiField("refund"));
    await builds.idle();
    expect(log.lines.filter((line) => line.level === "warn")).toEqual([]);
    expect(await ownIndexes(schema, "tickets")).toEqual({ created_at: true, updated_at_id: true });
  });
});
