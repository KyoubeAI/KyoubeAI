import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataService } from "../../src/data/service.js";
import { resetCompanyCache } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import type { GroupLevel } from "../../src/groups/levels.js";
import { createTestDatabase } from "./setup.js";

const C = "55555555-5555-4555-8555-555555555555";
const ROLES: Record<string, string> = { owner: "owner", admin: "admin", op: "operator", viewer: "viewer", lowered: "operator", raised: "operator", multi: "viewer", "Viewer-cased": "Viewer" };
const LEVELS: Record<string, GroupLevel[]> = { viewer: ["write"], lowered: ["read"], raised: ["read", "schema"], multi: ["read", "schema", "write"], "Viewer-cased": ["schema"], owner: ["read"], gone: ["schema"] };
const user = (id: string) => ({ kind: "user" as const, id, runId: null });
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let data: DataService;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/group-levels.spec.ts", "src/db/migrate.ts")));
  data = new DataService({ pool: db.pool, resolveUserRole: async (_c, id) => ROLES[id] ?? null, groupLevels: async (_c, id) => LEVELS[id] ?? [] });
});
afterAll(async () => { await db.close(); });

describe("levelFor with groups", () => {
  it("uses the role when the person is in no levelled group", async () => {
    expect(await data.levelFor(C, user("op"))).toBe("write");
  });
  it("lowers an operator to the highest of their group levels", async () => {
    expect(await data.levelFor(C, user("lowered"))).toBe("read");
    expect(await data.levelFor(C, user("raised"))).toBe("schema");
  });
  it("never raises a viewer above read, whatever their groups say (R19: the core refuses a viewer's writes)", async () => {
    expect(await data.levelFor(C, user("viewer"))).toBe("read");
    expect(await data.levelFor(C, user("multi"))).toBe("read");
    expect(await data.levelFor(C, user("Viewer-cased"))).toBe("read");
  });
  it("never restricts owners and admins", async () => {
    expect(await data.levelFor(C, user("owner"))).toBe("schema");
    expect(await data.levelFor(C, user("admin"))).toBe("schema");
  });
  it("gives a person who left the company nothing, whatever their groups say", async () => {
    expect(await data.levelFor(C, user("gone"))).toBe("none");
  });
  it("keeps data-access administration with owners and admins", async () => {
    await expect(data.listAgentGrants(C, user("multi"))).rejects.toThrow("forbidden");
    await expect(data.listAgentGrants(C, user("admin"))).resolves.toEqual([]);
  });
});

describe("peopleLevels (the Data access people table)", () => {
  const ids = [...Object.keys(ROLES), "gone", ""];
  // The same group levels as LEVELS, as the company's groups hold them: one group per level with
  // everyone LEVELS gives it, and a group with no level.
  const groups = [
    ...(["read", "write", "schema"] as const).map((dataLevel) => ({ members: Object.keys(LEVELS).filter((id) => LEVELS[id]!.includes(dataLevel)), dataLevel })),
    { members: ["op", "raised"], dataLevel: null },
  ];

  it("gives each person the level levelFor gives them, from groups read once", async () => {
    const expected = new Map(await Promise.all(ids.map(async (id) => [id, await data.levelFor(C, user(id))] as const)));
    expect(expected.get("raised")).toBe("schema");
    expect(await data.peopleLevels(C, ids, groups)).toEqual(expected);
  });

  it("without groups wired, gives each person their role's level, as levelFor does", async () => {
    const plain = new DataService({ pool: db.pool, resolveUserRole: async (_c, id) => ROLES[id] ?? null });
    const expected = new Map(await Promise.all(ids.map(async (id) => [id, await plain.levelFor(C, user(id))] as const)));
    expect(expected.get("lowered")).toBe("write");
    expect(await plain.peopleLevels(C, ids, groups)).toEqual(expected);
  });

  it("refuses a company id that is no uuid, as levelFor does", async () => {
    await expect(data.peopleLevels("nope", ["op"], groups)).rejects.toThrow("invalid");
  });
});
