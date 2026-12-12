import type pg from "pg";
import { describe, expect, it } from "vitest";
import { TERMINATED_ANTIGRAVITY_SQL, readTerminatedAntigravityAgents } from "../src/antigravity-db.js";

/** A one-connection pool that answers every query with `rows`, or throws `error`, and records the SQL. */
function fakePool(rows: unknown[], error?: Error) {
  const queries: string[] = [];
  let ended = false;
  const open = () => ({
    async query(sql: string) {
      queries.push(sql);
      if (error) throw error;
      return { rows };
    },
    async end() { ended = true; },
    on() {},
  }) as unknown as pg.Pool;
  return { open, queries, ended: () => ended };
}

describe("readTerminatedAntigravityAgents", () => {
  it("reads only terminated agents on the retired adapter, and only their ids, company, name and the three keys the move reads", () => {
    expect(TERMINATED_ANTIGRAVITY_SQL).toMatch(/FROM agents WHERE adapter_type = 'antigravity_local' AND status = 'terminated'/);
    expect(TERMINATED_ANTIGRAVITY_SQL).toMatch(/^SELECT id, company_id, name, adapter_config -> 'model' AS model, adapter_config -> 'dangerouslySkipPermissions' AS dangerously_skip_permissions, adapter_config -> 'yolo' AS yolo FROM/);
    // No env, keys or other configuration leaves the database.
    expect(TERMINATED_ANTIGRAVITY_SQL).not.toMatch(/adapter_config(?! ->)|\*/);
    expect(TERMINATED_ANTIGRAVITY_SQL).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/i);
  });

  it("maps each row to an agent the move takes, with only the keys it stored", async () => {
    const pool = fakePool([
      { id: "t1", company_id: "c1", name: "Tess", model: "gemini-3.8-flash-high", dangerously_skip_permissions: null, yolo: null },
      { id: "t2", company_id: "c2", name: "Rex", model: null, dangerously_skip_permissions: false, yolo: true },
    ]);
    expect(await readTerminatedAntigravityAgents("postgres://core", pool.open)).toEqual([
      { companyId: "c1", id: "t1", name: "Tess", status: "terminated", adapterType: "antigravity_local", adapterConfig: { model: "gemini-3.8-flash-high" } },
      { companyId: "c2", id: "t2", name: "Rex", status: "terminated", adapterType: "antigravity_local", adapterConfig: { dangerouslySkipPermissions: false, yolo: true } },
    ]);
    expect(pool.queries).toEqual([TERMINATED_ANTIGRAVITY_SQL]);
    expect(pool.ended()).toBe(true);
  });

  it("throws on a row without an id or a company, and on a failed query, and still ends the pool", async () => {
    const noId = fakePool([{ id: null, company_id: "c1", name: "X", model: null, dangerously_skip_permissions: null, yolo: null }]);
    await expect(readTerminatedAntigravityAgents("postgres://core", noId.open)).rejects.toThrow(/unreadable/);
    expect(noId.ended()).toBe(true);
    const down = fakePool([], new Error("connect ECONNREFUSED 172.18.0.2:5432"));
    await expect(readTerminatedAntigravityAgents("postgres://core", down.open)).rejects.toThrow("connect ECONNREFUSED 172.18.0.2:5432");
    expect(down.ended()).toBe(true);
  });
});
