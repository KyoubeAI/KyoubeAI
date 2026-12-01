import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compileCompanyPolicy, compileIndex, createPolicyReader, writePolicyFiles } from "../src/index.js";
import { coreLookups, decideBoard, filterSearchResults, LITERAL_TASK_SCORE_FLOOR, liveEventFilter, _internals } from "../dist/decide.mjs";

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
 * What makes a fake `db` the core's pooled database handle rather than a transaction, as drizzle-orm
 * 0.45.2 in core 2026.1117.0 shapes them: the database has `$client` (set by `drizzle()`) and a
 * `transaction` method and no `rollback`; a transaction (`PgTransaction`) has `rollback()` and no
 * `$client`. Only a decision on the database starts a read it does not wait for.
 */
const DATABASE = { $client: { end: async () => {} }, transaction: async () => { throw new Error("the decision never opens a transaction"); } };
const TRANSACTION = { transaction: async () => { throw new Error("the decision never opens a savepoint"); }, rollback: () => { throw new Error("the decision never rolls back"); } };
/**
 * The core's helpers over `tasks`, all in company C: each select answers the rows its condition
 * matches, with the columns it asked for. A task in `omitFromMap` is missing from every query that
 * does not ask for it by id, as one created after a company-wide load would be.
 */
function helpers(roles: Record<string, string | null>, omitFromMap: string[] = [], tasks: Task[] = TASKS) {
  const queries: Array<{ columns: string; byId: boolean }> = [];
  const db = { ...DATABASE, select: (cols: Record<string, unknown>) => ({ from: () => ({ where: async (cond: Cond) => {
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
  it("leaves a run's tool decisions to the core for a restricted person, the one connections:audit operation the route gate has already judged by the run's tasks, and refuses every other", async () => {
    // Core 2026.1117.0: routes/tool-access.js:2327 registers managementGuard("connections:audit", "GET /companies/:companyId/tools/runs/:runId/decisions"),
    // and routes/connection-management-authz.js:116 puts that declared operation in the decision's resource.
    const audit = (operation?: unknown) => ({ type: "connection_management", companyId: C, purpose: "tools", operation, readOnly: false });
    expect(await decide("ann", "connections:audit", audit("GET /companies/:companyId/tools/runs/:runId/decisions"))).toBeNull();
    for (const operation of [
      "GET /chat-endpoints/:endpointId/activity",
      "GET /tool-connections/:connectionId/activity",
      "GET /tool-gateway/audit",
      "GET /companies/:companyId/tools/runs/:runId/decisions/",
      "get /companies/:companyId/tools/runs/:runId/decisions",
      " GET /companies/:companyId/tools/runs/:runId/decisions",
      ["GET /companies/:companyId/tools/runs/:runId/decisions"],
      undefined,
    ]) {
      expect(await decide("ann", "connections:audit", audit(operation)), String(operation)).toEqual({ reason: "deny_kyoube_visibility", explanation: expect.any(String) });
    }
    // Only a connection-management resource names an operation the core declared.
    expect(await decide("ann", "connections:audit", { type: "company", companyId: C, operation: "GET /companies/:companyId/tools/runs/:runId/decisions" })).toEqual({ reason: "deny_kyoube_visibility", explanation: expect.any(String) });
    // The run's other audits stay refused; the person's other covered reads are unchanged.
    for (const action of ["tools:view_audit", "audit:view_agent_actions", "commentary:view"]) {
      expect(await decide("ann", action, audit("GET /companies/:companyId/tools/runs/:runId/decisions")), action).toEqual({ reason: "deny_kyoube_visibility", explanation: expect.any(String) });
    }
    expect(await decide("boss", "connections:audit", audit("GET /chat-endpoints/:endpointId/activity"))).toBeNull();
  });
  it("refuses the agent-action audit, the tool audits and agent commentary to a restricted person, as company scope, and leaves everyone else to the core", async () => {
    // Core 2026.1117.0 asks connections:audit with a connection_management resource (routes/connection-management-authz.js), the others with the company.
    const resources: Record<string, Record<string, unknown>> = { "connections:audit": { type: "connection_management", companyId: C, operation: "GET /tool-connections/:connectionId/activity" } };
    for (const action of ["audit:view_agent_actions", "tools:view_audit", "connections:audit", "commentary:view"]) {
      const resource = resources[action] ?? { type: "company", companyId: C };
      expect(await decide("ann", action, resource), action).toEqual({ reason: "deny_kyoube_visibility", explanation: expect.any(String) });
      expect(await decide("ann", action, resource), action).toEqual(await decide("ann", "company_scope:read", { type: "company", companyId: C }));
      expect(await decide("boss", action, resource), action).toBeNull();
      expect(await decide("own", action, resource), action).toBeNull();
    }
    // A company that is open: nothing changes for anyone.
    const D = "2222bbbb-2222-4222-8222-22222222bbbb";
    await writePolicyFiles({ dir, index: compileIndex([{ companyId: C, mode: "need_to_know" }, { companyId: D, mode: "open" }], "y"), companies: [compileCompanyPolicy({ companyId: C, mode: "need_to_know", groups: [{ seesAll: false, members: ["ann"], projects: ["p1"] }], writtenAt: "y" })!] });
    for (const action of ["audit:view_agent_actions", "tools:view_audit", "connections:audit", "commentary:view"]) {
      expect(await decideBoard({ actor: board("ann"), action, resource: { type: "company", companyId: D }, companyId: D, helpers: helpers(roles).helpers }), action).toBeNull();
    }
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
  it("loads the company's tasks once for everyone, with the involvement columns, and nothing per person, and once more from 1.75 s on, while that load still answers", async () => {
    let now = 0;
    _internals.setNow(() => now);
    const h = helpers(roles);
    const load = { columns: "assigneeUserId,conversationUserId,createdByUserId,id,parentId,projectId,responsibleUserId", byId: false };
    const everyone = async () => {
      for (const userId of ["ann", "bob"]) {
        for (const id of ["r", "c", "g", "h", "v"]) await decideBoard({ actor: board(userId), action: "issue:read", resource: { issueId: id }, companyId: C, helpers: h.helpers });
      }
    };
    await everyone();
    now = 1_749;
    await everyone();
    expect(h.queries).toEqual([load]);
    now = 1_750;
    await everyone();
    expect(h.queries).toEqual([load, load]);
    // The load started at 1 750 answers until it is 1.75 s old in turn.
    now = 3_499;
    await everyone();
    expect(h.queries).toEqual([load, load]);
  });

  /**
   * The company's task read in `h`, counted, and made to fail or to wait until released: what a
   * database that is down or stuck does to the read the snapshot needs. A read of one task by id
   * (a task the snapshot does not know) is left alone.
   */
  function troubled(h: ReturnType<typeof helpers>, clock: () => number) {
    const reads: number[] = [];
    const state = { fail: false, hold: false, held: [] as Array<() => void> };
    const db = { ...DATABASE, select: (cols: Record<string, unknown>) => ({ from: () => ({ where: async (cond: Cond) => {
      if (!byId(cond)) {
        reads.push(clock());
        if (state.fail) throw new Error("db down");
        if (state.hold) await new Promise<void>((resolve) => { state.held.push(resolve); });
      }
      return h.helpers.db.select(cols).from().where(cond);
    } }) }) };
    return { reads, state, helpers: { ...h.helpers, db } };
  }
  /** Lets every promise that can settle now settle. */
  const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

  it("sees a change of a person's role, or of the people a task names, within 2 s of it, however busy the company keeps the caches", async () => {
    let now = 0;
    _internals.setNow(() => now);
    const roles2: Record<string, string | null> = { ann: "admin", bob: "operator" };
    const tasks = TASKS.map((task) => ({ ...task }));
    const h = helpers(roles2, [], tasks);
    const ask = (userId: string, action: string, resource: Record<string, unknown>) => decideBoard({ actor: board(userId), action, resource, companyId: C, helpers: h.helpers });
    // Ann is demoted from admin to operator at 3 025 ms; at 7 330 ms she is given "h", in a project
    // she does not see. Both people decide something every 50 ms throughout, so the role and the
    // snapshot are always being reloaded in the background.
    const DEMOTED = 3_025;
    const GIVEN = 7_330;
    for (; now <= 12_000; now += 50) {
      if (now >= DEMOTED) roles2.ann = "operator";
      if (now >= GIVEN) tasks.find((task) => task.id === "h")!.assigneeUserId = "ann";
      const scope = await ask("ann", "company_scope:read", { type: "company", companyId: C });
      if (now < DEMOTED) expect(scope, `at ${now}`).toBeNull();
      if (now >= DEMOTED + 2_000) expect(scope, `at ${now}`).toMatchObject({ reason: "deny_kyoube_visibility" });
      const given = await ask("ann", "issue:read", { issueId: "h" });
      if (now >= DEMOTED + 2_000 && now < GIVEN) expect(given, `at ${now}`).toMatchObject({ reason: "deny_kyoube_visibility" });
      if (now >= GIVEN + 2_000) expect(given, `at ${now}`).toBeNull();
      expect(await ask("bob", "issue:read", { issueId: "h" })).toBeNull();
    }
    // Reloaded every 1.75 to 2 s along the way, never waited for in between.
    expect(h.queries.filter((query) => !query.byId).length).toBeGreaterThanOrEqual(6);
  });

  it("a refresh that fails: the last snapshot answers until it is 2 s old, then a covered action is refused until a read succeeds", async () => {
    let now = 0;
    _internals.setNow(() => now);
    const t = troubled(helpers(roles), () => now);
    const ask = (issueId: string) => decideBoard({ actor: board("ann"), action: "issue:read", resource: { issueId }, companyId: C, helpers: t.helpers });
    expect(await ask("v")).toBeNull();
    expect(await ask("h")).toMatchObject({ reason: "deny_kyoube_visibility" });
    t.state.fail = true;
    // Each decision from 1 750 ms tries one refresh, which fails and is forgotten; the snapshot read at 0 answers.
    for (now = 1_750; now < 2_000; now += 50) {
      expect(await ask("v"), `at ${now}`).toBeNull();
      expect(await ask("h"), `at ${now}`).toMatchObject({ reason: "deny_kyoube_visibility" });
      await settle();
    }
    expect(t.reads[0]).toBe(0);
    expect(t.reads.slice(1).every((at) => at >= 1_750 && at < 2_000)).toBe(true);
    // 2 s after it was read, the snapshot no longer answers: the read the decision waits for fails, and it is refused.
    now = 2_000;
    expect(await ask("v")).toEqual({ reason: "deny_kyoube_visibility_unavailable", explanation: expect.any(String) });
    now = 5_000;
    expect(await ask("v")).toEqual({ reason: "deny_kyoube_visibility_unavailable", explanation: expect.any(String) });
    t.state.fail = false;
    now = 5_050;
    expect(await ask("v")).toBeNull();
  });

  it("a refresh that hangs: the last snapshot answers until it is 2 s old, then decisions wait for that read, which the next decision gives up for a new one once it is 2 s old itself", async () => {
    let now = 0;
    _internals.setNow(() => now);
    const t = troubled(helpers(roles), () => now);
    const ask = (issueId: string) => decideBoard({ actor: board("ann"), action: "issue:read", resource: { issueId }, companyId: C, helpers: t.helpers });
    expect(await ask("v")).toBeNull();
    t.state.hold = true;
    now = 1_800;
    expect(await ask("v")).toBeNull(); // starts the refresh, which hangs; the snapshot read at 0 answers
    now = 1_999;
    expect(await ask("v")).toBeNull();
    expect(t.reads).toEqual([0, 1_800]);
    now = 2_000;
    let answered = false;
    const waiting = ask("v").then((decision) => { answered = true; return decision; });
    await settle();
    expect(answered).toBe(false); // waits for the refresh that started at 1 800, as for any read under 2 s old
    now = 3_799;
    const alsoWaiting = ask("h");
    await settle();
    expect(t.reads).toEqual([0, 1_800]);
    // At 3 800 that read is 2 s old: the next decision starts a new one, and is answered by it.
    now = 3_800;
    t.state.hold = false;
    expect(await ask("v")).toBeNull();
    expect(t.reads).toEqual([0, 1_800, 3_800]);
    // The decisions that waited on the stuck read are answered when it is.
    for (const release of t.state.held) release();
    expect(await waiting).toBeNull();
    expect(await alsoWaiting).toMatchObject({ reason: "deny_kyoube_visibility" });
  });

  it("answers concurrent decisions during one refresh from one read, and as they were answered before it", async () => {
    let now = 0;
    _internals.setNow(() => now);
    const h = helpers(roles);
    const everything = () => Promise.all(["ann", "bob"].flatMap((userId) => ["r", "c", "g", "h", "v", "a"].map((issueId) => decideBoard({ actor: board(userId), action: "issue:read", resource: { issueId }, companyId: C, helpers: h.helpers }))));
    const first = await everything(); // twelve at once, before anything is loaded: one load
    expect(h.queries.filter((query) => !query.byId)).toHaveLength(1);
    now = 1_800;
    const during = await everything(); // twelve at once, as the snapshot turns 1.75 s old: one refresh
    expect(h.queries.filter((query) => !query.byId)).toHaveLength(2);
    now = 2_100;
    const after = await everything(); // the refreshed snapshot answers: no further load
    expect(h.queries.filter((query) => !query.byId)).toHaveLength(2);
    expect(during).toEqual(first);
    expect(after).toEqual(first);
    expect(first.filter((decision) => decision === null)).toHaveLength(9); // Ann: r, c, g, v, a; Bob: g, h, v, a
  });

  it("drops roles and snapshots a minute after they were read, looking at most once a minute", async () => {
    let now = 0;
    _internals.setNow(() => now);
    const people = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`person-${index}`, "operator"]));
    const h = helpers({ ...roles, ...people });
    const ask = (userId: string) => decideBoard({ actor: board(userId), action: "issue:read", resource: { issueId: "v" }, companyId: C, helpers: h.helpers });
    for (const userId of Object.keys(people)) await ask(userId);
    expect(_internals.cacheSizes()).toEqual({ memberships: 50, snapshots: 1 });
    now = 59_999;
    await ask("ann");
    expect(_internals.cacheSizes()).toEqual({ memberships: 51, snapshots: 1 });
    now = 60_000;
    await ask("bob");
    // The fifty read at 0 are gone; Ann's role and the snapshot, read at 59 999, and Bob's are kept.
    expect(_internals.cacheSizes()).toEqual({ memberships: 2, snapshots: 1 });
  });

  /**
   * `h`'s rows through a handle of the given shape, as the core hands the decision either its
   * database (`authorizationService(db)`) or a transaction (`authorizationService(tx)`, which the
   * core does inside transactions in some 29 places), with `getActiveMembership` closing over the
   * same handle as the core's does. Every read through it is counted; `hold` makes its company read
   * wait until released.
   */
  function through(h: ReturnType<typeof helpers>, shape: Record<string, unknown>) {
    const selects: string[] = [];
    const memberships: string[] = [];
    const state = { hold: false, held: [] as Array<() => void> };
    const db = { ...shape, select: (cols: Record<string, unknown>) => ({ from: () => ({ where: async (cond: Cond) => {
      selects.push(byId(cond) ? "task" : "company");
      if (!byId(cond) && state.hold) await new Promise<void>((resolve) => { state.held.push(resolve); });
      return h.helpers.db.select(cols).from().where(cond);
    } }) }) };
    const getActiveMembership = async (companyId: string, type: "user", userId: string) => {
      memberships.push(userId);
      return h.helpers.getActiveMembership(companyId, type, userId);
    };
    return { selects, memberships, state, helpers: { ...h.helpers, db, getActiveMembership } };
  }

  /**
   * Ann's role and the company's tasks read at 0 through the database; then the clock is at 1 750.
   * The policy files are read once (they do not change here), so a decision runs on promises alone
   * and `settle` lets every decision that can go on go on.
   */
  async function readAtZeroThenAt1750() {
    let now = 0;
    _internals.setNow(() => now);
    _internals.setReader(createPolicyReader({ dir, checkMs: 3_600_000 }));
    const h = helpers(roles);
    const database = through(h, DATABASE);
    const transaction = through(h, TRANSACTION);
    const ask = (via: { helpers: unknown }, issueId: string) => decideBoard({ actor: board("ann"), action: "issue:read", resource: { issueId }, companyId: C, helpers: via.helpers as never });
    expect(await ask(database, "v")).toBeNull();
    expect(await ask(database, "h")).toMatchObject({ reason: "deny_kyoube_visibility" });
    expect([database.selects, database.memberships]).toEqual([["company"], ["ann"]]);
    now = 1_750;
    return { h, database, transaction, ask, setNow: (at: number) => { now = at; } };
  }

  it("a decision inside a transaction that finds the role and tasks 1.75 s old or more, but under 2 s, is answered with them and reads nothing", async () => {
    const { database, transaction, ask, setNow } = await readAtZeroThenAt1750();
    for (let at = 1_750; at < 2_000; at += 50) {
      setNow(at);
      expect(await ask(transaction, "v"), `at ${at}`).toBeNull();
      expect(await ask(transaction, "h"), `at ${at}`).toMatchObject({ reason: "deny_kyoube_visibility" });
      await settle();
    }
    // Nothing went through the transaction, and nothing else was read: no read outlived its decision.
    expect([transaction.selects, transaction.memberships]).toEqual([[], []]);
    expect([database.selects, database.memberships]).toEqual([["company"], ["ann"]]);
  });

  it("the next decision outside a transaction starts the reload, once, and a decision inside one is answered by it", async () => {
    const { database, transaction, ask, setNow } = await readAtZeroThenAt1750();
    expect(await ask(transaction, "v")).toBeNull();
    setNow(1_900);
    const answers = await Promise.all([ask(database, "v"), ask(database, "h"), ask(transaction, "v"), ask(database, "v")]);
    expect(answers.map((decision) => decision?.reason ?? null)).toEqual([null, "deny_kyoube_visibility", null, null]);
    await settle();
    expect([database.selects, database.memberships]).toEqual([["company", "company"], ["ann", "ann"]]);
    // From 2 s the reload from 1 900 answers, inside a transaction too, until it is 1.75 s old.
    setNow(2_100);
    expect(await ask(transaction, "v")).toBeNull();
    setNow(3_649);
    expect(await ask(transaction, "h")).toMatchObject({ reason: "deny_kyoube_visibility" });
    await settle();
    expect([transaction.selects, transaction.memberships]).toEqual([[], []]);
    expect([database.selects, database.memberships]).toEqual([["company", "company"], ["ann", "ann"]]);
  });

  it("a decision inside a transaction that finds nothing under 2 s old waits for its own read, as before, and concurrent decisions share it", async () => {
    const { database, transaction, ask, setNow } = await readAtZeroThenAt1750();
    setNow(2_000);
    transaction.state.hold = true;
    let answered = 0;
    const counted = (decision: Promise<unknown>) => decision.then((value) => { answered += 1; return value as { reason: string } | null; });
    const waiting = [counted(ask(transaction, "v")), counted(ask(transaction, "h"))];
    await settle();
    waiting.push(counted(ask(database, "v")));
    await settle();
    expect(answered).toBe(0); // all three wait for the one read the first started, on its transaction
    expect([transaction.selects, transaction.memberships]).toEqual([["company"], ["ann"]]);
    for (const release of transaction.state.held) release();
    const answers = await Promise.all(waiting);
    expect(answers.map((decision) => decision?.reason ?? null)).toEqual([null, "deny_kyoube_visibility", null]);
    expect([transaction.selects, transaction.memberships]).toEqual([["company"], ["ann"]]);
    expect([database.selects, database.memberships]).toEqual([["company"], ["ann"]]);
  });

  it("treats a handle that is neither plainly the database nor a transaction as a transaction", async () => {
    // A select alone; a select and transaction() with no $client; a database with rollback() too; a $client that is null.
    const shapes: Array<Record<string, unknown>> = [{}, { transaction: DATABASE.transaction }, { ...DATABASE, rollback: TRANSACTION.rollback }, { ...DATABASE, $client: null }];
    for (const shape of shapes) {
      _internals.reset();
      const { h, ask, setNow } = await readAtZeroThenAt1750();
      const odd = through(h, shape);
      for (let at = 1_750; at < 2_000; at += 50) {
        setNow(at);
        expect(await ask(odd, "v"), `${Object.keys(shape)} at ${at}`).toBeNull();
        await settle();
      }
      expect([odd.selects, odd.memberships], Object.keys(shape).join(",")).toEqual([[], []]);
      // At 2 s it reads for itself and waits, as a transaction does.
      setNow(2_000);
      expect(await ask(odd, "v")).toBeNull();
      expect([odd.selects, odd.memberships], Object.keys(shape).join(",")).toEqual([["company"], ["ann"]]);
    }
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

describe("coreLookups for the company-wide reads", () => {
  const D = "2222bbbb-2222-4222-8222-22222222bbbb";
  const ROW = "7777aaaa-7777-4777-8777-77777777aaaa"; // hex letters, so its upper case differs
  const UID = "github/main-7777aaaa";
  const respell = (uuid: string) => [uuid.toUpperCase(), `{${uuid}}`, uuid.replaceAll("-", "")];
  const tables = {
    issues: { id: "issues.id" },
    projects: { id: "projects.id" },
    toolConnections: { id: "tool_connections.id", uid: "tool_connections.uid", companyId: "tool_connections.company_id" },
    cases: { id: "cases.id", identifier: "cases.identifier", companyId: "cases.company_id" },
    heartbeatRuns: { id: "heartbeat_runs.id", companyId: "heartbeat_runs.company_id", issueId: "heartbeat_runs.issue_id" },
    toolInvocations: { companyId: "tool_invocations.company_id", runId: "tool_invocations.run_id", issueId: "tool_invocations.issue_id" },
  };
  type Where = { eq: readonly [string, unknown] } | { and: Where[] };
  const ops = { eq: (column: string, value: unknown) => ({ eq: [column, value] as const }), and: (...conditions: Where[]) => ({ and: conditions }) };
  /** Every column a condition compares, with its value, in order. */
  const terms = (where: Where): Array<readonly [string, unknown]> => ("and" in where ? where.and.flatMap(terms) : [where.eq]);
  /**
   * A drizzle stand-in over rows keyed by column name: a select answers the rows whose columns equal
   * the values exactly (Postgres compares the canonical UUID), with the columns asked for, once each
   * for selectDistinct. Records each query, its table and whether it was distinct.
   */
  function fakeDb(rows: Array<Record<string, string | null>>) {
    const queries: Array<{ columns: string[]; where: readonly [string, unknown]; terms: Array<readonly [string, unknown]>; distinct: boolean }> = [];
    const select = (distinct: boolean) => (columns: Record<string, string>) => ({
      from: () => ({
        where: async (where: Where) => {
          const all = terms(where);
          queries.push({ columns: Object.keys(columns), where: all[0]!, terms: all, distinct });
          const found = rows
            .filter((row) => all.every(([column, value]) => row[column] === value))
            .map((row) => Object.fromEntries(Object.entries(columns).map(([key, name]) => [key, row[name]])));
          return distinct ? [...new Map(found.map((row) => [JSON.stringify(row), row])).values()] : found;
        },
      }),
    });
    return { db: { select: select(false), selectDistinct: select(true) }, queries };
  }

  it("reads a tool connection ref as the core does, by id when it passes the core's UUID test and by uid otherwise, finding a uid in every company", async () => {
    // services/tool-access.js getConnectionRow: by id when the ref matches its v1-5 UUID test (either
    // case), as the uid otherwise; a uid is unique within a company only.
    const { db, queries } = fakeDb([
      { "tool_connections.id": ROW, "tool_connections.uid": UID, "tool_connections.company_id": C },
      { "tool_connections.id": "8888bbbb-8888-4888-8888-88888888bbbb", "tool_connections.uid": UID, "tool_connections.company_id": D },
    ]);
    const { toolConnectionCompanies } = coreLookups({ db, tables, ops });
    // The spellings the core reads by id find the row, with one query on the id alone.
    for (const spelling of [ROW, ROW.toUpperCase()]) {
      const before = queries.length;
      expect(await toolConnectionCompanies(spelling), spelling).toEqual([C]);
      expect(queries.slice(before).map(({ terms: compared }) => compared)).toEqual([[["tool_connections.id", ROW]]]);
    }
    // The spellings it reads as a uid are looked for as a uid, as the core does, and find nothing.
    for (const spelling of [`{${ROW}}`, ROW.replaceAll("-", "")]) {
      const before = queries.length;
      expect(await toolConnectionCompanies(spelling), spelling).toEqual([]);
      expect(queries.slice(before).map(({ terms: compared }) => compared)).toEqual([[["tool_connections.uid", spelling]]]);
    }
    const before = queries.length;
    expect((await toolConnectionCompanies(UID)).sort()).toEqual([C, D].sort());
    expect(queries.slice(before).map(({ terms: compared }) => compared)).toEqual([[["tool_connections.uid", UID]]]);
    expect(await toolConnectionCompanies("8888aaaa-8888-4888-8888-88888888aaaa")).toEqual([]);
    expect(await toolConnectionCompanies("github/other-00000000")).toEqual([]);
    // Only the company is read, and a ref that is no UUID is never compared with the uuid column.
    expect(new Set(queries.flatMap(({ columns }) => columns))).toEqual(new Set(["companyId"]));
    expect(queries.filter(({ where }) => where[0] === "tool_connections.id" && typeof where[1] === "string" && !/^[0-9a-f-]{36}$/.test(where[1]))).toEqual([]);
  });

  it("finds a case's company by its id in any spelling or by its identifier upper-cased, as the core's case routes read a ref, in every company", async () => {
    // routes/cases.js loadCaseByIdOrIdentifier: by id or identifier when the ref is a UUID, by identifier otherwise, trimmed and upper-cased.
    const { db, queries } = fakeDb([
      { "cases.id": ROW, "cases.identifier": "CASE-12", "cases.company_id": C },
      { "cases.id": "8888bbbb-8888-4888-8888-88888888bbbb", "cases.identifier": "OPS-3", "cases.company_id": D },
    ]);
    const { caseCompanies } = coreLookups({ db, tables, ops });
    for (const spelling of [ROW, ...respell(ROW)]) expect(await caseCompanies(spelling), spelling).toEqual([C]);
    expect(await caseCompanies("case-12")).toEqual([C]);
    expect(await caseCompanies("OPS-3")).toEqual([D]);
    expect(await caseCompanies("8888aaaa-8888-4888-8888-88888888aaaa")).toEqual([]);
    expect(await caseCompanies("not-a-case")).toEqual([]);
    expect(new Set(queries.flatMap(({ columns }) => columns))).toEqual(new Set(["companyId"]));
    // Only canonical UUIDs reach the uuid column; the identifier is always looked for upper-cased.
    expect(queries.filter(({ where }) => where[0] === "cases.id").map(({ where }) => where[1])).toEqual([ROW, ROW, ROW, ROW, "8888aaaa-8888-4888-8888-88888888aaaa"]);
    expect(queries.filter(({ where }) => where[0] === "cases.identifier").map(({ where }) => where[1])).toContain("CASE-12");
  });

  it("finds a run's tasks in the company the path names: the task it is bound to and every task its tool calls were made for, once each", async () => {
    const RUN = "9999cccc-9999-4999-8999-99999999cccc";
    const OTHER = "9999dddd-9999-4999-8999-99999999dddd";
    const [T1, T2, T3] = ["aaaa1111-aaaa-4aaa-8aaa-aaaaaaaa1111", "aaaa2222-aaaa-4aaa-8aaa-aaaaaaaa2222", "aaaa3333-aaaa-4aaa-8aaa-aaaaaaaa3333"];
    const { db, queries } = fakeDb([
      { "heartbeat_runs.id": RUN, "heartbeat_runs.company_id": C, "heartbeat_runs.issue_id": T1 },
      { "heartbeat_runs.id": OTHER, "heartbeat_runs.company_id": D, "heartbeat_runs.issue_id": null },
      // A tool session takes its task from the run's context, or from the caller when the context has none (services/tool-gateway.js resolveRunContext).
      { "tool_invocations.company_id": C, "tool_invocations.run_id": RUN, "tool_invocations.issue_id": T1 },
      { "tool_invocations.company_id": C, "tool_invocations.run_id": RUN, "tool_invocations.issue_id": T2 },
      { "tool_invocations.company_id": C, "tool_invocations.run_id": RUN, "tool_invocations.issue_id": T2 },
      { "tool_invocations.company_id": C, "tool_invocations.run_id": RUN, "tool_invocations.issue_id": null },
      { "tool_invocations.company_id": D, "tool_invocations.run_id": RUN, "tool_invocations.issue_id": T3 },
    ]);
    const { runTasks } = coreLookups({ db, tables, ops });
    expect((await runTasks(RUN, C)).sort()).toEqual([T1, T2].sort());
    // The run is read by its id; its tool calls through the (company, run) index, distinct tasks only.
    expect(queries.map(({ columns, terms: compared, distinct }) => [columns, compared, distinct])).toEqual([
      [["companyId", "issueId"], [["heartbeat_runs.id", RUN]], false],
      [["issueId"], [["tool_invocations.company_id", C], ["tool_invocations.run_id", RUN]], true],
    ]);
    // A run of another company than the path's, or no run, has no tasks here, and its tool calls are not read.
    queries.length = 0;
    expect(await runTasks(RUN, D)).toEqual([]);
    expect(await runTasks(OTHER, C)).toEqual([]);
    expect(await runTasks("8888aaaa-8888-4888-8888-88888888aaaa", C)).toEqual([]);
    expect(queries.map(({ where }) => where[0])).toEqual(["heartbeat_runs.id", "heartbeat_runs.id", "heartbeat_runs.id"]);
    // A run with no task and no tool calls for one.
    const taskless = fakeDb([{ "heartbeat_runs.id": OTHER, "heartbeat_runs.company_id": D, "heartbeat_runs.issue_id": null }]);
    expect(await coreLookups({ db: taskless.db, tables, ops }).runTasks(OTHER, D)).toEqual([]);
    // Without a company (a path that names none), the run's own company is used for its tool calls,
    // through the same index.
    queries.length = 0;
    expect((await runTasks(RUN, null)).sort()).toEqual([T1, T2].sort());
    expect(queries.map(({ columns, terms: compared, distinct }) => [columns, compared, distinct])).toEqual([
      [["companyId", "issueId"], [["heartbeat_runs.id", RUN]], false],
      [["issueId"], [["tool_invocations.company_id", C], ["tool_invocations.run_id", RUN]], true],
    ]);
    expect(await runTasks("8888aaaa-8888-4888-8888-88888888aaaa", null)).toEqual([]);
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
  /** The limit the patch reads the candidates with (VISIBILITY_SEARCH_CANDIDATES in docker/core-patches/patches.mjs). */
  let CANDIDATES = 0;
  beforeAll(async () => {
    const patches = await readFile(new URL("../../../docker/core-patches/patches.mjs", import.meta.url), "utf8");
    CANDIDATES = Number(/^export const VISIBILITY_SEARCH_CANDIDATES = (\d+);$/m.exec(patches)?.[1]);
    if (!(CANDIDATES > 0)) throw new Error("no VISIBILITY_SEARCH_CANDIDATES in docker/core-patches/patches.mjs");
  });
  /** The pinned core's per-kind caps: COMPANY_SEARCH_BRANCH_FETCH_LIMIT, and COMPANY_ARTIFACTS_MAX_LIMIT for artifacts. */
  const BRANCH_CAP = 251;
  const ARTIFACT_CAP = 100;
  type Kind = "issue" | "artifact" | "agent" | "project";
  type Match = { id: string; type: Kind; score: number; updatedAt: string; title?: string; issue?: Record<string, unknown>; artifact?: { issueId?: string | null } | null };
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();
  /** The lowest score band of a task the core found as typed (services/task-search.js:66 in 2026.1023.0). */
  const LITERAL = 2000;
  const taskScored = (id: string, score: number, minute: number, issue: Record<string, unknown> = {}): Match => ({ id, type: "issue", score, updatedAt: at(minute), title: id, issue: { id, status: "todo", priority: "medium", assigneeAgentId: null, assigneeUserId: null, projectId: null, ...issue } });
  /** A task the core found as typed: `score` above the lowest literal band. */
  const task = (id: string, score: number, minute: number, issue: Record<string, unknown> = {}): Match => taskScored(id, LITERAL + score, minute, issue);
  const artifact = (id: string, issueId: string, score: number, minute: number): Match => ({ id, type: "artifact", score, updatedAt: at(minute), artifact: { issueId } });
  const project = (id: string, score: number, minute: number): Match => ({ id, type: "project", score, updatedAt: at(minute) });
  const agent = (id: string, score: number, minute: number): Match => ({ id, type: "agent", score, updatedAt: at(minute) });
  const many = (prefix: string, count: number, make: (id: string, i: number) => Match): Match[] => Array.from({ length: count }, (_, i) => make(`${prefix}${String(i).padStart(3, "0")}`, i));
  /** The core's merged order for the default sort (compareSearchResults "relevance"), and the newest-first order of artifacts, agents and projects. */
  const byRank = (l: Match, r: Match) => r.score - l.score || r.updatedAt.localeCompare(l.updatedAt) || r.id.localeCompare(l.id);
  const byDate = (l: Match, r: Match) => r.updatedAt.localeCompare(l.updatedAt) || r.id.localeCompare(l.id);
  /**
   * The core's company search over `world`, as 2026.1023.0 runs it (services/company-search.js): each
   * kind is cut to min(251, offset + limit + 1) in its own order (tasks by rank, the others newest
   * first, artifacts to 100 at most), the kinds are merged by rank, and [offset, offset + limit) of
   * the merged list is answered. Its counts, facets and hint cover every match, hidden ones included.
   * `fetchCandidates` is the read the patch hands the filter, recorded.
   */
  function coreSearch(world: Match[]) {
    const reads: Array<{ offset: number; limit: number }> = [];
    const search = ({ offset, limit }: { offset: number; limit: number }) => {
      const fetchLimit = Math.min(BRANCH_CAP, offset + limit + 1);
      const kind = (type: Kind, order: (l: Match, r: Match) => number, cap: number) => world.filter((m) => m.type === type).sort(order).slice(0, cap);
      const merged = [...kind("issue", byRank, fetchLimit), ...kind("artifact", byDate, Math.min(fetchLimit, ARTIFACT_CAP)), ...kind("agent", byDate, fetchLimit), ...kind("project", byDate, fetchLimit)].sort(byRank);
      return {
        query: "Q  x", normalizedQuery: "q x", scope: "all", sort: "relevance", limit, offset,
        results: merged.slice(offset, offset + limit),
        countsByType: { issue: world.filter((m) => m.type === "issue").length, comment: 3, document: 1, artifact: world.filter((m) => m.type === "artifact").length, agent: 0, project: 0 },
        filterOptionCounts: { status: { done: world.length }, priority: {}, assigneeAgentId: {}, assigneeUserId: { bob: world.length }, projectId: { "p-hidden": world.length }, labelId: { l1: 2 }, updatedWithin: { "7d": world.length } },
        zeroResults: { unfilteredTotal: world.length, loosenSuggestions: [] },
        hasMore: merged.length > offset + limit,
      };
    };
    const fetchCandidates = async () => {
      reads.push({ offset: 0, limit: CANDIDATES });
      return search({ offset: 0, limit: CANDIDATES });
    };
    return { reads, search, fetchCandidates };
  }
  /** The person's validated request, as the core's route hands it on. */
  const request = (offset: unknown = 0, limit: unknown = 20): Record<string, unknown> => ({ q: "Q  x", scope: "all", sort: "relevance", limit, offset });
  /** Tasks and projects by id; an artifact follows its task, and every agent is visible. */
  const allowing = (ids: string[]) => async (_action: string, resource: Record<string, unknown>) => ({ allowed: ids.includes(String(resource.issueId ?? resource.projectId)) });
  const run = async (world: Match[], visibleIds: string[], req: Record<string, unknown> = request()) => {
    const core = coreSearch(world);
    const answer = await filterSearchResults({ companyId: C, request: req, fetchCandidates: core.fetchCandidates, decide: allowing(visibleIds) });
    return { answer, reads: core.reads };
  };
  const ids = (answer: { results: Array<{ id: string }> }) => answer.results.map((r) => r.id);
  /** A task as the core's text search sees it: its title and the text of its comments (hidden or not). */
  type TextTask = { id: string; title: string; comments?: string[] };
  const editDistance = (a: string, b: string): number => {
    let row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i += 1) {
      const next = [i];
      for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      row = next;
    }
    return row[b.length]!;
  };
  /**
   * The task rows of the core's search for `q` over every task that passes the core's own read
   * condition, hidden ones included (services/task-search.js:155-190 in 2026.1023.0): a literal match
   * has every word of the query in its title or comments (band 2000, 4000 when all are in the title);
   * only when there is no literal match at all does the core look for fuzzy ones, tasks whose title has
   * a word of four letters or more within one edit (five letters) or two (six or more) of every query
   * word (band 1000). Each row scores 10 more for an open task.
   */
  function taskRows(tasks: TextTask[], q: string): Match[] {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const literal = tasks.filter((t) => words.every((w) => [t.title, ...(t.comments ?? [])].join(" ").toLowerCase().includes(w)));
    if (literal.length > 0) return literal.map((t) => taskScored(t.id, (words.every((w) => t.title.toLowerCase().includes(w)) ? 4000 : 2000) + 10, 0));
    const near = (word: string, titleWord: string) => {
      const shorter = Math.min(word.length, titleWord.length);
      const edits = shorter >= 6 ? 2 : shorter >= 5 ? 1 : 0;
      return titleWord.length >= 4 && Math.abs(word.length - titleWord.length) <= edits && editDistance(word, titleWord) <= edits;
    };
    return tasks
      .filter((t) => words.every((w) => t.title.toLowerCase().split(/[^a-z0-9]+/).some((titleWord) => near(w, titleWord))))
      .map((t) => taskScored(t.id, 1000 + 10, 0));
  }
  /** The score bands recorded for the pinned core (tests/fixtures/core-search-scores-<CORE_VERSION>.json). */
  async function pinnedScoreBands(): Promise<{ literalFloor: number; fuzzyBase: number; maxTokens: number; fuzzyCeiling: number }> {
    const patches = await readFile(new URL("../../../docker/core-patches/patches.mjs", import.meta.url), "utf8");
    const version = /^export const CORE_VERSION = "([^"]+)";$/m.exec(patches)?.[1];
    if (version === undefined) throw new Error("no CORE_VERSION in docker/core-patches/patches.mjs");
    return JSON.parse(await readFile(new URL(`./fixtures/core-search-scores-${version}.json`, import.meta.url), "utf8"));
  }
  const NO_COUNTS = { issue: 0, comment: 0, document: 0, artifact: 0, agent: 0, project: 0 };
  // Core 2026.1117.0's empty facets (services/company-search.js emptyFilterOptionCounts), displayStatus new among them.
  const NO_FACETS = { status: {}, displayStatus: {}, priority: {}, assigneeAgentId: {}, assigneeUserId: {}, projectId: {}, labelId: {}, updatedWithin: {} };

  it("answers alike when only hidden matches differ, though each kind is cut to its own cap in its own order", async () => {
    // The visible task vt and its artifact vx, the best match but the oldest artifact, behind 10 or
    // 60 newer hidden artifacts: both within the artifact cap of 100.
    const world = (hiddenArtifacts: number) => [task("vt", 500, 0), artifact("vx", "vt", 3000, 1), ...many("hx", hiddenArtifacts, (id, i) => artifact(id, "ht", 100, 1000 + i))];
    const [ten, sixty] = await Promise.all([run(world(10), ["vt"]), run(world(60), ["vt"])]);
    expect(ids(ten.answer)).toEqual(["vx", "vt"]);
    expect(sixty.answer).toEqual(ten.answer);
  });
  it("answers alike for any page when only hidden matches of any kind differ, within each kind's cap", async () => {
    // 15 visible tasks, two artifacts of visible tasks, a visible project and an agent, all scores
    // distinct. Against a few hidden matches of each kind, or many: 100 hidden tasks ranked above
    // every visible one and gaps of 0 to 9 between them, 90 newer hidden artifacts and 200 newer hidden
    // projects ranked above, each kind still within its cap.
    const visibleTasks = Array.from({ length: 15 }, (_, i) => task(`v${String(i).padStart(2, "0")}`, 1000 - i * 10, i, { projectId: "p1", assigneeUserId: i % 2 === 0 ? "ann" : null }));
    const visible = [...visibleTasks, artifact("va", "v03", 975, 2), artifact("vb", "v11", 905, 3), project("p1", 935, 4), agent("ag", 945, 5)];
    const visibleIds = [...visibleTasks.map((m) => m.id), "p1"];
    const expected = [...visible].sort(byRank).map((m) => m.id);
    const fewHidden = [
      ...visible,
      ...visibleTasks.map((m, i) => task(`h-a${i}`, m.score - 5, 100 + i, { status: "done", projectId: "p-hidden" })),
      ...many("hxa", 5, (id, i) => artifact(id, "ht", 100, 500 + i)),
      ...many("hpa", 2, (id, i) => project(id, 50, 500 + i)),
    ];
    const manyHidden = [
      ...visible,
      ...many("htop", 100, (id, i) => task(id, 2000 + i, 200 + i, { status: "done", projectId: "p-hidden" })),
      ...visibleTasks.flatMap((m, i) => many(`hgap${i}-`, (i % 4) * 3, (id, n) => task(id, m.score - 1 - n * 0.1, 300 + n))),
      ...many("hxb", 90, (id, i) => artifact(id, "ht", 3000 + i, 1000 + i)),
      ...many("hpb", 200, (id, i) => project(id, 1500 + i, 1000 + i)),
    ];
    expect(manyHidden.filter((m) => m.type === "issue").length).toBeLessThanOrEqual(BRANCH_CAP);
    expect(manyHidden.filter((m) => m.type === "artifact").length).toBeLessThanOrEqual(ARTIFACT_CAP);
    expect(manyHidden.filter((m) => m.type === "project").length).toBeLessThanOrEqual(BRANCH_CAP);
    for (const limit of [1, 2, 20]) {
      for (let offset = 0; offset <= 12; offset += 1) {
        const [few, lots] = await Promise.all([run(fewHidden, visibleIds, request(offset, limit)), run(manyHidden, visibleIds, request(offset, limit))]);
        expect(lots.answer, `limit ${limit}, offset ${offset}`).toEqual(few.answer);
        expect(ids(few.answer), `limit ${limit}, offset ${offset}`).toEqual(expected.slice(offset, offset + limit));
        expect(few.answer.hasMore, `limit ${limit}, offset ${offset}`).toBe(offset + limit < expected.length);
      }
    }
  });
  it("reads the candidates once per search, from the first match, whatever page is asked for", async () => {
    const world = [task("vt", 10, 0), ...many("ht", 300, (id, i) => task(id, 20, i + 1))];
    for (const [offset, limit] of [[0, 1], [0, 50], [200, 50], [3, 20]] as const) {
      const { reads } = await run(world, ["vt"], request(offset, limit));
      expect(reads, `offset ${offset}, limit ${limit}`).toEqual([{ offset: 0, limit: CANDIDATES }]);
    }
    const failing = coreSearch(world);
    await filterSearchResults({ companyId: C, request: request(), fetchCandidates: failing.fetchCandidates, decide: async () => { throw new Error("db down"); } });
    expect(failing.reads).toHaveLength(1);
  });
  it("does not find a visible match beyond its kind's cap in the core's order for that kind (the documented residual)", async () => {
    // The visible task's artifact is the best match but the oldest: with 99 newer hidden artifacts it
    // is the 100th artifact and is found; 100 push it past the artifact cap and it is not.
    const artifacts = (hiddenArtifacts: number) => [task("vt", 500, 0), artifact("vx", "vt", 3000, 1), ...many("hx", hiddenArtifacts, (id, i) => artifact(id, "ht", 100, 1000 + i))];
    expect(ids((await run(artifacts(99), ["vt"])).answer)).toEqual(["vx", "vt"]);
    expect(ids((await run(artifacts(100), ["vt"])).answer)).toEqual(["vt"]);
    // Tasks: 250 hidden tasks ranked above leave the visible one the 251st and it is found; 251 push it out.
    const tasks = (hiddenTasks: number) => [task("vt", 1, 0), ...many("ht", hiddenTasks, (id, i) => task(id, 10, i + 1))];
    expect(ids((await run(tasks(250), ["vt"])).answer)).toEqual(["vt"]);
    expect((await run(tasks(251), ["vt"])).answer).toMatchObject({ results: [], hasMore: false });
  });
  it("leaves out tasks the core found only through its typo-tolerant fallback, which it tries only when no task at all matches as typed", async () => {
    // The person's own task "Zephyx review" and a search for "zephyr": with no literal match anywhere
    // the core answers it as a fuzzy match; with one in a comment on a hidden task it answers only that.
    const own = { id: "vt", title: "Zephyx review" };
    const worldA = taskRows([own, { id: "ht", title: "Quarterly plan" }], "zephyr");
    const worldB = taskRows([own, { id: "ht", title: "Quarterly plan", comments: ["the zephyr numbers are in"] }], "zephyr");
    expect(worldA.map((m) => [m.id, m.score])).toEqual([["vt", 1010]]);
    expect(worldB.map((m) => [m.id, m.score])).toEqual([["ht", 2010]]);
    const req = { ...request(), q: "zephyr" };
    const [a, b] = await Promise.all([run(worldA, ["vt"], req), run(worldB, ["vt"], req)]);
    expect(b.answer).toEqual(a.answer);
    expect(a.answer).toMatchObject({ results: [], hasMore: false });
  });
  it("returns a visible task found as typed whether or not hidden content matches, since the core then has no fuzzy matches", async () => {
    const tasks = (hiddenMatch: boolean) => taskRows([
      { id: "vl", title: "Zephyr launch" }, { id: "vt", title: "Zephyx review" },
      { id: "ht", title: "Quarterly plan", comments: hiddenMatch ? ["zephyr"] : [] },
    ], "zephyr");
    const req = { ...request(), q: "zephyr" };
    const [without, withHidden] = await Promise.all([run(tasks(false), ["vl", "vt"], req), run(tasks(true), ["vl", "vt"], req)]);
    expect(ids(without.answer)).toEqual(["vl"]);
    expect(withHidden.answer).toEqual(without.answer);
  });
  it("tells a fuzzy-only task row from a literal one by the core's score bands, as recorded for the pinned core", async () => {
    const bands = await pinnedScoreBands();
    expect(LITERAL_TASK_SCORE_FLOOR).toBe(bands.literalFloor);
    expect(bands.fuzzyCeiling).toBe(bands.fuzzyBase + 10 * bands.maxTokens + 30 + 10);
    expect(bands.fuzzyCeiling).toBeLessThan(LITERAL_TASK_SCORE_FLOOR);
    const rows = [["fuzzy-top", bands.fuzzyCeiling], ["just-below", LITERAL_TASK_SCORE_FLOOR - 1], ["floor", LITERAL_TASK_SCORE_FLOOR], ["above", LITERAL_TASK_SCORE_FLOOR + 1], ["no-score", undefined], ["text-score", "2500"]] as const;
    const candidates = (normalizedQuery: string, score?: number) => async () => ({ query: "q", normalizedQuery, limit: CANDIDATES, offset: 0, results: rows.map(([id, rowScore]) => ({ id, type: "issue", score: score ?? rowScore })), hasMore: false });
    const everyone = async () => ({ allowed: true });
    expect(ids(await filterSearchResults({ companyId: C, request: request(), fetchCandidates: candidates("zephyr"), decide: everyone }))).toEqual(["floor", "above"]);
    // Without search text the core scores every task 0 and has no fuzzy matches to leave out.
    expect(ids(await filterSearchResults({ companyId: C, request: request(), fetchCandidates: candidates("", 0), decide: everyone }))).toEqual(rows.map(([id]) => id));
  });
  it("counts the offset in matches the person may see, and says there is more only when more of those are left", async () => {
    // 10 visible tasks scattered among 150 hidden ones.
    const spots = [5, 20, 33, 50, 71, 90, 104, 120, 141, 159];
    const world = Array.from({ length: 160 }, (_, i) => task(spots.includes(i) ? `v${spots.indexOf(i)}` : `h${i}`, 1000 - i, 0));
    const visibleIds = spots.map((_, n) => `v${n}`);
    const middle = await run(world, visibleIds, request(3, 2));
    expect(ids(middle.answer)).toEqual(["v3", "v4"]);
    expect(middle.answer).toMatchObject({ offset: 3, limit: 2, hasMore: true });
    const last = await run(world, visibleIds, request(8, 2));
    expect(ids(last.answer)).toEqual(["v8", "v9"]);
    expect(last.answer.hasMore).toBe(false);
    expect((await run(world, visibleIds, request(10, 2))).answer).toMatchObject({ results: [], hasMore: false });
  });
  it("keeps visible tasks and projects, artifacts of visible tasks, every agent, and recounts", async () => {
    const allowed = new Set(["issue:read:r", "project:read:p1"]);
    const calls: string[] = [];
    const decide = async (action: string, resource: Record<string, unknown>) => { const id = String(resource.issueId ?? resource.projectId); calls.push(`${action}:${id}`); return { allowed: allowed.has(`${action}:${id}`) }; };
    const results = [
      { id: "r", type: "issue", score: 2000 }, { id: "h", type: "issue", score: 2000 }, { id: "p1", type: "project" }, { id: "p2", type: "project" },
      { id: "art1", type: "artifact", artifact: { issueId: "r" } }, { id: "art2", type: "artifact", artifact: { issueId: "h" } }, { id: "art3", type: "artifact", artifact: null },
      { id: "a1", type: "agent" }, { id: "x", type: "unknown" },
    ];
    const candidates = { query: "q", normalizedQuery: "q", limit: CANDIDATES, offset: 0, results, countsByType: { issue: 2, project: 2, artifact: 3, agent: 1 }, hasMore: false };
    const filtered = await filterSearchResults({ companyId: C, request: { q: "q", limit: 20, offset: 0 }, fetchCandidates: async () => candidates, decide });
    expect(ids(filtered)).toEqual(["r", "p1", "art1", "a1"]);
    expect(filtered.countsByType).toEqual({ issue: 1, comment: 0, document: 0, project: 1, artifact: 1, agent: 1 });
    expect(filtered.query).toBe("q");
    expect(calls.filter((c) => c === "issue:read:r")).toHaveLength(1); // memoised across the task and its artifact
  });
  it("decides at most eight candidates at a time, each distinct subject once, and answers as with no bound", async () => {
    // 40 tasks, 20 projects and 30 artifacts on ten of the tasks: 60 distinct subjects, since an
    // artifact is decided through its task.
    const world = [
      ...many("t", 40, (id, i) => task(id, 500 - i, i)),
      ...many("p", 20, (id, i) => project(id, 400 - i, i)),
      ...many("a", 30, (id, i) => artifact(id, `t${String(i % 10).padStart(3, "0")}`, 300 - i, i)),
    ];
    const visibleIds = world.filter((m, i) => m.type !== "artifact" && i % 3 !== 0).map((m) => m.id);
    const seen = (m: Match) => (m.type === "artifact" ? visibleIds.includes(m.artifact!.issueId!) : visibleIds.includes(m.id));
    const expected = world.filter(seen).sort(byRank).map((m) => m.id);
    const asked: string[] = [];
    let inFlight = 0;
    let most = 0;
    const decide = async (action: string, resource: Record<string, unknown>) => {
      const id = String(resource.issueId ?? resource.projectId);
      asked.push(`${action}:${id}`);
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return { allowed: visibleIds.includes(id) };
    };
    const answer = await filterSearchResults({ companyId: C, request: request(0, 50), fetchCandidates: coreSearch(world).fetchCandidates, decide });
    expect(most).toBe(8);
    expect(asked).toHaveLength(60);
    expect(new Set(asked).size).toBe(60);
    expect(ids(answer)).toEqual(expected.slice(0, 50));
    expect(answer.hasMore).toBe(expected.length > 50);
    // A failing decision answers nothing, and no decision starts after it.
    let calls = 0;
    const failing = async (_action: string, resource: Record<string, unknown>) => {
      calls += 1;
      if (calls === 5) throw new Error("db down");
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { allowed: visibleIds.includes(String(resource.issueId ?? resource.projectId)) };
    };
    expect(await filterSearchResults({ companyId: C, request: request(0, 50), fetchCandidates: coreSearch(world).fetchCandidates, decide: failing })).toMatchObject({ results: [], hasMore: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBeLessThanOrEqual(5 + 8);
  });
  it("answers from an allow-list: the request it was asked, and counts and facets from the answer's own results", async () => {
    // Core 2026.1117.0 gives each task its display status too, and counts it as a facet of its own.
    const visible = task("r", 10, 0, { status: "todo", displayStatus: "in_queue", priority: "high", assigneeUserId: "ann", projectId: "p1" });
    const core = coreSearch([visible, ...many("x", 2, (id, i) => task(id, 5, i, { status: "done", displayStatus: "done", projectId: "p-hidden" }))]);
    const fetchCandidates = async () => ({ ...(await core.fetchCandidates()), internal: "never copied" });
    expect(await filterSearchResults({ companyId: C, request: { ...request(0, 20), status: ["todo"] }, fetchCandidates, decide: allowing(["r"]) })).toEqual({
      query: "Q  x", normalizedQuery: "q x", scope: "all", sort: "relevance", limit: 20, offset: 0,
      results: [visible],
      countsByType: { issue: 1, comment: 0, document: 0, artifact: 0, agent: 0, project: 0 },
      filterOptionCounts: { status: { todo: 1 }, displayStatus: { in_queue: 1 }, priority: { high: 1 }, assigneeAgentId: {}, assigneeUserId: { ann: 1 }, projectId: { p1: 1 }, labelId: {}, updatedWithin: {} },
      zeroResults: null,
      hasMore: false,
    });
  });
  it("finds nothing, and reads nothing, for a request without a whole-number offset and limit", async () => {
    for (const req of [{ q: "x", limit: 20 }, { q: "x", offset: 0 }, request(-1, 20), request(0, 0), request(1.5, 20), request("0", 20)]) {
      const { answer, reads } = await run([task("v0", 1, 0)], ["v0"], req);
      expect(answer.results, JSON.stringify(req)).toEqual([]);
      expect(answer.hasMore).toBe(false);
      expect(reads).toEqual([]);
    }
  });
  it("finds nothing when the candidate read says there is more, since a cut set is no longer one consistent set", async () => {
    const core = coreSearch([task("vt", 1, 0)]);
    const fetchCandidates = async () => ({ ...(await core.fetchCandidates()), hasMore: true });
    const answer = await filterSearchResults({ companyId: C, request: request(), fetchCandidates, decide: allowing(["vt"]) });
    expect(answer).toEqual({ query: "Q  x", normalizedQuery: "q x", scope: "all", sort: "relevance", limit: 20, offset: 0, results: [], countsByType: NO_COUNTS, filterOptionCounts: NO_FACETS, zeroResults: null, hasMore: false });
    expect(console.error).toHaveBeenCalledWith("[kyoube] visibility check failed", expect.any(Error));
  });
  it("never throws: a failing decision or a failing read finds nothing, echoing only the request", async () => {
    const nothing = { query: "Q  x", normalizedQuery: "q x", scope: "all", sort: "relevance", limit: 20, offset: 0, results: [], countsByType: NO_COUNTS, filterOptionCounts: NO_FACETS, zeroResults: null, hasMore: false };
    const failing = async (): Promise<never> => { throw new Error("db down"); };
    const core = coreSearch([agent("a1", 1, 0), task("r", 2, 0)]);
    expect(await filterSearchResults({ companyId: C, request: request(), fetchCandidates: core.fetchCandidates, decide: failing })).toEqual(nothing);
    expect(await filterSearchResults({ companyId: C, request: request(), fetchCandidates: failing, decide: async () => ({ allowed: true }) })).toEqual(nothing);
    expect(await filterSearchResults({ companyId: C, request: request(), fetchCandidates: async () => null as never, decide: async () => ({ allowed: true }) })).toEqual(nothing);
    expect(console.error).toHaveBeenCalledWith("[kyoube] visibility check failed", expect.any(Error));
  });
});
