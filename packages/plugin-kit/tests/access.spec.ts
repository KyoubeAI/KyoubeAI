import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CLI_OR_ADMIN_FORBIDDEN_MESSAGE, isBuiltInAgent, isUnscoped, requireCliOrAdmin, RULES_TOKEN_PATH, rulesTokenMatches } from "../src/worker/index.js";

/** The kyoube CLI's rules token (ruling R18), in a temporary file. */
const TOKEN = "ab".repeat(32);
const TOKEN_DIR = mkdtempSync(path.join(os.tmpdir(), "kyoube-kit-rules-token-"));
const TOKEN_PATH = path.join(TOKEN_DIR, "rules-token");
writeFileSync(TOKEN_PATH, `${TOKEN}\n`, { mode: 0o600 });
const MISSING_TOKEN_PATH = path.join(TOKEN_DIR, "absent");

// From the agent rules plugin's tests/plugin.spec.ts (the Studio and Apps copies were the same file).
describe("rulesTokenMatches", () => {
  it("matches only the file's exact token, and refuses when the file is missing or empty", async () => {
    expect(await rulesTokenMatches(TOKEN_PATH, TOKEN)).toBe(true);
    expect(await rulesTokenMatches(TOKEN_PATH, `${TOKEN}0`)).toBe(false);
    expect(await rulesTokenMatches(TOKEN_PATH, undefined)).toBe(false);
    expect(await rulesTokenMatches(MISSING_TOKEN_PATH, TOKEN)).toBe(false);
    const empty = path.join(TOKEN_DIR, "empty");
    writeFileSync(empty, "\n");
    expect(await rulesTokenMatches(empty, "")).toBe(false);
    expect(await rulesTokenMatches(empty, "\n")).toBe(false);
  });

  it("refuses a value that is not a string, and a token of another length", async () => {
    expect(await rulesTokenMatches(TOKEN_PATH, 42)).toBe(false);
    expect(await rulesTokenMatches(TOKEN_PATH, { token: TOKEN })).toBe(false);
    expect(await rulesTokenMatches(TOKEN_PATH, TOKEN.slice(1))).toBe(false);
    expect(await rulesTokenMatches(TOKEN_PATH, `${TOKEN}\n`)).toBe(false);
  });

  it("is the token the kyoube CLI writes on the home volume", () => {
    expect(RULES_TOKEN_PATH).toBe("/kyoubeai/kyoube/rules-token");
  });
});

describe("requireCliOrAdmin", () => {
  const COMPANY = "11111111-1111-4111-8111-111111111111";
  const forbidden = { status: 403, body: { error: CLI_OR_ADMIN_FORBIDDEN_MESSAGE, code: "forbidden" } };
  function input(actor: { actorType: "user" | "agent"; actorId: string; userId?: string | null }, body: unknown = {}) {
    return { actor, body, companyId: COMPANY };
  }
  function deps(roles: Record<string, string | null> = {}) {
    return {
      tokenMatches: vi.fn((presented: unknown) => rulesTokenMatches(TOKEN_PATH, presented)),
      freshRole: vi.fn(async (_companyId: string, userId: string) => roles[userId] ?? null),
    };
  }

  it("lets the kyoube CLI through by its token, without reading a role", async () => {
    const d = deps();
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "board" }, { rulesToken: TOKEN }), d)).toBeNull();
    expect(d.tokenMatches).toHaveBeenCalledWith(TOKEN);
    expect(d.freshRole).not.toHaveBeenCalled();
  });

  it("lets a company owner or admin through, in any case, by a fresh role read", async () => {
    const d = deps({ owner: "owner", admin: "Admin" });
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "owner", userId: "owner" }), d)).toBeNull();
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "admin" }), d)).toBeNull();
    expect(d.freshRole).toHaveBeenCalledWith(COMPANY, "owner");
    expect(d.freshRole).toHaveBeenCalledWith(COMPANY, "admin");
  });

  it("refuses anyone else with the same 403", async () => {
    const d = deps({ member: "member", viewer: "viewer" });
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "member" }), d)).toEqual(forbidden);
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "viewer" }, { rulesToken: "wrong" }), d)).toEqual(forbidden);
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "nobody" }), d)).toEqual(forbidden);
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "" }), d)).toEqual(forbidden);
  });

  it("refuses an agent without reading its role, even one named like a manager", async () => {
    const d = deps({ owner: "owner" });
    expect(await requireCliOrAdmin(input({ actorType: "agent", actorId: "owner", userId: "owner" }), d)).toEqual(forbidden);
    expect(d.freshRole).not.toHaveBeenCalled();
  });

  it("reads the token from the body whatever the body is", async () => {
    const d = deps();
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "x" }, null), d)).toEqual(forbidden);
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "x" }, undefined), d)).toEqual(forbidden);
    expect(d.tokenMatches).toHaveBeenCalledWith(undefined);
  });

  it("prefers the user id to the actor id", async () => {
    const d = deps({ person: "owner", board: "member" });
    expect(await requireCliOrAdmin(input({ actorType: "user", actorId: "board", userId: "person" }), d)).toBeNull();
    expect(d.freshRole).toHaveBeenCalledWith(COMPANY, "person");
  });

  it("passes a failed role read on to the caller", async () => {
    const d = { tokenMatches: async () => false, freshRole: async () => { throw new Error("host down"); } };
    await expect(requireCliOrAdmin(input({ actorType: "user", actorId: "u" }), d)).rejects.toThrow("host down");
  });

  it("says what is required", () => {
    expect(CLI_OR_ADMIN_FORBIDDEN_MESSAGE).toBe("forbidden: the kyoube CLI's rules token or a company owner or admin is required");
  });
});

