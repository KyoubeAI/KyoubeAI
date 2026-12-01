import { describe, expect, it } from "vitest";
import { RoleResolver } from "../src/auth.js";

function members(rows: Array<{ principalType?: string; principalId: string; status?: string; membershipRole: string | null; companyId?: string }>) {
  let calls = 0;
  return {
    calls: () => calls,
    list: async ({ companyId }: { companyId: string }) => {
      calls += 1;
      return rows
        .filter((row) => (row.companyId ?? "c1") === companyId)
        .map((row) => ({ principalType: row.principalType ?? "user", principalId: row.principalId, status: row.status ?? "active", membershipRole: row.membershipRole }));
    },
  };
}

describe("RoleResolver", () => {
  it("assertAllowed takes the fresh path when asked, and the cache otherwise (P4-R36)", async () => {
    const rows = [{ principalId: "u1", membershipRole: "admin" as string | null }];
    const source = members(rows);
    const resolver = new RoleResolver(source, { cacheMs: 30_000, now: () => 0 });
    expect(await resolver.assertAllowed("c1", "u1", ["admin"])).toBe("admin");
    rows[0]!.membershipRole = "member";
    expect(await resolver.assertAllowed("c1", "u1", ["admin"])).toBe("admin");
    expect(source.calls()).toBe(1);
    await expect(resolver.assertAllowed("c1", "u1", ["admin"], { fresh: true })).rejects.toThrow("forbidden");
    expect(source.calls()).toBe(2);
  });

  it("assertAllowed returns the role or throws forbidden", async () => {
    const source = members([{ principalId: "u1", membershipRole: "admin" }, { principalId: "u2", membershipRole: "member" }]);
    const resolver = new RoleResolver(source);
    expect(await resolver.assertAllowed("c1", "u1", ["owner", "admin"])).toBe("admin");
    await expect(resolver.assertAllowed("c1", "u2", ["owner", "admin"])).rejects.toThrow("forbidden");
    await expect(resolver.assertAllowed("c1", "nobody", ["owner"])).rejects.toThrow("forbidden");
  });
});
