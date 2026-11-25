import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileCompanyPolicy, compileIndex, createPolicyReader, MAX_ANCESTORS, writePolicyFiles, type PolicyReader } from "@kyoube/visibility";
import type { DataActor } from "../../src/data/permissions.js";
import { createTaskVisibility, type IssueFacts, type TaskAudience } from "../../src/tasks/visibility.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const OPEN_COMPANY = "22222222-2222-4222-8222-222222222222";
const LISTED = "33333333-3333-4333-8333-333333333333";
const UNLISTED = "44444444-4444-4444-8444-444444444444";
const WRITTEN_AT = "2026-11-25T00:00:00.000Z";

const ROLES: Record<string, string> = { "owner-1": "owner", "admin-1": "Admin", "on-list": "operator", "off-list": "operator", "sees-all": "operator", "viewer-1": "viewer" };
const user = (id: string | null): DataActor => ({ kind: "user", id, runId: null });

let dir: string;
let reader: PolicyReader;
let issues: Map<string, IssueFacts>;
let reads: string[];
let roleCalls: string[];
let logs: string[];
let roleFails: boolean;

const issue = (id: string, over: Partial<IssueFacts> = {}): IssueFacts => ({
  id, projectId: null, parentId: null, createdByUserId: null, assigneeUserId: null, responsibleUserId: null, conversationUserId: null, ...over,
});
const put = (row: IssueFacts) => issues.set(row.id, row);

const visibility = (over: { reader?: PolicyReader } = {}) => createTaskVisibility({
  reader: over.reader ?? reader,
  resolveUserRole: async (_companyId, userId) => {
    roleCalls.push(userId);
    if (roleFails) throw new Error("members api down");
    return ROLES[userId] ?? null;
  },
  getIssue: async (issueId, companyId) => {
    reads.push(`${companyId}/${issueId}`);
    const found = issues.get(issueId);
    if (found && found.id === "throws") throw new Error("host down");
    return found ?? null;
  },
  log: (message) => { logs.push(message); },
});

async function writeNeedToKnow(mode: "need_to_know" | "open" = "need_to_know") {
  const policy = compileCompanyPolicy({
    companyId: COMPANY, mode, writtenAt: WRITTEN_AT,
    groups: [
      { seesAll: false, members: ["on-list"], projects: [LISTED] },
      { seesAll: true, members: ["sees-all"], projects: [] },
    ],
  });
  await writePolicyFiles({ dir, index: compileIndex([{ companyId: COMPANY, mode }, { companyId: OPEN_COMPANY, mode: "open" }], WRITTEN_AT), companies: policy ? [policy] : [] });
}

