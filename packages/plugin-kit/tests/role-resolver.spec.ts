// The union of the RoleResolver specs the Terminal (tests/auth.spec.ts) and Apps
// (tests/unit/roles.spec.ts) plugins carried for their copies, and the fresh option the Files
// plugin's copy took.
import { describe, expect, it } from "vitest";
import { isManagerRole, RoleResolver, type AccessMemberRow } from "../src/worker/index.js";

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
  it("resolves the active human member's role and caches the company listing", async () => {
    const source = members([{ principalId: "u1", membershipRole: "admin" }, { principalId: "u2", membershipRole: "member" }]);
    const resolver = new RoleResolver(source, { cacheMs: 30_000, now: () => 0 });
    expect(await resolver.resolveRole("c1", "u1")).toBe("admin");
    expect(await resolver.resolveRole("c1", "u2")).toBe("member");
    expect(source.calls()).toBe(1);
  });

  it("lower-cases the role", async () => {
    const resolver = new RoleResolver(members([{ principalId: "u1", membershipRole: "Owner" }]));
    expect(await resolver.resolveRole("c1", "u1")).toBe("owner");
  });

  it("ignores agents, suspended members, and other companies", async () => {
    const source = members([
      { principalId: "u1", membershipRole: "owner", status: "suspended" },
      { principalId: "a1", principalType: "agent", membershipRole: "owner" },
      { principalId: "u3", membershipRole: "owner", companyId: "c2" },
    ]);
    const resolver = new RoleResolver(source);
    expect(await resolver.resolveRole("c1", "u1")).toBeNull();
    expect(await resolver.resolveRole("c1", "a1")).toBeNull();
    expect(await resolver.resolveRole("c1", "u3")).toBeNull();
  });

  it("expires the cache and can be invalidated", async () => {
    let now = 0;
    const source = members([{ principalId: "u1", membershipRole: "admin" }]);
    const resolver = new RoleResolver(source, { cacheMs: 1000, now: () => now });
    await resolver.resolveRole("c1", "u1");
    now = 999;
    await resolver.resolveRole("c1", "u1");
    expect(source.calls()).toBe(1);
    now = 1001;
    await resolver.resolveRole("c1", "u1");
    expect(source.calls()).toBe(2);
    resolver.invalidate("c1");
    await resolver.resolveRole("c1", "u1");
    expect(source.calls()).toBe(3);
  });

  it("caches for 30 s when no window is given", async () => {
    let now = 0;
    const source = members([{ principalId: "u1", membershipRole: "admin" }]);
    const resolver = new RoleResolver(source, { now: () => now });
    await resolver.resolveRole("c1", "u1");
    now = 29_999;
    await resolver.resolveRole("c1", "u1");
    expect(source.calls()).toBe(1);
    now = 30_000;
    await resolver.resolveRole("c1", "u1");
    expect(source.calls()).toBe(2);
  });

  it("invalidate with no company drops every cached company", async () => {
    const source = members([{ principalId: "u1", membershipRole: "admin" }, { principalId: "u2", membershipRole: "admin", companyId: "c2" }]);
    const resolver = new RoleResolver(source);
    await resolver.resolveRole("c1", "u1");
    await resolver.resolveRole("c2", "u2");
    expect(source.calls()).toBe(2);
    resolver.invalidate();
    await resolver.resolveRole("c1", "u1");
    await resolver.resolveRole("c2", "u2");
    expect(source.calls()).toBe(4);
  });

  it("resolveFresh ignores the cache window and refreshes it for later readers (P4-R36)", async () => {
    let now = 0;
    const rows = [{ principalId: "u1", membershipRole: "admin" as string | null }];
    const source = members(rows);
    const resolver = new RoleResolver(source, { cacheMs: 30_000, now: () => now });
    expect(await resolver.resolveRole("c1", "u1")).toBe("admin");
    rows[0]!.membershipRole = "member";
    // Still inside the window: the cached answer is the old one, a fresh read is not.
    expect(await resolver.resolveRole("c1", "u1")).toBe("admin");
    expect(await resolver.resolveFresh("c1", "u1")).toBe("member");
    expect(source.calls()).toBe(2);
    // And the fresh read left the cache holding the new answer.
    expect(await resolver.resolveRole("c1", "u1")).toBe("member");
    expect(source.calls()).toBe(2);
  });

  it("resolveRole with fresh is resolveFresh: it asks the host again and refreshes the cache", async () => {
    const rows = [{ principalId: "u1", membershipRole: "admin" as string | null }];
    const source = members(rows);
    const resolver = new RoleResolver(source, { cacheMs: 30_000, now: () => 0 });
    expect(await resolver.resolveRole("c1", "u1")).toBe("admin");
    rows[0]!.membershipRole = "member";
    expect(await resolver.resolveRole("c1", "u1", { fresh: false })).toBe("admin");
    expect(await resolver.resolveRole("c1", "u1", { fresh: true })).toBe("member");
    expect(source.calls()).toBe(2);
    expect(await resolver.resolveRole("c1", "u1")).toBe("member");
    expect(source.calls()).toBe(2);
  });

  it("shares one in-flight listing for concurrent calls to the same company", async () => {
    let calls = 0;
    let resolve: (value: any) => void;
    const listPromise = new Promise((r) => {
      resolve = r;
    });

    const source = {
      calls: () => calls,
      list: async () => {
        calls += 1;
        await listPromise;
        return [{ principalType: "user", principalId: "u1", status: "active", membershipRole: "admin" }];
      },
    };

    const resolver = new RoleResolver(source);
    const p1 = resolver.resolveRole("c1", "u1");
    const p2 = resolver.resolveRole("c1", "u1");

    expect(source.calls()).toBe(1);

    resolve!(undefined);
    expect(await p1).toBe("admin");
    expect(await p2).toBe("admin");
    expect(source.calls()).toBe(1);
  });

  it("retries after list() rejection and does not cache the error", async () => {
    let calls = 0;
    let shouldReject = true;

    const source = {
      calls: () => calls,
      list: async () => {
        calls += 1;
        if (shouldReject) {
          throw new Error("network error");
        }
        return [{ principalType: "user", principalId: "u1", status: "active", membershipRole: "admin" }];
      },
    };

    const resolver = new RoleResolver(source);
    await expect(resolver.resolveRole("c1", "u1")).rejects.toThrow("network error");
    expect(source.calls()).toBe(1);

    shouldReject = false;
    expect(await resolver.resolveRole("c1", "u1")).toBe("admin");
    expect(source.calls()).toBe(2);
  });
});

