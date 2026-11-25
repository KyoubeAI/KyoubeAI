import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compileCompanyPolicy, compileIndex, createPolicyReader, writePolicyFiles } from "../src/index.js";
import { decideBoard, filterSearchResults, liveEventFilter, _internals } from "../dist/decide.mjs";

const C = "1111aaaa-1111-4111-8111-11111111aaaa"; // hex letters, so its upper case differs
const board = (userId: string) => ({ type: "board", userId });
// tasks: r (ann created, no project) <- c <- g ; h in hidden project p2 by bob ; v in visible project p1 by bob
const TASKS = [
  { id: "r", parentId: null, projectId: null, createdByUserId: "ann", assigneeUserId: null, responsibleUserId: null, conversationUserId: null },
  { id: "c", parentId: "r", projectId: null, createdByUserId: "agent", assigneeUserId: null, responsibleUserId: "ann", conversationUserId: null },
  { id: "g", parentId: "c", projectId: "p2", createdByUserId: "bob", assigneeUserId: null, responsibleUserId: null, conversationUserId: null },
  { id: "h", parentId: null, projectId: "p2", createdByUserId: "bob", assigneeUserId: null, responsibleUserId: null, conversationUserId: null },
  { id: "v", parentId: null, projectId: "p1", createdByUserId: "bob", assigneeUserId: null, responsibleUserId: null, conversationUserId: null },
  { id: "a", parentId: null, projectId: "p2", createdByUserId: "bob", assigneeUserId: "ann", responsibleUserId: null, conversationUserId: null }, // given to ann in the hidden project p2
];
type Task = (typeof TASKS)[number];
/** A condition as the fake ops below build it: and (an array), eq, inArray, sql`(…)` and sql.join(…, OR). */
type Cond = Cond[] | { col: string; v: unknown } | { col: string; in: unknown[] } | { strings: unknown; values: Cond[] } | { parts: Cond[]; sep: unknown };
function matches(task: Task, cond: Cond): boolean {
  if (Array.isArray(cond)) return cond.every((part) => matches(task, part));
  if ("v" in cond) return cond.col === "companyId" ? cond.v === C : (task as Record<string, unknown>)[cond.col] === cond.v;
  if ("in" in cond) return cond.in.includes((task as Record<string, unknown>)[cond.col]);
  if ("strings" in cond) return matches(task, cond.values[0]!);
  return cond.parts.some((part) => matches(task, part));
}
function byId(cond: Cond): boolean {
  return Array.isArray(cond) ? cond.some(byId) : "v" in cond && cond.col === "id";
}
/**
 * The core's helpers over `tasks`, all in company C: each select answers the rows its condition
 * matches, with the columns it asked for. A task in `omitFromMap` is missing from every query that
 * does not ask for it by id, as one created after a company-wide load would be.
 */
