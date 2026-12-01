// tests/integration/data-service-guard.spec.ts
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AiColumnHooks } from "../../src/data/ai-hooks.js";
import { DataError } from "../../src/data/errors.js";
import { SYSTEM_COLUMNS } from "../../src/data/identifiers.js";
import { DataService } from "../../src/data/service.js";
import { ensureCompany, resetCompanyCache } from "../../src/db/company-scope.js";
import { DataIndexGate, dataIndexBuilds, dataIndexName } from "../../src/db/data-indexes.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import type { GuardedAction } from "../../src/decisions/guardrail.js";
import { Guardrail } from "../../src/decisions/guardrail-service.js";
import { createTestDatabase } from "./setup.js";

const C = "12121212-1212-4121-8121-121212121212";
const OWNER = { kind: "user" as const, id: "owner-1" };
const AGENT = { kind: "agent" as const, id: "agent-1", runId: "run-1" };
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let service: DataService;
const seen: GuardedAction[] = [];
let refuse = false;
let ids: string[] = [];

/** A promise settled from outside: how a test holds a call at one point and lets it go. */
function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/** The index builds' gate, telling the test when a change has arrived at it (after the change's own reads). */
class WatchedGate extends DataIndexGate {
  arrived = deferred();
  override change<T>(tableIds: readonly string[], work: () => Promise<T>): Promise<T> {
    this.arrived.resolve();
    return super.change(tableIds, work);
  }
}

async function tableIdOf(name: string): Promise<string> {
  return (await db.pool.query<{ id: string }>("SELECT id::text AS id FROM kyoube_meta.tables WHERE company_id = $1 AND name = $2 AND status = 'active'", [C, name])).rows[0]!.id;
}

/**
 * Where the company's metadata and its schema part: an active table whose relation is missing, a
 * field that is not a column of it, a column (not a system or trashed one) with no field, a trashed
 * table whose trash relation is missing, a relation no table of the metadata names.
 */
async function disagreements(): Promise<string[]> {
  const scope = await ensureCompany(db.pool, C);
  const tables = (await db.pool.query<{ id: string; name: string; status: string; trash_name: string | null }>(
    "SELECT id::text AS id, name, status, trash_name FROM kyoube_meta.tables WHERE company_id = $1", [C])).rows;
  const fields = (await db.pool.query<{ table_id: string; name: string }>(
    "SELECT f.table_id::text AS table_id, f.name FROM kyoube_meta.fields f JOIN kyoube_meta.tables t ON t.id = f.table_id WHERE t.company_id = $1", [C])).rows;
  const columns = (await db.pool.query<{ table_name: string; column_name: string }>(
    `SELECT c.relname AS table_name, a.attname AS column_name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relnamespace = to_regnamespace($1) AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`, [scope.schema])).rows;
  const relations = new Map<string, Set<string>>();
  for (const column of columns) relations.set(column.table_name, (relations.get(column.table_name) ?? new Set()).add(column.column_name));
  const found: string[] = [];
  for (const table of tables) {
    const relation = table.status === "active" ? table.name : table.trash_name!;
    const has = relations.get(relation);
    if (!has) { found.push(`${table.status} table ${table.name} (${table.id}) has no relation ${relation}`); continue; }
    if (table.status !== "active") continue;
    const named = fields.filter((field) => field.table_id === table.id).map((field) => field.name);
    for (const field of named) if (!has.has(field)) found.push(`field ${table.name}.${field} is not a column`);
    for (const column of has) {
      if (!(SYSTEM_COLUMNS as readonly string[]).includes(column) &&!column.startsWith("_trash_") && !named.includes(column)) found.push(`column ${table.name}.${column} has no field`);
    }
  }
  const known = new Set(tables.map((table) => (table.status === "active" ? table.name : table.trash_name!)));
  for (const relation of relations.keys()) if (!known.has(relation)) found.push(`relation ${relation} has no table`);
  return found;
}

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/data-service-guard.spec.ts", "src/db/migrate.ts")));
  service = new DataService({ pool: db.pool, resolveUserRole: async (_c, userId) => (userId === "owner-1" ? "owner" : null) });
  service.attach({
    guardAgentAction: async (action) => {
      seen.push(action);
      if (refuse) throw new DataError("held", "wait for the person", { details: { confirmationId: "card-1" } });
    },
  });
  await service.createTable(C, OWNER, { name: "tickets", fields: [{ name: "subject", kind: "text" }, { name: "stage", kind: "text" }] });
  const rows = await service.insert(C, OWNER, "tickets", Array.from({ length: 30 }, (_, i) => ({ subject: `t${i}`, stage: i < 12 ? "old" : "new" })));
  ids = rows.map((row) => String(row.id));
  await service.setAgentGrant(C, OWNER, "agent-1", "schema");
});
afterAll(async () => { await db.close(); });
beforeEach(() => { seen.length = 0; refuse = false; });