async function involved(audience: TaskAudience, row: IssueFacts): Promise<boolean> {
  if (audience.sees !== "involved") throw new Error(`expected a restricted audience, got ${audience.sees}`);
  return audience.readable(row);
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kyoube-apps-task-visibility-"));
  reader = createPolicyReader({ dir, checkMs: 0 });
  issues = new Map();
  reads = [];
  roleCalls = [];
  logs = [];
  roleFails = false;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("who need-to-know holds back from an app's tasks", () => {
  it("an instance where need-to-know was never turned on (no policy at all, as on an unlicensed instance) holds back nobody and never asks for a role", async () => {
    for (const id of ["owner-1", "on-list", "off-list", "viewer-1", "stranger"]) {
      expect(await visibility().audience(COMPANY, user(id))).toEqual({ sees: "all" });
    }
    expect(roleCalls).toEqual([]);
  });

  it("an open company holds back nobody, even with another company need-to-know, and never asks for a role", async () => {
    await writeNeedToKnow();
    expect(await visibility().audience(OPEN_COMPANY, user("off-list"))).toEqual({ sees: "all" });
    await writeNeedToKnow("open");
    expect(await visibility().audience(COMPANY, user("off-list"))).toEqual({ sees: "all" });
    expect(roleCalls).toEqual([]);
  });

  it("agents are never held back: need-to-know judges people", async () => {
    await writeNeedToKnow();
    expect(await visibility().audience(COMPANY, { kind: "agent", id: "agent-1", runId: "run-1" })).toEqual({ sees: "all" });
    expect(await visibility().audience(OPEN_COMPANY, { kind: "agent", id: "agent-1", runId: "run-1" })).toEqual({ sees: "all" });
    expect(roleCalls).toEqual([]);
  });

  it("any other kind of caller (no handler passes one today) sees nothing, in every company, so a new caller cannot skip the check", async () => {
    await writeNeedToKnow();
    for (const company of [COMPANY, OPEN_COMPANY]) {
      expect(await visibility().audience(company, { kind: "system", id: null })).toEqual({ sees: "none" });
      expect(await visibility().audience(company, { kind: "system", id: "owner-1" })).toEqual({ sees: "none" });
      expect(await visibility().audience(company, { kind: "robot", id: "owner-1" } as unknown as DataActor)).toEqual({ sees: "none" });
    }
    expect(roleCalls).toEqual([]);
  });

  it("owners, admins (any case) and a sees-all group see every task", async () => {
    await writeNeedToKnow();
    for (const id of ["owner-1", "admin-1", "sees-all"]) expect(await visibility().audience(COMPANY, user(id))).toEqual({ sees: "all" });
  });

  it("everyone else in a need-to-know company is restricted, with the role read through the plugin's resolver", async () => {
    await writeNeedToKnow();
    for (const id of ["on-list", "off-list", "viewer-1", "not-a-member"]) {
      expect((await visibility().audience(COMPANY, user(id))).sees).toBe("involved");
    }
    expect(roleCalls).toEqual(["on-list", "off-list", "viewer-1", "not-a-member"]);
  });

  it("a person without a user id sees nothing", async () => {
    await writeNeedToKnow();
    expect(await visibility().audience(COMPANY, user(null))).toEqual({ sees: "none" });
    expect(await visibility().audience(COMPANY, user(""))).toEqual({ sees: "none" });
  });

  it("an unreadable policy: owners and admins still see everything; for anyone else it is undecided, to ask again, never open", async () => {
    await writeNeedToKnow();
    await writePolicyFiles({ dir, index: compileIndex([{ companyId: COMPANY, mode: "need_to_know" }], WRITTEN_AT), companies: [] });
    expect(await visibility().audience(COMPANY, user("owner-1"))).toEqual({ sees: "all" });
    expect(await visibility().audience(COMPANY, user("on-list"))).toEqual({ sees: "undecided" });
  });

  it("a policy reader that throws counts as an unreadable policy, logged, never as an open company", async () => {
    const broken: PolicyReader = { read: async () => { throw new Error("EIO"); }, anyNeedToKnow: async () => true, invalidate: () => {} };
    expect(await visibility({ reader: broken }).audience(COMPANY, user("admin-1"))).toEqual({ sees: "all" });
    expect(await visibility({ reader: broken }).audience(COMPANY, user("off-list"))).toEqual({ sees: "undecided" });
    expect(logs.length).toBeGreaterThan(0);
  });

  it("a role that cannot be read in a need-to-know company is undecided for everyone, owners too, logged", async () => {
    await writeNeedToKnow();
    roleFails = true;
    for (const id of ["owner-1", "on-list"]) expect(await visibility().audience(COMPANY, user(id))).toEqual({ sees: "undecided" });
    expect(logs.length).toBeGreaterThan(0);
  });

  it("an answer that will not change is nothing, not undecided: no user id, or a caller that is not a person", async () => {
    const broken: PolicyReader = { read: async () => { throw new Error("EIO"); }, anyNeedToKnow: async () => true, invalidate: () => {} };
    expect(await visibility({ reader: broken }).audience(COMPANY, user(null))).toEqual({ sees: "none" });
    expect(await visibility({ reader: broken }).audience(COMPANY, { kind: "system", id: null })).toEqual({ sees: "none" });
  });
});

describe("which tasks a restricted person may read (the core's rule, from @kyoube/visibility)", () => {
  it("a task they created, are assigned, answer for or talk in", async () => {
    await writeNeedToKnow();
    const audience = await visibility().audience(COMPANY, user("off-list"));
    expect(await involved(audience, issue("a", { createdByUserId: "off-list" }))).toBe(true);
    expect(await involved(audience, issue("b", { assigneeUserId: "off-list" }))).toBe(true);
    expect(await involved(audience, issue("c", { responsibleUserId: "off-list" }))).toBe(true);
    expect(await involved(audience, issue("d", { conversationUserId: "off-list" }))).toBe(true);
    expect(await involved(audience, issue("e", { createdByUserId: "someone-else", responsibleUserId: "someone-else" }))).toBe(false);
  });

  it("an app task has no project, so it is never readable through one; a task in a listed project is", async () => {
    await writeNeedToKnow();
    const onList = await visibility().audience(COMPANY, user("on-list"));
    expect(await involved(onList, issue("a"))).toBe(false);
    expect(await involved(onList, issue("b", { projectId: LISTED }))).toBe(true);
    expect(await involved(onList, issue("c", { projectId: UNLISTED }))).toBe(false);
  });

  it("a field the host leaves out counts as empty (core 2026.1117.0 makes conversationUserId optional)", async () => {
    await writeNeedToKnow();
    const audience = await visibility().audience(COMPANY, user("off-list"));
    expect(await involved(audience, { id: "bare" })).toBe(false);
    expect(await involved(audience, { id: "mine", createdByUserId: "off-list" })).toBe(true);
  });

  it("a task under a parent they may read, walking parents through the host", async () => {
    await writeNeedToKnow();
    put(issue("grand", { createdByUserId: "off-list" }));
    put(issue("parent", { parentId: "grand" }));
    const audience = await visibility().audience(COMPANY, user("off-list"));
    expect(await involved(audience, issue("child", { parentId: "parent" }))).toBe(true);
    expect(reads).toEqual([`${COMPANY}/parent`, `${COMPANY}/grand`]);
  });

  it("stops at a missing parent, a cycle and after MAX_ANCESTORS parents", async () => {
    await writeNeedToKnow();
    put(issue("loop-a", { parentId: "loop-b" }));
    put(issue("loop-b", { parentId: "loop-a" }));
    let audience = await visibility().audience(COMPANY, user("off-list"));
    expect(await involved(audience, issue("orphan", { parentId: "gone" }))).toBe(false);
    expect(await involved(audience, issue("loop-a", { parentId: "loop-b" }))).toBe(false);
    for (let i = 1; i <= MAX_ANCESTORS + 1; i += 1) put(issue(`p${i}`, { parentId: i === MAX_ANCESTORS + 1 ? null : `p${i + 1}`, createdByUserId: i === MAX_ANCESTORS + 1 ? "off-list" : null }));
    audience = await visibility().audience(COMPANY, user("off-list"));
    expect(await involved(audience, issue("deep", { parentId: "p1" }))).toBe(false);
    put(issue(`p${MAX_ANCESTORS}`, { parentId: null, createdByUserId: "off-list" }));
    audience = await visibility().audience(COMPANY, user("off-list"));
    expect(await involved(audience, issue("deep", { parentId: "p1" }))).toBe(true);
  });

  it("reads no parent of a task the person is in, and each parent once per request", async () => {
    await writeNeedToKnow();
    put(issue("shared-parent"));
    const audience = await visibility().audience(COMPANY, user("off-list"));
    expect(await involved(audience, issue("mine", { parentId: "shared-parent", createdByUserId: "off-list" }))).toBe(true);
    expect(reads).toEqual([]);
    for (const id of ["x", "y", "z"]) expect(await involved(audience, issue(id, { parentId: "shared-parent" }))).toBe(false);
    expect(reads).toEqual([`${COMPANY}/shared-parent`]);
  });

  it("a task already decided in the request is not read again as another task's parent", async () => {
    await writeNeedToKnow();
    const audience = await visibility().audience(COMPANY, user("off-list"));
    expect(await involved(audience, issue("first"))).toBe(false);
    expect(await involved(audience, issue("second", { parentId: "first" }))).toBe(false);
    expect(reads).toEqual([]);
  });

  it("a parent the host fails to read rejects the decision rather than answering it", async () => {
    await writeNeedToKnow();
    put(issue("throws"));
    const audience = await visibility().audience(COMPANY, user("off-list"));
    await expect(involved(audience, issue("child", { parentId: "throws" }))).rejects.toThrow("host down");
  });
});