function helpers(roles: Record<string, string | null>, omitFromMap: string[] = [], tasks: Task[] = TASKS) {
  const queries: Array<{ columns: string; byId: boolean }> = [];
  const db = { select: (cols: Record<string, unknown>) => ({ from: () => ({ where: async (cond: Cond) => {
    const columns = Object.keys(cols).sort().join(",");
    queries.push({ columns, byId: byId(cond) });
    return tasks
      .filter((task) => matches(task, cond) && (byId(cond) || !omitFromMap.includes(task.id)))
      .map((task) => Object.fromEntries(Object.keys(cols).map((key) => [key, (task as Record<string, unknown>)[key]])));
  } }) }) };
  const sql = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }), { join: (parts: unknown[], sep: unknown) => ({ parts, sep }) });
  return { queries, helpers: { getActiveMembership: async (_c: string, _t: string, userId: string) => (userId in roles ? { membershipRole: roles[userId] } : null), db, tables: { issues: { id: "id", parentId: "parentId", projectId: "projectId", companyId: "companyId", createdByUserId: "createdByUserId", assigneeUserId: "assigneeUserId", responsibleUserId: "responsibleUserId", conversationUserId: "conversationUserId" } }, ops: { and: (...c: unknown[]) => c, eq: (col: unknown, v: unknown) => ({ col, v }), inArray: (col: unknown, v: unknown) => ({ col, in: v }), sql } } };
}
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "vis-"));
  _internals.reset();
  _internals.setReader(createPolicyReader({ dir, checkMs: 0 }));
  await writePolicyFiles({ dir, index: compileIndex([{ companyId: C, mode: "need_to_know" }], "x"), companies: [compileCompanyPolicy({ companyId: C, mode: "need_to_know", groups: [{ seesAll: true, members: ["boss"], projects: [] }, { seesAll: false, members: ["ann"], projects: ["p1"] }], writtenAt: "x" })!] });
});
// The failure paths log; keep the run quiet and let the tests that care look at the calls.
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("decideBoard", () => {
  const roles = { ann: "operator", bob: "operator", boss: "operator", own: "owner" };
  const decide = (userId: string, action: string, resource: Record<string, unknown>) => decideBoard({ actor: board(userId), action, resource, companyId: C, helpers: helpers(roles).helpers });
  it("has no opinion for agents, uncovered actions, owners and sees-all people", async () => {
    expect(await decideBoard({ actor: { type: "agent" }, action: "issue:read", resource: { issueId: "h" }, companyId: C, helpers: helpers(roles).helpers })).toBeNull();
    expect(await decide("ann", "agent:read", {})).toBeNull();
    expect(await decide("own", "company_scope:read", {})).toBeNull();
    expect(await decide("boss", "issue:read", { issueId: "h" })).toBeNull();
    expect(await decideBoard({ actor: board("ann"), action: "issue:read", resource: {}, companyId: null, helpers: helpers(roles).helpers })).toBeNull();
  });
  it("denies company scope and hidden projects, allows listed ones", async () => {
    expect(await decide("ann", "company_scope:read", {})).toMatchObject({ reason: "deny_kyoube_visibility" });
    expect(await decide("ann", "project:read", { projectId: "p1" })).toBeNull();
    expect(await decide("ann", "project:read", { projectId: "p2" })).toMatchObject({ reason: "deny_kyoube_visibility" });
  });
  it("shows own tasks and their subtree, tasks in listed projects, and hides the rest", async () => {
    for (const id of ["r", "c", "g", "v"]) expect(await decide("ann", "issue:read", { issueId: id })).toBeNull();
    expect(await decide("ann", "issue:read", { issueId: "h" })).toMatchObject({ reason: "deny_kyoube_visibility" });
    expect(await decide("ann", "issue:comment", { issueId: "h" })).toMatchObject({ reason: "deny_kyoube_visibility" });
    expect(await decide("ann", "issue:read", {})).toMatchObject({ reason: "deny_kyoube_visibility" });
    expect(await decide("bob", "issue:read", { issueId: "h" })).toBeNull();
    expect(await decide("bob", "issue:read", { issueId: "r" })).toMatchObject({ reason: "deny_kyoube_visibility" });
  });
  it("lets a restricted person create a root task, a subtask under a visible task, and refuses hidden parents or projects", async () => {
    expect(await decide("ann", "tasks:assign", { issueId: null, parentIssueId: null, projectId: null })).toBeNull();
    expect(await decide("ann", "tasks:assign", { issueId: null, parentIssueId: "g", projectId: "p2" })).toBeNull(); // a subtask under a visible task, whatever its project
    expect(await decide("ann", "tasks:assign", { issueId: null, parentIssueId: "g", projectId: null })).toBeNull();
    expect(await decide("ann", "tasks:assign", { issueId: null, parentIssueId: "h", projectId: null })).toMatchObject({ reason: "deny_kyoube_visibility" });
    expect(await decide("ann", "tasks:assign", { issueId: null, parentIssueId: null, projectId: "p1" })).toBeNull();
    expect(await decide("ann", "tasks:assign", { issueId: "h", parentIssueId: null, projectId: null })).toMatchObject({ reason: "deny_kyoube_visibility" });
    // An existing task is judged on its own visibility: ann holds "a", so she may reassign it although p2 is not on her list.
    expect(await decide("ann", "tasks:assign", { issueId: "a", parentIssueId: null, projectId: "p2" })).toBeNull();
  });
  it("judges a task missing from the snapshot by loading it", async () => {
    // "r" is left out of the company's snapshot (as a task created a moment ago would be); the one-row load answers for it.
    const h = helpers(roles, ["r"]);
    expect(await decideBoard({ actor: board("ann"), action: "issue:read", resource: { issueId: "r" }, companyId: C, helpers: h.helpers })).toBeNull();
    expect(await decideBoard({ actor: board("bob"), action: "issue:read", resource: { issueId: "r" }, companyId: C, helpers: h.helpers })).toMatchObject({ reason: "deny_kyoube_visibility" });
    expect(h.queries.filter((q) => q.byId).length).toBeGreaterThanOrEqual(1);
  });
  /**
   * Bob's decision loads the company at 0 and Ann's her own share at 1 000 (the two loads the code
   * once made, on two clocks); a task appears at 1 500. From then on every 100 ms Ann asks about it
   * and Bob keeps the company's caches turning over, past the point where every cache has expired.
   */
  async function everyInstant(task: Task, expectForAnn: (decision: unknown, now: number) => void): Promise<void> {
    let now = 0;
    _internals.setNow(() => now);
    const tasks = [...TASKS];
    const h = helpers(roles, [], tasks);
    const ask = (userId: string, issueId: string) => decideBoard({ actor: board(userId), action: "issue:read", resource: { issueId }, companyId: C, helpers: h.helpers });
    expect(await ask("bob", "h")).toBeNull();
    now = 1_000;
    expect(await ask("ann", "r")).toBeNull();
    now = 1_500;
    tasks.push(task);
    for (; now <= 5_000; now += 100) {
      expectForAnn(await ask("ann", task.id), now);
      expect(await ask("bob", "h")).toBeNull();
    }
  }
  it("never refuses a person the task they just created, at any instant between the cache loads", async () => {
    // In the hidden project p2, so only being its creator lets Ann see it.
    const own = { id: "n", parentId: null, projectId: "p2", createdByUserId: "ann", assigneeUserId: null, responsibleUserId: null, conversationUserId: null };
    await everyInstant(own, (decision, now) => expect(decision, `at ${now} ms`).toBeNull());
  });
  it("never shows a restricted person a new task they have nothing to do with, at any instant between the cache loads", async () => {
    const other = { id: "m", parentId: null, projectId: "p2", createdByUserId: "bob", assigneeUserId: null, responsibleUserId: null, conversationUserId: null };
    await everyInstant(other, (decision, now) => expect(decision, `at ${now} ms`).toMatchObject({ reason: "deny_kyoube_visibility" }));
  });
  it("reads the company's policy whatever the case of its id, and is closed for an id that is not a UUID", async () => {
    expect(await decideBoard({ actor: board("ann"), action: "issue:read", resource: { issueId: "h" }, companyId: C.toUpperCase(), helpers: helpers(roles).helpers })).toMatchObject({ reason: "deny_kyoube_visibility" });
    expect(await decideBoard({ actor: board("ann"), action: "issue:read", resource: { issueId: "r" }, companyId: C.toUpperCase(), helpers: helpers(roles).helpers })).toBeNull();
    for (const companyId of ["not-a-company", `{${C}}`, C.replaceAll("-", "")]) {
      expect(await decideBoard({ actor: board("ann"), action: "issue:read", resource: { issueId: "r" }, companyId, helpers: helpers(roles).helpers }), companyId).toMatchObject({ reason: "deny_kyoube_visibility_unavailable" });
      expect(await decideBoard({ actor: board("own"), action: "issue:read", resource: { issueId: "r" }, companyId, helpers: helpers(roles).helpers }), companyId).toBeNull();
    }
  });
  it("is closed for operators and open for admins when the company file is gone", async () => {
    await writePolicyFiles({ dir, index: compileIndex([{ companyId: C, mode: "need_to_know" }], "y"), companies: [] });
    const h = helpers({ ann: "operator", adm: "admin" });
    expect(await decideBoard({ actor: board("ann"), action: "issue:read", resource: { issueId: "r" }, companyId: C, helpers: h.helpers })).toMatchObject({ reason: "deny_kyoube_visibility_unavailable" });
    expect(await decideBoard({ actor: board("adm"), action: "issue:read", resource: { issueId: "r" }, companyId: C, helpers: h.helpers })).toBeNull();
  });
  it("re-reads the role after two seconds", async () => {
    let now = 0;
    _internals.setNow(() => now);
    const roles2: Record<string, string | null> = { ann: "admin" };
    const h = helpers(roles2);
    expect(await decideBoard({ actor: board("ann"), action: "company_scope:read", resource: {}, companyId: C, helpers: h.helpers })).toBeNull();
    roles2.ann = "operator";
    expect(await decideBoard({ actor: board("ann"), action: "company_scope:read", resource: {}, companyId: C, helpers: h.helpers })).toBeNull();
    now = 2_001;
    expect(await decideBoard({ actor: board("ann"), action: "company_scope:read", resource: {}, companyId: C, helpers: h.helpers })).toMatchObject({ reason: "deny_kyoube_visibility" });
  });
  it("loads the company's tasks once per two seconds, with the involvement columns, and nothing per person", async () => {
    const h = helpers(roles);
    for (const userId of ["ann", "bob"]) {
      for (const id of ["r", "c", "g", "h", "v"]) await decideBoard({ actor: board(userId), action: "issue:read", resource: { issueId: id }, companyId: C, helpers: h.helpers });
    }
    expect(h.queries).toEqual([{ columns: "assigneeUserId,conversationUserId,createdByUserId,id,parentId,projectId,responsibleUserId", byId: false }]);
  });
  it("never throws: a failing helper is closed for a covered action and no opinion for an uncovered one, logged once a minute", async () => {
    let now = 0;
    _internals.setNow(() => now);
    const h = helpers(roles).helpers;
    const brokenDb = { ...h, db: { select: () => { throw new Error("db down"); } } };
    const brokenMembership = { ...h, getActiveMembership: async () => { throw new Error("db down"); } };
    expect(await decideBoard({ actor: board("ann"), action: "company_scope:read", resource: {}, companyId: C, helpers: brokenMembership })).toEqual({ reason: "deny_kyoube_visibility_unavailable", explanation: expect.any(String) });
    expect(await decideBoard({ actor: board("ann"), action: "agent:read", resource: {}, companyId: C, helpers: brokenMembership })).toBeNull();
    expect(await decideBoard({ actor: board("ann"), action: "issue:read", resource: { issueId: "r" }, companyId: C, helpers: brokenDb })).toMatchObject({ reason: "deny_kyoube_visibility_unavailable" });
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith("[kyoube] visibility check failed", expect.any(Error));
    now = 60_000;
    expect(await decideBoard({ actor: board("ann"), action: "issue:mutate", resource: { issueId: "r" }, companyId: C, helpers: brokenDb })).toMatchObject({ reason: "deny_kyoube_visibility_unavailable" });
    expect(console.error).toHaveBeenCalledTimes(2);
  });
});

