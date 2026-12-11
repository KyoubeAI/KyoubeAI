import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { coreLookups, decideBoard, routeGate, _internals } from "../dist/decide.mjs";
import { compileCompanyPolicy, compileIndex, createPolicyReader, writePolicyFiles } from "../src/index.js";
import { routeGate as bareRouteGate, GATE_NOT_FOUND, GATE_REFUSED, judgesMethod, ROW_COMPANY, ROW_TASK, toCanonicalUuid } from "../src/route-gate.js";

const C = "11111111-1111-4111-8111-111111111111";
const D = "22222222-2222-4222-8222-222222222222";
const T_UUID = "3333cccc-3333-4333-8333-33333333cccc"; // hex letters, so its upper case differs
const P_UUID = "4444dddd-4444-4444-8444-44444444dddd";
/** Spellings of a UUID that Postgres reads as that UUID and the core's `isUuidLike` does not. */
const respell = (uuid: string) => [uuid.replaceAll("-", ""), `{${uuid}}`, uuid.toUpperCase()];
const person = { type: "board", userId: "ann" };

function issue(id: string, companyId = C, extra: Record<string, unknown> = {}) {
  return { id, companyId, projectId: "p1", parentId: "parent", assigneeAgentId: null, assigneeUserId: "bob", status: "todo", ...extra };
}

/** An express-like response and next that record what the gate did. */
function exchange() {
  const sent: Array<{ status: number; body: unknown }> = [];
  let status = 200;
  const res = { status: (code: number) => { status = code; return { json: (body: unknown) => { sent.push({ status, body }); return res; } }; } };
  const next = vi.fn();
  return { res, next, sent };
}

/**
 * A gate over fake lookups, answering each decision from `answer`, recording what it was asked.
 * `needToKnow` stands in for the policy (asked only after a failure); without it the module's own
 * reader answers.
 */
function gateWith(options: { issues?: Array<ReturnType<typeof issue>>; projects?: Array<{ id: string; companyId: string }>; answer?: (input: { action: string; resource: Record<string, unknown> }) => unknown; findIssues?: () => Promise<never>; needToKnow?: (companyId: string | null) => Promise<boolean> }) {
  const asked: Array<{ actor: unknown; action: string; resource: Record<string, unknown>; scope?: unknown }> = [];
  const lookups: Array<[string, string, string | null]> = [];
  const policyAsked: Array<string | null> = [];
  const gate = routeGate({
    decide: async (input: { actor: unknown; action: string; resource: Record<string, unknown>; scope?: unknown }) => {
      asked.push(input);
      return (options.answer ?? (() => ({ allowed: true, reason: "allow_company_member" })))(input) as never;
    },
    findIssues: options.findIssues ?? (async (ref: string) => { lookups.push(["issue", ref, null]); return options.issues ?? []; }),
    findProjects: async (ref: string, companyId: string | null) => { lookups.push(["project", ref, companyId]); return options.projects ?? []; },
    ...(options.needToKnow ? { needToKnow: async (companyId: string | null) => { policyAsked.push(companyId); return options.needToKnow!(companyId); } } : {}),
  });
  return { gate, asked, lookups, policyAsked };
}

const UNAVAILABLE = { status: 503, body: { error: "KyoubeAI could not check work visibility just now, so this is refused. Try again in a moment." } };
const failing = async (): Promise<never> => { throw new Error("db down"); };

const hiddenFor = (reason: string) => () => ({ allowed: false, reason, explanation: "no" });