// The union of the Studio plugin's tests/ask-levels.spec.ts and the kyoube CLI's
// tests/agent-rules-ask-levels.spec.ts cases (the agent rules plugin's copy had none of its own).
describe("isBuiltInAgent", () => {
  it("knows the core's built-in agents by the core's own rule", () => {
    expect(isBuiltInAgent({ paperclipBuiltInAgent: { key: "reflection-coach", featureKeys: [] } })).toBe(true);
    expect(isBuiltInAgent({ paperclipBuiltInAgent: { key: "reflection-coach", featureKeys: ["reflection"] } })).toBe(true);
    expect(isBuiltInAgent({ paperclipBuiltInAgent: {} })).toBe(false);
    expect(isBuiltInAgent({ paperclipBuiltInAgent: { key: 3, featureKeys: [] } })).toBe(false);
    expect(isBuiltInAgent(null)).toBe(false);
    expect(isBuiltInAgent({ kyoubeAskLevel: "none" })).toBe(false);
  });

  it("does not take a marker the core would not read, which an agent could add to itself", () => {
    expect(isBuiltInAgent({ paperclipBuiltInAgent: { key: "reflection-coach" } })).toBe(false);
    expect(isBuiltInAgent({ paperclipBuiltInAgent: { key: " ", featureKeys: [] } })).toBe(false);
    expect(isBuiltInAgent({ paperclipBuiltInAgent: { key: "x", featureKeys: "reflection" } })).toBe(false);
    expect(isBuiltInAgent({ paperclipBuiltInAgent: { key: "x", featureKeys: ["reflection", ""] } })).toBe(false);
    expect(isBuiltInAgent({ paperclipBuiltInAgent: { key: "x", featureKeys: [1] } })).toBe(false);
    expect(isBuiltInAgent({ paperclipBuiltInAgent: ["key"] })).toBe(false);
    expect(isBuiltInAgent([{ paperclipBuiltInAgent: { key: "x", featureKeys: [] } }])).toBe(false);
  });
});

describe("isUnscoped", () => {
  it("is a grant with no scope or an empty one", () => {
    expect(isUnscoped({ scope: null })).toBe(true);
    expect(isUnscoped({})).toBe(true);
    expect(isUnscoped({ scope: undefined })).toBe(true);
    expect(isUnscoped({ scope: {} })).toBe(true);
  });

  it("is not a grant with any scope key", () => {
    expect(isUnscoped({ scope: { agentIds: [] } })).toBe(false);
    expect(isUnscoped({ scope: { subtreeOf: "a1" } })).toBe(false);
  });
});