describe("liveEventFilter", () => {
  it("passes events through for managers and sees-all people, strips them for restricted people, and strips when the lookup fails", async () => {
    const event = { type: "activity.logged", companyId: C, payload: { entityType: "issue", entityId: "i", details: { title: "secret" } } };
    const pass = liveEventFilter({ companyId: C, userId: "boss", lookupPerson: async () => ({ role: "operator", instanceAdmin: false }) });
    expect(await pass(event)).toBe(event);
    const admin = liveEventFilter({ companyId: C, userId: "x", lookupPerson: async () => ({ role: null, instanceAdmin: true }) });
    expect(await admin(event)).toBe(event);
    const strip = liveEventFilter({ companyId: C, userId: "ann", lookupPerson: async () => ({ role: "operator", instanceAdmin: false }) });
    expect(JSON.stringify(await strip(event))).not.toContain("secret");
    expect((await strip(event))!.payload).toMatchObject({ entityType: "issue", entityId: "i", details: {} });
    const broken = liveEventFilter({ companyId: C, userId: "ann", lookupPerson: async () => { throw new Error("db down"); } });
    expect(JSON.stringify(await broken(event))).not.toContain("secret");
  });
  it("strips a restricted person's events whatever the case of the company id", async () => {
    const event = { type: "activity.logged", companyId: C, payload: { details: { title: "secret" } } };
    for (const companyId of [C.toUpperCase(), "not-a-company"]) {
      const strip = liveEventFilter({ companyId, userId: "ann", lookupPerson: async () => ({ role: "operator", instanceAdmin: false }) });
      expect(JSON.stringify(await strip(event)), companyId).not.toContain("secret");
    }
  });
  it("re-checks the person every thirty seconds", async () => {
    let now = 0;
    _internals.setNow(() => now);
    let role = "admin";
    let lookups = 0;
    const filter = liveEventFilter({ companyId: C, userId: "ann", lookupPerson: async () => { lookups += 1; return { role, instanceAdmin: false }; } });
    const event = { type: "activity.logged", companyId: C, payload: { details: { title: "secret" } } };
    expect(await filter(event)).toBe(event);
    role = "operator";
    expect(await filter(event)).toBe(event);
    expect(lookups).toBe(1);
    now = 30_001;
    expect(JSON.stringify(await filter(event))).not.toContain("secret");
    expect(lookups).toBe(2);
  });
});