beforeEach(() => {
  _internals.reset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("routeGate", () => {
  it("answers the core's not-found for a board actor's visibility denial and stops", async () => {
    for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
      const { gate, asked } = gateWith({ issues: [issue(T_UUID)], answer: hiddenFor(reason) });
      const { res, next, sent } = exchange();
      await gate("issue", { actor: person, params: { kyoubeRef: T_UUID }, query: {} }, res, next);
      expect(sent, reason).toEqual([{ status: 404, body: { error: "Issue not found" } }]);
      expect(next).not.toHaveBeenCalled();
      // The core's own issue:read question, as routes/issues.js asks it.
      expect(asked).toEqual([{
        actor: person,
        action: "issue:read",
        resource: { type: "issue", companyId: C, issueId: T_UUID, projectId: "p1", parentIssueId: "parent", assigneeAgentId: null, assigneeUserId: "bob", status: "todo" },
        scope: { issueId: T_UUID, projectId: "p1", parentIssueId: "parent", assigneeAgentId: null, assigneeUserId: "bob" },
      }]);
    }
    const { gate, asked } = gateWith({ projects: [{ id: P_UUID, companyId: C }], answer: hiddenFor("deny_kyoube_visibility") });
    const { res, next, sent } = exchange();
    await gate("project", { actor: person, params: { kyoubeRef: P_UUID }, query: {} }, res, next);
    expect(sent).toEqual([{ status: 404, body: { error: "Project not found" } }]);
    expect(next).not.toHaveBeenCalled();
    expect(asked).toEqual([{ actor: person, action: "project:read", resource: { type: "project", companyId: C, projectId: P_UUID } }]);
  });

  it("passes a task or project on, unlooked-at, on a method no core route is registered for, which the core answers alike for every id", async () => {
    for (const method of ["OPTIONS", "PROPFIND", "TRACE"]) {
      const issueGate = gateWith({ issues: [issue(T_UUID)], answer: hiddenFor("deny_kyoube_visibility") });
      const sentIssue = exchange();
      await issueGate.gate("issue", { actor: person, method, params: { kyoubeRef: T_UUID } }, sentIssue.res, sentIssue.next);
      expect([sentIssue.sent, sentIssue.next.mock.calls.length, issueGate.lookups, issueGate.asked], `issue ${method}`).toEqual([[], 1, [], []]);
      const projectGate = gateWith({ projects: [{ id: P_UUID, companyId: C }], answer: hiddenFor("deny_kyoube_visibility") });
      const sentProject = exchange();
      await projectGate.gate("project", { actor: person, method, params: { kyoubeRef: P_UUID } }, sentProject.res, sentProject.next);
      expect([sentProject.sent, sentProject.next.mock.calls.length, projectGate.lookups, projectGate.asked], `project ${method}`).toEqual([[], 1, [], []]);
    }
  });

  it("judges a task or project on every method a route answers, so a write to a hidden one gets the same not-found as a read", async () => {
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "delete", undefined]) {
      const issueGate = gateWith({ issues: [issue(T_UUID)], answer: hiddenFor("deny_kyoube_visibility") });
      const sentIssue = exchange();
      await issueGate.gate("issue", { actor: person, method, params: { kyoubeRef: T_UUID } }, sentIssue.res, sentIssue.next);
      expect(sentIssue.sent, `issue ${method}`).toEqual([{ status: 404, body: { error: "Issue not found" } }]);
      expect(sentIssue.next).not.toHaveBeenCalled();
      const projectGate = gateWith({ projects: [{ id: P_UUID, companyId: C }], answer: hiddenFor("deny_kyoube_visibility") });
      const sentProject = exchange();
      await projectGate.gate("project", { actor: person, method, params: { kyoubeRef: P_UUID } }, sentProject.res, sentProject.next);
      expect(sentProject.sent, `project ${method}`).toEqual([{ status: 404, body: { error: "Project not found" } }]);
      expect(sentProject.next).not.toHaveBeenCalled();
    }
  });

  it("passes every other denial and an allow on to the core's route", async () => {
    for (const answer of [hiddenFor("deny_company_boundary"), hiddenFor("deny_missing_grant"), () => ({ allowed: true, reason: "allow_company_member" }), () => null, () => ({ allowed: false })]) {
      const { gate } = gateWith({ issues: [issue(T_UUID)], answer });
      const { res, next, sent } = exchange();
      await gate("issue", { actor: person, params: { kyoubeRef: T_UUID } }, res, next);
      expect(sent).toEqual([]);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it("leaves agents and other actors to the core without a lookup", async () => {
    for (const actor of [{ type: "agent", agentId: "a1" }, { type: "none" }, undefined, null]) {
      const { gate, lookups, asked } = gateWith({ issues: [issue(T_UUID)], answer: hiddenFor("deny_kyoube_visibility") });
      const { res, next, sent } = exchange();
      await gate("issue", { actor: actor as never, params: { kyoubeRef: T_UUID } }, res, next);
      expect(sent).toEqual([]);
      expect(next).toHaveBeenCalledTimes(1);
      expect(lookups).toEqual([]);
      expect(asked).toEqual([]);
    }
  });

  it("passes an unknown or missing ref on, so the core answers it", async () => {
    const { gate, asked } = gateWith({ issues: [], answer: hiddenFor("deny_kyoube_visibility") });
    for (const params of [{ kyoubeRef: "PAP-404" }, { kyoubeRef: "  " }, {}, undefined]) {
      const { res, next, sent } = exchange();
      await gate("issue", { actor: person, params }, res, next);
      expect(sent).toEqual([]);
      expect(next).toHaveBeenCalledTimes(1);
    }
    expect(asked).toEqual([]);
  });

  it("refuses when any task a ref names is hidden, as an identifier may name one in each company", async () => {
    const { gate, lookups, asked } = gateWith({
      issues: [issue("t-c", C), issue("t-d", D)],
      answer: ({ resource }) => (resource.companyId === D ? { allowed: false, reason: "deny_kyoube_visibility" } : { allowed: true }),
    });
    const { res, next, sent } = exchange();
    await gate("issue", { actor: person, params: { kyoubeRef: " pap-17 " } }, res, next);
    expect(lookups).toEqual([["issue", "pap-17", null]]);
    expect(asked.map(({ resource }) => resource.issueId)).toEqual(["t-c", "t-d"]);
    expect(sent).toEqual([{ status: 404, body: { error: "Issue not found" } }]);
    expect(next).not.toHaveBeenCalled();
  });

  it("looks a project shortname up in the company the route or the query names", async () => {
    const { gate, lookups } = gateWith({ projects: [] });
    await gate("project", { actor: person, params: { kyoubeRef: "secret" }, query: { companyId: C } }, exchange().res, vi.fn());
    await gate("project", { actor: person, params: { kyoubeRef: "secret", kyoubeCompanyId: D }, query: { companyId: C } }, exchange().res, vi.fn());
    await gate("project", { actor: person, params: { kyoubeRef: "secret" }, query: { companyId: ["x"] } }, exchange().res, vi.fn());
    expect(lookups).toEqual([["project", "secret", C], ["project", "secret", D], ["project", "secret", null]]);
  });

  it("answers 503 when a lookup or decision fails where need-to-know may be on, never rejecting, logged once a minute", async () => {
    // A failed lookup leaves the company unknown, so the policy is asked about the instance (null);
    // a failed decision is about a task whose company is known.
    const cases = [
      { made: gateWith({ findIssues: failing, needToKnow: async () => true }), policy: [null] },
      { made: gateWith({ issues: [issue(T_UUID)], answer: () => { throw new Error("decide down"); }, needToKnow: async () => true }), policy: [C] },
    ];
    for (const { made, policy } of cases) {
      const { res, next, sent } = exchange();
      await expect(made.gate("issue", { actor: person, params: { kyoubeRef: T_UUID } }, res, next)).resolves.toBeUndefined();
      expect(sent).toEqual([UNAVAILABLE]);
      expect(next).not.toHaveBeenCalled();
      expect(made.policyAsked).toEqual(policy);
    }
    const { gate } = gateWith({ projects: [{ id: P_UUID, companyId: C }], answer: () => { throw new Error("decide down"); }, needToKnow: async () => true });
    const { res, sent } = exchange();
    await gate("project", { actor: person, params: { kyoubeRef: P_UUID } }, res, vi.fn());
    expect(sent).toEqual([UNAVAILABLE]);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith("[kyoube] visibility check failed", expect.any(Error));
  });

  it("lets a failure go on to the core where need-to-know is off, as before", async () => {
    const open = async () => false;
    for (const made of [gateWith({ findIssues: failing, needToKnow: open }), gateWith({ issues: [issue(T_UUID)], answer: () => { throw new Error("decide down"); }, needToKnow: open })]) {
      const { res, next, sent } = exchange();
      await made.gate("issue", { actor: person, params: { kyoubeRef: T_UUID } }, res, next);
      expect(sent).toEqual([]);
      expect(next).toHaveBeenCalledTimes(1);
    }
    // One task's company is open and another's is need-to-know: the failure there refuses.
    const mixed = gateWith({ issues: [issue("t-c", C), issue("t-d", D)], answer: () => { throw new Error("decide down"); }, needToKnow: async (companyId) => companyId === D });
    const { res, next, sent } = exchange();
    await mixed.gate("issue", { actor: person, params: { kyoubeRef: "PAP-17" } }, res, next);
    expect(sent).toEqual([UNAVAILABLE]);
    expect(next).not.toHaveBeenCalled();
  });

  it("refuses when it cannot tell whether need-to-know is on, and a visibility denial still answers 404", async () => {
    for (const needToKnow of [async (): Promise<boolean> => { throw new Error("policy down"); }, undefined]) {
      const gate = bareRouteGate({ decide: failing, findIssues: failing, findProjects: failing, ...(needToKnow ? { needToKnow } : {}) });
      const { res, next, sent } = exchange();
      await gate("issue", { actor: person, params: { kyoubeRef: T_UUID } }, res, next);
      expect(sent).toEqual([UNAVAILABLE]);
      expect(next).not.toHaveBeenCalled();
    }
    const { gate } = gateWith({ issues: [issue("t-c", C), issue("t-d", D)], answer: ({ resource }) => { if (resource.companyId === D) throw new Error("decide down"); return { allowed: false, reason: "deny_kyoube_visibility" }; }, needToKnow: async () => true });
    const { res, sent } = exchange();
    await gate("issue", { actor: person, params: { kyoubeRef: "PAP-17" } }, res, vi.fn());
    expect(sent).toEqual([{ status: 404, body: { error: "Issue not found" } }]);
  });

  it("still leaves agents, and requests with no ref, to the core however the lookups would fare", async () => {
    const { gate, policyAsked } = gateWith({ findIssues: failing, needToKnow: async () => true });
    for (const req of [{ actor: { type: "agent", agentId: "a1" }, params: { kyoubeRef: T_UUID } }, { actor: person, params: {} }]) {
      const { res, next, sent } = exchange();
      await gate("issue", req as never, res, next);
      expect(sent).toEqual([]);
      expect(next).toHaveBeenCalledTimes(1);
    }
    expect(policyAsked).toEqual([]);
  });

  it("asks the module's own policy reader by default: refused where any company may be need-to-know, passed on where none is", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vis-gate-"));
    _internals.setReader(createPolicyReader({ dir, checkMs: 0 }));
    const policyOf = (companyId: string) => compileCompanyPolicy({ companyId, mode: "need_to_know", groups: [], writtenAt: "x" })!;
    const run = async (made: ReturnType<typeof gateWith>) => {
      const { res, next, sent } = exchange();
      await made.gate("issue", { actor: person, params: { kyoubeRef: T_UUID } }, res, next);
      return next.mock.calls.length === 1 ? "next" : sent;
    };
    const lookupFails = () => gateWith({ findIssues: failing });
    const decisionFails = (companyId: string) => gateWith({ issues: [issue(T_UUID, companyId)], answer: () => { throw new Error("decide down"); } });
    // No index: need-to-know was never turned on.
    expect(await run(lookupFails())).toBe("next");
    // Every company open.
    await writePolicyFiles({ dir, index: compileIndex([{ companyId: C, mode: "open" }], "x"), companies: [] });
    expect(await run(lookupFails())).toBe("next");
    // C need-to-know, D open.
    await writePolicyFiles({ dir, index: compileIndex([{ companyId: C, mode: "need_to_know" }, { companyId: D, mode: "open" }], "x"), companies: [policyOf(C)] });
    expect(await run(lookupFails())).toEqual([UNAVAILABLE]);
    expect(await run(decisionFails(C))).toEqual([UNAVAILABLE]);
    expect(await run(decisionFails(D))).toBe("next");
    // An index that cannot be read.
    await writeFile(path.join(dir, "index.json"), "{");
    expect(await run(lookupFails())).toEqual([UNAVAILABLE]);
    expect(await run(decisionFails(D))).toEqual([UNAVAILABLE]);
  });
});

describe("routeGate on the company-wide reads", () => {
  const ROW = "5555eeee-5555-4555-8555-55555555eeee"; // a tool connection or a case; hex letters, so its upper case differs
  type Rows = Record<string, string[]>;
  type Calls = Array<[string, string]>;
  type Answer = (input: { action: string; resource: Record<string, unknown> }) => unknown;
  /**
   * Each kind the gate refuses as company scope: the params its ref arrives in, fake lookups that
   * resolve a ref to its companies over `rows` (recording each call; none where the path names the
   * company), how a row of company `companyId` is named, the core's 403 for a refused person, and the
   * method a request is sent with unless a test says otherwise (one the kind judges).
   */
  /** The generic row lookup (ROW_COMPANY) for a row kind, answering from `rows`. */
  const rowLookup = (kind: string) => (rows: Rows, calls: Calls) => ({ rowCompanies: async (asked: string, id: string) => { calls.push([kind, id]); return asked === kind ? (rows[id] ?? []) : []; } });
  const KINDS: Array<{ kind: string; params: (ref: string) => Record<string, string>; lookups: (rows: Rows, calls: Calls) => Record<string, unknown>; named: (companyId: string) => { ref: string; rows: Rows }; refused: string; method: string; judges?: string[]; extra?: Record<string, unknown> }> = [
    {
      kind: "company",
      params: (ref) => ({ kyoubeCompanyId: ref }),
      lookups: () => ({}),
      named: (companyId) => ({ ref: companyId, rows: {} }),
      refused: "Company scope is outside this actor's authorization boundary",
      method: "GET",
    },
    {
      kind: "tool_connection",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: (rows, calls) => ({ toolConnectionCompanies: async (ref: string) => { calls.push(["tool_connection", ref]); return rows[ref] ?? []; } }),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Tool connection activity is outside this actor's authorization boundary",
      method: "GET",
    },
    {
      kind: "case",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: (rows, calls) => ({ caseCompanies: async (ref: string) => { calls.push(["case", ref]); return rows[ref] ?? []; } }),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Case is outside this actor's authorization boundary",
      method: "GET",
    },
    {
      kind: "chat_endpoint",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: (rows, calls) => ({ chatEndpointCompanies: async (ref: string) => { calls.push(["chat_endpoint", ref]); return rows[ref] ?? []; } }),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Chat endpoint is outside this actor's authorization boundary",
      method: "GET",
      judges: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    },
    {
      // A company-wide setting a restricted person may not change: it judges writes, never reads.
      kind: "company_write",
      params: (ref) => ({ kyoubeCompanyId: ref }),
      lookups: () => ({}),
      named: (companyId) => ({ ref: companyId, rows: {} }),
      refused: "Company-wide settings are outside this actor's authorization boundary",
      method: "PUT",
    },
    {
      // Every request under /approvals/:id (routes/approvals.js), by the approval's company.
      kind: "approval",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: rowLookup("approval"),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Approvals are outside this actor's authorization boundary",
      method: "POST",
      judges: ["GET", "HEAD", "POST"],
    },
    {
      // Every request under /routines/:id (routes/routines.js), by the routine's company.
      kind: "routine",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: rowLookup("routine"),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Routines are outside this actor's authorization boundary",
      method: "GET",
      // PUT and DELETE: a description annotation comment's reaction (routes/routines.js:411-412, new in 2026.1207.0).
      judges: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    },
    {
      // Every request under /routine-triggers/:id (routes/routines.js), by the trigger's company.
      kind: "routine_trigger",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: rowLookup("routine_trigger"),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Routines are outside this actor's authorization boundary",
      method: "PATCH",
      judges: ["POST", "PATCH", "DELETE"],
    },
    {
      // Every request under /status-cards/:id (routes/status-cards.js), by the card's company.
      kind: "status_card",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: rowLookup("status_card"),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Status cards are outside this actor's authorization boundary",
      method: "GET",
      judges: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    },
    {
      // GET /agents/:id/task-sessions, GET /agents/:id/runtime-state and POST …/reset-session
      // (routes/agents.js:3611-3634), by the agent's company.
      kind: "agent_runtime",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: rowLookup("agent_runtime"),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Agent runtime state is outside this actor's authorization boundary",
      method: "GET",
      judges: ["GET", "HEAD", "POST"],
    },
    {
      // GET /secrets/:id/usage (routes/secrets.js:870-879): every binding of a company secret with its
      // target's label (a project's name, a routine's title, an agent's name), by the secret's company;
      // reads only.
      kind: "secret_usage",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: rowLookup("secret_usage"),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Secret usage is outside this actor's authorization boundary",
      method: "GET",
    },
    {
      // Every request under /responsibilities/:id (core 2026.1207.0's Responsibilities: routes/responsibilities.js,
      // responsibility-bars.js, -metrics.js, -runs.js, -status-reports.js and -summaries.js), by the
      // responsibility's company: its links, filed tasks, runs on its tasks and summaries are read with the
      // core's own private-task SQL alone.
      kind: "responsibility",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: rowLookup("responsibility"),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Responsibilities are outside this actor's authorization boundary",
      method: "GET",
      judges: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    },
    {
      // PATCH and DELETE /responsibility-areas/:id (routes/responsibility-areas.js:113-134), by the area's company.
      kind: "responsibility_area",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: rowLookup("responsibility_area"),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Responsibilities are outside this actor's authorization boundary",
      method: "PATCH",
      judges: ["PATCH", "DELETE"],
    },
    {
      // POST /responsibility-dashboard-versions/:id/restore (routes/responsibility-dashboard.js:256), by the version's company.
      kind: "responsibility_dashboard_version",
      params: (ref) => ({ kyoubeRef: ref }),
      lookups: rowLookup("responsibility_dashboard_version"),
      named: (companyId) => ({ ref: ROW, rows: { [ROW]: [companyId] } }),
      refused: "Responsibilities are outside this actor's authorization boundary",
      method: "POST",
      judges: ["POST"],
    },
    {
      // GET /companies/:id/issues where the headless API answers it (routes/headless-channels-schemas.js:
      // 899-906, new in 2026.1207.0): a headless-shaped query, at the list itself; the company is the path's.
      kind: "headless_issue_list",
      params: (ref) => ({ kyoubeCompanyId: ref }),
      lookups: () => ({}),
      named: (companyId) => ({ ref: companyId, rows: {} }),
      refused: "Company scope is outside this actor's authorization boundary",
      method: "GET",
      extra: { path: "/", query: { headless: "1" } },
    },
  ];
  /** Kinds whose path names the company itself, so they need no lookup. */
  const LOOKED_UP = KINDS.filter(({ kind }) => kind !== "company" && kind !== "company_write" && kind !== "headless_issue_list");
  type Kind = (typeof KINDS)[number];

  const allowed = () => ({ allowed: true, reason: "allow_company_member" });
  /** The core's decision, refusing company scope in `companyId` for need-to-know (or a policy it cannot read). */
  const restrictedIn = (companyId: string, reason = "deny_kyoube_visibility"): Answer => ({ action, resource }) =>
    action === "company_scope:read" && resource.companyId === companyId ? { allowed: false, reason, explanation: "no" } : allowed();

  /** As gateWith, for a company-wide kind: `lookupFails` makes the kind's lookup throw. */
  function wideGate(spec: Kind, options: { rows?: Rows; answer?: Answer; lookupFails?: boolean; needToKnow?: (companyId: string | null) => Promise<boolean> } = {}) {
    const asked: Array<{ actor: unknown; action: string; resource: Record<string, unknown>; scope?: unknown }> = [];
    const calls: Calls = [];
    const policyAsked: Array<string | null> = [];
    const lookups = spec.lookups(options.rows ?? {}, calls);
    const gate = routeGate({
      decide: async (input: { actor: unknown; action: string; resource: Record<string, unknown>; scope?: unknown }) => {
        asked.push(input);
        return (options.answer ?? allowed)(input) as never;
      },
      findIssues: async (ref: string) => { calls.push(["issue", ref]); return []; },
      findProjects: async (ref: string) => { calls.push(["project", ref]); return []; },
      ...(options.lookupFails ? Object.fromEntries(Object.keys(lookups).map((name) => [name, async (ref: string) => { calls.push([spec.kind, ref]); throw new Error("db down"); }])) : lookups),
      ...(options.needToKnow ? { needToKnow: async (companyId: string | null) => { policyAsked.push(companyId); return options.needToKnow!(companyId); } } : {}),
    });
    /** A board actor's request of the kind's path naming `ref`, with the kind's method, unless `req` says otherwise. */
    const send = async (ref: string | undefined, req: Record<string, unknown> = {}) => {
      const { res, next, sent } = exchange();
      await gate(spec.kind as never, { actor: person, method: spec.method, params: ref === undefined ? {} : spec.params(ref), query: {}, ...(spec.extra ?? {}), ...req } as never, res, next);
      return { sent, nexts: next.mock.calls.length };
    };
    return { send, asked, calls, policyAsked };
  }

  for (const spec of KINDS) {
    describe(spec.kind, () => {
      const refused = [{ status: 403, body: { error: spec.refused } }];

      it("refuses a person the core's decision refuses company scope for need-to-know, with the core's 403 for a company-wide page", async () => {
        for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
          const { ref, rows } = spec.named(C);
          const made = wideGate(spec, { rows, answer: restrictedIn(C, reason) });
          expect(await made.send(ref), reason).toEqual({ sent: refused, nexts: 0 });
          // The core's own question for a company-wide page (routes/activity.js assertCompanyScopeReadAllowed).
          expect(made.asked).toEqual([{ actor: person, action: "company_scope:read", resource: { type: "company", companyId: C } }]);
          // The company kinds read their company from the path: no lookup at all.
          expect(made.calls).toEqual(LOOKED_UP.includes(spec) ? [[spec.kind, ref]] : []);
        }
      });

      it("passes on a person the decision allows, and every other denial, to the core's route", async () => {
        for (const answer of [allowed, hiddenFor("deny_company_boundary"), hiddenFor("deny_missing_grant"), () => null, () => ({ allowed: false })]) {
          const { ref, rows } = spec.named(C);
          expect(await wideGate(spec, { rows, answer }).send(ref)).toEqual({ sent: [], nexts: 1 });
        }
        // Restricted in another company than the one the path reaches.
        const { ref, rows } = spec.named(C);
        expect(await wideGate(spec, { rows, answer: restrictedIn(D) }).send(ref)).toEqual({ sent: [], nexts: 1 });
      });

      it("leaves agents and other actors to the core without a lookup or a decision", async () => {
        for (const actor of [{ type: "agent", agentId: "a1" }, { type: "none" }, undefined, null]) {
          const { ref, rows } = spec.named(C);
          const made = wideGate(spec, { rows, answer: restrictedIn(C), lookupFails: true });
          expect(await made.send(ref, { actor }), JSON.stringify(actor)).toEqual({ sent: [], nexts: 1 });
          expect(made.calls).toEqual([]);
          expect(made.asked).toEqual([]);
        }
      });

      it("passes on a ref that is blank, missing or not an id without a decision, and one that names nothing", async () => {
        const { rows } = spec.named(C);
        const made = wideGate(spec, { rows, answer: restrictedIn(C) });
        for (const ref of ["not-an-id", "PAP-17", `${C}0`, "  ", undefined]) {
          await expect(made.send(ref), String(ref)).resolves.toEqual({ sent: [], nexts: 1 });
        }
        expect(made.asked).toEqual([]);
        // An id of nothing: the core answers its own 404 (for a company: its own membership check).
        expect(await made.send(T_UUID)).toEqual({ sent: [], nexts: 1 });
      });

      it(spec.kind === "company_write" ? "judges only writes: a read under the path goes on to the core's own checks, without a decision" : spec.judges ? `judges the methods its routes answer (${spec.judges.join(", ")}), and passes any other on without a lookup or a decision` : "judges only reads: a write under the path goes on to the core's own checks, without a lookup or a decision", async () => {
        const { ref, rows } = spec.named(C);
        const made = wideGate(spec, { rows, answer: restrictedIn(C) });
        const writes = ["POST", "PUT", "PATCH", "DELETE", "post"];
        // HEAD runs a GET route's handler; a request without a method is read as the core reads it, as a GET.
        const reads = ["GET", "HEAD", "get", undefined];
        // Methods no core route is registered for are never judged: Express answers OPTIONS from the paths alone.
        const unrouted = ["OPTIONS", "PROPFIND"];
        const every = [...reads, ...writes];
        const upper = (method: string | undefined) => (method ?? "GET").toUpperCase();
        const [passed, judged] = spec.kind === "company_write" ? [[...reads, ...unrouted], writes] : spec.judges ? [[...every.filter((method) => !spec.judges!.includes(upper(method))), ...unrouted], every.filter((method) => spec.judges!.includes(upper(method)))] : [[...writes, ...unrouted], reads];
        for (const method of passed) {
          expect(await made.send(ref, { method }), String(method)).toEqual({ sent: [], nexts: 1 });
        }
        expect(made.calls).toEqual([]);
        expect(made.asked).toEqual([]);
        for (const method of judged) {
          expect(await made.send(ref, { method }), String(method)).toEqual({ sent: refused, nexts: 0 });
        }
      });

      it("answers 503 when the decision fails where need-to-know may be on or the policy cannot be read, and goes on where it is off", async () => {
        const { ref, rows } = spec.named(C);
        const decideDown: Answer = () => { throw new Error("decide down"); };
        const cases: Array<[() => Promise<boolean>, unknown]> = [
          [async () => true, { sent: [UNAVAILABLE], nexts: 0 }],
          [async () => { throw new Error("policy down"); }, { sent: [UNAVAILABLE], nexts: 0 }],
          [async () => false, { sent: [], nexts: 1 }],
        ];
        for (const [needToKnow, expected] of cases) {
          const made = wideGate(spec, { rows, answer: decideDown, needToKnow });
          await expect(made.send(ref)).resolves.toEqual(expected);
          expect(made.policyAsked).toEqual([C]);
        }
      });
    });
  }

  it("answers 503 when a tool connection's, a case's or a chat endpoint's lookup fails where any company may be need-to-know or the policy cannot be read, and goes on where none is", async () => {
    for (const spec of LOOKED_UP) {
      const { ref } = spec.named(C);
      const cases: Array<[() => Promise<boolean>, unknown]> = [
        [async () => true, { sent: [UNAVAILABLE], nexts: 0 }],
        [async () => { throw new Error("policy down"); }, { sent: [UNAVAILABLE], nexts: 0 }],
        [async () => false, { sent: [], nexts: 1 }],
      ];
      for (const [needToKnow, expected] of cases) {
        const made = wideGate(spec, { lookupFails: true, answer: restrictedIn(C), needToKnow });
        await expect(made.send(ref), spec.kind).resolves.toEqual(expected);
        // Which company the ref names is unknown, so the policy is asked about the instance.
        expect(made.policyAsked).toEqual([null]);
        expect(made.asked).toEqual([]);
      }
    }
  });

  it("company: reads the company in the path in any spelling of its id, with no lookup", async () => {
    const spec = KINDS.find(({ kind }) => kind === "company")!;
    for (const spelling of respell(T_UUID)) {
      const made = wideGate(spec, { answer: restrictedIn(T_UUID) });
      expect(await made.send(spelling), spelling).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(made.asked.map(({ resource }) => resource.companyId)).toEqual([T_UUID]);
      expect(made.calls).toEqual([]);
    }
  });

  it("company: stands in front of every company-wide read that names its company in the path, and no longer of the pipeline reads core 2026.1117.0 removed", async () => {
    // Core 2026.1117.0 has no routes/pipelines.js: GET /companies/:id/pipelines-attention and /case-events are served by nothing.
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([kind]) => kind === "company").map(([, at]) => at)).toEqual([
      "/companies/:kyoubeCompanyId/artifacts",
      "/companies/:kyoubeCompanyId/tools/action-requests",
      // New in 2026.1117.0 (routes/grok-bot.js:52): any member gets the Grok agent's current task's identifier and title.
      "/companies/:kyoubeCompanyId/agents/:kyoubeAgentRef/grok-binding",
      // Core 2026.1117.0 (routes/attention.js:37, services/decision-history.js): the Inbox's history of
      // resolved decisions and interactions, searched and paged in SQL over every task; the other Inbox
      // routes are filtered (visibility-attention-filter).
      "/companies/:kyoubeCompanyId/attention/history",
      // Core 2026.1117.0 (routes/decisions.js:142 and :163): every decision in the company with its body,
      // options, target snapshots and executions, filtered and paged in SQL; Express mounts the entry as a
      // prefix, so it stands in front of /decisions/stats too. One decision has a kind of its own.
      "/companies/:kyoubeCompanyId/decisions",
      // Core 2026.1117.0 (routes/decision-training.js:113 and :134): every training example's full snapshot
      // of its task (comments, runs, workspaces) and the JSONL export of them all, filtered by the core's
      // SQL only; the create and preview (POST) ask the decision about their task and keep the core's checks.
      "/companies/:kyoubeCompanyId/decision-training",
      // Core 2026.1117.0 (routes/companies.js:404): every feedback trace in the company, with payloads on
      // request, membership only.
      "/companies/:kyoubeCompanyId/feedback-traces",
      // Core 2026.1117.0 (routes/routines.js): the company's routines with their projects, descriptions
      // and their runs' tasks, membership only; refused, with the create (company_write).
      "/companies/:kyoubeCompanyId/routines",
      // Core 2026.1117.0 (routes/status-cards.js:140): the company's status cards with their summaries
      // of matching tasks, filtered only by the core's private-task condition (experimental, off by
      // default); refused, with the create (company_write).
      "/companies/:kyoubeCompanyId/status-cards",
      // Core 2026.1117.0 (routes/summary-slots.js:57, :69): a project's or a workspace's generated
      // summary and its revisions, by scope id, membership only (experimental, off by default);
      // refused, with writing and generating one (company_write).
      "/companies/:kyoubeCompanyId/summary-slots",
      // Core 2026.1117.0 (routes/secrets.js:199): agents' secret proposals, each with its justification,
      // origin task and run, membership only; refused, with approving and rejecting one (company_write).
      "/companies/:kyoubeCompanyId/secret-proposals",
      // Core 2026.1117.0 (routes/costs.js:380-415): accounting integrity, invoices and cost adjustments
      // (run, agent and cost-event ids, token and cost amounts), membership and a board actor only, where
      // the Costs pages ask company_scope:read; refused, with repairs, retries, imports and adjustments
      // (company_write).
      "/companies/:kyoubeCompanyId/accounting",
      // Core 2026.1117.0 (routes/company-skills.js:633-653): a skill's test runs, each with its input and
      // output snapshots and its harness task's description, and one run with its harness task's
      // documents, attachments and work products, membership only; refused (a run's writes are refused
      // by company_write at …/test-runs/:kyoubeRunRef).
      "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs",
      // Core 2026.1117.0 (routes/user-profiles.js:248-290): a member's profile, with the tasks they were
      // last involved in and their latest activity, filtered only to leave out deleted and harness
      // tasks, membership only; refused, the person's own profile included.
      "/companies/:kyoubeCompanyId/users/:kyoubeUserSlug/profile",
      // Core 2026.1207.0 (routes/headless-queues-events.js): the headless API's event stream and its long
      // poll, filtered only by the core's private-task check of each board event.
      "/companies/:kyoubeCompanyId/events",
      // Core 2026.1207.0 (routes/headless-channels-schemas.js): channels, their members and their threads
      // of tasks, by the core's SQL only; refused, with creating, changing and posting (company_write).
      "/companies/:kyoubeCompanyId/channels",
      // Core 2026.1207.0 (routes/headless-queues-events.js): scheduled messages and their targets, by the
      // core's SQL only; refused, with scheduling and cancelling one (company_write).
      "/companies/:kyoubeCompanyId/schedules",
      // Core 2026.1207.0 (routes/attention.js:70-91): the Inbox's failed and waiting runs with their tasks'
      // titles and identifiers, by the core's SQL only.
      "/companies/:kyoubeCompanyId/attention/run-history",
      // Core 2026.1207.0 (routes/agents.js:6222-6228): the assigned-work invariant, with a sample of tasks'
      // identifiers and statuses, by the core's SQL only.
      "/companies/:kyoubeCompanyId/assigned-work-invariant",
      // Core 2026.1207.0's Responsibilities (routes/responsibilities.js and the responsibility-*.js
      // routes): the list, automation, status reports and summary, the areas, the dashboard with its
      // versions, and a link lookup, whose rollups read tasks by the core's private-task SQL alone;
      // refused, with the creates and the dashboard conversation (company_write), whatever the flag says.
      "/companies/:kyoubeCompanyId/responsibilities",
      "/companies/:kyoubeCompanyId/responsibility-areas",
      "/companies/:kyoubeCompanyId/responsibility-dashboard",
      "/companies/:kyoubeCompanyId/responsibility-links",
    ]);
    const spec = KINDS.find(({ kind }) => kind === "company")!;
    const refused = wideGate(spec, { answer: restrictedIn(T_UUID) });
    expect(await refused.send(T_UUID)).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
    const open = wideGate(spec, { answer: allowed });
    expect(await open.send(T_UUID)).toEqual({ sent: [], nexts: 1 });
    // The decisions list and its stats, mounted with api.use as Express matches them: reads refused to a
    // restricted person; the agent-only create (POST) keeps the core's checks.
    for (const rest of ["/", "/stats"]) {
      const list = { params: { kyoubeCompanyId: T_UUID }, path: rest, baseUrl: `/api/companies/${T_UUID}/decisions` };
      expect(await wideGate(spec, { answer: restrictedIn(T_UUID) }).send(undefined, { ...list, method: "GET" }), rest).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(await wideGate(spec, { answer: allowed }).send(undefined, { ...list, method: "GET" }), rest).toEqual({ sent: [], nexts: 1 });
    }
    const create = wideGate(spec, { answer: restrictedIn(T_UUID) });
    expect(await create.send(undefined, { params: { kyoubeCompanyId: T_UUID }, method: "POST" })).toEqual({ sent: [], nexts: 1 });
    expect(create.asked).toEqual([]);
    // The Inbox history, mounted with api.use as Express matches it: refused to a restricted person, a search included.
    const history = { method: "GET", params: { kyoubeCompanyId: T_UUID }, path: "/", baseUrl: `/api/companies/${T_UUID}/attention/history`, originalUrl: `/api/companies/${T_UUID}/attention/history?search=plan` };
    expect(await wideGate(spec, { answer: restrictedIn(T_UUID) }).send(undefined, history)).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
    expect(await wideGate(spec, { answer: allowed }).send(undefined, history)).toEqual({ sent: [], nexts: 1 });
    // The Grok binding page, mounted with its agent in the path: the company decides; reads only, so
    // pairing (POST), the routine (PUT /routine) and removal (DELETE) keep the core's own checks.
    const grok = { params: { kyoubeCompanyId: T_UUID, kyoubeAgentRef: "8888aaaa-8888-4888-8888-88888888aaaa" } };
    expect(await wideGate(spec, { answer: restrictedIn(T_UUID) }).send(undefined, { ...grok, method: "GET" })).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
    expect(await wideGate(spec, { answer: allowed }).send(undefined, { ...grok, method: "GET" })).toEqual({ sent: [], nexts: 1 });
    for (const method of ["POST", "PUT", "DELETE"]) {
      const made = wideGate(spec, { answer: restrictedIn(T_UUID) });
      expect(await made.send(undefined, { ...grok, method }), method).toEqual({ sent: [], nexts: 1 });
      expect(made.asked).toEqual([]);
    }    // Decision training: the list and its export refused; the create and preview keep the core's checks.
    for (const rest of ["/", "/export.jsonl"]) {
      const training = { params: { kyoubeCompanyId: T_UUID }, path: rest, baseUrl: `/api/companies/${T_UUID}/decision-training` };
      expect(await wideGate(spec, { answer: restrictedIn(T_UUID) }).send(undefined, { ...training, method: "GET" }), rest).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(await wideGate(spec, { answer: allowed }).send(undefined, { ...training, method: "GET" }), rest).toEqual({ sent: [], nexts: 1 });
    }
    for (const rest of ["/", "/preview"]) {
      const made = wideGate(spec, { answer: restrictedIn(T_UUID) });
      expect(await made.send(undefined, { params: { kyoubeCompanyId: T_UUID }, path: rest, method: "POST" }), rest).toEqual({ sent: [], nexts: 1 });
      expect(made.asked).toEqual([]);
    }
    // Feedback traces: the list refused.
    const traces = { method: "GET", params: { kyoubeCompanyId: T_UUID }, path: "/", baseUrl: `/api/companies/${T_UUID}/feedback-traces` };
    expect(await wideGate(spec, { answer: restrictedIn(T_UUID) }).send(undefined, traces)).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
    expect(await wideGate(spec, { answer: allowed }).send(undefined, traces)).toEqual({ sent: [], nexts: 1 });
  });

  // visibility-route-gate mounts the case gate with api.use at /cases/:kyoubeRef, which Express matches
  // as a prefix: for GET /api/cases/<id>/events the gate gets params { kyoubeRef: <id> }, path "/events"
  // and baseUrl "/api/cases/<id>". This workspace has no Express, so each request is shaped as Express
  // shapes it rather than routed by a real router.
  it("case: refuses every read under /cases/<id>, the case and each page under it, and passes a write under it on", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    // Core 2026.1117.0 serves /cases/:id from routes/cases.js and routes/case-handoffs.js only; routes/pipelines.js is gone.
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.startsWith("/cases/"))).toEqual([["case", "/cases/:kyoubeRef"]]);
    const underCase = (ref: string, method: string, rest: string) => ({ method, path: rest, baseUrl: `/api/cases/${ref}`, originalUrl: `/api/cases/${ref}${rest === "/" ? "" : rest}` });
    const spec = KINDS.find(({ kind }) => kind === "case")!;
    const { ref, rows } = spec.named(C);
    // Every GET routes/cases.js and routes/case-handoffs.js serve under /cases/:id in 2026.1117.0.
    for (const rest of ["/", "/events", "/documents/plan", "/documents/plan/revisions", "/documents/plan/annotations", "/documents/plan/annotations/t1", "/handoffs"]) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(ref, underCase(ref, "GET", rest)), `GET ${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(await wideGate(spec, { rows, answer: allowed }).send(ref, underCase(ref, "GET", rest)), `GET ${rest}, allowed`).toEqual({ sent: [], nexts: 1 });
    }
    for (const [method, rest] of [["PATCH", "/"], ["POST", "/links"], ["POST", "/attachments"], ["PUT", "/documents/plan"], ["POST", "/handoffs/h1/retry"]]) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(ref, underCase(ref, method!, rest!)), `${method} ${rest}`).toEqual({ sent: [], nexts: 1 });
      expect(made.asked).toEqual([]);
    }
  });

  it("has no pipeline kinds and no pipeline lookups: core 2026.1117.0 has no pipeline routes", async () => {
    const { ROUTE_GATE_PATHS, ROUTE_GATE_FALLBACK } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect([...new Set((ROUTE_GATE_PATHS as Array<[string, string]>).map(([kind]) => kind))]).toEqual(["headless_issue_action", "mcp_app_tool_call", "mcp_app_task", "responsibility_issue", "issue", "project", "company", "tool_connection", "tool_run", "case", "chat_endpoint", "company_write", "decision", "feedback_trace", "issue_company", "decision_source", "approval", "routine", "routine_trigger", "status_card", "agent_runtime", "run_request", "secret_usage", "environment_lease", "environment_lease_list", "headless_issue_list", "responsibility", "responsibility_area", "responsibility_dashboard_version"]);
    expect(Object.keys(ROUTE_GATE_FALLBACK).sort()).toEqual(["agent_runtime", "approval", "case", "chat_endpoint", "company", "company_write", "decision", "decision_source", "environment_lease", "environment_lease_list", "feedback_trace", "headless_issue_action", "headless_issue_list", "issue", "issue_company", "mcp_app_task", "mcp_app_tool_call", "project", "responsibility", "responsibility_area", "responsibility_dashboard_version", "responsibility_issue", "routine", "routine_trigger", "run_request", "secret_usage", "status_card", "tool_connection", "tool_run"]);
    expect(Object.keys(GATE_REFUSED).sort()).toEqual(["agent_runtime", "approval", "case", "chat_endpoint", "company", "company_write", "environment_lease_list", "headless_issue_action", "headless_issue_list", "issue_company", "responsibility", "responsibility_area", "responsibility_dashboard_version", "responsibility_issue", "routine", "routine_trigger", "secret_usage", "status_card", "tool_connection"]);
    const lookups = coreLookups({ db: {}, tables: { issues: {}, projects: {} }, ops: { eq: () => ({}) } });
    // decisionTargets and interactionTask serve the Inbox filter (attention.ts), not the gate.
    expect(Object.keys(lookups).sort()).toEqual(["caseCompanies", "chatEndpointCompanies", "decisionTargets", "findDecision", "findFeedbackTrace", "findIssues", "findProjects", "interactionTask", "rowCompanies", "rowTask", "runTasks", "toolConnectionCompanies"]);
    // The paths the removed entries named are mounted by nothing.
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => /pipeline|case-events/.test(at))).toEqual([]);
  });

  it("company_write: refuses a restricted person sending email from a task, and leaves the company's other email routes alone", async () => {
    // Core 2026.1117.0, routes/email.js:172: POST /companies/:companyId/email/send queues an email from
    // the task the body names, with that task's attachments, checking only membership (assertCompanyAccess).
    const spec = KINDS.find(({ kind }) => kind === "company_write")!;
    const restricted = wideGate(spec, { answer: restrictedIn(C) });
    expect(await restricted.send(C, { method: "POST", path: "/", baseUrl: `/api/companies/${C}/email/send` })).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
    expect(await wideGate(spec, { answer: allowed }).send(C, { method: "POST", path: "/" })).toEqual({ sent: [], nexts: 1 });
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    // The send, besides a task's email thread (judged as the task); the connections, inboxes and a
    // delivery keep the core's checks.
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.includes("/email"))).toEqual([
      ["issue", "/companies/:kyoubeCompanyId/email/tasks/:kyoubeRef"],
      ["company_write", "/companies/:kyoubeCompanyId/email/send"],
    ]);
  });

  it("company_write: refuses a restricted person running a built-in agent's routine or turning its schedule on or off, and leaves the rest of the built-in agents alone", async () => {
    // Core 2026.1117.0, routes/built-in-agents.js:194, :217, :240: POST /companies/:companyId/built-in-agents/
    // :key/routines/:routineKey/enable, /disable and /run, for anyone holding tasks:assign
    // (assertCanControlBuiltInRoutine, :87-97). A run creates a task with no project, created by and the
    // responsibility of whoever ran it (services/routines.js dispatchRoutineRun), on which the Reflection
    // coach reviews every agent's recent work and the Summarizer summarizes every project.
    const spec = KINDS.find(({ kind }) => kind === "company_write")!;
    for (const rest of ["reflection-coach/routines/recent-agent-reflection/run", "summarizer/routines/refresh-stale-summaries/enable", "summarizer/routines/refresh-stale-summaries/disable"]) {
      const at = { method: "POST", params: { kyoubeCompanyId: C, kyoubeKey: rest.split("/")[0] }, path: `/${rest.split("/").slice(2).join("/")}`, baseUrl: `/api/companies/${C}/built-in-agents/${rest.split("/")[0]}/routines` };
      expect(await wideGate(spec, { answer: restrictedIn(C) }).send(undefined, at), rest).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(await wideGate(spec, { answer: allowed }).send(undefined, at), rest).toEqual({ sent: [], nexts: 1 });
    }
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    // The list, an agent's status, reconcile, provision and reset are not under the path and keep the core's checks.
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.includes("/built-in-agents"))).toEqual([
      ["company_write", "/companies/:kyoubeCompanyId/built-in-agents/:kyoubeKey/routines"],
    ]);
  });

  it("company_write: refuses a restricted person browsing or scanning any project's workspace for skills, and leaves the rest of the skills routes alone", async () => {
    // Core 2026.1117.0, routes/company-skills.js:1519 and :1525: POST /companies/:companyId/skills/
    // browse-project lists any project workspace's files, and …/scan-projects reads every project's
    // workspace for skills, both allowed to whoever may import skills (assertCanMutateCompanySkills).
    const spec = KINDS.find(({ kind }) => kind === "company_write")!;
    for (const at of ["browse-project", "scan-projects"]) {
      const restricted = wideGate(spec, { answer: restrictedIn(C) });
      expect(await restricted.send(C, { method: "POST", path: "/", baseUrl: `/api/companies/${C}/skills/${at}` }), at).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(await wideGate(spec, { answer: allowed }).send(C, { method: "POST", path: "/" }), at).toEqual({ sent: [], nexts: 1 });
    }
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.includes("/skills"))).toEqual([
      ["company_write", "/companies/:kyoubeCompanyId/skills/browse-project"],
      ["company_write", "/companies/:kyoubeCompanyId/skills/scan-projects"],
      // A skill's test runs (below).
      ["company", "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs"],
      ["company_write", "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs/:kyoubeRunRef"],
    ]);
  });

  it("company: refuses a restricted person every member's profile, their own included, without reading the slug", async () => {
    // Core 2026.1117.0, routes/user-profiles.js:248-290: membership only, then the 8 tasks the member was
    // last involved in and their 12 latest activity entries, a hidden task's included. The slug names a
    // member by id, name or email part (:45-79), so the gate does not try to tell whose profile it is.
    const spec = KINDS.find(({ kind }) => kind === "company")!;
    for (const slug of ["me", "u1", "1111aaaa-1111-4111-8111-11111111aaaa", "operator"]) {
      const at = { method: "GET", params: { kyoubeCompanyId: C, kyoubeUserSlug: slug }, path: "/", baseUrl: `/api/companies/${C}/users/${slug}/profile` };
      const restricted = wideGate(spec, { answer: restrictedIn(C) });
      expect(await restricted.send(undefined, at), slug).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(restricted.asked.map(({ resource }) => resource), slug).toEqual([{ type: "company", companyId: C }]);
      expect(restricted.calls, slug).toEqual([]);
      expect(await wideGate(spec, { answer: allowed }).send(undefined, at), slug).toEqual({ sent: [], nexts: 1 });
    }
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.includes("/users"))).toEqual([
      ["company", "/companies/:kyoubeCompanyId/users/:kyoubeUserSlug/profile"],
    ]);
  });

  it("company_write: refuses a restricted person previewing or installing a catalogue team, and leaves the catalogue and the installed list alone", async () => {
    // Core 2026.1117.0, routes/teams-catalog.js:74-93: the preview (membership only) and the install
    // (agents:create) run the company import preview, which reads every project of the company and names
    // the one a bundled team's project slug collides with, its id and name
    // (services/company-portability.js:4456-4493), hidden projects included.
    const spec = KINDS.find(({ kind }) => kind === "company_write")!;
    for (const at of ["preview", "install"]) {
      const restricted = wideGate(spec, { answer: restrictedIn(C) });
      expect(await restricted.send(C, { method: "POST", path: `/team-1/${at}`, baseUrl: `/api/companies/${C}/teams/catalog` }), at).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(await wideGate(spec, { answer: allowed }).send(C, { method: "POST", path: `/team-1/${at}` }), at).toEqual({ sent: [], nexts: 1 });
    }
    const reader = wideGate(spec, { answer: restrictedIn(C) });
    expect(await reader.send(C, { method: "GET", path: "/installed", baseUrl: `/api/companies/${C}/teams/catalog` })).toEqual({ sent: [], nexts: 1 });
    expect(reader.asked).toEqual([]);
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.includes("/teams"))).toEqual([
      ["company_write", "/companies/:kyoubeCompanyId/teams/catalog"],
    ]);
  });

  it("company_write: refuses a restricted person every change to company-wide observability export, and leaves its settings page and everyone else alone", async () => {
    // Core 2026.1117.0, routes/agent-observability.js: PUT and DELETE /companies/:companyId/observability
    // and POST …/observability/test, authorised by canManageAiConnections (connections:configure, which
    // operators hold by default); GET returns the configuration only.
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([kind]) => kind === "company_write")).toEqual([
      ["company_write", "/companies/:kyoubeCompanyId/observability"],
      ["company_write", "/companies/:kyoubeCompanyId/export"],
      ["company_write", "/companies/:kyoubeCompanyId/exports"],
      ["company_write", "/companies/:kyoubeCompanyId/imports"],
      ["company_write", "/companies/:kyoubeCompanyId/routines"],
      ["company_write", "/companies/:kyoubeCompanyId/status-cards"],
      ["company_write", "/companies/:kyoubeCompanyId/summary-slots"],
      ["company_write", "/companies/:kyoubeCompanyId/email/send"],
      ["company_write", "/companies/:kyoubeCompanyId/skills/browse-project"],
      ["company_write", "/companies/:kyoubeCompanyId/skills/scan-projects"],
      ["company_write", "/companies/:kyoubeCompanyId/secret-proposals"],
      ["company_write", "/companies/:kyoubeCompanyId/accounting"],
      ["company_write", "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs/:kyoubeRunRef"],
      ["company_write", "/companies/:kyoubeCompanyId/teams/catalog"],
      ["company_write", "/companies/:kyoubeCompanyId/built-in-agents/:kyoubeKey/routines"],
      // Core 2026.1207.0's headless API (refused in the test of its routes above).
      ["company_write", "/companies/:kyoubeCompanyId/channels"],
      ["company_write", "/companies/:kyoubeCompanyId/schedules"],
      ["company_write", "/companies/:kyoubeCompanyId/tasks/claim"],
      ["company_write", "/companies/:kyoubeCompanyId/issues/batch"],
      // Core 2026.1207.0's Responsibilities (refused in the test of their routes).
      ["company_write", "/companies/:kyoubeCompanyId/responsibilities"],
      ["company_write", "/companies/:kyoubeCompanyId/responsibility-areas"],
      ["company_write", "/companies/:kyoubeCompanyId/responsibility-dashboard"],
    ]);
    const spec = KINDS.find(({ kind }) => kind === "company_write")!;
    const under = (method: string, rest: string) => ({ method, path: rest, baseUrl: `/api/companies/${C}/observability` });
    for (const [method, rest] of [["PUT", "/"], ["DELETE", "/"], ["POST", "/test"]]) {
      const restricted = wideGate(spec, { answer: restrictedIn(C) });
      expect(await restricted.send(C, under(method!, rest!)), `${method} ${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(restricted.asked).toEqual([{ actor: person, action: "company_scope:read", resource: { type: "company", companyId: C } }]);
      // An unrestricted operator, and anyone in an open company (the decision allows company scope).
      expect(await wideGate(spec, { answer: allowed }).send(C, under(method!, rest!)), `${method} ${rest}, allowed`).toEqual({ sent: [], nexts: 1 });
      expect(await wideGate(spec, { answer: restrictedIn(D) }).send(C, under(method!, rest!)), `${method} ${rest}, restricted elsewhere`).toEqual({ sent: [], nexts: 1 });
    }
    const reading = wideGate(spec, { answer: restrictedIn(C) });
    expect(await reading.send(C, under("GET", "/"))).toEqual({ sent: [], nexts: 1 });
    expect(reading.asked).toEqual([]);
  });

  it("company_write: refuses a restricted person a company export and its preview, and leaves the export's fidelity counts and everyone else alone", async () => {
    // Core 2026.1117.0, routes/companies.js: POST /companies/:companyId/export (:429), /exports/preview
    // (:971) and /exports (:979) answer the whole company's bundle (every task, its comments and
    // documents, every project and agent) to any member but a viewer (assertSameCompanyCeoAgentOrBoard:
    // membership for a person; the core refuses a viewer's POST). GET …/export/fidelity (:437) answers
    // company-wide counts only. No route downloads a finished export: the bundle is the POST's answer.
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const gated = (ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => /^\/companies\/:kyoubeCompanyId\/exports?$/.test(at));
    expect(gated).toEqual([["company_write", "/companies/:kyoubeCompanyId/export"], ["company_write", "/companies/:kyoubeCompanyId/exports"]]);
    const spec = KINDS.find(({ kind }) => kind === "company_write")!;
    const at = (base: string, method: string, rest: string) => ({ method, path: rest, baseUrl: `/api/companies/${C}/${base}` });
    for (const [base, rest] of [["export", "/"], ["exports", "/"], ["exports", "/preview"]]) {
      const restricted = wideGate(spec, { answer: restrictedIn(C) });
      expect(await restricted.send(C, at(base!, "POST", rest!)), `POST ${base}${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(restricted.asked).toEqual([{ actor: person, action: "company_scope:read", resource: { type: "company", companyId: C } }]);
      expect(await wideGate(spec, { answer: allowed }).send(C, at(base!, "POST", rest!)), `POST ${base}${rest}, allowed`).toEqual({ sent: [], nexts: 1 });
      expect(await wideGate(spec, { answer: restrictedIn(D) }).send(C, at(base!, "POST", rest!)), `POST ${base}${rest}, restricted elsewhere`).toEqual({ sent: [], nexts: 1 });
    }
    const fidelity = wideGate(spec, { answer: restrictedIn(C) });
    expect(await fidelity.send(C, at("export", "GET", "/fidelity"))).toEqual({ sent: [], nexts: 1 });
    expect(fidelity.asked).toEqual([]);    // The company import into the path's company (routes/companies.js:987 and :1003, membership for a
    // person; no replace there): its preview and apply refused to a restricted person.
    for (const rest of ["/preview", "/apply"]) {
      const restricted = wideGate(spec, { answer: restrictedIn(C) });
      expect(await restricted.send(C, at("imports", "POST", rest)), `POST imports${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(await wideGate(spec, { answer: allowed }).send(C, at("imports", "POST", rest)), `POST imports${rest}, allowed`).toEqual({ sent: [], nexts: 1 });
    }
  });

  // visibility-route-gate mounts the chat endpoint gate with api.use at /chat-endpoints/:kyoubeRef, which
  // Express matches as a prefix, as for a case.
  it("chat_endpoint: refuses every request under /chat-endpoints/<id>, each read and each write, the comment publication included", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.startsWith("/chat-endpoints"))).toEqual([["chat_endpoint", "/chat-endpoints/:kyoubeRef"]]);
    const under = (ref: string, method: string, rest: string) => ({ method, path: rest, baseUrl: `/api/chat-endpoints/${ref}`, originalUrl: `/api/chat-endpoints/${ref}${rest === "/" ? "" : rest}` });
    const spec = KINDS.find(({ kind }) => kind === "chat_endpoint")!;
    const { ref, rows } = spec.named(C);
    // Every GET routes/chat-channels.js serves under /chat-endpoints/:endpointId in 2026.1117.0 (:121-:560).
    const reads = ["/", "/github/configuration", "/github/reviews/r1", "/github/reviews", "/github/personal-connections", "/github/repositories", "/test-status", "/resources", "/principals", "/conversations", "/activity", "/conversations/c1/publications/p1/status"];
    for (const rest of reads) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(ref, under(ref, "GET", rest)), `GET ${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(made.asked).toEqual([{ actor: person, action: "company_scope:read", resource: { type: "company", companyId: C } }]);
      expect(await wideGate(spec, { rows, answer: allowed }).send(ref, under(ref, "GET", rest)), `GET ${rest}, allowed`).toEqual({ sent: [], nexts: 1 });
    }
    // Every write routes/chat-channels.js serves under /chat-endpoints/:endpointId in 2026.1117.0
    // (:141-:544). POST …/conversations/:id/publications with a commentId answers the comment's body and
    // posts it to the external chat, checking only membership in the endpoint's company (:544-558).
    const writes: Array<[string, string]> = [
      ["POST", "/slack/managed/authorize"], ["POST", "/slack/managed/provision"], ["POST", "/slack/test-message"], ["POST", "/slack/registration"],
      ["POST", "/slack/install"], ["POST", "/slack/resume"], ["PUT", "/github/configuration"], ["POST", "/github/verify"], ["PUT", "/github/progress"],
      ["POST", "/github/identity"], ["POST", "/github/people/lookup"], ["POST", "/github/registration"], ["POST", "/github/registration/restart"],
      ["PUT", "/github/draft"], ["POST", "/github/setup"], ["POST", "/github/identity/start"], ["POST", "/github/identity/confirm"], ["POST", "/github/app"],
      ["POST", "/github/repositories/refresh"], ["PUT", "/github/repositories/access"], ["PATCH", "/"], ["POST", "/photon/inspect"], ["POST", "/setup"],
      ["POST", "/setup-secret"], ["POST", "/test"], ["POST", "/finish"], ["PUT", "/resources"], ["POST", "/principals/p1/link-intent"],
      ["DELETE", "/principals/p1/link"], ["POST", "/deliveries/d1/replay"], ["POST", "/publications/p1/replay"], ["POST", "/publications/p1/resolve"],
      ["POST", "/actions/a1/resolve"], ["POST", "/conversations/c1/publications"],
    ];
    for (const [method, rest] of writes) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(ref, under(ref, method, rest)), `${method} ${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(made.asked).toEqual([{ actor: person, action: "company_scope:read", resource: { type: "company", companyId: C } }]);
      expect(await wideGate(spec, { rows, answer: allowed }).send(ref, under(ref, method, rest)), `${method} ${rest}, allowed`).toEqual({ sent: [], nexts: 1 });
    }
  });

  // visibility-route-gate mounts the approval gate with api.use at /approvals/:kyoubeRef, which Express
  // matches as a prefix, as for a case.
  it("approval: refuses a restricted person every request under /approvals/<id>, deciding and commenting included", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.startsWith("/approvals"))).toEqual([["approval", "/approvals/:kyoubeRef"]]);
    const under = (ref: string, method: string, rest: string) => ({ method, path: rest, baseUrl: `/api/approvals/${ref}` });
    const spec = KINDS.find(({ kind }) => kind === "approval")!;
    const { ref, rows } = spec.named(C);
    // Every route routes/approvals.js serves under /approvals/:id in 2026.1117.0: the reads (already
    // refused by the core's company_scope:read, :138) and the decisions and comments, which find the
    // approval with membership alone (requireApprovalAccess, :130; resubmit :413; comments :443-470).
    for (const [method, rest] of [["GET", "/"], ["GET", "/issues"], ["POST", "/approve"], ["POST", "/reject"], ["POST", "/request-revision"], ["POST", "/resubmit"], ["GET", "/comments"], ["POST", "/comments"]] as Array<[string, string]>) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(ref, under(ref, method, rest)), `${method} ${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(made.asked).toEqual([{ actor: person, action: "company_scope:read", resource: { type: "company", companyId: C } }]);
      expect(made.calls).toEqual([["approval", ref]]);
      expect(await wideGate(spec, { rows, answer: allowed }).send(ref, under(ref, method, rest)), `${method} ${rest}, allowed`).toEqual({ sent: [], nexts: 1 });
      expect(await wideGate(spec, { rows, answer: restrictedIn(D) }).send(ref, under(ref, method, rest)), `${method} ${rest}, restricted elsewhere`).toEqual({ sent: [], nexts: 1 });
    }
  });

  it("routine and routine_trigger: refuse a restricted person every request under /routines/<id> and /routine-triggers/<id>, and the company's routine list and its create", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => /routine/.test(at))).toEqual([
      ["company", "/companies/:kyoubeCompanyId/routines"],
      ["company_write", "/companies/:kyoubeCompanyId/routines"],
      ["routine", "/routines/:kyoubeRef"],
      ["routine_trigger", "/routine-triggers/:kyoubeRef"],
      // A built-in agent's routine (routes/built-in-agents.js), refused in the company-wide test above.
      ["company_write", "/companies/:kyoubeCompanyId/built-in-agents/:kyoubeKey/routines"],
    ]);
    // Every route routes/routines.js serves under /routines/:id and /routine-triggers/:id in
    // 2026.1117.0 (:184-:584), each finding the routine with membership alone (:104-117, getAccessibleResource).
    const served: Array<[string, string, string]> = [
      ["routine", "GET", "/"], ["routine", "PATCH", "/"], ["routine", "GET", "/revisions"], ["routine", "POST", "/revisions/r1/restore"],
      ["routine", "GET", "/description/annotations"], ["routine", "POST", "/description/annotations"], ["routine", "GET", "/description/annotations/t1"],
      ["routine", "PATCH", "/description/annotations/t1"], ["routine", "POST", "/description/annotations/t1/comments"], ["routine", "GET", "/runs"],
      ["routine", "POST", "/run"], ["routine", "POST", "/triggers"],
      // New in 2026.1207.0 (:411-412): a reaction on a description annotation's comment.
      ["routine", "PUT", "/description/annotations/t1/comments/c1/reactions/thumbs_up"], ["routine", "DELETE", "/description/annotations/t1/comments/c1/reactions/thumbs_up"],
      ["routine_trigger", "PATCH", "/"], ["routine_trigger", "DELETE", "/"], ["routine_trigger", "POST", "/rotate-secret"],
    ];
    for (const [kind, method, rest] of served) {
      const spec = KINDS.find((each) => each.kind === kind)!;
      const { ref, rows } = spec.named(C);
      const req = { method, path: rest };
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(ref, req), `${kind} ${method} ${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(made.calls).toEqual([[kind, ref]]);
      expect(await wideGate(spec, { rows, answer: allowed }).send(ref, req), `${kind} ${method} ${rest}, allowed`).toEqual({ sent: [], nexts: 1 });
    }
    // The public trigger fire (POST /routine-triggers/public/:publicId/fire) is a webhook: no board actor,
    // and "public" names no row, so a person's request goes on to the core.
    const trigger = KINDS.find(({ kind }) => kind === "routine_trigger")!;
    const made = wideGate(trigger, { answer: restrictedIn(C) });
    expect(await made.send("public", { method: "POST", path: "/p1/fire" })).toEqual({ sent: [], nexts: 1 });
    expect(await made.send(ROW, { method: "POST", path: "/fire", actor: { type: "none" } })).toEqual({ sent: [], nexts: 1 });
    expect(made.calls).toEqual([]);
  });

  it("status_card: refuses a restricted person every request under /status-cards/<id>, and the company's status cards and their create", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => /status-cards/.test(at))).toEqual([
      ["company", "/companies/:kyoubeCompanyId/status-cards"],
      ["company_write", "/companies/:kyoubeCompanyId/status-cards"],
      ["status_card", "/status-cards/:kyoubeRef"],
    ]);
    // Every route routes/status-cards.js serves under /status-cards/:id in 2026.1117.0 (:174-:298).
    const spec = KINDS.find(({ kind }) => kind === "status_card")!;
    const { ref, rows } = spec.named(C);
    for (const [method, rest] of [["GET", "/"], ["PATCH", "/"], ["DELETE", "/"], ["GET", "/updates"], ["GET", "/summary-revisions"], ["POST", "/recompile"], ["POST", "/refresh"], ["GET", "/dry-run"], ["PUT", "/query"], ["PUT", "/summary"]] as Array<[string, string]>) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(ref, { method, path: rest }), `${method} ${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(made.calls).toEqual([["status_card", ref]]);
      expect(await wideGate(spec, { rows, answer: allowed }).send(ref, { method, path: rest }), `${method} ${rest}, allowed`).toEqual({ sent: [], nexts: 1 });
    }
  });

  it("agent_runtime: refuses a restricted person an agent's task sessions, runtime state and session reset, and nothing else under /agents/<id>", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    // Exactly these two sub-paths: the agent's page, its other routes and the agents list stay as the core has them.
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.startsWith("/agents"))).toEqual([
      ["agent_runtime", "/agents/:kyoubeRef/task-sessions"],
      ["agent_runtime", "/agents/:kyoubeRef/runtime-state"],
    ]);
    const spec = KINDS.find(({ kind }) => kind === "agent_runtime")!;
    const { ref, rows } = spec.named(C);
    for (const [method, rest] of [["GET", "/"], ["POST", "/reset-session"]] as Array<[string, string]>) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(ref, { method, path: rest }), `${method} ${rest}`).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(made.asked).toEqual([{ actor: person, action: "company_scope:read", resource: { type: "company", companyId: C } }]);
      expect(await wideGate(spec, { rows, answer: allowed }).send(ref, { method, path: rest })).toEqual({ sent: [], nexts: 1 });
    }
  });

  it("secret_usage: refuses a restricted person a secret's usage, reads only, and nothing else under /secrets/<id>", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    // Only the usage: the secret's own record, rotation, access events and the company's list of
    // secrets stay as the core has them.
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.includes("secrets/"))).toEqual([["secret_usage", "/secrets/:kyoubeRef/usage"]]);
  });

  it("agent_runtime: reads the agent ref as the core does: an id when it passes the core's UUID test once trimmed, a shortname in the companyId query's company otherwise", async () => {
    const spec = KINDS.find(({ kind }) => kind === "agent_runtime")!;
    const rows = { [ROW]: [C] };
    // An id in either case, with spaces the core trims: looked up, in the canonical spelling.
    for (const spelling of [ROW, ROW.toUpperCase(), ` ${ROW} `]) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(spelling), spelling).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(made.calls).toEqual([["agent_runtime", ROW]]);
    }
    // A shortname (or an id the core does not read as one) is resolved by the core only in the company
    // the companyId query names, trimmed (resolveCompanyIdForAgentReference): asked company scope there,
    // without a lookup.
    for (const shortname of ["ceo", `{${ROW}}`, ROW.replaceAll("-", "")]) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(shortname, { query: { companyId: ` ${C.toUpperCase()} ` } }), shortname).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
      expect(made.asked).toEqual([{ actor: person, action: "company_scope:read", resource: { type: "company", companyId: C } }]);
      expect(made.calls).toEqual([]);
      expect(await wideGate(spec, { rows, answer: restrictedIn(D) }).send(shortname, { query: { companyId: C } })).toEqual({ sent: [], nexts: 1 });
      // Without the query (or with one the core does not read: repeated, empty, not a UUID) the core
      // answers 422 or refuses the company itself.
      for (const query of [{}, { companyId: [C, D] }, { companyId: " " }, { companyId: "acme" }]) {
        const without = wideGate(spec, { rows, answer: restrictedIn(C) });
        expect(await without.send(shortname, { query }), `${shortname} ${JSON.stringify(query)}`).toEqual({ sent: [], nexts: 1 });
        expect(without.asked).toEqual([]);
      }
    }
    // An agent of a company where the person is not restricted, or no agent: on to the core.
    expect(await wideGate(spec, { rows, answer: restrictedIn(D) }).send(ROW)).toEqual({ sent: [], nexts: 1 });
    expect(await wideGate(spec, { rows: {}, answer: restrictedIn(C) }).send(ROW)).toEqual({ sent: [], nexts: 1 });
  });

  it("tool_connection: refuses when any connection a uid names is in a company where the person is restricted, as a uid is unique only within a company", async () => {
    const spec = KINDS.find(({ kind }) => kind === "tool_connection")!;
    const uid = "github/main-5555eeee";
    const made = wideGate(spec, { rows: { [uid]: [D, C] }, answer: restrictedIn(C) });
    expect(await made.send(uid)).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
    expect(made.asked.map(({ resource }) => resource.companyId).sort()).toEqual([C, D].sort());
  });

  it("refuses every spelling of an id the core reads as that row, through the core lookups", async () => {
    const tables = {
      issues: { id: "issues.id", identifier: "issues.identifier" },
      projects: { id: "projects.id" },
      toolConnections: { id: "tool_connections.id", uid: "tool_connections.uid", companyId: "tool_connections.company_id" },
      cases: { id: "cases.id", identifier: "cases.identifier", companyId: "cases.company_id" },
      chatEndpoints: { id: "chat_endpoints.id", companyId: "chat_endpoints.company_id" },
      approvals: { id: "approvals.id", companyId: "approvals.company_id" },
      routines: { id: "routines.id", companyId: "routines.company_id" },
      routineTriggers: { id: "routine_triggers.id", companyId: "routine_triggers.company_id" },
      statusCards: { id: "status_cards.id", companyId: "status_cards.company_id" },
      agents: { id: "agents.id", companyId: "agents.company_id" },
      companySecrets: { id: "company_secrets.id", companyId: "company_secrets.company_id" },
      responsibilities: { id: "responsibilities.id", companyId: "responsibilities.company_id" },
      responsibilityAreas: { id: "responsibility_areas.id", companyId: "responsibility_areas.company_id" },
      responsibilityDashboardVersions: { id: "responsibility_dashboard_versions.id", companyId: "responsibility_dashboard_versions.company_id" },
    };
    // Only the id lookup of the canonical id finds a row, as in Postgres.
    const db = { select: () => ({ from: () => ({ where: async (where: { eq: [string, string] }) => (where.eq[0].endsWith(".id") && where.eq[1] === ROW ? [{ companyId: C }] : []) }) }) };
    const lookups = coreLookups({ db, tables, ops: { eq: (column: unknown, value: unknown) => ({ eq: [column, value] }) } });
    for (const spec of LOOKED_UP) {
      const gate = routeGate({ decide: async (input: { action: string; resource: Record<string, unknown> }) => restrictedIn(C)(input) as never, ...lookups });
      for (const spelling of [ROW, ...respell(ROW)]) {
        const { res, next, sent } = exchange();
        await gate(spec.kind as never, { actor: person, method: spec.method, params: spec.params(spelling), query: {} } as never, res, next);
        // The core reads a tool connection ref by id only when it passes its own UUID test, hyphenated in
        // either case (services/tool-access.js getConnectionRow), and as a uid otherwise, which finds
        // nothing here; an agent ref likewise (routes/agents.js normalizeAgentReference), as a shortname
        // otherwise, which needs a companyId query this request has not. Every other kind's row is read
        // in any spelling Postgres reads.
        const readById = (spec.kind !== "tool_connection" && spec.kind !== "agent_runtime") || /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(spelling);
        expect(sent, `${spec.kind} ${spelling}`).toEqual(readById ? [{ status: 403, body: { error: spec.refused } }] : []);
        expect(next.mock.calls.length, `${spec.kind} ${spelling}`).toBe(readById ? 0 : 1);
      }
    }
  });

  it("refuses exactly the people the decision refuses company scope: restricted operators and viewers in a need-to-know company, nobody else", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vis-gate-wide-"));
    _internals.setReader(createPolicyReader({ dir, checkMs: 0 }));
    const groups = [{ seesAll: true, members: ["boss"], projects: [] }, { seesAll: false, members: ["ann", "vic"], projects: ["p1"] }];
    await writePolicyFiles({ dir, index: compileIndex([{ companyId: C, mode: "need_to_know" }, { companyId: D, mode: "open" }], "x"), companies: [compileCompanyPolicy({ companyId: C, mode: "need_to_know", groups, writtenAt: "x" })!] });
    const roles: Record<string, string> = { ann: "operator", vic: "viewer", boss: "operator", own: "owner", adm: "admin" };
    const helpers = { getActiveMembership: async (_companyId: string, _type: string, userId: string) => (userId in roles ? { membershipRole: roles[userId] } : null), db: {}, tables: { issues: {} }, ops: {} };
    // The core's decision as the patch makes it: KyoubeAI's denial first, otherwise the core's own allow for a member.
    const decide = async ({ actor, action, resource }: { actor: unknown; action: string; resource: Record<string, unknown> }) => {
      const denial = await decideBoard({ actor: actor as never, action, resource, companyId: resource.companyId as string, helpers: helpers as never });
      return (denial ? { allowed: false, ...denial } : allowed()) as never;
    };
    const people: Array<[string, string, "refused" | "next"]> = [["ann", C, "refused"], ["vic", C, "refused"], ["boss", C, "next"], ["own", C, "next"], ["adm", C, "next"], ["ann", D, "next"], ["vic", D, "next"], ["stranger", C, "next"]];
    for (const spec of KINDS) {
      for (const [userId, companyId, expected] of people) {
        const { ref, rows } = spec.named(companyId);
        const gate = routeGate({ decide, findIssues: async () => [], findProjects: async () => [], ...spec.lookups(rows, []) });
        const { res, next, sent } = exchange();
        await gate(spec.kind as never, { actor: { type: "board", userId }, method: spec.method, params: spec.params(ref), query: {}, ...(spec.extra ?? {}) } as never, res, next);
        expect(next.mock.calls.length === 1 ? "next" : sent, `${spec.kind} ${userId} in ${companyId === C ? "C" : "D"}`).toEqual(expected === "next" ? "next" : [{ status: 403, body: { error: spec.refused } }]);
      }
    }
  });

  it("company and company_write: refuse a restricted person in a need-to-know company the 2026.1207.0 headless API's company-wide reads and writes, the Inbox's run history and the assigned-work invariant, and pass owners, admins and a person in an open company", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    // Each route of core 2026.1207.0 that shows or changes tasks with membership and the core's own
    // private-task SQL alone, as Express hands it to the entry mounted in front of it: the method, the
    // entry and the rest of the path under it.
    const routes: Array<[string, string, string, string]> = [
      // routes/headless-queues-events.js: the event stream and its long poll, filtered only by the core's private-task check.
      ["GET", "company", "/companies/:kyoubeCompanyId/events", "/stream"],
      ["GET", "company", "/companies/:kyoubeCompanyId/events", "/wait"],
      // routes/headless-channels-schemas.js: channels with their task counts, members and threads of tasks; creating
      // and changing one (which dispatches its pool), its members, and posting a task into it.
      ["GET", "company", "/companies/:kyoubeCompanyId/channels", "/"],
      ["GET", "company", "/companies/:kyoubeCompanyId/channels", "/members"],
      ["GET", "company", "/companies/:kyoubeCompanyId/channels", "/threads"],
      ["POST", "company_write", "/companies/:kyoubeCompanyId/channels", "/"],
      ["PATCH", "company_write", "/companies/:kyoubeCompanyId/channels", "/"],
      ["POST", "company_write", "/companies/:kyoubeCompanyId/channels", "/members"],
      ["DELETE", "company_write", "/companies/:kyoubeCompanyId/channels", "/members"],
      ["POST", "company_write", "/companies/:kyoubeCompanyId/channels", "/posts"],
      // routes/headless-queues-events.js: scheduled messages and their targets; scheduling and cancelling one.
      ["GET", "company", "/companies/:kyoubeCompanyId/schedules", "/"],
      ["POST", "company_write", "/companies/:kyoubeCompanyId/schedules", "/"],
      ["DELETE", "company_write", "/companies/:kyoubeCompanyId/schedules", "/s1"],
      // routes/headless-queues-events.js: claiming the next ready task of a queue.
      ["POST", "company_write", "/companies/:kyoubeCompanyId/tasks/claim", "/"],
      // routes/headless-channels-schemas.js: creating tasks in a batch, whose needs name other tasks.
      ["POST", "company_write", "/companies/:kyoubeCompanyId/issues/batch", "/"],
      // routes/attention.js:70-91: the Inbox's run history.
      ["GET", "company", "/companies/:kyoubeCompanyId/attention/run-history", "/"],
      // routes/agents.js:6222-6228: the assigned-work invariant.
      ["GET", "company", "/companies/:kyoubeCompanyId/assigned-work-invariant", "/"],
    ];
    for (const [, kind, at] of routes) expect(ROUTE_GATE_PATHS as Array<[string, string]>, `${kind} ${at}`).toContainEqual([kind, at]);
    const dir = await mkdtemp(path.join(os.tmpdir(), "vis-gate-headless-"));
    _internals.setReader(createPolicyReader({ dir, checkMs: 0 }));
    const groups = [{ seesAll: true, members: ["boss"], projects: [] }, { seesAll: false, members: ["ann", "vic"], projects: ["p1"] }];
    await writePolicyFiles({ dir, index: compileIndex([{ companyId: C, mode: "need_to_know" }, { companyId: D, mode: "open" }], "x"), companies: [compileCompanyPolicy({ companyId: C, mode: "need_to_know", groups, writtenAt: "x" })!] });
    const roles: Record<string, string> = { ann: "operator", vic: "viewer", boss: "operator", own: "owner", adm: "admin" };
    const helpers = { getActiveMembership: async (_companyId: string, _type: string, userId: string) => (userId in roles ? { membershipRole: roles[userId] } : null), db: {}, tables: { issues: {} }, ops: {} };
    const decide = async ({ actor, action, resource }: { actor: unknown; action: string; resource: Record<string, unknown> }) => {
      const denial = await decideBoard({ actor: actor as never, action, resource, companyId: resource.companyId as string, helpers: helpers as never });
      return (denial ? { allowed: false, ...denial } : allowed()) as never;
    };
    const gate = routeGate({ decide, findIssues: async () => [], findProjects: async () => [] });
    const people: Array<[string, string, "refused" | "next"]> = [["ann", C, "refused"], ["vic", C, "refused"], ["boss", C, "next"], ["own", C, "next"], ["adm", C, "next"], ["ann", D, "next"], ["vic", D, "next"]];
    for (const [method, kind, at, rest] of routes) {
      for (const [userId, companyId, expected] of people) {
        const { res, next, sent } = exchange();
        await gate(kind as never, { actor: { type: "board", userId }, method, params: { kyoubeCompanyId: companyId }, path: rest, query: {}, baseUrl: `/api${at.replace(":kyoubeCompanyId", companyId)}` } as never, res, next);
        const answer = next.mock.calls.length === 1 ? "next" : sent;
        expect(answer, `${method} ${at}${rest} for ${userId} in ${companyId === C ? "C" : "D"}`).toEqual(expected === "next" ? "next" : [{ status: 403, body: { error: GATE_REFUSED[kind as keyof typeof GATE_REFUSED].error } }]);
      }
    }
  });

  it("headless_issue_list: judges only a task list the headless API answers (a headless-shaped query at the list itself, from anyone but an MCP OAuth client), and passes every other request under the path on, unlooked-at", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([kind]) => kind === "headless_issue_list")).toEqual([["headless_issue_list", "/companies/:kyoubeCompanyId/issues"]]);
    const spec = KINDS.find(({ kind }) => kind === "headless_issue_list")!;
    const refused = { sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 };
    // routes/headless-channels-schemas.js:900-906: each of these queries makes the headless API answer the list
    // (a label is read as the core's toStringArray reads it, :18-26: every string, split on commas).
    for (const query of [{ headless: "1" }, { headless: "true" }, { ready: "true" }, { ready: "" }, { after: "x" }, { assignee: "me" }, { project: "p" }, { label: "kind=bug" }, { label: ["bug", "kind=bug"] }, { label: "bug, kind=bug" }]) {
      const made = wideGate(spec, { answer: restrictedIn(C) });
      expect(await made.send(C, { query }), JSON.stringify(query)).toEqual(refused);
      expect(made.asked).toEqual([{ actor: person, action: "company_scope:read", resource: { type: "company", companyId: C } }]);
      expect(await wideGate(spec, { answer: allowed }).send(C, { query }), `${JSON.stringify(query)}, allowed`).toEqual({ sent: [], nexts: 1 });
      expect(await wideGate(spec, { answer: restrictedIn(D) }).send(C, { query }), `${JSON.stringify(query)}, restricted elsewhere`).toEqual({ sent: [], nexts: 1 });
    }
    // Everything the headless API passes on to the core's own list (routes/issues.js), which asks the
    // decision about each task, and every other route under the path.
    const passed: Array<Record<string, unknown>> = [
      { query: {} },
      { query: { headless: "0" } },
      { query: { headless: "yes" } },
      { query: { label: "bug" } },
      { query: { label: ["bug", 3] } },
      { query: { status: "todo", q: "plan", limit: "5" } },
      { query: { headless: "1" }, actor: { ...person, source: "mcp_oauth" } },
      { query: { headless: "1" }, path: "/batch" },
      { query: { headless: "1" }, path: "/labels" },
      { query: { headless: "1" }, method: "POST" },
    ];
    for (const req of passed) {
      const made = wideGate(spec, { answer: restrictedIn(C) });
      expect(await made.send(C, req), JSON.stringify(req)).toEqual({ sent: [], nexts: 1 });
      expect(made.asked).toEqual([]);
    }
  });

  it("is answered the same way by the patch while this module cannot be loaded: its copy of every kind's answer matches the gate's", async () => {
    // visibility-route-gate carries its own copy (ROUTE_GATE_FALLBACK in docker/core-patches/patches.mjs).
    const { ROUTE_GATE_FALLBACK, ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const gateAnswers: Record<string, { status: number; error: string }> = Object.fromEntries([
      ...Object.entries(GATE_NOT_FOUND).map(([kind, body]) => [kind, { status: 404, error: body.error }]),
      ...Object.entries(GATE_REFUSED).map(([kind, body]) => [kind, { status: 403, error: body.error }]),
    ]);
    expect(ROUTE_GATE_FALLBACK).toEqual(gateAnswers);
    expect([...new Set((ROUTE_GATE_PATHS as Array<[string, string]>).map(([kind]) => kind))].sort()).toEqual(Object.keys(gateAnswers).sort());
    for (const spec of KINDS) expect(GATE_REFUSED[spec.kind as keyof typeof GATE_REFUSED], spec.kind).toEqual({ error: spec.refused });
    expect(GATE_NOT_FOUND).toEqual({ issue: { error: "Issue not found" }, project: { error: "Project not found" }, tool_run: { error: "Run not found" }, run_request: { error: "Heartbeat run not found" }, environment_lease: { error: "Environment lease not found" }, decision: { error: "Decision not found" }, decision_source: { error: "Attention source not found" }, feedback_trace: { error: "Feedback trace not found" }, mcp_app_task: { error: "Task not found" }, mcp_app_tool_call: { error: "Task not found" } });
    expect(GATE_REFUSED.environment_lease_list).toEqual({ error: "Environment leases are outside this actor's authorization boundary" });
  });
});

/** The ROUTE_GATE_PATHS entries Express runs for a request path, in mount order, with their params and the path under them. */
function mountedFor(entries: Array<[string, string]>, requestPath: string): Array<[string, Record<string, string>, string]> {
  const asked = requestPath.split("/").filter(Boolean);
  return entries.flatMap(([kind, at]): Array<[string, Record<string, string>, string]> => {
    const parts = at.split("/").filter(Boolean);
    if (parts.length > asked.length) return [];
    const params: Record<string, string> = {};
    for (const [index, part] of parts.entries()) {
      if (part.startsWith(":")) params[part.slice(1)] = decodeURIComponent(asked[index]!);
      else if (part.toLowerCase() !== asked[index]!.toLowerCase()) return [];
    }
    return [[kind, params, "/" + asked.slice(parts.length).join("/")]];
  });
}

/** What the gates mounted in front of the route answer, in mount order: the first refusal, or "core". */
async function throughGates(gate: ReturnType<typeof routeGate>, entries: Array<[string, string]>, req: Record<string, unknown>, requestPath: string) {
  for (const [kind, params, under] of mountedFor(entries, requestPath)) {
    const { res, next, sent } = exchange();
    await gate(kind as never, { ...req, params, path: under, query: {} } as never, res, next);
    if (next.mock.calls.length !== 1) return sent;
  }
  return "core";
}

describe("routeGate on the headless task actions", () => {
  // Core 2026.1207.0's headless API acts on one task by its id or identifier (routes/headless-queues-events.js
  // resolveIssueAndActor, :78-95, and routes/headless-channels-schemas.js:255-265) and answers a ref it
  // cannot resolve with `Issue '<ref>' not found` (services/headless-common.js:623-625; the queue's
  // actions a task of a company the person is not in too, headless-queues-events.js:83-88), where the
  // issue gate answers a hidden task with `Issue not found`. None of them falls through to routes/issues.js.
  const ROUTES: Array<[string, string]> = [
    ["POST", "/claim/renew"],
    ["POST", "/claim/release"],
    ["POST", "/claim/complete"],
    ["POST", "/claim/fail"],
    ["POST", "/assign"],
    ["POST", "/handoff"],
    ["POST", "/cancel"],
    ["POST", "/reopen"],
    ["GET", "/dependencies"],
    ["POST", "/dependencies"],
    ["POST", "/ask"],
    ["POST", "/confirm"],
    ["POST", "/approve"],
    ["POST", "/reject"],
    ["PATCH", "/kv-labels"],
  ];
  const REFUSED = [{ status: 403, body: { error: "Headless task actions are outside this actor's authorization boundary" } }];

  it("is mounted in front of the issue gate on each of the 15 routes, and judges exactly the methods they answer", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const entries = ROUTE_GATE_PATHS as Array<[string, string]>;
    for (const [method, rest] of ROUTES) {
      const [first] = mountedFor(entries, `/issues/PAP-1${rest}`);
      expect(first?.[0], `${method} ${rest}`).toBe("headless_issue_action");
      expect(judgesMethod("headless_issue_action" as never, method), `${method} ${rest}`).toBe(true);
    }
    // The three task actions that reach a route named on ROUTES twice (claim/*, dependencies) are one entry each.
    expect(entries.filter(([kind]) => kind === "headless_issue_action").map(([, at]) => at)).toEqual(["/issues/:kyoubeRef/claim", "/issues/:kyoubeRef/assign", "/issues/:kyoubeRef/handoff", "/issues/:kyoubeRef/cancel", "/issues/:kyoubeRef/reopen", "/issues/:kyoubeRef/dependencies", "/issues/:kyoubeRef/ask", "/issues/:kyoubeRef/confirm", "/issues/:kyoubeRef/approve", "/issues/:kyoubeRef/reject", "/issues/:kyoubeRef/kv-labels"]);
    expect(entries.findIndex(([kind]) => kind === "issue")).toBeGreaterThan(entries.map(([kind]) => kind).lastIndexOf("headless_issue_action"));
    expect(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].filter((method) => judgesMethod("headless_issue_action" as never, method))).toEqual(["GET", "HEAD", "POST", "PATCH"]);
  });

  it("refuses a person restricted in the task's company every one of them with one answer, whether the ref names a task they may see, a hidden one, one of a company not theirs or none, and leaves owners, admins, people the decision does not restrict and an open company's people to the core", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const E = "55555555-5555-4555-8555-555555555555"; // a company none of these people is in
    const dir = await mkdtemp(path.join(os.tmpdir(), "vis-gate-headless-task-"));
    _internals.setReader(createPolicyReader({ dir, checkMs: 0 }));
    const groups = [{ seesAll: true, members: ["boss"], projects: [] }, { seesAll: false, members: ["ann", "vic", "mix"], projects: ["p1"] }];
    await writePolicyFiles({ dir, index: compileIndex([{ companyId: C, mode: "need_to_know" }, { companyId: D, mode: "open" }, { companyId: E, mode: "need_to_know" }], "x"), companies: [compileCompanyPolicy({ companyId: C, mode: "need_to_know", groups, writtenAt: "x" })!, compileCompanyPolicy({ companyId: E, mode: "need_to_know", groups, writtenAt: "x" })!] });
    // mix: restricted in C, an owner of open company D.
    const roles: Record<string, Record<string, string>> = { ann: { [C]: "operator", [D]: "operator" }, vic: { [C]: "viewer", [D]: "viewer" }, boss: { [C]: "operator" }, own: { [C]: "owner" }, adm: { [C]: "admin" }, mix: { [C]: "operator", [D]: "owner" } };
    const helpers = { getActiveMembership: async (companyId: string, _type: string, userId: string) => (roles[userId]?.[companyId] ? { membershipRole: roles[userId]![companyId] } : null), db: {}, tables: { issues: {} }, ops: {} };
    const decide = async ({ actor, action, resource }: { actor: unknown; action: string; resource: Record<string, unknown> }) => {
      const denial = await decideBoard({ actor: actor as never, action, resource, companyId: resource.companyId as string, helpers: helpers as never });
      return (denial ? { allowed: false, ...denial } : allowed()) as never;
    };
    const allowed = () => ({ allowed: true, reason: "allow_company_member" });
    const TASKS: Record<string, ReturnType<typeof issue>> = {
      "PAP-1": issue("aaaaaaaa-0000-4000-8000-000000000001", C, { projectId: "p1", parentId: null, assigneeUserId: null }), // ann may see it
      "PAP-2": issue(T_UUID, C, { projectId: "p2", parentId: null, assigneeUserId: null }), // hidden from ann
      "OPN-1": issue("aaaaaaaa-0000-4000-8000-000000000003", D, { projectId: "p9", parentId: null, assigneeUserId: null }),
      "OUT-1": issue("aaaaaaaa-0000-4000-8000-000000000004", E, { projectId: "p1", parentId: null, assigneeUserId: null }),
    };
    const findIssues = async (ref: string) => Object.entries(TASKS).filter(([identifier, task]) => identifier === ref.toUpperCase() || task.id === toCanonicalUuid(ref)).map(([, task]) => task);
    const gate = routeGate({ decide, findIssues, findProjects: async () => [] });
    const member = (userId: string, ...companyIds: string[]) => ({ type: "board", userId, companyIds });
    const cases: Array<[string, ReturnType<typeof member>, string[], "refused" | "core"]> = [
      ["ann, restricted in C", member("ann", C), ["PAP-1", "PAP-2", T_UUID, "PAP-404", "OUT-1", "OPN-1"], "refused"],
      ["vic, a restricted viewer in C", member("vic", C), ["PAP-1", "PAP-2", "PAP-404"], "refused"],
      ["mix, restricted in C, on C's tasks, another company's and none", member("mix", C, D), ["PAP-1", "PAP-2", "PAP-404", "OUT-1"], "refused"],
      ["mix, an owner of open D, on D's task", member("mix", C, D), ["OPN-1"], "core"],
      ["boss, who sees all of C", member("boss", C), ["PAP-1", "PAP-2", "PAP-404", "OUT-1"], "core"],
      ["an owner of C", member("own", C), ["PAP-1", "PAP-2", "PAP-404"], "core"],
      ["an admin of C", member("adm", C), ["PAP-1", "PAP-2", "PAP-404"], "core"],
      ["ann and vic in open D", member("ann", D), ["OPN-1", "PAP-404"], "core"],
      ["vic in open D", member("vic", D), ["OPN-1", "PAP-404"], "core"],
    ];
    for (const [who, actor, refs, expected] of cases) {
      for (const [method, rest] of ROUTES) {
        for (const ref of refs) {
          const answer = await throughGates(gate, ROUTE_GATE_PATHS, { actor, method }, `/issues/${encodeURIComponent(ref)}${rest}`);
          expect(answer, `${who}: ${method} /issues/${ref}${rest}`).toEqual(expected === "core" ? "core" : REFUSED);
        }
      }
    }
  });

  it("asks company scope in the companies of the tasks the ref names when every one is the person's, and in every company of theirs otherwise; a person of no company is asked nothing", async () => {
    const T2 = "aaaaaaaa-0000-4000-8000-000000000002";
    const cases: Array<[string, Array<ReturnType<typeof issue>>, unknown, string[]]> = [
      ["a task of theirs", [issue(T_UUID, C)], [C, D], [C]],
      ["tasks of two companies of theirs", [issue(T_UUID, C), issue(T2, D)], [D.toUpperCase(), C], [C, D]],
      ["no task", [], [C, D], [C, D]],
      ["a task of a company not theirs", [issue(T_UUID, "55555555-5555-4555-8555-555555555555")], [C], [C]],
      ["a task of theirs and one not", [issue(T_UUID, C), issue(T2, "55555555-5555-4555-8555-555555555555")], [C, D], [C, D]],
      ["a person of no company", [issue(T_UUID, C)], undefined, []],
      ["companyIds that are not ids", [], ["x", 3, null], []],
    ];
    for (const [what, issues, companyIds, scoped] of cases) {
      const { gate, asked, lookups } = gateWith({ issues, answer: () => ({ allowed: true, reason: "allow_company_member" }) });
      const { res, next, sent } = exchange();
      await gate("headless_issue_action" as never, { actor: { type: "board", userId: "ann", companyIds }, method: "POST", params: { kyoubeRef: " PAP-1 " }, path: "/" } as never, res, next);
      expect([sent, next.mock.calls.length], what).toEqual([[], 1]);
      expect(lookups, what).toEqual([["issue", "PAP-1", null]]);
      expect(asked.map(({ action, resource }) => [action, resource.companyId]).sort(), what).toEqual(scoped.map((companyId) => ["company_scope:read", companyId]).sort());
    }
  });

  it("refuses on a visibility denial in any company it asks, passes every other denial on, and leaves agents and the methods no route answers there to the core, unlooked-at", async () => {
    for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
      const { gate } = gateWith({ issues: [], answer: ({ resource }) => (resource.companyId === D ? { allowed: false, reason, explanation: "no" } : { allowed: true }) });
      const { res, next, sent } = exchange();
      await gate("headless_issue_action" as never, { actor: { type: "board", userId: "ann", companyIds: [C, D] }, method: "POST", params: { kyoubeRef: "PAP-9" }, path: "/" } as never, res, next);
      expect([sent, next.mock.calls.length], reason).toEqual([REFUSED, 0]);
    }
    for (const reason of ["deny_company_boundary", "deny_missing_grant"]) {
      const { gate } = gateWith({ issues: [issue(T_UUID, C)], answer: () => ({ allowed: false, reason, explanation: "no" }) });
      const { res, next, sent } = exchange();
      await gate("headless_issue_action" as never, { actor: { type: "board", userId: "ann", companyIds: [C] }, method: "POST", params: { kyoubeRef: T_UUID }, path: "/" } as never, res, next);
      expect([sent, next.mock.calls.length], reason).toEqual([[], 1]);
    }
    const hidden = () => ({ allowed: false, reason: "deny_kyoube_visibility", explanation: "no" });
    for (const req of [{ actor: { type: "agent", agentId: "a1", companyId: C }, method: "POST" }, { actor: { type: "board", userId: "ann", companyIds: [C] }, method: "PUT" }, { actor: { type: "board", userId: "ann", companyIds: [C] }, method: "DELETE" }, { actor: { type: "board", userId: "ann", companyIds: [C] }, method: "OPTIONS" }]) {
      const { gate, asked, lookups } = gateWith({ issues: [issue(T_UUID, C)], answer: hidden });
      const { res, next, sent } = exchange();
      await gate("headless_issue_action" as never, { ...req, params: { kyoubeRef: T_UUID }, path: "/" } as never, res, next);
      expect([sent, next.mock.calls.length, asked, lookups], JSON.stringify(req)).toEqual([[], 1, [], []]);
    }
  });

  it("answers 503 when the task lookup fails where need-to-know may be on, and goes on where it is off", async () => {
    const on = gateWith({ findIssues: failing, needToKnow: async () => true });
    const refusedNow = exchange();
    await on.gate("headless_issue_action" as never, { actor: { type: "board", userId: "ann", companyIds: [C] }, method: "POST", params: { kyoubeRef: "PAP-1" }, path: "/" } as never, refusedNow.res, refusedNow.next);
    expect([refusedNow.sent, refusedNow.next.mock.calls.length]).toEqual([[UNAVAILABLE], 0]);
    const off = gateWith({ findIssues: failing, needToKnow: async () => false });
    const passed = exchange();
    await off.gate("headless_issue_action" as never, { actor: { type: "board", userId: "ann", companyIds: [C] }, method: "POST", params: { kyoubeRef: "PAP-1" }, path: "/" } as never, passed.res, passed.next);
    expect([passed.sent, passed.next.mock.calls.length]).toEqual([[], 1]);
  });
});

/**
 * A need-to-know company C, an open company D and a need-to-know company E none of these people is in,
 * with the core's decision as the patch makes it (KyoubeAI's denial first, otherwise the core's own allow
 * for a member): boss sees all of C; ann (an operator), vic (a viewer) and mix (an operator in C, the owner
 * of D) see C's project p1 only; own and adm are C's owner and admin; ann and vic are D's operator and
 * viewer. PAP-1 is in p1, PAP-2 (T_UUID) in p2, OPN-1 in D and OUT-1 in E. `findIssues` reads a ref as
 * the core lookups do: an identifier upper-cased, an id in any spelling.
 */
async function needToKnowWorld(prefix: string) {
  const E = "55555555-5555-4555-8555-555555555555";
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  _internals.setReader(createPolicyReader({ dir, checkMs: 0 }));
  const groups = [{ seesAll: true, members: ["boss"], projects: [] }, { seesAll: false, members: ["ann", "vic", "mix"], projects: ["p1"] }];
  await writePolicyFiles({ dir, index: compileIndex([{ companyId: C, mode: "need_to_know" }, { companyId: D, mode: "open" }, { companyId: E, mode: "need_to_know" }], "x"), companies: [compileCompanyPolicy({ companyId: C, mode: "need_to_know", groups, writtenAt: "x" })!, compileCompanyPolicy({ companyId: E, mode: "need_to_know", groups, writtenAt: "x" })!] });
  const roles: Record<string, Record<string, string>> = { ann: { [C]: "operator", [D]: "operator" }, vic: { [C]: "viewer", [D]: "viewer" }, boss: { [C]: "operator" }, own: { [C]: "owner" }, adm: { [C]: "admin" }, mix: { [C]: "operator", [D]: "owner" } };
  const tasks: Record<string, ReturnType<typeof issue>> = {
    "PAP-1": issue("aaaaaaaa-0000-4000-8000-000000000001", C, { projectId: "p1", parentId: null, assigneeUserId: null }),
    "PAP-2": issue(T_UUID, C, { projectId: "p2", parentId: null, assigneeUserId: null }),
    "OPN-1": issue("aaaaaaaa-0000-4000-8000-000000000003", D, { projectId: "p9", parentId: null, assigneeUserId: null }),
    "OUT-1": issue("aaaaaaaa-0000-4000-8000-000000000004", E, { projectId: "p1", parentId: null, assigneeUserId: null }),
  };
  // The decision reads a task's project and parents as the core's drizzle would: column names, `eq` and `and` as predicates.
  type Row = Record<string, unknown>;
  const column = (name: string) => name;
  const db = { select: () => ({ from: () => ({ where: async (matches: (row: Row) => boolean) => Object.values(tasks).filter((task) => matches(task as Row)) }) }) };
  const ops = { eq: (name: string, value: unknown) => (row: Row) => row[name] === value, and: (...all: Array<(row: Row) => boolean>) => (row: Row) => all.every((each) => each(row)), inArray: () => () => false, sql: () => null };
  const columns = Object.fromEntries(["id", "companyId", "projectId", "parentId", "createdByUserId", "assigneeUserId", "responsibleUserId", "conversationUserId"].map((name) => [name, column(name)]));
  const helpers = { getActiveMembership: async (companyId: string, _type: string, userId: string) => (roles[userId]?.[companyId] ? { membershipRole: roles[userId]![companyId] } : null), db, tables: { issues: columns }, ops };
  const decide = async ({ actor, action, resource }: { actor: unknown; action: string; resource: Record<string, unknown> }) => {
    const denial = await decideBoard({ actor: actor as never, action, resource, companyId: resource.companyId as string, helpers: helpers as never });
    return (denial ? { allowed: false, ...denial } : { allowed: true, reason: "allow_company_member" }) as never;
  };
  const findIssues = async (ref: string) => Object.entries(tasks).filter(([identifier, task]) => identifier === ref.toUpperCase() || task.id === toCanonicalUuid(ref)).map(([, task]) => task);
  const member = (userId: string, ...companyIds: string[]) => ({ type: "board", userId, companyIds });
  return { decide, findIssues, member, tasks, E };
}

const STANDARD_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

describe("routeGate on an MCP app's views of a task", () => {
  // Core 2026.1207.0's MCP app views (routes/mcp-apps.js, mounted at app.js:914, after routes/issues.js and
  // routes/tool-access.js): `readableTask` (:25-49), a `use` on /issues/:issueId/mcp-app-views and
  // /issues/:issueId/tool-call-progress (:50-51), answers every method there `404 Task not found` for a
  // ref that is no UUID, a task it does not find, and a task the decision refuses issue:read (which the
  // visibility hook judges). A view's tool call (routes/tool-access.js:2209-2228, mounted first) answers
  // `404 View not found` where the task ref or the view ref fails its UUID test (UUID_PATTERN, :209) and
  // `404 Task not found` for a task it does not find. The issue gate alone answered a hidden task
  // `Issue not found`, so a hidden task read differently from a missing one.
  const V = "6666ffff-6666-4666-8666-66666666ffff";
  const CORE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const TASK_NOT_FOUND = [{ status: 404, body: { error: "Task not found" } }];
  const VIEW_NOT_FOUND = [{ status: 404, body: { error: "View not found" } }];
  /** The core's own answer for a task it does not find, for the request `method /issues/<ref><rest>`. */
  function coreMissing(method: string, ref: string, rest: string) {
    const toolCall = /^\/mcp-app-views\/([^/]+)\/tool-calls\/?$/i.exec(rest);
    if (method === "POST" && toolCall) return CORE_UUID.test(ref) && CORE_UUID.test(decodeURIComponent(toolCall[1]!)) ? TASK_NOT_FOUND : VIEW_NOT_FOUND;
    return TASK_NOT_FOUND;
  }
  // Every route under the two paths, and requests no route answers there, which readableTask answers too.
  const REQUESTS: Array<[string, string]> = [
    ["GET", "/mcp-app-views"],
    ["HEAD", "/mcp-app-views"],
    ["GET", `/mcp-app-views/${V}`],
    ["PUT", `/mcp-app-views/${V}/model-context`],
    ["POST", `/mcp-app-views/${V}/messages`],
    ["POST", `/mcp-app-views/${V}/tool-calls`],
    ["POST", `/mcp-app-views/${V}/tool-calls/`],
    ["post", `/MCP-APP-VIEWS/${V.toUpperCase()}/Tool-Calls`],
    ["POST", "/mcp-app-views/not-a-view/tool-calls"],
    ["GET", `/mcp-app-views/${V}/tool-calls`],
    ["POST", `/mcp-app-views/${V}/tool-calls/more`],
    ["DELETE", "/mcp-app-views"],
    ["PATCH", `/mcp-app-views/${V}`],
    ["GET", "/tool-call-progress"],
    ["POST", "/tool-call-progress"],
  ];

  it("is mounted in front of the issue gate, the tool call's entry first, and judges every method under the views and the progress, as readableTask answers each, and POST alone on a tool call", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const entries = ROUTE_GATE_PATHS as Array<[string, string]>;
    const at = (kind: string, where: string) => entries.findIndex(([each, path]) => each === kind && path === where);
    const toolCall = at("mcp_app_tool_call", "/issues/:kyoubeRef/mcp-app-views/:kyoubeViewRef/tool-calls");
    const views = at("mcp_app_task", "/issues/:kyoubeRef/mcp-app-views");
    const progress = at("mcp_app_task", "/issues/:kyoubeRef/tool-call-progress");
    expect([toolCall, views, progress].every((index) => index >= 0)).toBe(true);
    expect(toolCall).toBeLessThan(views);
    expect(Math.max(toolCall, views, progress)).toBeLessThan(at("issue", "/issues/:kyoubeRef"));
    for (const [method, rest] of REQUESTS) {
      const kinds = mountedFor(entries, `/issues/PAP-1${rest}`).map(([kind]) => kind);
      expect(kinds[0], `${method} ${rest}`).toMatch(/^mcp_app_/);
      expect(kinds, `${method} ${rest}`).toContain("issue");
    }
    expect(STANDARD_METHODS.filter((method) => judgesMethod("mcp_app_task" as never, method))).toEqual(STANDARD_METHODS);
    expect(STANDARD_METHODS.filter((method) => judgesMethod("mcp_app_tool_call" as never, method))).toEqual(["POST"]);
  });

  it("answers a person restricted in the task's company a hidden task exactly as the core answers a missing one, request for request, and leaves the tasks they may see, missing tasks, owners, admins, people who see all and an open company's people to the core", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const world = await needToKnowWorld("vis-gate-mcp-apps-");
    const gate = routeGate({ decide: world.decide, findIssues: world.findIssues, findProjects: async () => [] });
    const MISSING = "77777777-7777-4777-8777-777777777777";
    // Each hidden ref beside a missing ref of the same shape: the core answers by the shape before any lookup.
    const pairs: Array<[string, string]> = [["PAP-2", "PAP-404"], ["pap-2", "pap-404"], [T_UUID, MISSING], [T_UUID.toUpperCase(), MISSING.toUpperCase()], [`{${T_UUID}}`, `{${MISSING}}`]];
    for (const who of [world.member("ann", C), world.member("vic", C), world.member("mix", C, D)]) {
      for (const [method, rest] of REQUESTS) {
        for (const [hidden, missing] of pairs) {
          const label = `${who.userId}: ${method} /issues/${hidden}${rest}`;
          expect(await throughGates(gate, ROUTE_GATE_PATHS, { actor: who, method }, `/issues/${encodeURIComponent(missing)}${rest}`), `${label}, missing`).toBe("core");
          expect(await throughGates(gate, ROUTE_GATE_PATHS, { actor: who, method }, `/issues/${encodeURIComponent(hidden)}${rest}`), label).toEqual(coreMissing(method.toUpperCase(), missing, rest));
        }
        expect(await throughGates(gate, ROUTE_GATE_PATHS, { actor: who, method }, `/issues/PAP-1${rest}`), `${who.userId}: ${method} /issues/PAP-1${rest}`).toBe("core");
      }
    }
    const passed: Array<[ReturnType<typeof world.member>, string[]]> = [
      [world.member("boss", C), ["PAP-1", "PAP-2", T_UUID]],
      [world.member("own", C), ["PAP-1", "PAP-2", T_UUID]],
      [world.member("adm", C), ["PAP-1", "PAP-2", T_UUID]],
      [world.member("ann", D), ["OPN-1"]],
      [world.member("vic", D), ["OPN-1"]],
      [world.member("mix", C, D), ["OPN-1"]],
    ];
    for (const [who, refs] of passed) {
      for (const [method, rest] of REQUESTS) {
        for (const ref of refs) expect(await throughGates(gate, ROUTE_GATE_PATHS, { actor: who, method }, `/issues/${ref}${rest}`), `${who.userId}: ${method} /issues/${ref}${rest}`).toBe("core");
      }
    }
  });

  it("mcp_app_tool_call: judges POST at the tool call itself, answering View not found where either ref fails the core's UUID test and Task not found otherwise, and passes anything else under it on to the views' entry", async () => {
    const send = async (req: Record<string, unknown>) => {
      const { gate } = gateWith({ issues: [issue(T_UUID, C)], answer: hiddenFor("deny_kyoube_visibility") });
      const { res, next, sent } = exchange();
      await gate("mcp_app_tool_call" as never, { actor: person, query: {}, ...req } as never, res, next);
      return next.mock.calls.length === 1 ? "next" : sent;
    };
    expect(await send({ method: "POST", params: { kyoubeRef: T_UUID, kyoubeViewRef: V }, path: "/" })).toEqual(TASK_NOT_FOUND);
    expect(await send({ method: "post", params: { kyoubeRef: T_UUID.toUpperCase(), kyoubeViewRef: V.toUpperCase() }, path: "/" })).toEqual(TASK_NOT_FOUND);
    expect(await send({ method: "POST", params: { kyoubeRef: T_UUID, kyoubeViewRef: "not-a-view" }, path: "/" })).toEqual(VIEW_NOT_FOUND);
    expect(await send({ method: "POST", params: { kyoubeRef: "PAP-2", kyoubeViewRef: V }, path: "/" })).toEqual(VIEW_NOT_FOUND);
    // Postgres reads these spellings as the UUID; the core's test does not, and answers View not found before any lookup.
    for (const spelling of respell(T_UUID).filter((each) => !CORE_UUID.test(each))) expect(await send({ method: "POST", params: { kyoubeRef: spelling, kyoubeViewRef: V }, path: "/" }), spelling).toEqual(VIEW_NOT_FOUND);
    expect(await send({ method: "POST", params: { kyoubeRef: T_UUID, kyoubeViewRef: ` ${V}` }, path: "/" })).toEqual(VIEW_NOT_FOUND);
    for (const req of [{ method: "POST", path: "/more" }, { method: "GET", path: "/" }, { method: "PUT", path: "/" }, { method: "DELETE", path: "/" }, { method: "OPTIONS", path: "/" }]) {
      expect(await send({ ...req, params: { kyoubeRef: T_UUID, kyoubeViewRef: V } }), JSON.stringify(req)).toBe("next");
    }
  });

  it("leaves agents to the core unlooked-at, and answers 503 when the task lookup fails where need-to-know may be on and goes on where it is off", async () => {
    for (const kind of ["mcp_app_task", "mcp_app_tool_call"]) {
      const params = { kyoubeRef: T_UUID, kyoubeViewRef: V };
      const agent = gateWith({ issues: [issue(T_UUID, C)], answer: hiddenFor("deny_kyoube_visibility") });
      const byAgent = exchange();
      await agent.gate(kind as never, { actor: { type: "agent", agentId: "a1", companyId: C }, method: "POST", params, path: "/" } as never, byAgent.res, byAgent.next);
      expect([byAgent.sent, byAgent.next.mock.calls.length, agent.asked, agent.lookups], kind).toEqual([[], 1, [], []]);
      const on = gateWith({ findIssues: failing, needToKnow: async () => true });
      const refusedNow = exchange();
      await on.gate(kind as never, { actor: person, method: "POST", params, path: "/" } as never, refusedNow.res, refusedNow.next);
      expect([refusedNow.sent, refusedNow.next.mock.calls.length], kind).toEqual([[UNAVAILABLE], 0]);
      const off = gateWith({ findIssues: failing, needToKnow: async () => false });
      const passedOn = exchange();
      await off.gate(kind as never, { actor: person, method: "POST", params, path: "/" } as never, passedOn.res, passedOn.next);
      expect([passedOn.sent, passedOn.next.mock.calls.length], kind).toEqual([[], 1]);
    }
  });
});

describe("routeGate on the Responsibilities", () => {
  // Core 2026.1207.0's Responsibilities (experimental, off unless the instance's enableResponsibilities is
  // on; every route answers 404 "Responsibilities are not enabled" first while it is off). Their overviews,
  // summaries, runs, metrics and status reports read the tasks filed under a responsibility with the core's
  // own private-task SQL alone (issueReadSqlCondition, services/authorization.js:473-485), which need-to-know
  // does not reach, and a person files tasks by id. Under /issues/:id they find the task with the decision,
  // but only after the flag: while it is off the core answers a missing task "Responsibilities are not
  // enabled" where the issue gate answered a hidden one "Issue not found". A person restricted in the company
  // is refused every one of them, whatever the flag says.
  const R = "8888aaaa-8888-4888-8888-88888888aaaa";
  const A = "9999bbbb-9999-4999-8999-99999999bbbb";
  const VER = "aaaa1111-aaaa-4aaa-8aaa-aaaaaaaa1111";
  const I = "bbbb2222-bbbb-4bbb-8bbb-bbbbbbbb2222";
  const RESPONSIBILITIES = [{ status: 403, body: { error: "Responsibilities are outside this actor's authorization boundary" } }];
  const COMPANY = [{ status: 403, body: { error: "Company scope is outside this actor's authorization boundary" } }];
  const COMPANY_WRITE = [{ status: 403, body: { error: "Company-wide settings are outside this actor's authorization boundary" } }];
  // The routes under /issues/:id (responsibility-automation.js:113-282, responsibility-bars.js:148-238,
  // responsibility-dashboard.js:180-238).
  const TASK_ROUTES: Array<[string, string]> = [
    ["GET", "/automation-conversation"],
    ["POST", "/automation-conversation"],
    ["POST", "/automation-proposals"],
    ["POST", `/automation-proposals/${I}/accept`],
    ["POST", `/automation-proposals/${I}/decline`],
    ["POST", "/bar-proposals"],
    ["POST", `/bar-proposals/${I}/accept`],
    ["POST", `/bar-proposals/${I}/decline`],
    ["POST", "/dashboard-changes"],
    ["POST", `/dashboard-changes/${I}/accept`],
    ["POST", `/dashboard-changes/${I}/decline`],
  ];
  // The company's routes (responsibilities.js:207-218 and :523, responsibility-automation.js:105,
  // responsibility-status-reports.js:72, responsibility-summaries.js:51, responsibility-areas.js:78-85,
  // responsibility-dashboard.js:84-111), each with what a restricted person is answered.
  const companyRoutes = (companyId: string): Array<[string, string, unknown]> => [
    ["GET", `/companies/${companyId}/responsibilities`, COMPANY],
    ["POST", `/companies/${companyId}/responsibilities`, COMPANY_WRITE],
    ["GET", `/companies/${companyId}/responsibilities/automation`, COMPANY],
    ["GET", `/companies/${companyId}/responsibilities/status-reports`, COMPANY],
    ["GET", `/companies/${companyId}/responsibilities/summary`, COMPANY],
    ["GET", `/companies/${companyId}/responsibility-areas`, COMPANY],
    ["POST", `/companies/${companyId}/responsibility-areas`, COMPANY_WRITE],
    ["GET", `/companies/${companyId}/responsibility-dashboard`, COMPANY],
    ["GET", `/companies/${companyId}/responsibility-dashboard/versions`, COMPANY],
    ["POST", `/companies/${companyId}/responsibility-dashboard/conversation`, COMPANY_WRITE],
    ["GET", `/companies/${companyId}/responsibility-links/lookup`, COMPANY],
  ];
  // One responsibility's, area's and dashboard version's routes (responsibilities.js:258-459,
  // responsibility-bars.js:73-82, responsibility-metrics.js:68-119, responsibility-runs.js:43,
  // responsibility-status-reports.js:80-116, responsibility-summaries.js:63, responsibility-areas.js:113-134,
  // responsibility-dashboard.js:256).
  const ROW_ROUTES: Array<[string, string]> = [
    ["GET", `/responsibilities/${R}`],
    ["PATCH", `/responsibilities/${R}`],
    ["DELETE", `/responsibilities/${R}`],
    ["GET", `/responsibilities/${R}/bar-conversation`],
    ["POST", `/responsibilities/${R}/bar-conversation`],
    ["POST", `/responsibilities/${R}/delegate`],
    ["POST", `/responsibilities/${R}/file`],
    ["POST", `/responsibilities/${R}/unfile`],
    ["POST", `/responsibilities/${R}/links`],
    ["DELETE", `/responsibilities/${R}/links/l1`],
    ["GET", `/responsibilities/${R}/metrics`],
    ["PUT", `/responsibilities/${R}/metrics`],
    ["PATCH", `/responsibilities/${R}/metrics/m1`],
    ["DELETE", `/responsibilities/${R}/metrics/m1`],
    ["POST", `/responsibilities/${R}/metrics/m1/readings`],
    ["GET", `/responsibilities/${R}/runs`],
    ["GET", `/responsibilities/${R}/status-report`],
    ["POST", `/responsibilities/${R}/status-report`],
    ["POST", `/responsibilities/${R}/status-report/request`],
    ["GET", `/responsibilities/${R}/summary`],
    ["PATCH", `/responsibility-areas/${A}`],
    ["DELETE", `/responsibility-areas/${A}`],
    ["POST", `/responsibility-dashboard-versions/${VER}/restore`],
  ];
  /** A row lookup answering `companyId` for R, A and VER in their own kinds. */
  const rowsIn = (companyId: string) => ({ rowCompanies: async (kind: string, id: string) => ((kind === "responsibility" && id === R) || (kind === "responsibility_area" && id === A) || (kind === "responsibility_dashboard_version" && id === VER) ? [companyId] : []) });

  it("is mounted in front of the issue gate on the four task paths, and on the company's, one responsibility's, one area's and one dashboard version's paths, judging exactly the methods their routes answer", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const entries = ROUTE_GATE_PATHS as Array<[string, string]>;
    expect(entries.filter(([kind]) => kind === "responsibility_issue").map(([, at]) => at)).toEqual(["/issues/:kyoubeRef/automation-conversation", "/issues/:kyoubeRef/automation-proposals", "/issues/:kyoubeRef/bar-proposals", "/issues/:kyoubeRef/dashboard-changes"]);
    expect(entries.map(([kind]) => kind).lastIndexOf("responsibility_issue")).toBeLessThan(entries.findIndex(([kind]) => kind === "issue"));
    for (const [method, rest] of TASK_ROUTES) expect(mountedFor(entries, `/issues/PAP-1${rest}`)[0]?.[0], `${method} ${rest}`).toBe("responsibility_issue");
    for (const entry of [["company", "/companies/:kyoubeCompanyId/responsibilities"], ["company_write", "/companies/:kyoubeCompanyId/responsibilities"], ["company", "/companies/:kyoubeCompanyId/responsibility-areas"], ["company_write", "/companies/:kyoubeCompanyId/responsibility-areas"], ["company", "/companies/:kyoubeCompanyId/responsibility-dashboard"], ["company_write", "/companies/:kyoubeCompanyId/responsibility-dashboard"], ["company", "/companies/:kyoubeCompanyId/responsibility-links"], ["responsibility", "/responsibilities/:kyoubeRef"], ["responsibility_area", "/responsibility-areas/:kyoubeRef"], ["responsibility_dashboard_version", "/responsibility-dashboard-versions/:kyoubeRef"]]) {
      expect(entries, entry.join(" ")).toContainEqual(entry);
    }
    const judged = (kind: string) => STANDARD_METHODS.filter((method) => judgesMethod(kind as never, method));
    expect(judged("responsibility_issue")).toEqual(["GET", "HEAD", "POST"]);
    expect(judged("responsibility")).toEqual(STANDARD_METHODS);
    expect(judged("responsibility_area")).toEqual(["PATCH", "DELETE"]);
    expect(judged("responsibility_dashboard_version")).toEqual(["POST"]);
  });

  it("refuses a person restricted in the task's company every task route with one answer, whether the ref names a task they may see, a hidden one, one of a company not theirs or none, and leaves owners, admins, people who see all and an open company's people to the core", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const world = await needToKnowWorld("vis-gate-responsibility-task-");
    const gate = routeGate({ decide: world.decide, findIssues: world.findIssues, findProjects: async () => [] });
    const cases: Array<[string, ReturnType<typeof world.member>, string[], "refused" | "core"]> = [
      ["ann, restricted in C", world.member("ann", C), ["PAP-1", "PAP-2", T_UUID, "PAP-404", "77777777-7777-4777-8777-777777777777", "OUT-1", "OPN-1"], "refused"],
      ["vic, a restricted viewer in C", world.member("vic", C), ["PAP-1", "PAP-2", "PAP-404"], "refused"],
      ["mix, restricted in C, on C's tasks, another company's and none", world.member("mix", C, D), ["PAP-1", "PAP-2", "PAP-404", "OUT-1"], "refused"],
      ["mix, the owner of open D, on D's task", world.member("mix", C, D), ["OPN-1"], "core"],
      ["boss, who sees all of C", world.member("boss", C), ["PAP-1", "PAP-2", "PAP-404", "OUT-1"], "core"],
      ["the owner of C", world.member("own", C), ["PAP-1", "PAP-2", "PAP-404"], "core"],
      ["an admin of C", world.member("adm", C), ["PAP-1", "PAP-2", "PAP-404"], "core"],
      ["ann in open D", world.member("ann", D), ["OPN-1", "PAP-404"], "core"],
      ["vic in open D", world.member("vic", D), ["OPN-1", "PAP-404"], "core"],
    ];
    for (const [who, actor, refs, expected] of cases) {
      for (const [method, rest] of TASK_ROUTES) {
        for (const ref of refs) {
          const answer = await throughGates(gate, ROUTE_GATE_PATHS, { actor, method }, `/issues/${encodeURIComponent(ref)}${rest}`);
          expect(answer, `${who}: ${method} /issues/${ref}${rest}`).toEqual(expected === "core" ? "core" : RESPONSIBILITIES);
        }
      }
    }
  });

  it("refuses a person restricted in the company every company, responsibility, area and dashboard version route, and leaves owners, admins, people who see all and an open company's people to the core", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const world = await needToKnowWorld("vis-gate-responsibility-");
    const people: Array<[string, ReturnType<typeof world.member>, string, "refused" | "core"]> = [
      ["ann in C", world.member("ann", C, D), C, "refused"],
      ["vic in C", world.member("vic", C, D), C, "refused"],
      ["mix in C", world.member("mix", C, D), C, "refused"],
      ["boss in C", world.member("boss", C), C, "core"],
      ["own in C", world.member("own", C), C, "core"],
      ["adm in C", world.member("adm", C), C, "core"],
      ["ann in open D", world.member("ann", C, D), D, "core"],
      ["vic in open D", world.member("vic", C, D), D, "core"],
      ["mix in open D", world.member("mix", C, D), D, "core"],
    ];
    for (const [who, actor, companyId, expected] of people) {
      const gate = routeGate({ decide: world.decide, findIssues: world.findIssues, findProjects: async () => [], ...rowsIn(companyId) });
      for (const [method, at, refused] of companyRoutes(companyId)) {
        expect(await throughGates(gate, ROUTE_GATE_PATHS, { actor, method }, at), `${who}: ${method} ${at}`).toEqual(expected === "core" ? "core" : refused);
      }
      for (const [method, at] of ROW_ROUTES) {
        expect(await throughGates(gate, ROUTE_GATE_PATHS, { actor, method }, at), `${who}: ${method} ${at}`).toEqual(expected === "core" ? "core" : RESPONSIBILITIES);
      }
    }
  });

  it("responsibility_issue asks the decision what headless_issue_action asks, for the same request", async () => {
    const T2 = "aaaaaaaa-0000-4000-8000-000000000002";
    const requests: Array<[Array<ReturnType<typeof issue>>, unknown]> = [[[issue(T_UUID, C)], [C, D]], [[issue(T_UUID, C), issue(T2, D)], [D, C]], [[], [C, D]], [[issue(T_UUID, "55555555-5555-4555-8555-555555555555")], [C]], [[issue(T_UUID, C)], undefined]];
    for (const [issues, companyIds] of requests) {
      const asked = await Promise.all(["headless_issue_action", "responsibility_issue"].map(async (kind) => {
        const made = gateWith({ issues });
        const { res, next } = exchange();
        await made.gate(kind as never, { actor: { type: "board", userId: "ann", companyIds }, method: "POST", params: { kyoubeRef: "PAP-1" }, path: "/" } as never, res, next);
        return made.asked.map(({ action, resource }) => [action, resource.companyId]);
      }));
      expect(asked[1], JSON.stringify(companyIds)).toEqual(asked[0]);
      // A person of no company is asked nothing; anyone else at least once.
      expect(asked[1]!.length > 0, JSON.stringify(companyIds)).toBe(companyIds !== undefined);
    }
  });
});

describe("routeGate on a run's tool decisions", () => {
  const RUN = "6666ffff-6666-4666-8666-66666666ffff"; // hex letters, so its upper case differs
  const VISIBLE = "7777aaaa-7777-4777-8777-77777777aaaa";
  const NOT_FOUND = [{ status: 404, body: { error: "Run not found" } }];
  /** The core's decision: issue:read refused for need-to-know on `hidden` tasks, everything else allowed. */
  const hiding = (hidden: string[], reason = "deny_kyoube_visibility") => ({ action, resource }: { action: string; resource: Record<string, unknown> }) =>
    action === "issue:read" && hidden.includes(resource.issueId as string) ? { allowed: false, reason, explanation: "no" } : { allowed: true, reason: "allow_company_member" };

  /**
   * A gate whose run lookup answers from `runs` (the tasks of each `${companyId} ${runId}`) and whose
   * task lookup knows `issues`, recording every lookup and decision. `fails` makes a lookup throw.
   */
  function runGate(options: { runs?: Record<string, string[]>; issues?: Array<ReturnType<typeof issue>>; answer?: (input: { action: string; resource: Record<string, unknown> }) => unknown; fails?: "run" | "issue"; needToKnow?: (companyId: string | null) => Promise<boolean> } = {}) {
    const asked: Array<{ action: string; resource: Record<string, unknown>; scope?: unknown }> = [];
    const calls: Array<[string, ...string[]]> = [];
    const policyAsked: Array<string | null> = [];
    const gate = routeGate({
      decide: async (input: { actor: unknown; action: string; resource: Record<string, unknown>; scope?: unknown }) => {
        asked.push(input);
        return (options.answer ?? hiding([]))(input) as never;
      },
      findIssues: async (ref: string) => {
        calls.push(["issue", ref]);
        if (options.fails === "issue") throw new Error("db down");
        return (options.issues ?? []).filter(({ id }) => id === ref);
      },
      findProjects: async (ref: string) => { calls.push(["project", ref]); return []; },
      runTasks: async (runId: string, companyId: string) => {
        calls.push(["run", runId, companyId]);
        if (options.fails === "run") throw new Error("db down");
        return options.runs?.[`${companyId} ${runId}`] ?? [];
      },
      ...(options.needToKnow ? { needToKnow: async (companyId: string | null) => { policyAsked.push(companyId); return options.needToKnow!(companyId); } } : {}),
    });
    /** A board actor's GET of /companies/:companyId/tools/runs/:runId/decisions, unless `req` says otherwise. */
    const send = async (companyId: string | undefined, runId: string | undefined, req: Record<string, unknown> = {}) => {
      const { res, next, sent } = exchange();
      const params = { ...(companyId === undefined ? {} : { kyoubeCompanyId: companyId }), ...(runId === undefined ? {} : { kyoubeRef: runId }) };
      await gate("tool_run" as never, { actor: person, method: "GET", params, query: {}, ...req } as never, res, next);
      return { sent, nexts: next.mock.calls.length };
    };
    return { send, asked, calls, policyAsked };
  }

  it("refuses a person the run of a task hidden from them with the core's not-found for a run, asking issue:read as the issue kind does", async () => {
    for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
      const made = runGate({ runs: { [`${C} ${RUN}`]: [T_UUID] }, issues: [issue(T_UUID)], answer: hiding([T_UUID], reason) });
      expect(await made.send(C, RUN), reason).toEqual({ sent: NOT_FOUND, nexts: 0 });
      expect(made.calls).toEqual([["run", RUN, C], ["issue", T_UUID]]);
      expect(made.asked).toEqual([{
        actor: person,
        action: "issue:read",
        resource: { type: "issue", companyId: C, issueId: T_UUID, projectId: "p1", parentIssueId: "parent", assigneeAgentId: null, assigneeUserId: "bob", status: "todo" },
        scope: { issueId: T_UUID, projectId: "p1", parentIssueId: "parent", assigneeAgentId: null, assigneeUserId: "bob" },
      }]);
    }
  });

  it("passes on the run of a task the person may see, and a run of no task without a decision", async () => {
    const visible = runGate({ runs: { [`${C} ${RUN}`]: [VISIBLE] }, issues: [issue(VISIBLE)], answer: hiding([T_UUID]) });
    expect(await visible.send(C, RUN)).toEqual({ sent: [], nexts: 1 });
    expect(visible.asked.map(({ action, resource }) => [action, resource.issueId])).toEqual([["issue:read", VISIBLE]]);
    const taskless = runGate({ runs: { [`${C} ${RUN}`]: [] }, answer: hiding([T_UUID]) });
    expect(await taskless.send(C, RUN)).toEqual({ sent: [], nexts: 1 });
    expect(taskless.calls).toEqual([["run", RUN, C]]);
    expect(taskless.asked).toEqual([]);
  });

  it("refuses a run tied to several tasks when any of them is hidden, and asks once for each", async () => {
    const made = runGate({ runs: { [`${C} ${RUN}`]: [VISIBLE, T_UUID] }, issues: [issue(VISIBLE), issue(T_UUID)], answer: hiding([T_UUID]) });
    expect(await made.send(C, RUN)).toEqual({ sent: NOT_FOUND, nexts: 0 });
    expect(made.asked.map(({ resource }) => resource.issueId).sort()).toEqual([VISIBLE, T_UUID].sort());
  });

  it("passes on an unrestricted person with one decision for each of the run's tasks and nothing more", async () => {
    const made = runGate({ runs: { [`${C} ${RUN}`]: [VISIBLE, T_UUID] }, issues: [issue(VISIBLE), issue(T_UUID)] });
    expect(await made.send(C, RUN)).toEqual({ sent: [], nexts: 1 });
    expect(made.asked.map(({ action, resource }) => [action, resource.issueId]).sort()).toEqual([["issue:read", T_UUID], ["issue:read", VISIBLE]].sort());
  });

  it("passes on a run of another company, an unknown run, and ids that are not UUIDs, which the core answers itself", async () => {
    const made = runGate({ runs: { [`${D} ${RUN}`]: [T_UUID] }, issues: [issue(T_UUID, D)], answer: hiding([T_UUID]) });
    // The run is in D, the path names C: the lookup is company-checked, so nothing is found.
    expect(await made.send(C, RUN)).toEqual({ sent: [], nexts: 1 });
    expect(await made.send(C, VISIBLE)).toEqual({ sent: [], nexts: 1 });
    expect(made.asked).toEqual([]);
    const before = made.calls.length;
    for (const [companyId, runId] of [[C, "not-a-run"], ["not-a-company", RUN], [C, "  "], [undefined, RUN], [C, undefined]] as Array<[string | undefined, string | undefined]>) {
      expect(await made.send(companyId, runId), `${companyId} ${runId}`).toEqual({ sent: [], nexts: 1 });
    }
    expect(made.calls.length).toBe(before);
  });

  it("looks the run up by the canonical spelling of both ids, as Postgres reads them", async () => {
    for (const [companyId, runId] of [...respell(C).map((spelling) => [spelling, RUN]), ...respell(RUN).map((spelling) => [C, spelling])]) {
      const made = runGate({ runs: { [`${C} ${RUN}`]: [T_UUID] }, issues: [issue(T_UUID)], answer: hiding([T_UUID]) });
      expect(await made.send(companyId, runId), `${companyId} ${runId}`).toEqual({ sent: NOT_FOUND, nexts: 0 });
      expect(made.calls[0]).toEqual(["run", RUN, C]);
    }
  });

  it("leaves agents to the core, and judges only reads, without a lookup or a decision", async () => {
    const made = runGate({ runs: { [`${C} ${RUN}`]: [T_UUID] }, issues: [issue(T_UUID)], answer: hiding([T_UUID]), fails: "run" });
    for (const actor of [{ type: "agent", agentId: "a1" }, { type: "none" }, undefined, null]) {
      expect(await made.send(C, RUN, { actor }), JSON.stringify(actor)).toEqual({ sent: [], nexts: 1 });
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      expect(await made.send(C, RUN, { method }), method).toEqual({ sent: [], nexts: 1 });
    }
    expect(made.calls).toEqual([]);
    expect(made.asked).toEqual([]);
    const reads = runGate({ runs: { [`${C} ${RUN}`]: [T_UUID] }, issues: [issue(T_UUID)], answer: hiding([T_UUID]) });
    for (const method of ["GET", "HEAD", "get", undefined]) {
      expect(await reads.send(C, RUN, { method }), String(method)).toEqual({ sent: NOT_FOUND, nexts: 0 });
    }
  });

  it("answers 503 when a lookup fails where any company may be need-to-know, or the decision fails where the task's company may be, and goes on where it is off", async () => {
    const cases: Array<[() => Promise<boolean>, unknown]> = [
      [async () => true, { sent: [UNAVAILABLE], nexts: 0 }],
      [async () => { throw new Error("policy down"); }, { sent: [UNAVAILABLE], nexts: 0 }],
      [async () => false, { sent: [], nexts: 1 }],
    ];
    for (const [needToKnow, expected] of cases) {
      for (const fails of ["run", "issue"] as const) {
        const made = runGate({ runs: { [`${C} ${RUN}`]: [T_UUID] }, issues: [issue(T_UUID)], answer: hiding([T_UUID]), fails, needToKnow });
        await expect(made.send(C, RUN), fails).resolves.toEqual(expected);
        expect(made.policyAsked, fails).toEqual([null]);
        expect(made.asked).toEqual([]);
      }
      const decideDown = runGate({ runs: { [`${C} ${RUN}`]: [T_UUID] }, issues: [issue(T_UUID)], answer: () => { throw new Error("decide down"); }, needToKnow });
      await expect(decideDown.send(C, RUN)).resolves.toEqual(expected);
      expect(decideDown.policyAsked).toEqual([C]);
    }
  });
});

describe("routeGate on a run's runtime requests", () => {
  // Core 2026.1117.0, routes/agents.js:6160: POST /heartbeat-runs/:runId/runtime-requests/:requestId/
  // resolve answers a native run's pending runtime request (an approval or a question), finding the
  // run with getAccessibleResource (company membership only) and answering 404 { error: "Heartbeat run
  // not found" } for one it does not find. The run id must be a UUID by isUuidLike with no surrounding
  // space (readHeartbeatRunId, :6107), or the core answers 400.
  const RUN = "9999cccc-9999-4999-8999-99999999cccc";
  const VISIBLE = "7777aaaa-7777-4777-8777-77777777aaaa";
  const NOT_FOUND = [{ status: 404, body: { error: "Heartbeat run not found" } }];
  const hiding = (hidden: string[]) => ({ action, resource }: { action: string; resource: Record<string, unknown> }) =>
    action === "issue:read" && hidden.includes(resource.issueId as string) ? { allowed: false, reason: "deny_kyoube_visibility", explanation: "no" } : { allowed: true, reason: "allow_company_member" };

  /** A gate whose run lookup answers from `runs` (each run's tasks, in its own company) and whose task lookup knows `issues`. */
  function requestGate(options: { runs?: Record<string, string[]>; issues?: Array<ReturnType<typeof issue>>; answer?: (input: { action: string; resource: Record<string, unknown> }) => unknown; fails?: "run" | "issue"; needToKnow?: (companyId: string | null) => Promise<boolean> } = {}) {
    const asked: Array<{ action: string; resource: Record<string, unknown> }> = [];
    const calls: Array<[string, ...Array<string | null>]> = [];
    const policyAsked: Array<string | null> = [];
    const gate = routeGate({
      decide: async (input: { actor: unknown; action: string; resource: Record<string, unknown> }) => {
        asked.push(input);
        return (options.answer ?? hiding([]))(input) as never;
      },
      findIssues: async (ref: string) => {
        calls.push(["issue", ref]);
        if (options.fails === "issue") throw new Error("db down");
        return (options.issues ?? []).filter(({ id }) => id === ref);
      },
      findProjects: async () => [],
      runTasks: async (runId: string, companyId: string | null) => {
        calls.push(["run", runId, companyId]);
        if (options.fails === "run") throw new Error("db down");
        return options.runs?.[runId] ?? [];
      },
      ...(options.needToKnow ? { needToKnow: async (companyId: string | null) => { policyAsked.push(companyId); return options.needToKnow!(companyId); } } : {}),
    });
    const send = async (runId: unknown, req: Record<string, unknown> = {}) => {
      const { res, next, sent } = exchange();
      await gate("run_request" as never, { actor: person, method: "POST", path: "/r1/resolve", params: { kyoubeRef: runId }, query: {}, ...req } as never, res, next);
      return { sent, nexts: next.mock.calls.length };
    };
    return { send, asked, calls, policyAsked };
  }

  it("is mounted on the run's runtime requests only", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([kind]) => kind === "run_request")).toEqual([["run_request", "/heartbeat-runs/:kyoubeRef/runtime-requests"]]);
  });

  it("refuses a person the resolve when a task the run worked for is hidden from them, with the core's not-found for the run", async () => {
    const made = requestGate({ runs: { [RUN]: [VISIBLE, T_UUID] }, issues: [issue(VISIBLE), issue(T_UUID)], answer: hiding([T_UUID]) });
    expect(await made.send(RUN)).toEqual({ sent: NOT_FOUND, nexts: 0 });
    // The run is read in its own company: the path names none.
    expect(made.calls[0]).toEqual(["run", RUN, null]);
    expect(made.asked.map(({ action, resource }) => [action, resource.issueId]).sort()).toEqual([["issue:read", T_UUID], ["issue:read", VISIBLE]].sort());
  });

  it("passes on a run of tasks the person may see, a run of no task and an unknown run, and an unrestricted person", async () => {
    const visible = requestGate({ runs: { [RUN]: [VISIBLE] }, issues: [issue(VISIBLE)], answer: hiding([T_UUID]) });
    expect(await visible.send(RUN)).toEqual({ sent: [], nexts: 1 });
    const taskless = requestGate({ runs: { [RUN]: [] }, answer: hiding([T_UUID]) });
    expect(await taskless.send(RUN)).toEqual({ sent: [], nexts: 1 });
    expect(taskless.asked).toEqual([]);
    expect(await requestGate({ answer: hiding([T_UUID]) }).send(RUN)).toEqual({ sent: [], nexts: 1 });
    expect(await requestGate({ runs: { [RUN]: [T_UUID] }, issues: [issue(T_UUID)] }).send(RUN)).toEqual({ sent: [], nexts: 1 });
  });

  it("reads the run id as the core does: a UUID by its own test, with no surrounding space, looked up in the canonical spelling; anything else goes on to the core's 400", async () => {
    const made = requestGate({ runs: { [RUN]: [T_UUID] }, issues: [issue(T_UUID)], answer: hiding([T_UUID]) });
    expect(await made.send(RUN.toUpperCase())).toEqual({ sent: NOT_FOUND, nexts: 0 });
    expect(made.calls[0]).toEqual(["run", RUN, null]);
    const before = made.calls.length;
    for (const runId of [` ${RUN}`, `${RUN} `, `{${RUN}}`, RUN.replaceAll("-", ""), "not-a-run", "", undefined, 7]) {
      expect(await made.send(runId), String(runId)).toEqual({ sent: [], nexts: 1 });
    }
    expect(made.calls.length).toBe(before);
    expect(made.asked.length).toBe(1);
  });

  it("judges only POST, the one method the core serves there, and leaves agents to the core, without a lookup or a decision", async () => {
    const made = requestGate({ runs: { [RUN]: [T_UUID] }, issues: [issue(T_UUID)], answer: hiding([T_UUID]), fails: "run" });
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) expect(await made.send(RUN, { method }), method).toEqual({ sent: [], nexts: 1 });
    for (const actor of [{ type: "agent", agentId: "a1" }, { type: "none" }, null]) expect(await made.send(RUN, { actor }), JSON.stringify(actor)).toEqual({ sent: [], nexts: 1 });
    expect(made.calls).toEqual([]);
    const writes = requestGate({ runs: { [RUN]: [T_UUID] }, issues: [issue(T_UUID)], answer: hiding([T_UUID]) });
    for (const method of ["POST", "post"]) expect(await writes.send(RUN, { method }), method).toEqual({ sent: NOT_FOUND, nexts: 0 });
  });

  it("answers 503 when a lookup fails where any company may be need-to-know, and goes on where it is off", async () => {
    for (const [needToKnow, expected] of [[async () => true, { sent: [UNAVAILABLE], nexts: 0 }], [async () => false, { sent: [], nexts: 1 }]] as Array<[() => Promise<boolean>, unknown]>) {
      for (const fails of ["run", "issue"] as const) {
        const made = requestGate({ runs: { [RUN]: [T_UUID] }, issues: [issue(T_UUID)], answer: hiding([T_UUID]), fails, needToKnow });
        expect(await made.send(RUN), fails).toEqual(expected);
        expect(made.policyAsked).toEqual([null]);
      }
    }
  });
});

describe("routeGate on one decision", () => {
  // Core 2026.1117.0, routes/decisions.js:179-213: GET /decisions/:id and POST /decisions/:id/decide,
  // /dismiss and /cancel, each finding the decision with getAccessibleResource (company membership only)
  // and answering 404 { error: "Decision not found" } for one it does not find.
  const DECISION = "8888bbbb-8888-4888-8888-88888888bbbb"; // hex letters, so its upper case differs
  const VISIBLE = "7777aaaa-7777-4777-8777-77777777aaaa";
  const TARGET = "9999cccc-9999-4999-8999-99999999cccc";
  const NOT_FOUND = [{ status: 404, body: { error: "Decision not found" } }];
  type Found = { companyId: string; originIssueId: string | null; targets: Array<{ issueId: string; companyId: string }>; ruleKey?: string | null };
  const hiding = (hidden: string[], reason = "deny_kyoube_visibility") => ({ action, resource }: { action: string; resource: Record<string, unknown> }) =>
    (action === "issue:read" && hidden.includes(resource.issueId as string)) || (action === "company_scope:read" && hidden.includes("company"))
      ? { allowed: false, reason, explanation: "no" }
      : { allowed: true, reason: "allow_company_member" };

  /** A gate whose decision lookup answers from `decisions` and whose task lookup knows `issues`, recording both and every decision. */
  function decisionGate(options: { decisions?: Record<string, Found>; issues?: Array<ReturnType<typeof issue>>; answer?: (input: { action: string; resource: Record<string, unknown> }) => unknown; fails?: "decision" | "issue"; needToKnow?: (companyId: string | null) => Promise<boolean> } = {}) {
    const asked: Array<{ action: string; resource: Record<string, unknown>; scope?: unknown }> = [];
    const calls: Array<[string, string]> = [];
    const policyAsked: Array<string | null> = [];
    const gate = routeGate({
      decide: async (input: { actor: unknown; action: string; resource: Record<string, unknown>; scope?: unknown }) => {
        asked.push(input);
        return (options.answer ?? hiding([]))(input) as never;
      },
      findIssues: async (ref: string) => {
        calls.push(["issue", ref]);
        if (options.fails === "issue") throw new Error("db down");
        return (options.issues ?? []).filter(({ id }) => id === ref);
      },
      findProjects: async (ref: string) => { calls.push(["project", ref]); return []; },
      findDecision: async (id: string) => {
        calls.push(["decision", id]);
        if (options.fails === "decision") throw new Error("db down");
        return options.decisions?.[id] ?? null;
      },
      ...(options.needToKnow ? { needToKnow: async (companyId: string | null) => { policyAsked.push(companyId); return options.needToKnow!(companyId); } } : {}),
    });
    /** A board actor's GET of /decisions/:id, unless `req` says otherwise. */
    const send = async (ref: string | undefined, req: Record<string, unknown> = {}) => {
      const { res, next, sent } = exchange();
      await gate("decision" as never, { actor: person, method: "GET", params: ref === undefined ? {} : { kyoubeRef: ref }, query: {}, ...req } as never, res, next);
      return { sent, nexts: next.mock.calls.length };
    };
    return { send, asked, calls, policyAsked };
  }
  const about = (originIssueId: string | null, targets: string[] = [], companyId = C): Found => ({ companyId, originIssueId, targets: targets.map((issueId) => ({ issueId, companyId })) });
  const tasks = [issue(VISIBLE), issue(T_UUID), issue(TARGET)];

  it("refuses a decision aimed at a hidden task, or coming from one, with the core's own not-found, asking issue:read as the issue kind does", async () => {
    for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
      // Ann's case: she may see the origin task, not the target.
      const target = decisionGate({ decisions: { [DECISION]: about(VISIBLE, [TARGET]) }, issues: tasks, answer: hiding([TARGET], reason) });
      expect(await target.send(DECISION), reason).toEqual({ sent: NOT_FOUND, nexts: 0 });
      expect(target.asked.map(({ action, resource }) => [action, resource.issueId])).toEqual([["issue:read", VISIBLE], ["issue:read", TARGET]]);
      expect(target.asked.find(({ resource }) => resource.issueId === TARGET)).toEqual({
        actor: person,
        action: "issue:read",
        resource: { type: "issue", companyId: C, issueId: TARGET, projectId: "p1", parentIssueId: "parent", assigneeAgentId: null, assigneeUserId: "bob", status: "todo" },
        scope: { issueId: TARGET, projectId: "p1", parentIssueId: "parent", assigneeAgentId: null, assigneeUserId: "bob" },
      });
      const origin = decisionGate({ decisions: { [DECISION]: about(T_UUID, [VISIBLE]) }, issues: tasks, answer: hiding([T_UUID], reason) });
      expect(await origin.send(DECISION), reason).toEqual({ sent: NOT_FOUND, nexts: 0 });
      const oneOfTwo = decisionGate({ decisions: { [DECISION]: about(VISIBLE, [VISIBLE, TARGET]) }, issues: tasks, answer: hiding([TARGET], reason) });
      expect(await oneOfTwo.send(DECISION), reason).toEqual({ sent: NOT_FOUND, nexts: 0 });
    }
  });

  it("passes on a decision whose origin and every target the person may read, asking once for each task", async () => {
    const made = decisionGate({ decisions: { [DECISION]: about(VISIBLE, [TARGET, VISIBLE]) }, issues: tasks, answer: hiding([T_UUID]) });
    expect(await made.send(DECISION)).toEqual({ sent: [], nexts: 1 });
    expect(made.asked.map(({ resource }) => resource.issueId).sort()).toEqual([TARGET, VISIBLE].sort());
    expect(made.calls).toEqual([["decision", DECISION], ["issue", VISIBLE], ["issue", TARGET]]);
    const unrestricted = decisionGate({ decisions: { [DECISION]: about(T_UUID, [TARGET]) }, issues: tasks });
    expect(await unrestricted.send(DECISION)).toEqual({ sent: [], nexts: 1 });
  });

  it("judges reads and POST, the methods its routes answer: deciding, dismissing or cancelling a decision about a hidden task is refused like reading it", async () => {
    for (const method of ["GET", "HEAD", "POST", "get", "post", undefined]) {
      const made = decisionGate({ decisions: { [DECISION]: about(VISIBLE, [TARGET]) }, issues: tasks, answer: hiding([TARGET]) });
      expect(await made.send(DECISION, { method, path: method === "POST" ? "/decide" : "/" }), String(method)).toEqual({ sent: NOT_FOUND, nexts: 0 });
    }
    // The core serves no other method under a decision (routes/decisions.js): passed on, unlooked-at.
    for (const method of ["PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const made = decisionGate({ decisions: { [DECISION]: about(VISIBLE, [TARGET]) }, issues: tasks, answer: hiding([TARGET]) });
      expect(await made.send(DECISION, { method }), method).toEqual({ sent: [], nexts: 1 });
      expect(made.calls, method).toEqual([]);
    }
  });

  it("asks a restricted person's company scope, so refuses them, for a decision it cannot judge by its tasks: no task, a task gone, a row of another company", async () => {
    const cases: Record<string, { found: Found; issues: Array<ReturnType<typeof issue>> }> = {
      "no task": { found: about(null), issues: tasks },
      "a task gone": { found: about(VISIBLE, [TARGET]), issues: [issue(VISIBLE)] },
      "a target row of another company": { found: { companyId: C, originIssueId: VISIBLE, targets: [{ issueId: TARGET, companyId: D }] }, issues: tasks },
      "a task of another company": { found: about(VISIBLE, [TARGET]), issues: [issue(VISIBLE), issue(TARGET, D)] },
    };
    for (const [what, { found, issues }] of Object.entries(cases)) {
      const restricted = decisionGate({ decisions: { [DECISION]: found }, issues, answer: hiding(["company"]) });
      expect(await restricted.send(DECISION), what).toEqual({ sent: NOT_FOUND, nexts: 0 });
      expect(restricted.asked.map(({ action, resource }) => [action, resource.companyId]), what).toContainEqual(["company_scope:read", C]);
      const unrestricted = decisionGate({ decisions: { [DECISION]: found }, issues });
      expect(await unrestricted.send(DECISION), what).toEqual({ sent: [], nexts: 1 });
    }
  });

  it("refuses a restricted person an agent's proposal to archive aging Inbox items on every method, whatever its origin task, and passes everyone else", async () => {
    // Core 2026.1117.0 routes/decisions.js:43-120: rule key attention.bulk_archive, no effects and so no
    // target rows; the items it would archive are only in its target snapshots and body, with the
    // agent's reason for each. Judged by company scope, so a restricted person is refused it.
    const proposal: Found = { ...about(VISIBLE), ruleKey: "attention.bulk_archive" };
    for (const method of ["GET", "POST"]) {
      const restricted = decisionGate({ decisions: { [DECISION]: proposal }, issues: tasks, answer: hiding(["company"]) });
      expect(await restricted.send(DECISION, { method }), method).toEqual({ sent: NOT_FOUND, nexts: 0 });
      expect(restricted.asked.map(({ action, resource }) => [action, resource.companyId]), method).toEqual([["company_scope:read", C]]);
      const unrestricted = decisionGate({ decisions: { [DECISION]: proposal }, issues: tasks });
      expect(await unrestricted.send(DECISION, { method }), method).toEqual({ sent: [], nexts: 1 });
    }
    // Any other rule key is judged by its tasks, as before.
    const other = decisionGate({ decisions: { [DECISION]: { ...about(VISIBLE), ruleKey: "pricing.approve" } }, issues: tasks, answer: hiding(["company"]) });
    expect(await other.send(DECISION)).toEqual({ sent: [], nexts: 1 });
  });

  it("passes on an unknown decision, one of another company, and a ref that is no UUID, which the core answers itself", async () => {
    const made = decisionGate({ decisions: { [DECISION]: about(T_UUID, [], D) }, issues: [issue(T_UUID, D)], answer: ({ resource }) => (resource.companyId === D ? { allowed: false, reason: "deny_company_boundary" } : { allowed: true }) });
    expect(await made.send(DECISION)).toEqual({ sent: [], nexts: 1 });
    expect(await made.send(VISIBLE)).toEqual({ sent: [], nexts: 1 });
    const before = made.calls.length;
    for (const ref of ["not-a-decision", "  ", undefined]) expect(await made.send(ref), String(ref)).toEqual({ sent: [], nexts: 1 });
    expect(made.calls.length).toBe(before);
  });

  it("looks the decision up by the canonical spelling of its id, as Postgres reads it", async () => {
    for (const spelling of respell(DECISION)) {
      const made = decisionGate({ decisions: { [DECISION]: about(VISIBLE, [TARGET]) }, issues: tasks, answer: hiding([TARGET]) });
      expect(await made.send(spelling), spelling).toEqual({ sent: NOT_FOUND, nexts: 0 });
      expect(made.calls[0]).toEqual(["decision", DECISION]);
    }
  });

  it("leaves agents to the core without a lookup or a decision", async () => {
    const made = decisionGate({ decisions: { [DECISION]: about(VISIBLE, [TARGET]) }, issues: tasks, answer: hiding([TARGET]), fails: "decision" });
    for (const actor of [{ type: "agent", agentId: "a1" }, { type: "none" }, undefined, null]) {
      expect(await made.send(DECISION, { actor, method: "POST" }), JSON.stringify(actor)).toEqual({ sent: [], nexts: 1 });
    }
    expect(made.calls).toEqual([]);
    expect(made.asked).toEqual([]);
  });

  it("answers 503 when a lookup fails where any company may be need-to-know, or the decision fails where the task's company may be, and goes on where it is off", async () => {
    const cases: Array<[() => Promise<boolean>, unknown]> = [
      [async () => true, { sent: [UNAVAILABLE], nexts: 0 }],
      [async () => { throw new Error("policy down"); }, { sent: [UNAVAILABLE], nexts: 0 }],
      [async () => false, { sent: [], nexts: 1 }],
    ];
    for (const [needToKnow, expected] of cases) {
      for (const fails of ["decision", "issue"] as const) {
        const made = decisionGate({ decisions: { [DECISION]: about(VISIBLE, [TARGET]) }, issues: tasks, answer: hiding([TARGET]), fails, needToKnow });
        await expect(made.send(DECISION, { method: "POST" }), fails).resolves.toEqual(expected);
        expect(made.policyAsked, fails).toEqual([null]);
        expect(made.asked).toEqual([]);
      }
      const decideDown = decisionGate({ decisions: { [DECISION]: about(VISIBLE) }, issues: tasks, answer: () => { throw new Error("decide down"); }, needToKnow });
      await expect(decideDown.send(DECISION)).resolves.toEqual(expected);
      expect(decideDown.policyAsked).toEqual([C]);
    }
  });

  it("refuses a decision without a lookup when the core handed none over, where need-to-know may be on", async () => {
    const gate = routeGate({ decide: async () => ({ allowed: true }), findIssues: async () => [], findProjects: async () => [], needToKnow: async () => true });
    const { res, next, sent } = exchange();
    await gate("decision" as never, { actor: person, method: "GET", params: { kyoubeRef: DECISION }, query: {} } as never, res, next);
    expect([sent, next.mock.calls.length]).toEqual([[UNAVAILABLE], 0]);
  });

  // Core 2026.1117.0, routes/decision-queues.js: GET and PUT /companies/:id/decision-triage/:sourceKind/:sourceId,
  // PATCH /decision-retention/:sourceKind/:sourceId with POST …/archive and …/revive, DELETE
  // /decision-queues/:key/items/:sourceKind/:sourceId and POST /decision-queues/:key/items (the source in
  // the body). For a decision the core checks only its origin task (services/decision-queues.js:156-161,
  // canReadDecisionSource) and answers notFound("Attention source not found") for one it refuses.
  describe("decision_source", () => {
    const SOURCE_NOT_FOUND = [{ status: 404, body: { error: "Attention source not found" } }];
    /** A request under a decision-queue route naming a source in the path (or, with `inBody`, in the body). */
    const sourceReq = (kind: string, ref: string, method: string, inBody = false, companyId = C) =>
      inBody
        ? { method, path: "/", params: { kyoubeCompanyId: companyId, kyoubeQueueKey: "prs" }, body: { sourceKind: kind, sourceId: ref } }
        : { method, path: "/", params: { kyoubeCompanyId: companyId, kyoubeSourceKind: kind, kyoubeRef: ref } };

    it("reads a source from the body only on a POST to a queue's items themselves: a POST to a path under them passes on, unlooked-at", async () => {
      // POST …/decision-queues/:key/items is the only route that takes its source in the body; under it the
      // core serves DELETE …/items/:sourceKind/:sourceId and nothing else, so it answers any other POST its
      // own "API route not found", whatever the body names.
      for (const [path, judged] of [["/", true], ["/x", false], ["/decision/" + DECISION, false], ["/x/y/z", false]] as Array<[string, boolean]>) {
        const { res, next, sent } = exchange();
        const lookedUp: string[] = [];
        const gate = routeGate({ decide: async (input) => hiding([TARGET])(input) as never, findIssues: async (ref) => tasks.filter(({ id }) => id === ref), findProjects: async () => [], findDecision: async (id) => { lookedUp.push(id); return id === DECISION ? about(VISIBLE, [TARGET]) : null; } });
        await gate("decision_source" as never, { actor: person, ...sourceReq("decision", DECISION, "POST", true), path } as never, res, next);
        expect([sent, next.mock.calls.length, lookedUp.length], path).toEqual(judged ? [SOURCE_NOT_FOUND, 0, 1] : [[], 1, 0]);
      }
    });

    it("refuses a restricted person every triage, retention and queue-item request for a decision aimed at a hidden task, on every method, with the core's own not-found", async () => {
      for (const [method, inBody] of [["GET", false], ["PUT", false], ["PATCH", false], ["POST", false], ["DELETE", false], ["POST", true]] as Array<[string, boolean]>) {
        const { res, next, sent } = exchange();
        const gate = routeGate({ decide: async (input) => hiding([TARGET])(input) as never, findIssues: async (ref) => tasks.filter(({ id }) => id === ref), findProjects: async () => [], findDecision: async (id) => (id === DECISION ? about(VISIBLE, [TARGET]) : null) });
        await gate("decision_source" as never, { actor: person, ...sourceReq("decision", DECISION, method, inBody) } as never, res, next);
        expect([sent, next.mock.calls.length], `${method}${inBody ? " body" : ""}`).toEqual([SOURCE_NOT_FOUND, 0]);
      }
    });

    it("passes a decision whose tasks the person may see, every other kind of source, a decision of another company, an unknown one and a ref that is no UUID", async () => {
      const decisions: Record<string, Found> = { [DECISION]: about(VISIBLE, [TARGET]) };
      const run = async (req: Record<string, unknown>, answer = hiding([TARGET])) => {
        const asked: string[] = [];
        const gate = routeGate({ decide: async (input) => { asked.push(input.action); return answer(input) as never; }, findIssues: async (ref) => tasks.filter(({ id }) => id === ref), findProjects: async () => [], findDecision: async (id) => decisions[id] ?? null });
        const { res, next, sent } = exchange();
        await gate("decision_source" as never, { actor: person, ...req } as never, res, next);
        return { outcome: [sent, next.mock.calls.length], asked };
      };
      expect((await run(sourceReq("decision", DECISION, "PUT"), hiding([]))).outcome).toEqual([[], 1]);
      for (const kind of ["approval", "issue_thread_interaction", "recovery_action", "failed_run", "Decision", ""]) {
        const { outcome, asked } = await run(sourceReq(kind, DECISION, "PUT"));
        expect(outcome, kind).toEqual([[], 1]);
        expect(asked, kind).toEqual([]);
      }
      expect((await run(sourceReq("decision", DECISION, "PUT", false, D))).outcome).toEqual([[], 1]);
      expect((await run(sourceReq("decision", T_UUID, "PUT"))).outcome).toEqual([[], 1]);
      expect((await run(sourceReq("decision", "not-a-uuid", "PUT"))).outcome).toEqual([[], 1]);
      expect((await run({ method: "POST", params: { kyoubeCompanyId: C, kyoubeQueueKey: "prs" } })).outcome).toEqual([[], 1]);
      expect((await run({ method: "GET", params: { kyoubeCompanyId: C, kyoubeQueueKey: "prs" }, body: undefined })).outcome).toEqual([[], 1]);
      // Only a POST names its source in the body (adding it to a queue); a DELETE's body is its reason.
      expect((await run({ method: "DELETE", params: { kyoubeCompanyId: C, kyoubeQueueKey: "prs" }, body: { sourceKind: "decision", sourceId: DECISION } })).outcome).toEqual([[], 1]);
      // Every spelling of the decision's id is the one the core reads.
      for (const spelling of respell(DECISION)) expect((await run(sourceReq("decision", spelling, "PATCH"))).outcome, spelling).toEqual([SOURCE_NOT_FOUND, 0]);
      // An agent's proposal to archive aging items is refused by company scope, whatever its origin.
      decisions[DECISION] = { ...about(VISIBLE), ruleKey: "attention.bulk_archive" };
      const proposal = await run(sourceReq("decision", DECISION, "POST"), hiding(["company"]));
      expect(proposal.outcome).toEqual([SOURCE_NOT_FOUND, 0]);
      expect(proposal.asked).toEqual(["company_scope:read"]);
      expect((await run(sourceReq("decision", DECISION, "POST"), hiding([]))).outcome).toEqual([[], 1]);
    });

    it("leaves agents to the core, and answers 503 when the lookup fails where need-to-know may be on", async () => {
      const failing = routeGate({ decide: async () => ({ allowed: true }), findIssues: async () => [], findProjects: async () => [], findDecision: async () => { throw new Error("db down"); }, needToKnow: async () => true, report: () => {} });
      const byAgent = exchange();
      await failing("decision_source" as never, { actor: { type: "agent", agentId: "a1" }, ...sourceReq("decision", DECISION, "PUT") } as never, byAgent.res, byAgent.next);
      expect([byAgent.sent, byAgent.next.mock.calls.length]).toEqual([[], 1]);
      const byPerson = exchange();
      await failing("decision_source" as never, { actor: person, ...sourceReq("decision", DECISION, "PUT") } as never, byPerson.res, byPerson.next);
      expect([byPerson.sent, byPerson.next.mock.calls.length]).toEqual([[UNAVAILABLE], 0]);
    });
  });
});

describe("routeGate on a feedback trace", () => {
  // Core 2026.1117.0, routes/issues.js:14153-14183: GET /feedback-traces/:traceId and …/bundle, for any
  // member of the trace's company (actorCanAccessCompany), answering 404 "Feedback trace not found".
  const TRACE = "aaaa1111-aaaa-4111-8111-aaaaaaaa1111";
  const NOT_FOUND = [{ status: 404, body: { error: "Feedback trace not found" } }];
  const VISIBLE = "7777aaaa-7777-4777-8777-77777777aaaa";
  const tasks = [issue(VISIBLE), issue(T_UUID)];
  function traceGate(traces: Record<string, { companyId: string; issueId: string | null }>, answer: (input: { action: string; resource: Record<string, unknown> }) => unknown, extra: Record<string, unknown> = {}) {
    const asked: Array<[string, unknown]> = [];
    const gate = routeGate({
      decide: async (input) => { asked.push([input.action, input.resource.issueId ?? input.resource.companyId]); return answer(input) as never; },
      findIssues: async (ref) => tasks.filter(({ id }) => id === ref),
      findProjects: async () => [],
      findFeedbackTrace: async (id) => traces[id] ?? null,
      ...extra,
    });
    const send = async (ref: string, actor: unknown = person, method = "GET") => {
      const { res, next, sent } = exchange();
      await gate("feedback_trace" as never, { actor, method, params: { kyoubeRef: ref } } as never, res, next);
      return [sent, next.mock.calls.length];
    };
    return { send, asked };
  }
  const hidingTask = (hidden: string[]) => ({ action, resource }: { action: string; resource: Record<string, unknown> }) =>
    (action === "issue:read" && hidden.includes(resource.issueId as string)) || (action === "company_scope:read" && hidden.includes("company"))
      ? { allowed: false, reason: "deny_kyoube_visibility", explanation: "no" }
      : { allowed: true, reason: "allow_company_member" };

  it("refuses a restricted person the trace and bundle of a hidden task with the core's own not-found, asking issue:read on its task", async () => {
    const made = traceGate({ [TRACE]: { companyId: C, issueId: T_UUID } }, hidingTask([T_UUID]));
    for (const spelling of [TRACE, ...respell(TRACE)]) expect(await made.send(spelling), spelling).toEqual([NOT_FOUND, 0]);
    expect(made.asked[0]).toEqual(["issue:read", T_UUID]);
  });

  it("passes the trace of a task the person may see, an unknown trace, a ref that is no UUID, an agent and an unrestricted person", async () => {
    expect(await traceGate({ [TRACE]: { companyId: C, issueId: VISIBLE } }, hidingTask([T_UUID])).send(TRACE)).toEqual([[], 1]);
    expect(await traceGate({}, hidingTask([T_UUID])).send(TRACE)).toEqual([[], 1]);
    expect(await traceGate({ [TRACE]: { companyId: C, issueId: T_UUID } }, hidingTask([T_UUID])).send("trace-1")).toEqual([[], 1]);
    const byAgent = traceGate({ [TRACE]: { companyId: C, issueId: T_UUID } }, hidingTask([T_UUID]));
    expect(await byAgent.send(TRACE, { type: "agent", agentId: "a1" })).toEqual([[], 1]);
    expect(byAgent.asked).toEqual([]);
    expect(await traceGate({ [TRACE]: { companyId: C, issueId: T_UUID } }, hidingTask([])).send(TRACE)).toEqual([[], 1]);
  });

  it("judges a trace whose task is gone, or of another company, by company scope, and answers 503 when the lookup fails where need-to-know may be on", async () => {
    for (const trace of [{ companyId: C, issueId: "bbbb2222-bbbb-4222-8222-bbbbbbbb2222" }, { companyId: D, issueId: VISIBLE }, { companyId: C, issueId: null }]) {
      const refused = traceGate({ [TRACE]: trace }, hidingTask(["company"]));
      expect(await refused.send(TRACE), JSON.stringify(trace)).toEqual([NOT_FOUND, 0]);
      expect(refused.asked).toEqual([["company_scope:read", trace.companyId]]);
      expect(await traceGate({ [TRACE]: trace }, hidingTask([])).send(TRACE)).toEqual([[], 1]);
    }
    const failing = traceGate({}, hidingTask([]), { findFeedbackTrace: async () => { throw new Error("db down"); }, needToKnow: async () => true, report: () => {} });
    expect(await failing.send(TRACE)).toEqual([[UNAVAILABLE], 0]);
    const off = traceGate({}, hidingTask([]), { findFeedbackTrace: async () => { throw new Error("db down"); }, needToKnow: async () => false, report: () => {} });
    expect(await off.send(TRACE)).toEqual([[], 1]);
  });
});

describe("routeGate on a skill's test runs", () => {
  // Core 2026.1117.0, routes/company-skills.js:633-653, 761, 804: GET …/skills/:skillId/test-runs (each
  // run's input and output snapshots and harness task description) and GET …/test-runs/:runId (the run
  // with its harness task's identifier, title, documents, interactions, attachments and work products,
  // services/company-skills.js:6012), membership only, and POST …/:runId/cancel and DELETE …/:runId,
  // which cancel or hide the harness task, membership and the skill policy; each answers 404 "Test run
  // not found" for a run it does not find. A restricted person is refused them all as company-wide, the
  // reads by `company` and a run's writes by `company_write`, so no run's answer depends on the run;
  // starting a run (POST …/test-runs) keeps the core's checks, which ask the decision.
  const HIDDEN_RUN = "aaaa1111-aaaa-4111-8111-aaaaaaaa1111";
  const VISIBLE_RUN = "bbbb1111-bbbb-4111-8111-bbbbbbbb1111";
  const MISSING_RUN = "cccc1111-cccc-4111-8111-cccccccc1111";
  const READ_REFUSED = JSON.stringify([{ status: 403, body: { error: "Company scope is outside this actor's authorization boundary" } }]);
  const WRITE_REFUSED = JSON.stringify([{ status: 403, body: { error: "Company-wide settings are outside this actor's authorization boundary" } }]);
  const PASSED = "passed on to the core";
  // A person restricted in C: company scope refused there (and every hidden task with it).
  const restrictedInC = ({ action, resource }: { action: string; resource: Record<string, unknown> }) =>
    action === "company_scope:read" && resource.companyId === C ? { allowed: false, reason: "deny_kyoube_visibility", explanation: "no" } : { allowed: true, reason: "allow_company_member" };
  const unrestricted = () => ({ allowed: true, reason: "allow_company_member" });
  /**
   * A request through every ROUTE_GATE_PATHS entry whose path Express's `use` matches (a prefix on
   * whole segments, case-insensitive, a parameter taking one segment), in mount order, each given the
   * params it names, until one answers: what the person gets, as the bytes JSON would send. The gate
   * has no row lookup, so a gate that tried one would answer 503.
   */
  async function through(answer: (input: { action: string; resource: Record<string, unknown> }) => unknown, method: string, url: string, actor: unknown = person) {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    const gate = routeGate({ decide: async (input) => answer(input) as never, findIssues: async () => [], findProjects: async () => [], needToKnow: async () => true, report: () => {} });
    const segments = url.split("/").filter(Boolean);
    for (const [kind, at] of ROUTE_GATE_PATHS as Array<[string, string]>) {
      const pattern = at.split("/").filter(Boolean);
      if (pattern.length > segments.length || pattern.some((part, i) => !part.startsWith(":") && part.toLowerCase() !== segments[i]!.toLowerCase())) continue;
      const params = Object.fromEntries(pattern.flatMap((part, i) => (part.startsWith(":") ? [[part.slice(1), segments[i]]] : [])));
      const { res, next, sent } = exchange();
      await gate(kind as never, { actor, method, params } as never, res, next);
      if (next.mock.calls.length === 0) return JSON.stringify(sent);
    }
    return PASSED;
  }
  const run = (id: string, rest = "") => `/companies/${C}/skills/s1/test-runs/${id}${rest}`;

  it("is mounted as the run list's company-wide read and a run's company-wide writes, and on nothing else under the test runs", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.includes("/test-runs"))).toEqual([
      // As a `use` prefix the list's read covers every run's page too.
      ["company", "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs"],
      ["company_write", "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs/:kyoubeRunRef"],
    ]);
  });

  it("answers a restricted person every request under a hidden, a visible and a missing run byte for byte alike, through every gate mounted in front of it in order", async () => {
    for (const [method, rest, expected] of [
      ["GET", "", READ_REFUSED], ["HEAD", "", READ_REFUSED], ["POST", "/cancel", WRITE_REFUSED], ["DELETE", "", WRITE_REFUSED],
      ["PUT", "", WRITE_REFUSED], ["PATCH", "", WRITE_REFUSED], ["GET", "/anything", READ_REFUSED], ["POST", "/anything", WRITE_REFUSED],
      // Not a method the core serves there: nothing judges it, so the core's own answer, alike for all.
      ["OPTIONS", "", PASSED],
    ] as const) {
      const answers = await Promise.all([HIDDEN_RUN, VISIBLE_RUN, MISSING_RUN].map((id) => through(restrictedInC, method, run(id, rest))));
      expect(answers, `${method} ${rest}`).toEqual([expected, expected, expected]);
    }
    expect(await through(restrictedInC, "GET", `/companies/${C}/skills/s1/test-runs`)).toBe(READ_REFUSED);
    // Starting a run is not under a run: it keeps the core's checks.
    expect(await through(restrictedInC, "POST", `/companies/${C}/skills/s1/test-runs`)).toBe(PASSED);
  });

  it("passes an unrestricted person, a person restricted only in another company, and an agent on every request under a run", async () => {
    const restrictedInD = ({ action, resource }: { action: string; resource: Record<string, unknown> }) =>
      action === "company_scope:read" && resource.companyId === D ? { allowed: false, reason: "deny_kyoube_visibility", explanation: "no" } : { allowed: true, reason: "allow_company_member" };
    for (const [method, rest] of [["GET", ""], ["POST", "/cancel"], ["DELETE", ""]] as const) {
      for (const id of [HIDDEN_RUN, VISIBLE_RUN, MISSING_RUN]) {
        expect(await through(unrestricted, method, run(id, rest)), `${method} ${id}`).toBe(PASSED);
        expect(await through(restrictedInD, method, run(id, rest)), `${method} ${id}`).toBe(PASSED);
        expect(await through(restrictedInC, method, run(id, rest), { type: "agent", agentId: "a1", companyId: C }), `${method} ${id}`).toBe(PASSED);
      }
    }
  });
});

describe("routeGate on an environment lease", () => {
  // Core 2026.1117.0, routes/environments.js:924-932: GET /environment-leases/:leaseId, for any member of
  // any company (assertBoardOrgAccess, :306-308), answers the lease with its metadata untouched
  // (toEnvironmentLease, services/environments.js:126-148). A run stores its workspace realization there
  // (environment-run-orchestrator.js:471-477): the project's id, workspace path, repository URL and ref,
  // the branch, by default named from the task's identifier and title (workspace-runtime.js:2645, :474),
  // and the provision command (workspace-realization.js:190-215). The core reads the lease by id in any
  // company (getLeaseById, :714) and answers 404 "Environment lease not found" for one it does not find.
  const LEASE = "aaaa1111-aaaa-4111-8111-aaaaaaaa1111";
  const NOT_FOUND = [{ status: 404, body: { error: "Environment lease not found" } }];
  const VISIBLE = "7777aaaa-7777-4777-8777-77777777aaaa";
  const tasks = [issue(VISIBLE), issue(T_UUID), issue(VISIBLE.replace("7777aaaa", "8888bbbb"), D)];
  function leaseGate(leases: Record<string, { companyId: string; issueId: string | null }>, answer: (input: { action: string; resource: Record<string, unknown> }) => unknown, extra: Record<string, unknown> = {}) {
    const asked: Array<[string, unknown]> = [];
    const looked: Array<[string, string]> = [];
    const gate = routeGate({
      decide: async (input) => { asked.push([input.action, input.resource.issueId ?? input.resource.companyId]); return answer(input) as never; },
      findIssues: async (ref) => tasks.filter(({ id }) => id === ref),
      findProjects: async () => [],
      rowTask: async (kind: string, id: string) => { looked.push([kind, id]); return leases[id] ?? null; },
      ...extra,
    });
    const send = async (ref: string, req: Record<string, unknown> = {}) => {
      const { res, next, sent } = exchange();
      await gate("environment_lease" as never, { actor: person, method: "GET", params: { kyoubeRef: ref }, ...req } as never, res, next);
      return [sent, next.mock.calls.length];
    };
    return { send, asked, looked };
  }
  const hidingTask = (hidden: string[]) => ({ action, resource }: { action: string; resource: Record<string, unknown> }) =>
    (action === "issue:read" && hidden.includes(resource.issueId as string)) || (action === "company_scope:read" && hidden.includes("company"))
      ? { allowed: false, reason: "deny_kyoube_visibility", explanation: "no" }
      : { allowed: true, reason: "allow_company_member" };

  it("is mounted on one lease and on an environment's lease list, and on nothing else of the environments", async () => {
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => at.includes("environment"))).toEqual([
      ["environment_lease", "/environment-leases/:kyoubeRef"],
      ["environment_lease_list", "/environments/:kyoubeRef/leases"],
    ]);
  });

  it("refuses a restricted person a read of a lease whose task is hidden, with the core's own not-found for a lease it does not find", async () => {
    const made = leaseGate({ [LEASE]: { companyId: C, issueId: T_UUID } }, hidingTask([T_UUID]));
    for (const method of ["GET", "HEAD"]) {
      for (const spelling of [LEASE, ...respell(LEASE)]) expect(await made.send(spelling, { method }), `${method} ${spelling}`).toEqual([NOT_FOUND, 0]);
    }
    expect(made.asked[0]).toEqual(["issue:read", T_UUID]);
    // One lookup of the canonical id each time, in the lease table.
    expect(new Set(made.looked.map((entry) => entry.join(" ")))).toEqual(new Set([`environment_lease ${LEASE}`]));
  });

  it("judges reads only: the core serves nothing but GET under a lease, so any other method goes on unlooked-at to the core's API route not found, whatever lease it names", async () => {
    // Core 2026.1117.0 serves only GET /environment-leases/:leaseId (routes/environments.js:924); judging
    // another method would answer a hidden lease 404 "Environment lease not found" and a missing or
    // visible one the core's 404 "API route not found", which tells a held id from a missing one.
    const made = leaseGate({ [LEASE]: { companyId: C, issueId: T_UUID } }, hidingTask([T_UUID]));
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) expect(await made.send(LEASE, { method }), method).toEqual([[], 1]);
    expect([made.looked, made.asked]).toEqual([[], []]);
  });

  it("refuses a restricted person a lease of no task, or whose task is gone or of another company, by company scope in the lease's company", async () => {
    for (const lease of [{ companyId: C, issueId: null }, { companyId: C, issueId: "bbbb2222-bbbb-4222-8222-bbbbbbbb2222" }, { companyId: C, issueId: VISIBLE.replace("7777aaaa", "8888bbbb") }]) {
      const refused = leaseGate({ [LEASE]: lease }, hidingTask(["company"]));
      expect(await refused.send(LEASE), JSON.stringify(lease)).toEqual([NOT_FOUND, 0]);
      expect(refused.asked).toEqual([["company_scope:read", C]]);
      expect(await leaseGate({ [LEASE]: lease }, hidingTask([])).send(LEASE), JSON.stringify(lease)).toEqual([[], 1]);
    }
  });

  it("passes a lease of a task the person may see, an unknown lease, a ref that is no UUID, an agent and an unrestricted person", async () => {
    expect(await leaseGate({ [LEASE]: { companyId: C, issueId: VISIBLE } }, hidingTask([T_UUID])).send(LEASE)).toEqual([[], 1]);
    // Unknown: the core answers its own 404, the same body as the gate's.
    expect(await leaseGate({}, hidingTask([T_UUID])).send(LEASE)).toEqual([[], 1]);
    // A lease of another company is judged there: a person who is no member of it gets the core's answer.
    expect(await leaseGate({ [LEASE]: { companyId: D, issueId: VISIBLE.replace("7777aaaa", "8888bbbb") } }, hidingTask([T_UUID])).send(LEASE)).toEqual([[], 1]);
    const notUuid = leaseGate({ [LEASE]: { companyId: C, issueId: T_UUID } }, hidingTask([T_UUID]));
    expect(await notUuid.send("lease-1")).toEqual([[], 1]);
    expect(notUuid.looked).toEqual([]);
    const byAgent = leaseGate({ [LEASE]: { companyId: C, issueId: T_UUID } }, hidingTask([T_UUID]));
    expect(await byAgent.send(LEASE, { actor: { type: "agent", agentId: "a1" } })).toEqual([[], 1]);
    expect(byAgent.looked).toEqual([]);
    expect(await leaseGate({ [LEASE]: { companyId: C, issueId: T_UUID } }, hidingTask([])).send(LEASE)).toEqual([[], 1]);
  });

  it("answers 503 when the lookup fails where need-to-know may be on, and goes on where it is off", async () => {
    const failing = leaseGate({}, hidingTask([]), { rowTask: async () => { throw new Error("db down"); }, needToKnow: async () => true, report: () => {} });
    expect(await failing.send(LEASE)).toEqual([[UNAVAILABLE], 0]);
    const off = leaseGate({}, hidingTask([]), { rowTask: async () => { throw new Error("db down"); }, needToKnow: async () => false, report: () => {} });
    expect(await off.send(LEASE)).toEqual([[], 1]);
  });
});

describe("routeGate on an environment's lease list", () => {
  // Core 2026.1117.0, routes/environments.js:912-922: GET /environments/:id/leases lists every lease of an
  // environment, each with its company, task, run and metadata as above, for any member of any company.
  // Environments belong to the instance, not a company (packages/db/src/schema/environments.ts has no
  // company column), so one list mixes companies. The gate refuses a person the decision restricts in
  // any company of theirs (the actor's companyIds, middleware/auth.js:214), and reads nothing itself.
  const ENV = "9999bbbb-9999-4999-8999-99999999bbbb";
  const REFUSED = [{ status: 403, body: { error: "Environment leases are outside this actor's authorization boundary" } }];
  const member = { ...person, companyIds: [C, D] };
  const allowed = () => ({ allowed: true, reason: "allow_company_member" });
  const restrictedIn = (companyId: string, reason = "deny_kyoube_visibility") => ({ action, resource }: { action: string; resource: Record<string, unknown> }) =>
    action === "company_scope:read" && resource.companyId === companyId ? { allowed: false, reason, explanation: "no" } : allowed();
  function listGate(answer: (input: { action: string; resource: Record<string, unknown> }) => unknown, extra: Record<string, unknown> = {}) {
    const asked: Array<[string, unknown]> = [];
    const calls: string[] = [];
    const policyAsked: Array<string | null> = [];
    const gate = routeGate({
      decide: async (input) => { asked.push([input.action, input.resource.companyId]); return answer(input) as never; },
      findIssues: async (ref) => { calls.push(`issue ${ref}`); return []; },
      findProjects: async (ref) => { calls.push(`project ${ref}`); return []; },
      rowTask: async (kind: string, id: string) => { calls.push(`${kind} ${id}`); return null; },
      rowCompanies: async (kind: string, id: string) => { calls.push(`${kind} ${id}`); return []; },
      needToKnow: async (companyId: string | null) => { policyAsked.push(companyId); return true; },
      report: () => {},
      ...extra,
    });
    const send = async (req: Record<string, unknown> = {}) => {
      const { res, next, sent } = exchange();
      await gate("environment_lease_list" as never, { actor: member, method: "GET", params: { kyoubeRef: ENV }, ...req } as never, res, next);
      return [sent, next.mock.calls.length];
    };
    return { send, asked, calls, policyAsked };
  }

  it("refuses a person restricted in any company of theirs, the same for every environment the path names, reading nothing", async () => {
    for (const [companyId, reason] of [[C, "deny_kyoube_visibility"], [D, "deny_kyoube_visibility"], [C, "deny_kyoube_visibility_unavailable"]] as const) {
      const made = listGate(restrictedIn(companyId, reason));
      for (const ref of [ENV, ...respell(ENV), T_UUID, "not-an-id"]) expect(await made.send({ params: { kyoubeRef: ref } }), `${companyId} ${reason} ${ref}`).toEqual([REFUSED, 0]);
      expect(new Set(made.asked.map((entry) => entry.join(" ")))).toEqual(new Set([`company_scope:read ${C}`, `company_scope:read ${D}`]));
      expect(made.calls).toEqual([]);
    }
    // The actor's company ids in any spelling of the UUID are asked in the canonical one, each once.
    const spelled = listGate(restrictedIn(C));
    expect(await spelled.send({ actor: { ...person, companyIds: [C.toUpperCase(), C, `{${D}}`] } })).toEqual([REFUSED, 0]);
    expect(spelled.asked.sort()).toEqual([["company_scope:read", C], ["company_scope:read", D]]);
  });

  it("passes a person restricted in none of their companies, and every other denial", async () => {
    for (const answer of [allowed, restrictedIn("aaaa1111-aaaa-4111-8111-aaaaaaaa1111"), hiddenFor("deny_company_boundary"), hiddenFor("deny_missing_grant"), () => null]) {
      expect(await listGate(answer).send()).toEqual([[], 1]);
    }
  });

  it("passes a person of no company (an instance admin or the local board) without a decision, and agents", async () => {
    for (const actor of [{ ...person, isInstanceAdmin: true, companyIds: [] }, { type: "board", source: "local_implicit" }, { ...person, companyIds: "c1" }, { type: "agent", agentId: "a1", companyIds: [C] }]) {
      const made = listGate(restrictedIn(C));
      expect(await made.send({ actor }), JSON.stringify(actor)).toEqual([[], 1]);
      expect(made.asked).toEqual([]);
    }
  });

  it("judges only reads: the core serves nothing else under the path", async () => {
    for (const method of ["POST", "PATCH", "DELETE", "OPTIONS"]) {
      const made = listGate(restrictedIn(C));
      expect(await made.send({ method }), method).toEqual([[], 1]);
      expect(made.asked).toEqual([]);
    }
    for (const method of ["GET", "HEAD", "get", undefined]) expect(await listGate(restrictedIn(C)).send({ method }), String(method)).toEqual([REFUSED, 0]);
  });

  it("answers 503 when a decision fails where need-to-know may be on, and goes on where it is off", async () => {
    const decideDown = () => { throw new Error("decide down"); };
    const failing = listGate(decideDown);
    expect(await failing.send()).toEqual([[UNAVAILABLE], 0]);
    expect(failing.policyAsked.sort()).toEqual([C, D]);
    expect(await listGate(decideDown, { needToKnow: async () => false }).send()).toEqual([[], 1]);
  });
});

describe("routeGate on a company-wide read under one task's path (issue_company)", () => {
  // Core 2026.1117.0, routes/issues.js:13095-13116: GET /issues/:id/decision-receipts, the resolved
  // decisions whose origin is a task of the person's own conversation, selected by the core's SQL only
  // (services/conversation-decision-receipts.js, decision-history.js), with titles, chosen options,
  // agent and project names and origin tasks. Refused to a restricted person in the task's company.
  const REFUSED = [{ status: 403, body: { error: "Company scope is outside this actor's authorization boundary" } }];
  const restricted = (companyId: string) => ({ action, resource }: { action: string; resource: Record<string, unknown> }) =>
    action === "company_scope:read" && resource.companyId === companyId ? { allowed: false, reason: "deny_kyoube_visibility", explanation: "no" } : { allowed: true, reason: "allow_company_member" };
  const tasks = [issue(T_UUID), { ...issue(T_UUID, D), identifier: "PAP-17" }];
  const send = async (ref: string, answer: ReturnType<typeof restricted>, req: Record<string, unknown> = {}) => {
    const asked: unknown[] = [];
    const gate = routeGate({ decide: async (input) => { asked.push(input.resource.companyId); return answer(input) as never; }, findIssues: async (r) => tasks.filter(({ id }) => id === r), findProjects: async () => [] });
    const { res, next, sent } = exchange();
    await gate("issue_company" as never, { actor: person, method: "GET", params: { kyoubeRef: ref }, ...req } as never, res, next);
    return { outcome: [sent, next.mock.calls.length], asked };
  };

  it("refuses a restricted person in the task's company, reads only, and passes everyone else", async () => {
    expect((await send(T_UUID, restricted(C))).outcome).toEqual([REFUSED, 0]);
    expect((await send(T_UUID, restricted(D))).outcome).toEqual([REFUSED, 0]); // the second row is in D
    expect((await send(T_UUID, restricted("nowhere"))).outcome).toEqual([[], 1]);
    expect((await send("PAP-99", restricted(C))).outcome).toEqual([[], 1]);
    for (const method of ["POST", "PATCH", "DELETE"]) {
      const write = await send(T_UUID, restricted(C), { method });
      expect(write.outcome, method).toEqual([[], 1]);
      expect(write.asked).toEqual([]);
    }
    expect((await send(T_UUID, restricted(C), { actor: { type: "agent", agentId: "a1" } })).outcome).toEqual([[], 1]);
  });
});

describe("toCanonicalUuid", () => {
  // What Postgres 16.15 and 17.11 read as a uuid, run in throwaway containers (uuid_in, utils/adt/uuid.c
  // string_to_uuid): 32 hex digits in either case, one hyphen allowed after any group of four but the
  // last, the whole optionally in one pair of braces, and nothing else, no white space either. Every
  // other spelling fails with 22P02 (invalid_text_representation), so a core route that hands it to the
  // database finds no row: it goes on to the core as it is.
  const HEX = T_UUID.replaceAll("-", "");
  const groups = HEX.match(/.{4}/g)!;
  const hyphenAfter = (...after: number[]) => groups.map((group, i) => group + (after.includes(i) ? "-" : "")).join("");

  it("spells every form Postgres reads as a UUID the canonical way", () => {
    const read = [
      T_UUID,
      T_UUID.toUpperCase(),
      "{" + T_UUID + "}",
      "{" + T_UUID.toUpperCase() + "}",
      HEX,
      "{" + HEX + "}",
      hyphenAfter(0, 1, 2, 3, 4, 5, 6),
      "{" + hyphenAfter(0, 1, 2, 3, 4, 5, 6) + "}",
      hyphenAfter(1),
      hyphenAfter(6),
      hyphenAfter(0),
      hyphenAfter(3, 4),
      hyphenAfter(1, 2, 3).toUpperCase(),
    ];
    for (const spelling of read) expect(toCanonicalUuid(spelling), spelling).toBe(T_UUID);
  });

  it("is null for every spelling Postgres refuses, and for anything else", () => {
    const refused = [
      HEX.slice(0, 5) + "-" + HEX.slice(5), // a hyphen inside a group of four
      HEX.slice(0, 31) + "-" + HEX.slice(31),
      HEX + "-", // after the last group
      "-" + HEX,
      "-" + T_UUID,
      T_UUID + "-",
      T_UUID.replace("-", "--"),
      "{" + T_UUID, // one brace alone
      T_UUID + "}",
      "}" + T_UUID + "{",
      "{{" + T_UUID + "}}",
      "{-" + T_UUID + "}",
      "{" + T_UUID + "-}",
      "{ " + T_UUID + " }",
      " " + T_UUID, // white space: the gate trims a path parameter before it asks
      T_UUID + " ",
      "\t" + T_UUID + "\n",
      T_UUID + "\u00a0",
      T_UUID.slice(1),
      T_UUID + "3",
      T_UUID.replace("3", "g"),
      HEX + HEX.slice(0, 4),
    ];
    for (const spelling of refused) expect(toCanonicalUuid(spelling), JSON.stringify(spelling)).toBeNull();
    for (const other of ["PAP-17", "pap-17", "", "secret", "count", "{}", "-", "{-}"]) expect(toCanonicalUuid(other), other).toBeNull();
  });
});

describe("coreLookups", () => {
  /** A drizzle stand-in that records each select's columns and condition. */
  function fakeDb(rows: unknown[]) {
    const queries: Array<{ columns: string[]; table: unknown; where: unknown }> = [];
    const db = { select: (columns: Record<string, unknown>) => ({ from: (table: unknown) => ({ where: async (where: unknown) => { queries.push({ columns: Object.keys(columns), table, where }); return rows; } }) }) };
    return { db, queries };
  }
  const tables = {
    issues: { id: "issues.id", identifier: "issues.identifier", companyId: "issues.companyId", projectId: "issues.projectId", parentId: "issues.parentId", assigneeAgentId: "issues.assigneeAgentId", assigneeUserId: "issues.assigneeUserId", status: "issues.status" },
    projects: { id: "projects.id", companyId: "projects.companyId" },
  };
  const ops = { eq: (column: unknown, value: unknown) => ({ eq: [column, value] }) };

  it("finds a feedback trace by the canonical spelling of its id, with its company and task, and reads nothing for a ref that is no UUID", async () => {
    const TRACE = "aaaa1111-aaaa-4111-8111-aaaaaaaa1111";
    const traceTables = { ...tables, feedbackExports: { id: "fe.id", companyId: "fe.companyId", issueId: "fe.issueId" } };
    const { db, queries } = fakeDb([{ companyId: C, issueId: T_UUID }]);
    for (const spelling of [TRACE, ...respell(TRACE)]) {
      queries.length = 0;
      expect(await coreLookups({ db, tables: traceTables, ops }).findFeedbackTrace(spelling), spelling).toEqual({ companyId: C, issueId: T_UUID });
      expect(queries).toEqual([{ columns: ["companyId", "issueId"], table: traceTables.feedbackExports, where: { eq: ["fe.id", TRACE] } }]);
    }
    queries.length = 0;
    expect(await coreLookups({ db, tables: traceTables, ops }).findFeedbackTrace("trace-1")).toBeNull();
    expect(queries).toEqual([]);
    expect(await coreLookups({ db: fakeDb([]).db, tables: traceTables, ops }).findFeedbackTrace(TRACE)).toBeNull();
    await expect(coreLookups({ db, tables, ops }).findFeedbackTrace(TRACE)).rejects.toThrow();
  });

  it("finds an Inbox question's company and task by the canonical spelling of its id, and reads nothing for a ref that is no UUID", async () => {
    // issue_thread_interactions.id (uuid, primary key), .company_id and .issue_id, both NOT NULL
    // (core 2026.1207.0 packages/db/src/schema/issue_thread_interactions.ts:16-21).
    const ROW = "aaaa1111-aaaa-4111-8111-aaaaaaaa1111";
    const rowTables = { ...tables, issueThreadInteractions: { id: "iti.id", companyId: "iti.companyId", issueId: "iti.issueId" } };
    const { db, queries } = fakeDb([{ companyId: C, issueId: T_UUID }]);
    for (const spelling of [ROW, ...respell(ROW)]) {
      queries.length = 0;
      expect(await coreLookups({ db, tables: rowTables, ops }).interactionTask(spelling), spelling).toEqual({ companyId: C, issueId: T_UUID });
      expect(queries).toEqual([{ columns: ["companyId", "issueId"], table: rowTables.issueThreadInteractions, where: { eq: ["iti.id", ROW] } }]);
    }
    queries.length = 0;
    expect(await coreLookups({ db, tables: rowTables, ops }).interactionTask("q-1")).toBeNull();
    expect(queries).toEqual([]);
    expect(await coreLookups({ db: fakeDb([]).db, tables: rowTables, ops }).interactionTask(ROW)).toBeNull();
    await expect(coreLookups({ db, tables, ops }).interactionTask(ROW)).rejects.toThrow();
  });

  it("reads a row kind's company and task with one read by the table's primary key, in the canonical spelling, and nothing for a ref that is no UUID", async () => {
    const ROW = "aaaa1111-aaaa-4111-8111-aaaaaaaa1111";
    expect(ROW_TASK).toEqual({
      environment_lease: { table: "environmentLeases", idColumn: "id", companyColumn: "companyId", issueColumn: "issueId" },
    });
    for (const [kind, spec] of Object.entries(ROW_TASK)) {
      const rowTables = { ...tables, [spec.table]: { [spec.idColumn]: "row.id", [spec.companyColumn]: "row.companyId", [spec.issueColumn]: "row.issueId" } };
      const { db, queries } = fakeDb([{ companyId: C, issueId: T_UUID }]);
      for (const spelling of [ROW, ...respell(ROW)]) {
        queries.length = 0;
        expect(await coreLookups({ db, tables: rowTables, ops }).rowTask(kind as never, spelling), spelling).toEqual({ companyId: C, issueId: T_UUID });
        expect(queries).toEqual([{ columns: ["companyId", "issueId"], table: (rowTables as Record<string, unknown>)[spec.table], where: { eq: ["row.id", ROW] } }]);
      }
      queries.length = 0;
      expect(await coreLookups({ db, tables: rowTables, ops }).rowTask(kind as never, "run-1")).toBeNull();
      expect(queries).toEqual([]);
      expect(await coreLookups({ db: fakeDb([]).db, tables: rowTables, ops }).rowTask(kind as never, ROW)).toBeNull();
      await expect(coreLookups({ db, tables, ops }).rowTask(kind as never, ROW)).rejects.toThrow();
    }
    await expect(coreLookups({ db: fakeDb([]).db, tables, ops }).rowTask("toString" as never, ROW)).rejects.toThrow();
  });

  it("finds a decision by the canonical spelling of its id, with its company, its origin task, its rule key and every target row", async () => {
    const DECISION = "8888bbbb-8888-4888-8888-88888888bbbb";
    const decisionTables = {
      ...tables,
      decisions: { id: "decisions.id", companyId: "decisions.companyId", originIssueId: "decisions.originIssueId", ruleKey: "decisions.ruleKey" },
      decisionTargetIssues: { decisionId: "dti.decisionId", issueId: "dti.issueId", companyId: "dti.companyId" },
    };
    const queries: Array<{ columns: Record<string, unknown>; table: unknown; where: unknown }> = [];
    const db = {
      select: (columns: Record<string, unknown>) => ({
        from: (table: unknown) => ({
          where: async (where: unknown) => {
            queries.push({ columns, table, where });
            return table === decisionTables.decisions ? [{ companyId: C, originIssueId: T_UUID, ruleKey: "attention.bulk_archive" }] : [{ issueId: P_UUID, companyId: C }];
          },
        }),
      }),
    };
    for (const spelling of [DECISION, ...respell(DECISION)]) {
      queries.length = 0;
      expect(await coreLookups({ db, tables: decisionTables, ops }).findDecision(spelling), spelling).toEqual({ companyId: C, originIssueId: T_UUID, ruleKey: "attention.bulk_archive", targets: [{ issueId: P_UUID, companyId: C }] });
      expect(queries).toEqual([
        { columns: { companyId: "decisions.companyId", originIssueId: "decisions.originIssueId", ruleKey: "decisions.ruleKey" }, table: decisionTables.decisions, where: { eq: ["decisions.id", DECISION] } },
        { columns: { issueId: "dti.issueId", companyId: "dti.companyId" }, table: decisionTables.decisionTargetIssues, where: { eq: ["dti.decisionId", DECISION] } },
      ]);
    }
    // No decision: nothing more is read; no UUID: nothing at all.
    const none = { select: () => ({ from: () => ({ where: async () => [] }) }) };
    expect(await coreLookups({ db: none, tables: decisionTables, ops }).findDecision(DECISION)).toBeNull();
    queries.length = 0;
    expect(await coreLookups({ db, tables: decisionTables, ops }).findDecision("PAP-1")).toBeNull();
    expect(queries).toEqual([]);
    await expect(coreLookups({ db, tables, ops }).findDecision(DECISION)).rejects.toThrow();
  });

  it("reads a row kind's company with one read by the table's primary key, in the canonical spelling, and nothing for a ref that is no UUID", async () => {
    const ROW = "9999cccc-9999-4999-8999-99999999cccc";
    for (const [kind, spec] of Object.entries(ROW_COMPANY)) {
      const rowTables = { ...tables, [spec.table]: { [spec.idColumn]: `${spec.table}.${spec.idColumn}`, [spec.companyColumn]: `${spec.table}.${spec.companyColumn}` } };
      const { db, queries } = fakeDb([{ companyId: C }, { companyId: C }]);
      for (const spelling of [ROW, ...respell(ROW)]) {
        queries.length = 0;
        expect(await coreLookups({ db, tables: rowTables, ops }).rowCompanies(kind as never, spelling), `${kind} ${spelling}`).toEqual([C]);
        expect(queries).toEqual([{ columns: ["companyId"], table: (rowTables as Record<string, unknown>)[spec.table], where: { eq: [`${spec.table}.${spec.idColumn}`, ROW] } }]);
      }
      queries.length = 0;
      expect(await coreLookups({ db, tables: rowTables, ops }).rowCompanies(kind as never, "PAP-1")).toEqual([]);
      expect(queries).toEqual([]);
      expect(await coreLookups({ db: fakeDb([]).db, tables: rowTables, ops }).rowCompanies(kind as never, ROW)).toEqual([]);
      // Without its table the lookup fails, so the gate answers 503 where need-to-know may be on.
      await expect(coreLookups({ db, tables, ops }).rowCompanies(kind as never, ROW)).rejects.toThrow();
    }
    await expect(coreLookups({ db: fakeDb([]).db, tables, ops }).rowCompanies("toString" as never, ROW)).rejects.toThrow();
  });

  it("reads each row kind in the table and columns core 2026.1117.0 has, and the Responsibilities' in those 2026.1207.0 adds (packages/db/src/schema)", () => {
    expect(ROW_COMPANY).toEqual({
      approval: { table: "approvals", idColumn: "id", companyColumn: "companyId" },
      routine: { table: "routines", idColumn: "id", companyColumn: "companyId" },
      routine_trigger: { table: "routineTriggers", idColumn: "id", companyColumn: "companyId" },
      status_card: { table: "statusCards", idColumn: "id", companyColumn: "companyId" },
      agent_runtime: { table: "agents", idColumn: "id", companyColumn: "companyId" },
      secret_usage: { table: "companySecrets", idColumn: "id", companyColumn: "companyId" },
      // responsibilities.ts:59-63 and :23-27, responsibility_dashboard_versions.ts:15-19: each id a uuid
      // primary key, each company_id NOT NULL; schema/index.ts:55 and :292 export them under these names.
      responsibility: { table: "responsibilities", idColumn: "id", companyColumn: "companyId" },
      responsibility_area: { table: "responsibilityAreas", idColumn: "id", companyColumn: "companyId" },
      responsibility_dashboard_version: { table: "responsibilityDashboardVersions", idColumn: "id", companyColumn: "companyId" },
    });
  });

  it("finds a task by id, or by its identifier upper-cased, with the columns the decision needs", async () => {
    const { db, queries } = fakeDb([issue(T_UUID)]);
    const { findIssues } = coreLookups({ db, tables, ops });
    expect(await findIssues(T_UUID)).toEqual([issue(T_UUID)]);
    await findIssues("pap-17");
    expect(queries.map(({ table, where }) => [table, where])).toEqual([[tables.issues, { eq: ["issues.id", T_UUID] }], [tables.issues, { eq: ["issues.identifier", "PAP-17"] }]]);
    expect(queries[0]!.columns.sort()).toEqual(["assigneeAgentId", "assigneeUserId", "companyId", "id", "parentId", "projectId", "status"]);
  });

  it("looks a task up by its id however the UUID is spelt, as Postgres would read it", async () => {
    for (const spelling of respell(T_UUID)) {
      const { db, queries } = fakeDb([issue(T_UUID)]);
      await coreLookups({ db, tables, ops }).findIssues(spelling);
      expect(queries.map(({ where }) => where), spelling).toContainEqual({ eq: ["issues.id", T_UUID] });
    }
  });

  it("looks a project up by its id however the UUID is spelt, and still asks the shortname resolver as before", async () => {
    for (const spelling of respell(P_UUID)) {
      const { db, queries } = fakeDb([{ id: P_UUID, companyId: C }]);
      const resolved: string[] = [];
      const resolveProjectReference = async (_companyId: string, reference: string) => { resolved.push(reference); return { project: null, ambiguous: false }; };
      expect(await coreLookups({ db, tables, ops, resolveProjectReference }).findProjects(spelling, C), spelling).toEqual([{ id: P_UUID, companyId: C }]);
      expect(queries.map(({ where }) => where), spelling).toEqual([{ eq: ["projects.id", P_UUID] }]);
      // A canonical id (any case) never was a shortname; the other spellings are asked about as they were.
      expect(resolved, spelling).toEqual(spelling === P_UUID.toUpperCase() ? [] : [spelling]);
    }
  });

  it("answers the core's not-found for a hidden task named by any spelling of its UUID", async () => {
    // Only the id lookup of the canonical id finds the row, as in Postgres.
    const db = { select: () => ({ from: () => ({ where: async (where: { eq: [string, string] }) => (where.eq[0] === "issues.id" && where.eq[1] === T_UUID ? [issue(T_UUID)] : []) }) }) };
    const gate = routeGate({ decide: async () => ({ allowed: false, reason: "deny_kyoube_visibility" }), ...coreLookups({ db, tables, ops }) });
    for (const spelling of respell(T_UUID)) {
      const { res, next, sent } = exchange();
      await gate("issue", { actor: person, params: { kyoubeRef: spelling } }, res, next);
      expect(sent, spelling).toEqual([{ status: 404, body: { error: "Issue not found" } }]);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it("finds a project by id, or by shortname through the core's resolver in a named company", async () => {
    const { db, queries } = fakeDb([{ id: P_UUID, companyId: C }]);
    const resolved: Array<[string, string]> = [];
    const resolveProjectReference = async (companyId: string, reference: string) => {
      resolved.push([companyId, reference]);
      if (reference === "twins") return { project: null, ambiguous: true };
      return reference === "secret" ? { project: { id: P_UUID, companyId, urlKey: "secret" }, ambiguous: false } : { project: null, ambiguous: false };
    };
    const { findProjects } = coreLookups({ db, tables, ops, resolveProjectReference });
    expect(await findProjects(P_UUID, null)).toEqual([{ id: P_UUID, companyId: C }]);
    expect(queries.map(({ table, where }) => [table, where])).toEqual([[tables.projects, { eq: ["projects.id", P_UUID] }]]);
    expect(await findProjects("secret", C)).toEqual([{ id: P_UUID, companyId: C }]);
    expect(await findProjects("twins", C)).toEqual([]);
    expect(await findProjects("nothing", C)).toEqual([]);
    // Without a company the core does not resolve a shortname either.
    expect(await findProjects("secret", null)).toEqual([]);
    expect(resolved).toEqual([[C, "secret"], [C, "twins"], [C, "nothing"]]);
    expect(await coreLookups({ db, tables, ops }).findProjects("secret", C)).toEqual([]);
  });
});