// From the Apps plugin's tests/unit/roles.spec.ts.
describe("RoleResolver (Apps cases)", () => {
  const C = "company-1";

  /** A members source that answers from `roles` and counts how often it was asked. */
  function rolesSource(roles: Record<string, string>) {
    const source = {
      calls: 0,
      roles,
      async list(): Promise<AccessMemberRow[]> {
        source.calls += 1;
        return Object.entries(source.roles).map(([principalId, membershipRole]) => ({ principalType: "user", principalId, status: "active", membershipRole }));
      },
    };
    return source;
  }

  it("caches a company's roles for the cache window", async () => {
    const source = rolesSource({ "user-1": "owner" });
    let clock = 1000;
    const resolver = new RoleResolver(source, { cacheMs: 30_000, now: () => clock });
    expect(await resolver.resolveRole(C, "user-1")).toBe("owner");
    source.roles = { "user-1": "viewer" };
    expect(await resolver.resolveRole(C, "user-1")).toBe("owner");
    expect(source.calls).toBe(1);
    clock += 30_001;
    expect(await resolver.resolveRole(C, "user-1")).toBe("viewer");
    expect(source.calls).toBe(2);
  });

  it("resolveFresh bypasses the cache and refreshes it for later readers (P4-R13)", async () => {
    const source = rolesSource({ "user-1": "owner" });
    let clock = 1000;
    const resolver = new RoleResolver(source, { cacheMs: 30_000, now: () => clock });
    expect(await resolver.resolveRole(C, "user-1")).toBe("owner");
    source.roles = { "user-1": "viewer" };
    // Still inside the cache window, but a fresh lookup asks the host again.
    expect(await resolver.resolveFresh(C, "user-1")).toBe("viewer");
    expect(source.calls).toBe(2);
    // …and what it read is what the cached path now answers, without another call.
    expect(await resolver.resolveRole(C, "user-1")).toBe("viewer");
    expect(source.calls).toBe(2);
  });

  it("reports a user the fresh lookup no longer finds", async () => {
    const source = rolesSource({ "user-1": "owner" });
    const resolver = new RoleResolver(source);
    expect(await resolver.resolveRole(C, "user-1")).toBe("owner");
    source.roles = {};
    expect(await resolver.resolveFresh(C, "user-1")).toBeNull();
  });

  it("does not poison the cache when the host lookup fails", async () => {
    const source = rolesSource({ "user-1": "owner" });
    const failing = { list: async () => { throw new Error("host down"); } };
    const resolver = new RoleResolver(failing);
    await expect(resolver.resolveFresh(C, "user-1")).rejects.toThrow("host down");
    const working = new RoleResolver(source);
    expect(await working.resolveFresh(C, "user-1")).toBe("owner");
  });

  it("invalidate drops the cached entry", async () => {
    const source = rolesSource({ "user-1": "owner" });
    const resolver = new RoleResolver(source);
    expect(await resolver.resolveRole(C, "user-1")).toBe("owner");
    source.roles = { "user-1": "viewer" };
    resolver.invalidate(C);
    expect(await resolver.resolveRole(C, "user-1")).toBe("viewer");
    expect(source.calls).toBe(2);
  });
});

// From the Apps plugin's tests/unit/group-levels.spec.ts, plus the agent rules plugin's own case.
describe("isManagerRole", () => {
  it("treats owner and admin as managers", () => {
    expect(isManagerRole("owner")).toBe(true);
    expect(isManagerRole("Admin")).toBe(true);
    expect(isManagerRole("operator")).toBe(false);
    expect(isManagerRole(null)).toBe(false);
  });

  it("compares in any case, and refuses no role at all", () => {
    expect(isManagerRole("OWNER")).toBe(true);
    expect(isManagerRole("admin")).toBe(true);
    expect(isManagerRole("viewer")).toBe(false);
    expect(isManagerRole(undefined)).toBe(false);
    expect(isManagerRole("")).toBe(false);
  });
});
