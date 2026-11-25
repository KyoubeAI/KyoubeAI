import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { coreLookups, decideBoard, routeGate, _internals } from "../dist/decide.mjs";
import { compileCompanyPolicy, compileIndex, createPolicyReader, writePolicyFiles } from "../src/index.js";
import { routeGate as bareRouteGate, GATE_NOT_FOUND, GATE_REFUSED, toCanonicalUuid } from "../src/route-gate.js";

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

  it("judges a task or project on every method, so a write to a hidden one gets the same not-found as a read", async () => {
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "delete", undefined]) {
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
  const KINDS: Array<{ kind: string; params: (ref: string) => Record<string, string>; lookups: (rows: Rows, calls: Calls) => Record<string, unknown>; named: (companyId: string) => { ref: string; rows: Rows }; refused: string; method: string }> = [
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
  ];
  /** Kinds whose path names the company itself, so they need no lookup. */
  const LOOKED_UP = KINDS.filter(({ kind }) => kind !== "company" && kind !== "company_write");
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
      await gate(spec.kind as never, { actor: person, method: spec.method, params: ref === undefined ? {} : spec.params(ref), query: {}, ...req } as never, res, next);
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

      it(spec.kind === "company_write" ? "judges only writes: a read under the path goes on to the core's own checks, without a decision" : "judges only reads: a write under the path goes on to the core's own checks, without a lookup or a decision", async () => {
        const { ref, rows } = spec.named(C);
        const made = wideGate(spec, { rows, answer: restrictedIn(C) });
        const writes = ["POST", "PUT", "PATCH", "DELETE", "post"];
        // HEAD runs a GET route's handler; a request without a method is read as the core reads it, as a GET.
        const reads = ["GET", "HEAD", "get", undefined];
        const [passed, judged] = spec.kind === "company_write" ? [[...reads, "OPTIONS"], writes] : [[...writes, "OPTIONS"], reads];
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
    ]);
    const spec = KINDS.find(({ kind }) => kind === "company")!;
    const refused = wideGate(spec, { answer: restrictedIn(T_UUID) });
    expect(await refused.send(T_UUID)).toEqual({ sent: [{ status: 403, body: { error: spec.refused } }], nexts: 0 });
    const open = wideGate(spec, { answer: allowed });
    expect(await open.send(T_UUID)).toEqual({ sent: [], nexts: 1 });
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
    }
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
    expect([...new Set((ROUTE_GATE_PATHS as Array<[string, string]>).map(([kind]) => kind))]).toEqual(["issue", "project", "company", "tool_connection", "tool_run", "case", "chat_endpoint", "company_write"]);
    expect(Object.keys(ROUTE_GATE_FALLBACK).sort()).toEqual(["case", "chat_endpoint", "company", "company_write", "issue", "project", "tool_connection", "tool_run"]);
    expect(Object.keys(GATE_REFUSED).sort()).toEqual(["case", "chat_endpoint", "company", "company_write", "tool_connection"]);
    const lookups = coreLookups({ db: {}, tables: { issues: {}, projects: {} }, ops: { eq: () => ({}) } });
    // decisionTargets serves the Inbox filter (attention.ts), not the gate.
    expect(Object.keys(lookups).sort()).toEqual(["caseCompanies", "chatEndpointCompanies", "decisionTargets", "findIssues", "findProjects", "runTasks", "toolConnectionCompanies"]);
    // The paths the removed entries named are mounted by nothing.
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([, at]) => /pipeline|case-events/.test(at))).toEqual([]);
  });

  it("company_write: refuses a restricted person every change to company-wide observability export, and leaves its settings page and everyone else alone", async () => {
    // Core 2026.1117.0, routes/agent-observability.js: PUT and DELETE /companies/:companyId/observability
    // and POST …/observability/test, authorised by canManageAiConnections (connections:configure, which
    // operators hold by default); GET returns the configuration only.
    const { ROUTE_GATE_PATHS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect((ROUTE_GATE_PATHS as Array<[string, string]>).filter(([kind]) => kind === "company_write")).toEqual([["company_write", "/companies/:kyoubeCompanyId/observability"]]);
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

  // visibility-route-gate mounts the chat endpoint gate with api.use at /chat-endpoints/:kyoubeRef, which
  // Express matches as a prefix, as for a case.
  it("chat_endpoint: refuses every read under /chat-endpoints/<id>, the endpoint and each page under it, and passes every write under it on", async () => {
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
    for (const [method, rest] of [["PATCH", "/"], ["POST", "/test"], ["PUT", "/resources"], ["POST", "/github/identity"], ["DELETE", "/principals/p1/link"], ["POST", "/deliveries/d1/replay"]]) {
      const made = wideGate(spec, { rows, answer: restrictedIn(C) });
      expect(await made.send(ref, under(ref, method!, rest!)), `${method} ${rest}`).toEqual({ sent: [], nexts: 1 });
      expect(made.asked).toEqual([]);
    }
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
    };
    // Only the id lookup of the canonical id finds a row, as in Postgres.
    const db = { select: () => ({ from: () => ({ where: async (where: { eq: [string, string] }) => (where.eq[0].endsWith(".id") && where.eq[1] === ROW ? [{ companyId: C }] : []) }) }) };
    const lookups = coreLookups({ db, tables, ops: { eq: (column: unknown, value: unknown) => ({ eq: [column, value] }) } });
    for (const spec of LOOKED_UP) {
      const gate = routeGate({ decide: async (input: { action: string; resource: Record<string, unknown> }) => restrictedIn(C)(input) as never, ...lookups });
      for (const spelling of [ROW, ...respell(ROW)]) {
        const { res, next, sent } = exchange();
        await gate(spec.kind as never, { actor: person, method: "GET", params: spec.params(spelling), query: {} } as never, res, next);
        // The core reads a tool connection ref by id only when it passes its own UUID test, hyphenated in
        // either case (services/tool-access.js getConnectionRow), and as a uid otherwise, which finds
        // nothing here; every other kind's row is read in any spelling Postgres reads.
        const readById = spec.kind !== "tool_connection" || /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(spelling);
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
        await gate(spec.kind as never, { actor: { type: "board", userId }, method: spec.method, params: spec.params(ref), query: {} } as never, res, next);
        expect(next.mock.calls.length === 1 ? "next" : sent, `${spec.kind} ${userId} in ${companyId === C ? "C" : "D"}`).toEqual(expected === "next" ? "next" : [{ status: 403, body: { error: spec.refused } }]);
      }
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
    expect(GATE_NOT_FOUND).toEqual({ issue: { error: "Issue not found" }, project: { error: "Project not found" }, tool_run: { error: "Run not found" } });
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

describe("toCanonicalUuid", () => {
  it("spells every form Postgres reads as a UUID the canonical way, and nothing else", () => {
    for (const spelling of [T_UUID, ...respell(T_UUID), T_UUID.replaceAll("-", "").replace(/(.{4})(?!$)/g, "$1-")]) expect(toCanonicalUuid(spelling), spelling).toBe(T_UUID);
    for (const other of ["PAP-17", "pap-17", "", "secret", "count", T_UUID.slice(1), `${T_UUID}3`, T_UUID.replace("3", "g"), ` ${T_UUID}`]) expect(toCanonicalUuid(other), other).toBeNull();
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