describe("filterSearchResults", () => {
  /** For an answer the core says is its last page: the filter must not ask for another. */
  const noFurtherPage = async (): Promise<never> => { throw new Error("no further page expected"); };
  /** `total` matching tasks t0, t1, … as the core pages them, and the offsets the filter asked for. */
  function rawPages(total: number, limit: number) {
    const all = Array.from({ length: total }, (_, i) => ({ id: `t${i}`, type: "issue" }));
    const page = (offset: number) => ({ query: "q", limit, offset, results: all.slice(offset, offset + limit), countsByType: { issue: total }, hasMore: offset + limit < total });
    const fetched: number[] = [];
    return { page, fetched, fetchPage: async (offset: number) => { fetched.push(offset); return page(offset); } };
  }
  const allowing = (ids: string[]) => async (_action: string, resource: Record<string, unknown>) => ({ allowed: ids.includes(String(resource.issueId)) });
  it("finds visible matches beyond the first raw page, reading at most five raw pages, and says there is more when it stopped at that bound", async () => {
    // 200 matches, 20 a page; the 10 the person may see are matches 40-49, on the third raw page.
    const visibleIds = Array.from({ length: 10 }, (_, i) => `t${40 + i}`);
    const { page, fetched, fetchPage } = rawPages(200, 20);
    const answer = await filterSearchResults({ companyId: C, result: page(0), fetchPage, decide: allowing(visibleIds) });
    expect(answer.results.map((r) => r.id)).toEqual(visibleIds);
    expect(answer.countsByType).toMatchObject({ issue: 10 });
    expect(fetched).toEqual([20, 40, 60, 80]); // the first page is the core's own answer
    expect(answer).toMatchObject({ offset: 0, limit: 20, hasMore: true });
  });
  it("stops when the raw matches run out, with no next page", async () => {
    // 200 matches, 50 a page; the 10 visible ones are matches 150-159, on the last raw page.
    const visibleIds = Array.from({ length: 10 }, (_, i) => `t${150 + i}`);
    const { page, fetched, fetchPage } = rawPages(200, 50);
    const answer = await filterSearchResults({ companyId: C, result: page(0), fetchPage, decide: allowing(visibleIds) });
    expect(answer.results.map((r) => r.id)).toEqual(visibleIds);
    expect(fetched).toEqual([50, 100, 150]);
    expect(answer.hasMore).toBe(false);
  });
  it("stops once it has a full page, keeping the page size, and leaves hasMore to the page bound", async () => {
    // 30 visible matches from the first; raw pages of 20: the first raw page fills the answer, the second would overfill it.
    const visibleIds = Array.from({ length: 30 }, (_, i) => `t${i}`);
    const first = rawPages(200, 20);
    const full = await filterSearchResults({ companyId: C, result: first.page(0), fetchPage: first.fetchPage, decide: allowing(visibleIds) });
    expect(full.results.map((r) => r.id)).toEqual(visibleIds.slice(0, 20));
    expect(first.fetched).toEqual([]);
    expect(full.hasMore).toBe(false);
    // 15 visible on the first raw page and 10 on the second: the answer takes the first 5 of those 10.
    const spread = [...Array.from({ length: 15 }, (_, i) => `t${i}`), ...Array.from({ length: 10 }, (_, i) => `t${20 + i}`)];
    const second = rawPages(200, 20);
    const overfull = await filterSearchResults({ companyId: C, result: second.page(0), fetchPage: second.fetchPage, decide: allowing(spread) });
    expect(overfull.results.map((r) => r.id)).toEqual(spread.slice(0, 20));
    expect(second.fetched).toEqual([20]);
    expect(overfull.hasMore).toBe(false);
  });
  it("lists a match only once when it moves between raw pages", async () => {
    const page = (offset: number, ids: string[], hasMore: boolean) => ({ query: "q", limit: 2, offset, results: ids.map((id) => ({ id, type: "issue" })), hasMore });
    const answer = await filterSearchResults({ companyId: C, result: page(0, ["t1", "t2"], true), fetchPage: async (offset) => page(offset, ["t2", "t3"], false), decide: allowing(["t2", "t3"]) });
    expect(answer.results.map((r) => r.id)).toEqual(["t2", "t3"]);
  });
  it("keeps visible tasks and projects, artifacts of visible tasks, every agent, and recounts", async () => {
    const allowed = new Set(["issue:read:r", "project:read:p1"]);
    const calls: string[] = [];
    const decide = async (action: string, resource: Record<string, unknown>) => { const id = String(resource.issueId ?? resource.projectId); calls.push(`${action}:${id}`); return { allowed: allowed.has(`${action}:${id}`) }; };
    const result = { query: "q", results: [
      { id: "r", type: "issue" }, { id: "h", type: "issue" }, { id: "p1", type: "project" }, { id: "p2", type: "project" },
      { id: "art1", type: "artifact", artifact: { issueId: "r" } }, { id: "art2", type: "artifact", artifact: { issueId: "h" } }, { id: "art3", type: "artifact", artifact: null },
      { id: "a1", type: "agent" }, { id: "x", type: "unknown" },
    ], countsByType: { issue: 2, project: 2, artifact: 3, agent: 1 } };
    const filtered = await filterSearchResults({ companyId: C, result, fetchPage: noFurtherPage, decide });
    expect(filtered.results.map((r) => r.id)).toEqual(["r", "p1", "art1", "a1"]);
    expect(filtered.countsByType).toEqual({ issue: 1, comment: 0, document: 0, project: 1, artifact: 1, agent: 1 });
    expect(filtered.query).toBe("q");
    expect(calls.filter((c) => c === "issue:read:r")).toHaveLength(1); // memoised across the task and its artifact
  });
  it("answers from an allow-list: the request fields, and counts, facets and paging from the kept items only", async () => {
    const decide = async (_action: string, resource: Record<string, unknown>) => ({ allowed: resource.issueId === "r" });
    const task = (id: string, issue: Record<string, unknown>) => ({ id, type: "issue", title: id, issue: { id, ...issue } });
    // The core's answer counts every match: here the hidden tasks h and h2 in the hidden project p2.
    const counts = {
      countsByType: { issue: 2, comment: 4, document: 1, artifact: 0, agent: 0, project: 0 },
      filterOptionCounts: { status: { todo: 1, done: 7 }, priority: { high: 1, low: 7 }, assigneeAgentId: { a9: 7 }, assigneeUserId: { ann: 1 }, projectId: { p1: 1, p2: 7 }, labelId: { l1: 7 }, updatedWithin: { "7d": 8 } },
      zeroResults: { unfilteredTotal: 9, loosenSuggestions: [{ filter: "status", values: ["done"], resultCount: 7, additionalCount: 7 }] },
      internal: "never copied",
    };
    const result = {
      query: "secret", normalizedQuery: "secret", scope: "all", sort: "relevance", limit: 20, offset: 0,
      results: [task("r", { status: "todo", priority: "high", assigneeAgentId: null, assigneeUserId: "ann", projectId: "p1" }), task("h", { status: "done", priority: "low", assigneeAgentId: "a9", assigneeUserId: null, projectId: "p2" })],
      ...counts,
      hasMore: true,
    };
    // The core's next page, its last: one more hidden task, and the same figures over every match.
    const fetchPage = async (offset: number) => ({ ...result, offset, results: [task("h2", { status: "done", projectId: "p2" })], ...counts, hasMore: false });
    expect(await filterSearchResults({ companyId: C, result, fetchPage, decide })).toEqual({
      query: "secret", normalizedQuery: "secret", scope: "all", sort: "relevance", limit: 20, offset: 0,
      results: [result.results[0]],
      countsByType: { issue: 1, comment: 0, document: 0, artifact: 0, agent: 0, project: 0 },
      filterOptionCounts: { status: { todo: 1 }, priority: { high: 1 }, assigneeAgentId: {}, assigneeUserId: { ann: 1 }, projectId: { p1: 1 }, labelId: {}, updatedWithin: {} },
      zeroResults: null,
      hasMore: false,
    });
  });
  it("never throws: a failing decision or a failing next page returns no results at all, and no counts", async () => {
    const result = { query: "q", limit: 20, offset: 0, results: [{ id: "a1", type: "agent" }, { id: "r", type: "issue" }], countsByType: { agent: 1, issue: 1 }, filterOptionCounts: { projectId: { p2: 3 } }, hasMore: true };
    const nothing = {
      query: "q", limit: 20, offset: 0, results: [],
      countsByType: { issue: 0, comment: 0, document: 0, artifact: 0, agent: 0, project: 0 },
      filterOptionCounts: { status: {}, priority: {}, assigneeAgentId: {}, assigneeUserId: {}, projectId: {}, labelId: {}, updatedWithin: {} },
      zeroResults: null, hasMore: false,
    };
    const failing = async (): Promise<never> => { throw new Error("db down"); };
    expect(await filterSearchResults({ companyId: C, result, fetchPage: noFurtherPage, decide: failing })).toEqual(nothing);
    expect(await filterSearchResults({ companyId: C, result, fetchPage: failing, decide: async () => ({ allowed: true }) })).toEqual(nothing);
    expect(console.error).toHaveBeenCalledWith("[kyoube] visibility check failed", expect.any(Error));
  });
});
