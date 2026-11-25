import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { coreLookups, routeGate, _internals } from "../dist/decide.mjs";
import { compileCompanyPolicy, compileIndex, createPolicyReader, writePolicyFiles } from "../src/index.js";
import { routeGate as bareRouteGate, toCanonicalUuid } from "../src/route-gate.js";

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
