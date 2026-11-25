import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { CLOSED, COVERED_ACTIONS, HIDDEN, involved, isCoveredAction, isRestricted, MAX_ANCESTORS, MESSAGES, projectVisible, restrictedPeople, taskVisible, UNCLASSIFIED, UNCOVERED_BY_DESIGN, type CompanyPolicy, type PolicyState, type TaskFacts } from "../src/index.js";

const policy: CompanyPolicy = { version: 1, companyId: "c", mode: "need_to_know", writtenAt: "x", seesAll: ["boss"], projects: { p1: ["ann"], p2: ["bob"] } };
const open: PolicyState = { state: "open" };
const ntk: PolicyState = { state: "need_to_know", policy };
const closed: PolicyState = { state: "closed", reason: "index unreadable" };
const task = (id: string, over: Partial<TaskFacts> = {}): TaskFacts => ({ id, projectId: null, parentId: null, createdByUserId: null, assigneeUserId: null, responsibleUserId: null, conversationUserId: null, ...over });

/**
 * The action names of the core the build pins (CORE_VERSION in docker/core-patches/patches.mjs,
 * which scripts/check-pins.sh keeps equal to the Dockerfile's), from the fixture
 * scripts/extract-core-actions.mjs writes. A missing fixture means the pin moved: that script's
 * header has the commands that make the new one.
 */
async function pinnedCoreActions(): Promise<{ version: string; actions: string[] }> {
  const patches = await readFile(new URL("../../../docker/core-patches/patches.mjs", import.meta.url), "utf8");
  const version = /^export const CORE_VERSION = "([^"]+)";$/m.exec(patches)?.[1];
  if (version === undefined) throw new Error("no CORE_VERSION in docker/core-patches/patches.mjs");
  return { version, actions: JSON.parse(await readFile(new URL(`./fixtures/core-actions-${version}.json`, import.meta.url), "utf8")) };
}

describe("isRestricted", () => {
  it("restricts operators and viewers in need-to-know, never owners, admins or instance admins", () => {
    expect(isRestricted(ntk, { userId: "ann", role: "operator" })).toBe(true);
    expect(isRestricted(ntk, { userId: "ann", role: "viewer" })).toBe(true);
    expect(isRestricted(ntk, { userId: "ann", role: "Owner" })).toBe(false);
    expect(isRestricted(ntk, { userId: "ann", role: "admin" })).toBe(false);
    expect(isRestricted(ntk, { userId: "ann", role: "operator", instanceAdmin: true })).toBe(false);
  });
  it("restricts nobody in an open company", () => {
    expect(isRestricted(open, { userId: "ann", role: "viewer" })).toBe(false);
  });
  it("sees-all wins over any other group", () => {
    expect(isRestricted(ntk, { userId: "boss", role: "operator" })).toBe(false);
  });
  it("is closed for a non-manager when the policy cannot be read, and open for a manager", () => {
    expect(isRestricted(closed, { userId: "ann", role: "operator" })).toBe("closed");
    expect(isRestricted(closed, { userId: "ann", role: "admin" })).toBe(false);
  });
  it("treats a missing role as restricted", () => {
    expect(isRestricted(ntk, { userId: "ann", role: null })).toBe(true);
  });
});

describe("projectVisible and involved", () => {
  it("shows a project only to the people its groups list", () => {
    expect(projectVisible(policy, { userId: "ann", role: "operator" }, "p1")).toBe(true);
    expect(projectVisible(policy, { userId: "ann", role: "operator" }, "p2")).toBe(false);
    expect(projectVisible(policy, { userId: "ann", role: "operator" }, null)).toBe(false);
    expect(projectVisible(policy, { userId: "ann", role: "operator" }, "p9")).toBe(false);
  });
  it("counts each of the four involvement columns and the project", () => {
    const ann = { userId: "ann", role: "operator" };
    for (const key of ["createdByUserId", "assigneeUserId", "responsibleUserId", "conversationUserId"] as const) {
      expect(involved(policy, ann, task("t", { [key]: "ann" }))).toBe(true);
      expect(involved(policy, ann, task("t", { [key]: "bob" }))).toBe(false);
    }
    expect(involved(policy, ann, task("t", { projectId: "p1" }))).toBe(true);
    expect(involved(policy, ann, task("t", { projectId: "p2", createdByUserId: "bob" }))).toBe(false);
  });
});

describe("a person without a user id", () => {
  // A null id must not equal a task's null columns; the core's plain-JS patch is not held to the types.
  const nobody = [
    ["null", null as unknown as string],
    ["undefined", undefined as unknown as string],
    ["an empty string", ""],
  ] as const;
  const noConversation = task("t", { projectId: "p2", createdByUserId: "bob" });
  const ownlessPolicy: CompanyPolicy = { ...policy, projects: { p1: [""] } };
  for (const [label, userId] of nobody) {
    it(`sees nothing when the id is ${label}`, () => {
      const person = { userId, role: "operator" };
      expect(involved(policy, person, noConversation)).toBe(false);
      expect(taskVisible(policy, person, [noConversation])).toBe(false);
      expect(taskVisible(policy, person, [noConversation, task("r", { projectId: "p2" })])).toBe(false);
      expect(projectVisible(policy, person, "p1")).toBe(false);
      expect(involved(policy, person, task("t", { projectId: "p1" }))).toBe(false);
      expect(projectVisible(ownlessPolicy, person, "p1")).toBe(false);
    });
  }
  it("also sees nothing when the facts lack a column altogether", () => {
    const person = { userId: undefined as unknown as string, role: "operator" };
    const sparse = { id: "t", projectId: "p2", parentId: null, createdByUserId: "bob" } as unknown as TaskFacts;
    expect(involved(policy, person, sparse)).toBe(false);
    expect(taskVisible(policy, person, [sparse])).toBe(false);
  });
});