describe("the guard hook in DataService", () => {
  it("checks an agent's drop after authorisation, counts the rows, and keeps the table when held", async () => {
    refuse = true;
    const error = await service.dropTable(C, AGENT, "tickets", { issueId: "issue-1" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "held", details: { confirmationId: "card-1" } });
    expect(seen[0]).toMatchObject({ companyId: C, actor: AGENT, operation: "drop_table", table: "tickets", params: { table: "tickets" }, guard: { issueId: "issue-1" } });
    expect(await seen[0]!.countRows!()).toBe(30);
    expect((await service.describeTable(C, OWNER, "tickets")).name).toBe("tickets");
  });

  it("does not check people, or agents the call would refuse anyway", async () => {
    await service.createTable(C, OWNER, { name: "scratch", fields: [] });
    await service.renameTable(C, OWNER, "scratch", "scratch_2");
    expect(seen).toHaveLength(0);
    await service.setAgentGrant(C, OWNER, "agent-1", "write");
    await expect(service.dropTable(C, AGENT, "scratch_2", { issueId: "issue-1" })).rejects.toThrow("forbidden");
    expect(seen).toHaveLength(0);
    await service.setAgentGrant(C, OWNER, "agent-1", "schema");
  });

  it("checks bulk row changes, not small ones", async () => {
    await service.delete(C, AGENT, "tickets", { ids: ids.slice(0, 3) });
    expect(seen).toHaveLength(0);
    refuse = true;
    await expect(service.delete(C, AGENT, "tickets", { where: { field: "stage", op: "eq", value: "old" } }, undefined, { issueId: "issue-1" })).rejects.toThrow("held");
    expect(seen[0]).toMatchObject({ operation: "delete", table: "tickets", params: { table: "tickets", ids: null, where: { field: "stage", op: "eq", value: "old" } } });
    expect(await seen[0]!.countRows!()).toBe(9);
    const many = [...ids.slice(5, 26), ids[5]!];
    await expect(service.update(C, AGENT, "tickets", { ids: many }, { stage: "closed" }, undefined, { issueId: "issue-1" })).rejects.toThrow("held");
    expect(seen[1]).toMatchObject({ operation: "update", params: { table: "tickets", ids: [...new Set(many)].sort(), where: null, patch: { stage: "closed" } } });
    expect(await seen[1]!.countRows!()).toBe(21);
    expect((await service.count(C, OWNER, "tickets", { field: "stage", op: "eq", value: "closed" }))).toBe(0);
  });

  it("checks removing a field and renaming a table", async () => {
    refuse = true;
    await expect(service.removeField(C, AGENT, "tickets", "stage", { issueId: "issue-1" })).rejects.toThrow("held");
    await expect(service.renameTable(C, AGENT, "tickets", "old_tickets", { issueId: "issue-1" })).rejects.toThrow("held");
    expect(seen.map((action) => [action.operation, action.field ?? action.newName])).toEqual([["remove_field", "stage"], ["rename_table", "old_tickets"]]);
  });

  it("refuses a missing table or field with the same not_found as without the guardrail, before any check or card", async () => {
    const resolveUserRole = async (_c: string, userId: string) => (userId === "owner-1" ? "owner" : null);
    const decided: unknown[] = [];
    const cards: unknown[] = [];
    const guardrail = new Guardrail({
      pool: db.pool,
      decisions: {
        settingsFor: async () => ({ agents: false, columns: false, apps: false, guardrail: true, dailyCap: 100 }),
        decide: async (...args: unknown[]) => { decided.push(args); throw new DataError("provider_unavailable", "down"); },
      } as never,
      issues: {
        get: async (id, companyId) => ({ id, companyId, title: "Tidy the tickets", description: null, assigneeAgentId: "agent-1" }),
        requestConfirmation: async (_issueId, interaction) => { cards.push(interaction); return { id: `card-${cards.length}` }; },
        listInteractions: async () => [],
      },
    });
    const guarded = new DataService({ pool: db.pool, resolveUserRole });
    guarded.attach({ guardAgentAction: guardrail.check });
    const unguarded = new DataService({ pool: db.pool, resolveUserRole });
    const many = ids.slice(5, 26);
    const calls: Array<[string, (s: DataService) => Promise<unknown>]> = [
      ["drop a missing table", (s) => s.dropTable(C, AGENT, "nope", { issueId: "issue-1" })],
      ["rename a missing table", (s) => s.renameTable(C, AGENT, "nope", "still_nope", { issueId: "issue-1" })],
      ["remove a field of a missing table", (s) => s.removeField(C, AGENT, "nope", "stage", { issueId: "issue-1" })],
      ["remove a missing field", (s) => s.removeField(C, AGENT, "tickets", "nope", { issueId: "issue-1" })],
      ["bulk delete from a missing table", (s) => s.delete(C, AGENT, "nope", { where: { field: "stage", op: "eq", value: "old" } }, undefined, { issueId: "issue-1" })],
      ["bulk update a missing table by ids", (s) => s.update(C, AGENT, "nope", { ids: many }, { stage: "closed" }, undefined, { issueId: "issue-1" })],
      // Without issueId too: the missing target is reported, not the missing task.
      ["drop a missing table without issueId", (s) => s.dropTable(C, AGENT, "nope")],
    ];
    for (const [what, call] of calls) {
      const withGuardrail = await call(guarded).catch((error: unknown) => error);
      const without = await call(unguarded).catch((error: unknown) => error);
      expect(withGuardrail, what).toMatchObject({ code: "not_found" });
      expect((withGuardrail as DataError).message, what).toBe((without as DataError).message);
    }
    expect([decided.length, cards.length]).toEqual([0, 0]);
    // The table and its field are still there for an existing target, which goes on to the check.
    await expect(guarded.removeField(C, AGENT, "tickets", "stage", { issueId: "issue-1" })).rejects.toMatchObject({ code: "held" });
    expect([decided.length, cards.length]).toEqual([1, 1]);
  });

  it("refuses a bulk change the write would refuse anyway before the guardrail, so it raises no card", async () => {
    const resolveUserRole = async (_c: string, userId: string) => (userId === "owner-1" ? "owner" : null);
    const entered: GuardedAction[] = [];
    const decided: unknown[] = [];
    const cards: unknown[] = [];
    const guardrail = new Guardrail({
      pool: db.pool,
      decisions: {
        settingsFor: async () => ({ agents: false, columns: false, apps: false, guardrail: true, dailyCap: 100 }),
        decide: async (...args: unknown[]) => { decided.push(args); throw new DataError("provider_unavailable", "down"); },
      } as never,
      issues: {
        get: async (id, companyId) => ({ id, companyId, title: "Tidy the backlog", description: null, assigneeAgentId: "agent-1" }),
        requestConfirmation: async (_issueId, interaction) => { cards.push(interaction); return { id: `limit-card-${cards.length}` }; },
        listInteractions: async () => [],
      },
    });
    const guarded = new DataService({ pool: db.pool, resolveUserRole });
    guarded.attach({ guardAgentAction: async (action) => { entered.push(action); await guardrail.check(action); } });
    const task = { issueId: "issue-limit" };
    // 1,001 matching rows: one more than a single update or delete may touch.
    await service.createTable(C, OWNER, { name: "backlog", fields: [{ name: "stage", kind: "text" }] });
    for (const size of [500, 500, 1]) await service.insert(C, OWNER, "backlog", Array.from({ length: size }, () => ({ stage: "old" })));
    const old = { where: { field: "stage", op: "eq", value: "old" } };
    const tooManyIds = Array.from({ length: 501 }, () => randomUUID());
    const calls: Array<[string, string, () => Promise<unknown>]> = [
      ["bulk delete matching 1,001 rows", "limit", () => guarded.delete(C, AGENT, "backlog", old, undefined, task)],
      ["bulk update matching 1,001 rows", "limit", () => guarded.update(C, AGENT, "backlog", old, { stage: "new" }, undefined, task)],
      ["bulk update with an unknown field", "invalid", () => guarded.update(C, AGENT, "tickets", { where: { field: "stage", op: "eq", value: "new" } }, { nope: 1 }, undefined, task)],
      ["update of 501 ids", "limit", () => guarded.update(C, AGENT, "tickets", { ids: tooManyIds }, { stage: "closed" }, undefined, task)],
      ["delete of 501 ids", "limit", () => guarded.delete(C, AGENT, "tickets", { ids: tooManyIds }, undefined, task)],
    ];
    for (const [what, code, call] of calls) {
      expect(await call().catch((error: unknown) => error), what).toMatchObject({ code });
    }
    expect([entered.length, decided.length, cards.length]).toEqual([0, 0, 0]);
    expect(await service.count(C, OWNER, "backlog")).toBe(1001);
    // A bulk change the write would accept still goes to the guardrail.
    await expect(guarded.delete(C, AGENT, "tickets", { where: { field: "stage", op: "eq", value: "new" } }, undefined, task)).rejects.toMatchObject({ code: "held" });
    expect([entered.length, cards.length]).toEqual([1, 1]);
  });

  it("binds a hold to the table it was shown and the rows it would touch", async () => {
    const resolveUserRole = async (_c: string, userId: string) => (userId === "owner-1" ? "owner" : null);
    const cards: Array<{ id: string; kind: string; issueId: string; status: string; resolvedByUserId: string | null; resolvedByAgentId: string | null; prompt: string }> = [];
    const guardrail = new Guardrail({
      pool: db.pool,
      decisions: {
        settingsFor: async () => ({ agents: false, columns: false, apps: false, guardrail: true, dailyCap: 100 }),
        decide: async () => { throw new DataError("provider_unavailable", "down"); },
      } as never,
      issues: {
        get: async (id, companyId) => ({ id, companyId, title: "Tidy the jobs", description: null, assigneeAgentId: "agent-1" }),
        requestConfirmation: async (issueId, interaction) => {
          const card = { id: `bind-${cards.length + 1}`, kind: "request_confirmation", issueId, status: "pending", resolvedByUserId: null, resolvedByAgentId: null, prompt: interaction.payload.prompt };
          cards.push(card);
          return card;
        },
        listInteractions: async () => cards,
      },
    });
    const guarded = new DataService({ pool: db.pool, resolveUserRole });
    guarded.attach({ guardAgentAction: guardrail.check });
    const allow = (id: string) => Object.assign(cards.find((card) => card.id === id)!, { status: "accepted", resolvedByUserId: "owner-1" });
    const task = { issueId: "issue-bind" };

    // Allowed for 3 rows; by the retry 5 match: a new card with the new count, and nothing deleted.
    await service.createTable(C, OWNER, { name: "jobs", fields: [{ name: "stage", kind: "text" }] });
    await service.insert(C, OWNER, "jobs", [{ stage: "old" }, { stage: "old" }, { stage: "old" }, { stage: "new" }]);
    const old = { where: { field: "stage", op: "eq", value: "old" } };
    await expect(guarded.delete(C, AGENT, "jobs", old, undefined, task)).rejects.toMatchObject({ code: "held", details: { confirmationId: "bind-1" } });
    expect(cards[0]!.prompt).toContain("delete 3 rows from table `jobs`");
    allow("bind-1");
    await service.insert(C, OWNER, "jobs", [{ stage: "old" }, { stage: "old" }]);
    await expect(guarded.delete(C, AGENT, "jobs", old, undefined, { ...task, confirmationId: "bind-1" })).rejects.toMatchObject({ code: "held", details: { confirmationId: "bind-2" } });
    expect(cards[1]!.prompt).toContain("delete 5 rows from table `jobs`");
    expect(await service.count(C, OWNER, "jobs", old.where)).toBe(5);
    allow("bind-2");
    expect(await guarded.delete(C, AGENT, "jobs", old, undefined, { ...task, confirmationId: "bind-2" })).toEqual({ affected: 5 });

    // Allowed to drop tmp; tmp is dropped and made again before the retry: the allowance was for
    // the old table, so it does not match the new one.
    await service.createTable(C, OWNER, { name: "tmp", fields: [] });
    await expect(guarded.dropTable(C, AGENT, "tmp", task)).rejects.toMatchObject({ code: "held", details: { confirmationId: "bind-3" } });
    allow("bind-3");
    await service.dropTable(C, OWNER, "tmp");
    await service.createTable(C, OWNER, { name: "tmp", fields: [{ name: "kept", kind: "text" }] });
    await expect(guarded.dropTable(C, AGENT, "tmp", { ...task, confirmationId: "bind-3" })).rejects.toMatchObject({ code: "invalid" });
    await expect(guarded.dropTable(C, AGENT, "tmp", task)).rejects.toMatchObject({ code: "held", details: { confirmationId: "bind-4" } });
    expect((await service.describeTable(C, OWNER, "tmp")).fields.map((field) => field.name)).toContain("kept");
  });

  it("spends a person's allowance only on a change it then makes: refused by the index builds' gate, the allowed call goes ahead on its retry, and an allowance still runs once", async () => {
    const resolveUserRole = async (_c: string, userId: string) => (userId === "owner-1" ? "owner" : null);
    const cards: Array<{ id: string; kind: string; issueId: string; status: string; resolvedByUserId: string | null; resolvedByAgentId: string | null }> = [];
    const guardrail = new Guardrail({
      pool: db.pool,
      decisions: {
        settingsFor: async () => ({ agents: false, columns: false, apps: false, guardrail: true, dailyCap: 100 }),
        decide: async () => { throw new DataError("provider_unavailable", "down"); },
      } as never,
      issues: {
        get: async (id, companyId) => ({ id, companyId, title: "Clear out old tables", description: null, assigneeAgentId: "agent-1" }),
        requestConfirmation: async (issueId) => {
          const card = { id: `gate-${cards.length + 1}`, kind: "request_confirmation", issueId, status: "pending", resolvedByUserId: null, resolvedByAgentId: null };
          cards.push(card);
          return card;
        },
        listInteractions: async () => cards,
      },
    });
    const builds = dataIndexBuilds(db.pool, { info: () => {}, warn: () => {} }, { gate: new DataIndexGate(200) });
    const guarded = new DataService({ pool: db.pool, resolveUserRole, indexBuilds: builds });
    guarded.attach({ guardAgentAction: guardrail.check });
    const allow = (id: string) => Object.assign(cards.find((card) => card.id === id)!, { status: "accepted", resolvedByUserId: "owner-1" });
    const task = { issueId: "issue-gate" };
    const scope = await ensureCompany(db.pool, C);

    /** A build of the table's index, kept running by a writer's open transaction until `done`. */
    const building = async (table: string): Promise<{ done(): Promise<void> }> => {
      const writer = new pg.Client({ connectionString: db.url });
      await writer.connect();
      await writer.query(`SET ROLE "${scope.role}"`);
      await writer.query("BEGIN");
      await writer.query(`LOCK TABLE "${scope.schema}"."${table}" IN ROW EXCLUSIVE MODE`);
      const row = (await db.pool.query<{ id: string; oid: string }>(
        "SELECT id::text AS id, to_regclass($3)::oid::text AS oid FROM kyoube_meta.tables WHERE company_id = $1 AND name = $2 AND status = 'active'",
        [C, table, `${scope.schema}.${table}`],
      )).rows[0]!;
      builds.build({ companyId: C, schema: scope.schema, role: scope.role, tableId: row.id, table, tableOid: row.oid, kind: "updated_at_id", index: dataIndexName(row.id, "updated_at_id") });
      for (let attempt = 0; ; attempt += 1) {
        const waiting = await db.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE 'CREATE INDEX CONCURRENTLY%' AND wait_event_type = 'Lock'");
        if (waiting.rows[0]!.n > 0) break;
        if (attempt > 200) throw new Error("no build waited");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return { done: async () => { await writer.query("COMMIT"); await writer.end(); await builds.idle(); } };
    };
    const busy = { code: "conflict", message: expect.stringContaining("is still being built; try the change again in a minute") };

    // Allowed to drop doomed; the drop is refused at the gate, before the allowance is spent.
    await service.createTable(C, OWNER, { name: "doomed", fields: [{ name: "note", kind: "text" }] });
    await expect(guarded.dropTable(C, AGENT, "doomed", task)).rejects.toMatchObject({ code: "held", details: { confirmationId: "gate-1" } });
    allow("gate-1");
    const doomed = await building("doomed");
    await expect(guarded.dropTable(C, AGENT, "doomed", { ...task, confirmationId: "gate-1" })).rejects.toMatchObject(busy);
    await doomed.done();
    expect(await guarded.dropTable(C, AGENT, "doomed", { ...task, confirmationId: "gate-1" })).toEqual({ ok: true });
    expect(cards.map((card) => card.id)).toEqual(["gate-1"]);

    // Allowed to remove kept.note: refused at the gate, then made on the retry; the same call again,
    // on the field made again under the name, finds the allowance used.
    await service.createTable(C, OWNER, { name: "kept", fields: [{ name: "note", kind: "text" }] });
    await expect(guarded.removeField(C, AGENT, "kept", "note", task)).rejects.toMatchObject({ code: "held", details: { confirmationId: "gate-2" } });
    allow("gate-2");
    const kept = await building("kept");
    await expect(guarded.removeField(C, AGENT, "kept", "note", { ...task, confirmationId: "gate-2" })).rejects.toMatchObject(busy);
    await kept.done();
    expect((await guarded.removeField(C, AGENT, "kept", "note", { ...task, confirmationId: "gate-2" })).fields.map((field) => field.name)).toEqual([]);
    await service.addField(C, OWNER, "kept", { name: "note", kind: "text" });
    await expect(guarded.removeField(C, AGENT, "kept", "note", { ...task, confirmationId: "gate-2" })).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("this confirmation was already used") });
    expect((await service.describeTable(C, OWNER, "kept")).fields.map((field) => field.name)).toEqual(["note"]);
    expect(cards.map((card) => card.id)).toEqual(["gate-1", "gate-2"]);
  });

  describe("a table replaced under its name while a change waits", () => {
    const resolveUserRole = async (_c: string, userId: string) => (userId === "owner-1" ? "owner" : null);
    const task = { issueId: "issue-1" };
    const replaced = (name: string) => ({ code: "conflict", message: expect.stringContaining(`table "${name}" was replaced by another table of that name while this change waited`) });

    /**
     * What another worker (its own gate, so nothing waits) does meanwhile: the table is dropped, or
     * renamed away, and one is made again under its name, with a row. A drop waits for the next
     * second first, so its trash name is not the one the waiting change chose for the same table.
     */
    async function replace(name: string, how: "drop" | "rename"): Promise<void> {
      if (how === "rename") await service.renameTable(C, OWNER, name, `${name}_old`);
      else {
        await new Promise((resolve) => setTimeout(resolve, 1_050 - (Date.now() % 1_000)));
        await service.dropTable(C, OWNER, name);
      }
      await service.createTable(C, OWNER, { name, fields: [{ name: "title", kind: "text" }] });
      await service.insert(C, OWNER, name, [{ title: "kept" }]);
    }

    async function intact(name: string, what: string): Promise<void> {
      expect((await service.query(C, OWNER, name, {})).rows.map((row) => row.title), what).toEqual(["kept"]);
      expect((await service.describeTable(C, OWNER, name)).fields.map((field) => field.name), what).toEqual(["title"]);
    }

    it("refuses a change decided on the old table once the index builds' gate lets it through, and changes neither table", async () => {
      const gate = new WatchedGate(10_000);
      const gated = new DataService({ pool: db.pool, resolveUserRole, indexBuilds: dataIndexBuilds(db.pool, { info: () => {}, warn: () => {} }, { gate }) });
      const changes: Array<[string, (name: string) => Promise<unknown>]> = [
        ["add a field", (name) => gated.addField(C, OWNER, name, { name: "extra", kind: "text" })],
        ["make a field required", (name) => gated.updateField(C, OWNER, name, "title", { required: true })],
        ["index a field", (name) => gated.createIndex(C, OWNER, name, ["title"], false)],
        ["remove a field", (name) => gated.removeField(C, OWNER, name, "title")],
        ["rename the table", (name) => gated.renameTable(C, OWNER, name, `${name}_moved`)],
        ["drop the table", (name) => gated.dropTable(C, OWNER, name)],
        ["create a table linked to it", (name) => gated.createTable(C, OWNER, { name: `${name}_link`, fields: [{ name: "ref", kind: "relation", options: { relationTable: name } }] })],
      ];
      for (const [index, [what, change]] of changes.entries()) {
        const name = `gate_swap_${index}`;
        await service.createTable(C, OWNER, { name, fields: [{ name: "title", kind: "text" }] });
        // A build of the table's index holds the gate; the change reads the table, then waits there.
        const build = deferred();
        gate.arrived = deferred();
        const holding = gate.build(await tableIdOf(name), () => build.promise);
        const call = change(name).catch((error: unknown) => error);
        await gate.arrived.promise;
        await replace(name, "rename");
        build.resolve();
        await holding;
        expect.soft(await call, what).toMatchObject(replaced(name));
        await intact(name, what).catch((error: unknown) => expect.soft(error, what).toBeUndefined());
      }
      expect(await disagreements()).toEqual([]);
    });

    it("refuses an agent's drop, rename or field removal when the table is replaced while the guardrail checks the call, and changes neither table", async () => {
      let entered = deferred();
      let release = deferred();
      const slow = new DataService({ pool: db.pool, resolveUserRole });
      slow.attach({ guardAgentAction: async () => { entered.resolve(); await release.promise; } });
      const changes: Array<[string, (name: string) => Promise<unknown>]> = [
        ["drop_table", (name) => slow.dropTable(C, AGENT, name, task)],
        ["rename_table", (name) => slow.renameTable(C, AGENT, name, `${name}_moved`, task)],
        ["remove_field", (name) => slow.removeField(C, AGENT, name, "title", task)],
      ];
      for (const [what, change] of changes) {
        const name = `guard_swap_${what}`;
        await service.createTable(C, OWNER, { name, fields: [{ name: "title", kind: "text" }] });
        entered = deferred();
        release = deferred();
        const call = change(name).catch((error: unknown) => error);
        await entered.promise;
        await replace(name, "drop");
        release.resolve();
        expect.soft(await call, what).toMatchObject(replaced(name));
        await intact(name, what).catch((error: unknown) => expect.soft(error, what).toBeUndefined());
      }
      expect(await disagreements()).toEqual([]);
    });

    it("refuses to remove a field that an AI column added while the guardrail checked the call now reads", async () => {
      const hooks = {
        assertEnabled: async () => {}, changed: () => {}, rowsWritten: async () => {}, counts: async () => ({}),
        listReview: async () => [], refill: async () => {}, cells: async () => ({ provider: null, counts: {}, cells: {} }),
      } satisfies AiColumnHooks;
      const person = new DataService({ pool: db.pool, resolveUserRole });
      person.attach({ aiColumns: hooks });
      const entered = deferred();
      const release = deferred();
      const slow = new DataService({ pool: db.pool, resolveUserRole });
      slow.attach({ guardAgentAction: async () => { entered.resolve(); await release.promise; } });
      const check = (statement: string, sourceFields: string[]) => ({ decision: { question: { type: "check", statement }, sourceFields } });
      // Made with an AI column already, so its (updated_at, id) index exists and the second one adds no build.
      await person.createTable(C, OWNER, { name: "leads", fields: [
        { name: "subject", kind: "text" }, { name: "notes", kind: "text" }, { name: "warm", kind: "boolean", options: check("Warm lead.", ["subject"]) },
      ] });
      const call = slow.removeField(C, AGENT, "leads", "notes", task).catch((error: unknown) => error);
      await entered.promise;
      await person.addField(C, OWNER, "leads", { name: "hot", kind: "boolean", options: check("Ready to buy.", ["notes"]) });
      release.resolve();
      expect(await call).toMatchObject({ code: "invalid", message: expect.stringContaining(`field "notes" feeds AI column "hot"`) });
      expect((await service.describeTable(C, OWNER, "leads")).fields.map((field) => field.name)).toEqual(["subject", "notes", "warm", "hot"]);
      expect(await disagreements()).toEqual([]);
    });

    it("does not spend a person's allowance on a drop refused because the table was replaced before the guardrail's check", async () => {
      const cards: Array<{ id: string; kind: string; issueId: string; status: string; resolvedByUserId: string | null; resolvedByAgentId: string | null }> = [];
      let looked = 0;
      const guardrail = new Guardrail({
        pool: db.pool,
        decisions: {
          settingsFor: async () => ({ agents: false, columns: false, apps: false, guardrail: true, dailyCap: 100 }),
          decide: async () => { throw new DataError("provider_unavailable", "down"); },
        } as never,
        issues: {
          get: async (id, companyId) => ({ id, companyId, title: "Clear the ledger", description: null, assigneeAgentId: "agent-1" }),
          requestConfirmation: async (issueId) => {
            const card = { id: `swap-${cards.length + 1}`, kind: "request_confirmation", issueId, status: "pending", resolvedByUserId: null, resolvedByAgentId: null };
            cards.push(card);
            return card;
          },
          listInteractions: async () => { looked += 1; return cards; },
        },
      });
      const gate = new WatchedGate(10_000);
      const guarded = new DataService({ pool: db.pool, resolveUserRole, indexBuilds: dataIndexBuilds(db.pool, { info: () => {}, warn: () => {} }, { gate }) });
      guarded.attach({ guardAgentAction: guardrail.check });
      const swapTask = { issueId: "issue-swap" };

      await service.createTable(C, OWNER, { name: "ledger", fields: [{ name: "title", kind: "text" }] });
      await expect(guarded.dropTable(C, AGENT, "ledger", swapTask)).rejects.toMatchObject({ code: "held", details: { confirmationId: "swap-1" } });
      Object.assign(cards[0]!, { status: "accepted", resolvedByUserId: "owner-1" });
      const build = deferred();
      gate.arrived = deferred();
      const holding = gate.build(await tableIdOf("ledger"), () => build.promise);
      const lookedBefore = looked;
      const call = guarded.dropTable(C, AGENT, "ledger", { ...swapTask, confirmationId: "swap-1" }).catch((error: unknown) => error);
      await gate.arrived.promise;
      await replace("ledger", "drop");
      build.resolve();
      await holding;
      expect(await call).toMatchObject(replaced("ledger"));
      expect(looked).toBe(lookedBefore);
      const hold = await db.pool.query<{ consumed_at: Date | null }>("SELECT consumed_at FROM kyoube_meta.guardrail_holds WHERE company_id = $1 AND card_id = 'swap-1'", [C]);
      expect(hold.rows).toEqual([{ consumed_at: null }]);
      await intact("ledger", "after the refusal");
      // The allowance was for the table that is gone; on the one made under its name it is refused, and nothing is dropped.
      await expect(guarded.dropTable(C, AGENT, "ledger", { ...swapTask, confirmationId: "swap-1" })).rejects.toMatchObject({ code: "invalid" });
      await intact("ledger", "after the retry");
      expect(cards.map((card) => card.id)).toEqual(["swap-1"]);
      expect(await disagreements()).toEqual([]);
    });
  });

  it("goes ahead when the hook lets it", async () => {
    await service.createTable(C, OWNER, { name: "scratch_3", fields: [] });
    await service.dropTable(C, AGENT, "scratch_3", { issueId: "issue-1" });
    expect(seen.map((action) => action.operation)).toEqual(["drop_table"]);
    expect((await service.listTables(C, OWNER)).map((table) => table.name)).not.toContain("scratch_3");
  });
});
