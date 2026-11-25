import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ATTENTION_SOURCE_KINDS, coreLookups, filterAttention, _internals } from "../dist/decide.mjs";

// The Inbox of core 2026.1117.0 (routes/attention.js, services/attention.js) for a restricted person.
// tests/fixtures/core-attention-2026.1117.0.js is server/dist/services/attention.js copied verbatim
// from ghcr.io/paperclipai/paperclip:2026.1117.0; the tests below run its own functions where the
// filter has to answer as the core does.
const CORE = await readFile(new URL("./fixtures/core-attention-2026.1117.0.js", import.meta.url), "utf8");

const C = "1111aaaa-1111-4111-8111-11111111aaaa";
const NOW = Date.parse("2026-11-26T12:00:00.000Z"); // a Thursday
const GENERATED = "2026-11-26T12:00:00.123Z";

type Item = Record<string, any>;
type Route = "list" | "summary" | "taskIndex";

/** The core's own functions, by name, from the fixture: each `function name(…) {…}` at the top level. */
function coreFunctions<T extends string>(names: T[]): Record<T, (...args: any[]) => any> {
  const sources = names.map((name) => {
    const start = CORE.indexOf(`\nfunction ${name}(`);
    if (start < 0) throw new Error(`the fixture has no function ${name}`);
    return CORE.slice(start, CORE.indexOf("\n}\n", start) + 3);
  });
  const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });
  return new Function("badRequest", "Buffer", `${sources.join("\n")}\nreturn { ${names.join(", ")} };`)(badRequest, Buffer);
}
const core = coreFunctions(["timestamp", "startOfUtcDay", "endOfUtcDay", "endOfUtcWeek", "decideOrder", "isDecideNow", "isNewToday", "encodeCursor", "decodeCursor"]);

const issue = (id: string) => ({
  kind: "issue", id, companyId: C, title: `Task ${id}`, identifier: `PAP-${id}`, status: "todo", href: `/PAP/issues/PAP-${id}`,
  metadata: { priority: "medium", assigneeAgentId: null, assigneeUserId: null },
});
/** An item as services/attention.js createItem and enrichAttentionItems shape one. */
function item(sourceKind: string, dedupKey: string, subject: Item, extra: Item = {}): Item {
  return {
    companyId: C, sourceKind, subject, whyNow: "why", decisionVerbs: [], inlineResolvable: true, entryRule: "in", exitRule: "out", dedupKey,
    severity: "medium", activityAt: "2026-11-20T00:00:00.000Z", createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z",
    relatedIssue: null, id: `${sourceKind}:${dedupKey}`, dismissalKey: `attention:${dedupKey}`, dismissal: null, project: null, workspace: null,
    expiresAt: null, ruleKey: null, originAgentName: null, queues: [], shelf: false, retentionDays: 30, keep: false, archivedAt: null,
    retentionVersion: 0, decideBy: null, decideByAttribution: null, snoozedUntil: null, detail: null, trainingExampleId: null, resolverAudience: null,
    rank: 0, ...extra,
  };
}
const other = (kind: string, id: string, metadata: Item = {}) => ({ kind, id, companyId: C, title: `${kind} ${id}`, identifier: null, status: "open", href: null, metadata });
const interaction = (task: string, n = "1", extra: Item = {}) =>
  item("issue_thread_interaction", `interaction:${task}-${n}`, other("interaction", `${task}-${n}`, { kind: "ask_user_questions", issueId: task, createdByAgentId: null, isPlanTarget: false, targetDocumentKey: null }), { relatedIssue: issue(task), ...extra });