describe("taskVisible", () => {
  const ann = { userId: "ann", role: "operator" };
  it("shows a task the person is involved in, and every task beneath it", () => {
    const root = task("r", { createdByUserId: "ann", projectId: "p2" });
    const child = task("c", { parentId: "r", projectId: "p2" });
    const grandchild = task("g", { parentId: "c", projectId: "p2", createdByUserId: "bob" });
    expect(taskVisible(policy, ann, [root])).toBe(true);
    expect(taskVisible(policy, ann, [child, root])).toBe(true);
    expect(taskVisible(policy, ann, [grandchild, child, root])).toBe(true);
    expect(taskVisible(policy, ann, [grandchild, child])).toBe(false);
  });
  it("hides a task in a hidden project with no involvement, and a project-less task of someone else", () => {
    expect(taskVisible(policy, ann, [task("t", { projectId: "p2", createdByUserId: "bob" })])).toBe(false);
    expect(taskVisible(policy, ann, [task("t", { createdByUserId: "bob" })])).toBe(false);
  });
  it("stops at twenty levels and on a cycle, denying", () => {
    const chain: TaskFacts[] = [];
    for (let i = 0; i <= MAX_ANCESTORS + 1; i += 1) chain.push(task(`t${i}`, { parentId: `t${i + 1}` }));
    chain[MAX_ANCESTORS + 1] = task(`t${MAX_ANCESTORS + 1}`, { createdByUserId: "ann" }); // one past the limit
    expect(taskVisible(policy, ann, chain)).toBe(false);
    chain[MAX_ANCESTORS] = task(`t${MAX_ANCESTORS}`, { createdByUserId: "ann" }); // exactly at the limit
    expect(taskVisible(policy, ann, chain)).toBe(true);
    const a = task("a", { parentId: "b" });
    const b = task("b", { parentId: "a" });
    expect(taskVisible(policy, ann, [a, b, a, b, a, b])).toBe(false);
  });
});

describe("covered actions, messages and restrictedPeople", () => {
  it("names exactly the ten covered actions, the two audits, the connection audit and agent commentary among them", () => {
    // Core 2026.1117.0 asks connections:audit (routes behind it: tool-access.js:2074 and :2327, tool-gateway.js:690,
    // chat-channels.js:501) and commentary:view (agent-commentary.js:31) of a person for company-wide reads of tasks' content.
    const covered = ["issue:read", "issue:comment", "issue:mutate", "project:read", "company_scope:read", "tasks:assign", "audit:view_agent_actions", "tools:view_audit", "connections:audit", "commentary:view"];
    for (const action of covered) expect(isCoveredAction(action)).toBe(true);
    expect([...COVERED_ACTIONS].sort()).toEqual([...covered].sort());
    for (const action of ["agent:read", "issue:delete", "secrets:propose", "connections:read", ""]) expect(isCoveredAction(action)).toBe(false);
    for (const action of ["audit:view_agent_actions", "tools:view_audit", "connections:audit", "commentary:view"]) expect(UNCLASSIFIED as readonly string[], action).not.toContain(action);
  });
  it("the board patch refuses exactly the covered actions when the module cannot be loaded", async () => {
    // visibility-board-decide carries its own copy for when this module is missing (docker/core-patches/patches.mjs).
    const patches = await readFile(new URL("../../../docker/core-patches/patches.mjs", import.meta.url), "utf8");
    const list = /!\[((?:"[^"]+", )*"[^"]+")\]\.includes\(input\.action\)/.exec(patches)?.[1];
    expect(list, "the covered list in visibility-board-decide").toBeDefined();
    expect((JSON.parse(`[${list}]`) as string[]).sort()).toEqual([...COVERED_ACTIONS].sort());
  });
  it("judges every action the pinned core names: covered, left to the core by design, or listed as unclassified", async () => {
    const { version, actions } = await pinnedCoreActions();
    const judged = new Set<string>([...COVERED_ACTIONS, ...UNCOVERED_BY_DESIGN, ...UNCLASSIFIED]);
    expect(actions.filter((action) => !judged.has(action)), `actions of core ${version} that src/decide.ts does not judge`).toEqual([]);
  });
  it("lists each action once, and none the pinned core does not have", async () => {
    const { actions } = await pinnedCoreActions();
    for (const action of [...UNCOVERED_BY_DESIGN, ...UNCLASSIFIED]) expect(actions, action).toContain(action);
    const listed = [...COVERED_ACTIONS, ...UNCOVERED_BY_DESIGN, ...UNCLASSIFIED];
    expect(new Set(listed).size).toBe(listed.length);
  });
  // Reported, not failed: each is an action of the pinned core still to be judged.
  for (const action of UNCLASSIFIED) it.todo(`judge ${action}: covered, or left to the core by design`);
  it("carries the two messages and denials", () => {
    expect(HIDDEN).toEqual({ reason: "deny_kyoube_visibility", explanation: MESSAGES.hidden });
    expect(CLOSED).toEqual({ reason: "deny_kyoube_visibility_unavailable", explanation: MESSAGES.closed });
  });
  it("lists the restricted members in order, counting closed as restricted", () => {
    const members = [{ userId: "own", role: "owner" }, { userId: "ann", role: "operator" }, { userId: "boss", role: "operator" }, { userId: "vic", role: "viewer" }];
    expect(restrictedPeople(ntk, members).map((m) => m.userId)).toEqual(["ann", "vic"]);
    expect(restrictedPeople(open, members)).toEqual([]);
    expect(restrictedPeople(closed, members).map((m) => m.userId)).toEqual(["ann", "boss", "vic"]);
  });
});