/** A decision's id: a UUID, as the core's are, made from its task and number. */
function decisionId(task: string | null, n: string): string {
  const hex = createHash("sha1").update(`decision ${task} ${n}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
/** Each decision's target tasks by decision id, as decision_target_issues holds them (packages/db/src/schema/decisions.ts:86-96). */
const TARGETS = new Map<string, string[]>();
/** A decision about `task` (its origin), its effects aimed at `targets`. */
const decision = (task: string | null, n = "1", targets: string[] = []) => {
  const id = decisionId(task, n);
  TARGETS.set(id, targets);
  return item("decision", `decision:${task}-${n}`, other("decision", id, { originIssueId: task, originAgentId: "ag", bundleId: "b1", bundleTitle: "Bundle" }), { relatedIssue: task ? issue(task) : null });
};
const recovery = (source: string, recovered: string | null, ownerUserId: string | null = null) =>
  item("recovery_action", `recovery:stranded:${source}:cause:f`, other("recovery_action", `rec-${source}`, { kind: "stranded", cause: "cause", ownerType: "user", ownerUserId, sourceIssueId: source, recoveryIssueId: recovered }), { relatedIssue: issue(source) });
const review = (task: string, stalled = false) =>
  item("review", `review:${task}`, stalled ? { ...issue(task), metadata: { ...issue(task).metadata, reviewAttentionState: "stalled" } } : issue(task));
const failedRun = (task: string | null) =>
  item("failed_run", `run:run-${task}`, other("run", `run-${task}`, { agentId: "ag", agentName: "Ag", issueId: task, errorCode: null, error: "boom", retryExhaustedReason: null }), { relatedIssue: task ? issue(task) : null });
const blockedOwner = (task: string, blocker: string) =>
  item("blocker_attention", `blocked-owner:${task}:2026-11-20T00:00:00.000Z`, issue(task), { detail: { kind: "blocker", blockingIssue: { id: blocker, identifier: `PAP-${blocker}`, title: `Task ${blocker}` }, images: [] } });
const terminalBlocker = (terminal: string, blocked: string, count: number) =>
  item("blocker_attention", `blocker:${terminal}`, issue(terminal), { relatedIssue: issue(blocked), detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: count, images: [] } });
const approval = (task: string | null) => item("approval", `approval:ap-${task}`, other("approval", `ap-${task}`, { type: "hire_agent", requestedByAgentId: null, requestedByUserId: "ann", issueId: task }));
const joinRequest = () => item("join_request", "join:j1", other("join_request", "j1", { requestType: "human", requestingUserId: "ann", adapterType: null }));
const budgetAlert = () => item("budget_alert", "budget:p1:w:hard", other("budget_incident", "inc1", { policyId: "p1" }));
const agentError = () => item("agent_error_alert", "agent_error:ag", other("agent", "ag", { role: "worker", errorReason: "PAP-h failed" }));

/** The core's answer for `all`: every item, and the core's figures over all of them. */
function coreFeed(items: Item[], summaryOnly = false): Item {
  const countsBySourceKind = Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind: string) => [kind, 0]));
  for (const each of items) countsBySourceKind[each.sourceKind] = (countsBySourceKind[each.sourceKind] ?? 0) + 1;
  return {
    companyId: C, generatedAt: GENERATED, totalCount: items.length, deskBadgeCount: items.length * 3, countsBySourceKind, nextCursor: null,
    items: items.map((each, index) => ({ ...each, rank: summaryOnly ? 0 : index + 1 })),
  };
}

/** The core's decision: issue:read allowed for the `visible` tasks only. Records each question. */
function allowing(visible: string[]) {
  const asked: Array<{ action: string; resource: Record<string, unknown> }> = [];
  const decide = async (action: string, resource: Record<string, unknown>) => {
    asked.push({ action, resource });
    return { allowed: action === "issue:read" && visible.includes(resource.issueId as string) };
  };
  return { decide, asked };
}

type TargetRow = { decisionId: string; issueId: string; companyId: string };
/** decision_target_issues as the lookup reads it: every row of the decisions asked about. */
const targetsOf = async (decisionIds: string[]): Promise<TargetRow[]> =>
  decisionIds.flatMap((id) => (TARGETS.get(id) ?? []).map((issueId) => ({ decisionId: id, issueId, companyId: C })));

async function run(route: Route, items: Item[], visible: string[], options: Item = {}, lookup: (decisionIds: string[]) => Promise<TargetRow[]> = targetsOf) {
  const { decide, asked } = allowing(visible);
  const fetched: number[] = [];
  const looked: string[][] = [];
  const decisionTargets = async (decisionIds: string[]) => {
    looked.push([...decisionIds]);
    return lookup(decisionIds);
  };
  const outcome: any = await filterAttention({ route, companyId: C, options, fetchFeed: async () => { fetched.push(1); return coreFeed(items, route !== "list"); }, decide, decisionTargets });
  return { outcome, asked, fetched, looked };
}
const ids = (outcome: any) => (outcome.answer.items as Item[]).map((each) => each.id);
const zeroCounts = () => Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind: string) => [kind, 0]));

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  _internals.reset();
  _internals.setNow(() => NOW);
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errors.mockRestore();
  _internals.reset();
});

describe("filterAttention: which items a restricted person gets", () => {
  it("gives exactly the items whose every task the person may see, in the core's order, asking issue:read once for each distinct task", async () => {
    const items = [interaction("v1"), interaction("h1"), decision("v2"), decision("h2"), review("v1"), failedRun("v3"), failedRun("h3"), recovery("v1", null), recovery("h1", null)];
    const { outcome, asked } = await run("list", items, ["v1", "v2", "v3"], { all: true });
    expect(ids(outcome)).toEqual(["issue_thread_interaction:interaction:v1-1", "decision:decision:v2-1", "review:review:v1", "failed_run:run:run-v3", "recovery_action:recovery:stranded:v1:cause:f"]);
    expect(asked.map(({ resource }) => resource.issueId).sort()).toEqual(["h1", "h2", "h3", "v1", "v2", "v3"]);
    for (const { action, resource } of asked) expect({ action, resource }).toEqual({ action: "issue:read", resource: { type: "issue", companyId: C, issueId: resource.issueId } });
  });

  it("never gives an item that names no task, or a kind restricted people are refused: approvals, join requests, budget and agent-error alerts, and any kind it does not know", async () => {
    const items = [approval("v1"), approval(null), joinRequest(), budgetAlert(), agentError(), decision(null), failedRun(null),
      item("productivity_review", "productivity:x", other("agent", "ag")), item("something_new", "new:1", issue("v1"))];
    const { outcome, asked } = await run("list", items, ["v1"], { all: true });
    expect(ids(outcome)).toEqual([]);
    expect(asked).toEqual([]);
    expect(outcome.answer.totalCount).toBe(0);
  });

  it("leaves out an item whose kind does not match its subject or that lacks the task it is about", async () => {
    const wrongSubject = { ...interaction("v1"), subject: issue("v1") };
    const noTask = { ...interaction("v1"), subject: other("interaction", "x", { kind: "ask_user_questions" }) };
    const relatedWithoutId = { ...decision("v1"), relatedIssue: { kind: "issue" } };
    const notAnItem = [null, "x", 3, { sourceKind: "review" }];
    const { outcome } = await run("list", [wrongSubject, noTask, relatedWithoutId, ...notAnItem] as Item[], ["v1", "x"], { all: true });
    expect(ids(outcome)).toEqual([]);
  });

  it("keeps an item addressed to the person only through its task: no item without a task is addressed to a person", async () => {
    const { outcome } = await run("list", [recovery("v1", null, "ann"), recovery("h1", null, "ann"), interaction("v2"), interaction("h2")], ["v1", "v2"], { all: true });
    expect(ids(outcome)).toEqual(["recovery_action:recovery:stranded:v1:cause:f", "issue_thread_interaction:interaction:v2-1"]);
  });

  it("needs both tasks of a recovery action, the one recovered and the recovery task", async () => {
    const { outcome } = await run("list", [recovery("v1", "v2"), recovery("v2", "h1"), recovery("h2", "v1")], ["v1", "v2"], { all: true });
    expect(ids(outcome)).toEqual(["recovery_action:recovery:stranded:v1:cause:f"]);
  });

  it("keeps a visible blocked task's own request to unblock it without naming its blocker, and leaves out every terminal-blocker item", async () => {
    const { outcome } = await run("list", [blockedOwner("v1", "v2"), blockedOwner("v3", "h1"), blockedOwner("h2", "v1"), terminalBlocker("v1", "v2", 4), terminalBlocker("v2", "v1", 1)], ["v1", "v2", "v3"], { all: true });
    expect(ids(outcome)).toEqual([`blocker_attention:blocked-owner:v1:2026-11-20T00:00:00.000Z`, `blocker_attention:blocked-owner:v3:2026-11-20T00:00:00.000Z`]);
    // The first blocker is chosen over every blocker, hidden ones included (services/attention.js blockingIssueMap).
    for (const each of outcome.answer.items) expect(each.detail).toEqual({ kind: "blocker", blockingIssue: null, images: [] });
  });

  it("leaves out a review the core marks stalled, which it does only when nothing covers the task, an open recovery task included", async () => {
    const { outcome } = await run("list", [review("v1"), review("v2", true)], ["v1", "v2"], { all: true });
    expect(ids(outcome)).toEqual(["review:review:v1"]);
  });

  it("passes every other field of a kept item on as the core made it, with its rank among the kept items", async () => {
    const kept = interaction("v1", "1", { queues: [{ key: "q", title: "Q" }], decideBy: "today", trainingExampleId: "t1", dismissal: { isActive: false } });
    const { outcome } = await run("list", [interaction("h1"), kept], ["v1"], { all: true });
    expect(outcome.answer.items).toEqual([{ ...kept, rank: 1 }]);
  });
});

describe("filterAttention: nothing in an answer depends on hidden items", () => {
  // Two worlds with the same visible items in the same order, and different hidden ones, in number and place.
  const visible = ["v1", "v2", "v3", "v4"];
  const shown = [interaction("v1"), decision("v2"), review("v3"), failedRun("v4"), blockedOwner("v1", "v2"), recovery("v2", null), interaction("v3", "2", { decideBy: "today" }), decision("v4", "2"), decision("v1", "3", ["v2", "v3"])];
  // Decisions about visible tasks aimed at hidden ones: one in A; two, in other places, in B.
  const worldA = [...shown.slice(0, 2), interaction("h1"), terminalBlocker("v1", "h2", 9), ...shown.slice(2, 5), approval("v1"), decision("v1", "a", ["h7"]), ...shown.slice(5)];
  const worldB = [decision("h3"), review("h4"), decision("v2", "b", ["v1", "h8"]), ...shown.slice(0, 3), joinRequest(), recovery("v1", "h5"), ...shown.slice(3), failedRun("h6"), decision("v3", "c", ["h9"]), agentError(), terminalBlocker("v2", "v3", 2)];

  it("answers every route the same in both worlds: items, ranks, counts, the badge, task ids and cursors", async () => {
    const requests: Array<[Route, Item]> = [
      ["list", {}], ["list", { limit: 3 }], ["list", { all: true }], ["list", { sort: "decide", limit: 1 }], ["list", { limit: 100 }],
      ["summary", {}], ["taskIndex", {}],
    ];
    for (const [route, options] of requests) {
      const a = await run(route, worldA, visible, options);
      const b = await run(route, worldB, visible, options);
      expect(a.outcome, `${route} ${JSON.stringify(options)}`).toEqual(b.outcome);
    }
  });

  it("pages through the same items with the same cursors in both worlds", async () => {
    const pages = async (world: Item[]) => {
      const seen: unknown[] = [];
      let cursor: string | undefined;
      do {
        const { outcome } = await run("list", world, visible, { limit: 3, ...(cursor ? { cursor } : {}) });
        seen.push(outcome);
        cursor = outcome.answer.nextCursor ?? undefined;
      } while (cursor);
      return seen;
    };
    const a = await pages(worldA);
    expect(a).toEqual(await pages(worldB));
    expect(a.flatMap((page: any) => page.answer.items.map((each: Item) => each.id))).toEqual(shown.map((each) => each.id));
  });

  it("counts only the kept items: total, each kind (every kind the core counts, at zero when none) and the desk badge", async () => {
    const { outcome } = await run("summary", worldA, visible);
    const counts: Record<string, number> = zeroCounts();
    for (const each of shown) counts[each.sourceKind] = (counts[each.sourceKind] ?? 0) + 1;
    expect(outcome.answer).toEqual({ companyId: C, generatedAt: GENERATED, totalCount: shown.length, deskBadgeCount: 1, countsBySourceKind: counts });
    expect(Object.keys(outcome.answer.countsBySourceKind)).toEqual([...ATTENTION_SOURCE_KINDS]);
  });

  it("lists the task ids of the kept items only, as the core does: the related task, or the subject when it is a task", async () => {
    const { outcome } = await run("taskIndex", worldB, visible);
    // The related task of each kept item, in order: a decision's target tasks are judged, not listed.
    expect(outcome.answer.taskIds).toEqual(["v1", "v2", "v3", "v4"]);
    expect(Object.keys(outcome.answer)).toEqual(["companyId", "generatedAt", "totalCount", "deskBadgeCount", "countsBySourceKind", "taskIds"]);
  });
});

describe("filterAttention: a decision is judged by its origin task and every target task", () => {
  // Core 2026.1117.0 records the tasks a decision's options act on in decision_target_issues
  // (services/decisions.js:248); the Inbox item names its origin task only (services/attention.js:1016).
  it("leaves out a decision about a visible task aimed at a hidden one, and keeps one whose targets are all visible", async () => {
    const items = [
      decision("v1", "1", ["h1"]), // Ann's case: she sees the origin, not the target
      decision("v1", "2", ["v2"]),
      decision("v1", "3", ["v2", "h1"]), // one of two targets hidden
      decision("h1", "4", ["v1"]), // the origin hidden
      decision("v1", "5"), // no target
    ];
    const { outcome, asked, looked } = await run("list", items, ["v1", "v2"], { all: true });
    expect(ids(outcome)).toEqual(["decision:decision:v1-2", "decision:decision:v1-5"]);
    // Each distinct task once, the targets with the origins.
    expect(asked.map(({ resource }) => resource.issueId).sort()).toEqual(["h1", "v1", "v2"]);
    // One lookup, for every decision in the feed, each once.
    expect(looked).toEqual([items.map((each) => each.subject.id)]);
    for (const route of ["summary", "taskIndex"] as Route[]) {
      const { outcome: other } = await run(route, items, ["v1", "v2"]);
      expect(other.answer.totalCount, route).toBe(2);
      expect(other.answer.countsBySourceKind.decision, route).toBe(2);
    }
  });

  it("does not look targets up for a feed without decisions", async () => {
    const { looked } = await run("list", [interaction("v1"), review("v1")], ["v1"], { all: true });
    expect(looked).toEqual([]);
    // Nor is the lookup needed then.
    const outcome: any = await filterAttention({ route: "list", companyId: C, options: { all: true }, fetchFeed: async () => coreFeed([interaction("v1")]), decide: allowing(["v1"]).decide });
    expect(ids(outcome)).toEqual(["issue_thread_interaction:interaction:v1-1"]);
  });

  it("leaves out a decision when a target row is another company's, and a decision whose id is no UUID", async () => {
    const kept = decision("v1", "6", ["v2"]);
    const foreign = decision("v1", "7", ["v2"]);
    const lookup = async (decisionIds: string[]) => (await targetsOf(decisionIds)).map((row) => (row.decisionId === foreign.subject.id ? { ...row, companyId: "2222bbbb-2222-4222-8222-22222222bbbb" } : row));
    const { outcome } = await run("list", [kept, foreign], ["v1", "v2"], { all: true }, lookup);
    expect(ids(outcome)).toEqual([kept.id]);
    // The company is compared as Postgres compares a uuid, whatever its case.
    const upper = async (decisionIds: string[]) => (await targetsOf(decisionIds)).map((row) => ({ ...row, companyId: row.companyId.toUpperCase(), decisionId: row.decisionId.toUpperCase() }));
    expect(ids((await run("list", [kept], ["v1", "v2"], { all: true }, upper)).outcome)).toEqual([kept.id]);
    const notUuid = { ...decision("v1", "8"), subject: { ...decision("v1", "8").subject, id: "d-v1-8" } };
    const { outcome: dropped, looked } = await run("list", [notUuid], ["v1"], { all: true });
    expect(ids(dropped)).toEqual([]);
    expect(looked).toEqual([]);
  });

  it("answers an empty Inbox when the target lookup fails or was not handed over", async () => {
    const items = [decision("v1", "9", ["v2"]), interaction("v1")];
    const empty = (route: Route) => {
      const summary = { companyId: C, generatedAt: new Date(NOW).toISOString(), totalCount: 0, deskBadgeCount: 0, countsBySourceKind: zeroCounts() };
      return { answer: route === "list" ? { ...summary, nextCursor: null, items: [] } : route === "taskIndex" ? { ...summary, taskIds: [] } : summary };
    };
    for (const route of ["list", "summary", "taskIndex"] as Route[]) {
      const { outcome } = await run(route, items, ["v1", "v2"], {}, async () => { throw new Error("db down"); });
      expect(outcome, route).toEqual(empty(route));
      const missing = await filterAttention({ route, companyId: C, options: {}, fetchFeed: async () => coreFeed(items, route !== "list"), decide: allowing(["v1", "v2"]).decide });
      expect(missing, `${route} without a lookup`).toEqual(empty(route));
    }
    expect(errors).toHaveBeenCalledWith("[kyoube] visibility check failed", expect.anything());
  });

  it("leaves out every agent proposal to archive aging Inbox items, whatever its origin task, without judging the items it names", async () => {
    // Core 2026.1117.0 routes/decisions.js:43-120: POST /companies/:id/decision-archive-proposals makes a
    // decision with rule key attention.bulk_archive, no effects (so no decision_target_issues rows), its
    // items only as targetSnapshots["attention:<kind>:<id>"] with the agent's reason, repeated in its body.
    // Its origin is the proposing agent's run's task, which may be one the person sees.
    expect(CORE).toContain("ruleKey: decision.ruleKey,"); // the Inbox item carries the decision's rule key
    const proposal = { ...decision("v1", "archive"), ruleKey: "attention.bulk_archive", detail: { kind: "generic", summaryExcerpt: "- **decision:…** — about h1", images: [] } };
    const items = [proposal, decision("v1", "kept"), { ...decision("v2", "rule"), ruleKey: "pricing.approve" }];
    for (const route of ["list", "summary", "taskIndex"] as Route[]) {
      const { outcome } = await run(route, items, ["v1", "v2"], route === "list" ? { all: true } : {});
      expect(outcome.answer.countsBySourceKind.decision, route).toBe(2);
      if (route === "list") expect(ids(outcome)).toEqual(["decision:decision:v1-kept", "decision:decision:v2-rule"]);
    }
  });
});

describe("coreLookups.decisionTargets", () => {
  const tables = {
    issues: {}, projects: {},
    decisionTargetIssues: { decisionId: "decision_target_issues.decision_id", issueId: "decision_target_issues.issue_id", companyId: "decision_target_issues.company_id" },
  };
  const ops = { eq: (column: unknown, value: unknown) => ({ eq: [column, value] }), inArray: (column: unknown, values: unknown) => ({ inArray: [column, values] }) };
  function fakeDb(rows: unknown[]) {
    const queries: Array<{ columns: Record<string, unknown>; table: unknown; where: unknown }> = [];
    const db = { select: (columns: Record<string, unknown>) => ({ from: (table: unknown) => ({ where: async (where: unknown) => { queries.push({ columns, table, where }); return rows; } }) }) };
    return { db, queries };
  }
  const D1 = "3333cccc-3333-4333-8333-33333333cccc";
  const D2 = "4444dddd-4444-4444-8444-44444444dddd";

  it("reads decision_target_issues once, by the decisions' ids in canonical form, with each row's company", async () => {
    const rows = [{ decisionId: D1, issueId: "t1", companyId: C }];
    const { db, queries } = fakeDb(rows);
    expect(await coreLookups({ db, tables, ops }).decisionTargets([D1, D2.toUpperCase(), D1, `{${D2}}`, "not-a-uuid"])).toEqual(rows);
    expect(queries).toEqual([{
      columns: { decisionId: tables.decisionTargetIssues.decisionId, issueId: tables.decisionTargetIssues.issueId, companyId: tables.decisionTargetIssues.companyId },
      table: tables.decisionTargetIssues,
      where: { inArray: [tables.decisionTargetIssues.decisionId, [D1, D2]] },
    }]);
  });

  it("reads nothing for no decision, and fails without the table or inArray", async () => {
    const { db, queries } = fakeDb([]);
    expect(await coreLookups({ db, tables, ops }).decisionTargets([])).toEqual([]);
    expect(await coreLookups({ db, tables, ops }).decisionTargets(["nope"])).toEqual([]);
    expect(queries).toEqual([]);
    await expect(coreLookups({ db, tables: { issues: {}, projects: {} }, ops }).decisionTargets([D1])).rejects.toThrow();
    await expect(coreLookups({ db, tables, ops: { eq: ops.eq } }).decisionTargets([D1])).rejects.toThrow();
  });
});

describe("filterAttention: pages, cursors and the core's own checks", () => {
  const items = ["v1", "v2", "v3", "v4", "v5"].map((task) => interaction(task));
  const visible = ["v1", "v2", "v3", "v4", "v5"];

  it("pages the kept items with the core's default and cursor, the cursor as the core spells it", async () => {
    const first = await run("list", [...items, interaction("h1")], visible, { limit: 2 });
    expect(ids(first.outcome)).toEqual([items[0]!.id, items[1]!.id]);
    expect(first.outcome.answer.nextCursor).toBe(core.encodeCursor("activity", { id: items[1]!.id }));
    expect(first.outcome.answer.items.map((each: Item) => each.rank)).toEqual([1, 2]);
    const second = await run("list", items, visible, { limit: 2, cursor: first.outcome.answer.nextCursor });
    expect(ids(second.outcome)).toEqual([items[2]!.id, items[3]!.id]);
    expect(second.outcome.answer.items.map((each: Item) => each.rank)).toEqual([3, 4]);
    const last = await run("list", items, visible, { limit: 2, cursor: second.outcome.answer.nextCursor });
    expect(ids(last.outcome)).toEqual([items[4]!.id]);
    expect(last.outcome.answer.nextCursor).toBeNull();
    const byDefault = await run("list", Array.from({ length: 60 }, (_, index) => interaction(`v${index}`)), Array.from({ length: 60 }, (_, index) => `v${index}`));
    expect(byDefault.outcome.answer.items).toHaveLength(50);
    expect(byDefault.outcome.answer.totalCount).toBe(60);
    const decideSorted = await run("list", items, visible, { sort: "decide", limit: 1 });
    expect(decideSorted.outcome.answer.nextCursor).toBe(core.encodeCursor("decide", { id: items[0]!.id }));
  });

  it("refuses a cursor as the core does: one it cannot read, and one of an item the person does not get, hidden or unknown alike", async () => {
    const hidden = core.encodeCursor("activity", { id: interaction("h1").id });
    const unknown = core.encodeCursor("activity", { id: "issue_thread_interaction:nothing" });
    for (const cursor of [hidden, unknown]) {
      expect((await run("list", [...items, interaction("h1")], visible, { cursor })).outcome).toEqual({ badRequest: "Attention cursor no longer matches the filtered feed" });
    }
    const unreadable = ["garbage", core.encodeCursor("decide", { id: items[0]!.id }), Buffer.from(JSON.stringify({ v: 2, sort: "activity", id: "x" })).toString("base64url"), Buffer.from(JSON.stringify({ v: 1, sort: "activity", id: "" })).toString("base64url")];
    for (const cursor of unreadable) {
      expect(() => core.decodeCursor(cursor, "activity")).toThrow("Invalid attention cursor");
      expect((await run("list", items, visible, { cursor })).outcome, cursor).toEqual({ badRequest: "Invalid attention cursor" });
    }
  });

  it("refuses what the core refuses: a limit out of range, all with a cursor or limit, a sort it does not know, and the core's own 400s while reading", async () => {
    for (const limit of [0, 101, 1.5]) expect((await run("list", items, visible, { limit })).outcome).toEqual({ badRequest: "limit must be an integer between 1 and 100" });
    expect((await run("list", items, visible, { all: true, limit: 5 })).outcome).toEqual({ badRequest: "all cannot be combined with cursor or limit" });
    expect((await run("list", items, visible, { all: true, cursor: "x" })).outcome).toEqual({ badRequest: "all cannot be combined with cursor or limit" });
    expect((await run("list", items, visible, { sort: "newest" })).outcome).toEqual({ badRequest: "sort must be 'activity' or 'decide'" });
    const thrown = Object.assign(new Error("activitySince must be an ISO timestamp"), { status: 400 });
    expect(await filterAttention({ route: "list", companyId: C, options: { activitySince: "x" }, fetchFeed: async () => { throw thrown; }, decide: allowing(visible).decide })).toEqual({ badRequest: "activitySince must be an ISO timestamp" });
  });

  it("works out the desk badge as the core does, from each kept item's arrival and decide-by", async () => {
    const days = ["2026-11-26T00:00:00.000Z", "2026-11-25T23:59:59.999Z", "2026-11-26T11:00:00.000Z", null, "not a date"];
    const decideBy = [null, "today", "this_week", "whenever", "2026-11-26", "2026-11-25", "2026-11-27", "2026-12-01", "date?"];
    const kept: Item[] = [];
    let n = 0;
    for (const createdAt of days) for (const by of decideBy) kept.push(interaction(`v${n}`, String(n++), { createdAt, decideBy: by }));
    for (const at of [NOW, Date.parse("2026-11-30T23:59:59.000Z"), Date.parse("2026-11-29T10:00:00.000Z")]) {
      _internals.setNow(() => at);
      const { outcome } = await run("summary", kept, kept.map((each) => each.subject.metadata.issueId));
      expect(outcome.answer.deskBadgeCount, new Date(at).toISOString()).toBe(kept.filter((each) => core.isNewToday(each, at) || core.isDecideNow(each, at)).length);
    }
  });
});

describe("filterAttention: failures", () => {
  const items = [interaction("v1"), interaction("h1")];
  const empty = (route: Route) => {
    const summary = { companyId: C, generatedAt: new Date(NOW).toISOString(), totalCount: 0, deskBadgeCount: 0, countsBySourceKind: zeroCounts() };
    return { answer: route === "list" ? { ...summary, nextCursor: null, items: [] } : route === "taskIndex" ? { ...summary, taskIds: [] } : summary };
  };

  it("answers an empty Inbox, never the core's, when the decision, the read or the feed fails, and logs once a minute", async () => {
    const failures: Array<[string, () => Promise<unknown>, (action: string, resource: Record<string, unknown>) => Promise<{ allowed: boolean }>]> = [
      ["decision", async () => coreFeed(items), async () => { throw new Error("decide down"); }],
      ["read", async () => { throw new Error("db down"); }, allowing(["v1"]).decide],
      ["no items", async () => ({ ...coreFeed(items), items: undefined }), allowing(["v1"]).decide],
      ["not an object", async () => null, allowing(["v1"]).decide],
      ["cut into pages", async () => ({ ...coreFeed(items), nextCursor: "abc" }), allowing(["v1"]).decide],
      ["a 403", async () => { throw Object.assign(new Error("no"), { status: 403 }); }, allowing(["v1"]).decide],
    ];
    for (const route of ["list", "summary", "taskIndex"] as Route[]) {
      for (const [what, fetchFeed, decide] of failures) {
        expect(await filterAttention({ route, companyId: C, options: {}, fetchFeed, decide }), `${route}: ${what}`).toEqual(empty(route));
      }
    }
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith("[kyoube] visibility check failed", expect.anything());
  });
});

describe("the Inbox of core 2026.1117.0, as the filter reads it", () => {
  it("counts the kinds the core counts, in its order", () => {
    const literal = /\nconst ATTENTION_SOURCE_KINDS = (\[[^\]]*\]);\n/.exec(CORE)?.[1];
    expect(literal).toBeDefined();
    expect(ATTENTION_SOURCE_KINDS).toEqual(new Function(`return ${literal};`)());
  });

  it("is shaped as the filter expects: the facts it keeps and leaves out items by, its pages and its answers", () => {
    for (const fact of [
      // Page size and checks (list).
      "const ATTENTION_PAGE_DEFAULT_LIMIT = 50;",
      "const ATTENTION_PAGE_MAX_LIMIT = 100;",
      'throw badRequest("all cannot be combined with cursor or limit");',
      "throw badRequest(`limit must be an integer between 1 and ${ATTENTION_PAGE_MAX_LIMIT}`);",
      'throw badRequest("Attention cursor no longer matches the filtered feed");',
      // The task each kept kind is about.
      "                        issueId: interaction.issueId,",
      "                        metadata: { originIssueId: decision.originIssueId, originAgentId: decision.originAgentId, bundleId: decision.bundleId,",
      "                            sourceIssueId: recovery.sourceIssueId,\n                            recoveryIssueId: recovery.recoveryIssueId,",
      "                            agentId: run.agentId,\n                            agentName: run.agentName,\n                            issueId,",
      // A blocked task's own request, and the terminal-blocker items chosen and counted over every blocked task.
      "                        dedupKey: `blocked-owner:${issue.id}:${issue.blockedTransitionAt.toISOString()}`,",
      "                            blockingIssue: resolveBlockingIssue(issue, blockingIssues.get(issue.id)),",
      "                const dedupKey = `blocker:${terminalIssueId}`;",
      "                        blockedTaskCount,",
      // A stalled review.
      '                        ? { ...reviewSubject, metadata: { ...reviewSubject.metadata, reviewAttentionState: "stalled" } }',
      // Answers: the feed, the summary and the task index.
      "            companyId, generatedAt: new Date().toISOString(), totalCount: visibleItems.length,",
      "            deskBadgeCount: visibleItems.filter(item => isNewToday(item, now) || isDecideNow(item, now)).length,",
      "        return { ...summary, nextCursor, items };",
      "            return { ...summary, taskIds: [...new Set(items.flatMap(item => item.relatedIssue\n                        ? [item.relatedIssue.id] : item.subject.kind === \"issue\" ? [item.subject.id] : []))] };",
      "            const { items: _items, nextCursor: _cursor, ...summary } = await list(companyId, {\n                ...options, all: true, allowUnscopedAll: true, summaryOnly: true,",
    ]) {
      expect(CORE, fact).toContain(fact);
    }
  });

  it("is the kind list the patch answers with while this module cannot be loaded", async () => {
    const { ATTENTION_FALLBACK_KINDS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect(ATTENTION_FALLBACK_KINDS).toEqual([...ATTENTION_SOURCE_KINDS]);
  });
});
