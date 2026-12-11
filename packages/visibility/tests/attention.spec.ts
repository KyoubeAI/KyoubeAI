import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ATTENTION_SOURCE_KINDS, ATTENTION_VIEWS, coreLookups, filterAttention, _internals } from "../dist/decide.mjs";

// The Inbox of core 2026.1207.0 (routes/attention.js, services/attention.js) for a restricted person.
// tests/fixtures/core-attention-2026.1207.0.js is server/dist/services/attention.js copied verbatim
// from ghcr.io/paperclipai/paperclip:2026.1207.0. The tests run the core's own code where the filter
// has to answer as the core does: the end of its list (every view, filter, count, sort, page and
// answer, services/attention.js:2229-2392) runs over a list of cards the test makes, as the core's
// feed for the person, and the filter's answer for a restricted person is held to what the same code
// answers over the cards they may see. tests/fixtures/core-attention-provider-limits-2026.1207.0.js is
// server/dist/services/attention-provider-limits.js, copied the same way: its groupProviderLimits
// chooses the card that leads each provider limit's cards in every list the tests run, so a list
// without the cards the person may not see is led as the core would lead it.
const CORE = await readFile(new URL("./fixtures/core-attention-2026.1207.0.js", import.meta.url), "utf8");
const LIMITS = await readFile(new URL("./fixtures/core-attention-provider-limits-2026.1207.0.js", import.meta.url), "utf8");

const C = "1111aaaa-1111-4111-8111-11111111aaaa";
const NOW = Date.parse("2026-12-10T12:00:00.000Z"); // a Thursday
const ME = "user-me";
const ACTOR = { type: "board", userId: ME, source: "session" };

type Item = Record<string, any>;
type Route = "list" | "summary" | "taskIndex";

/** A top-level declaration of a fixture (`function`, `export function` or `const`), to its closing line. */
function sourceOf(text: string, name: string): string {
  const at = [`\nfunction ${name}(`, `\nexport function ${name}(`, `\nconst ${name} = `].map((head) => text.indexOf(head)).find((index) => index >= 0);
  if (at === undefined) throw new Error(`the fixture has no ${name}`);
  const start = at + 1;
  const firstLine = text.slice(start, text.indexOf("\n", start));
  if (firstLine.endsWith(";")) return firstLine;
  const close = text.slice(start).search(/\n[}\]][^\n]*\n/);
  return text.slice(start, text.indexOf("\n", start + close + 1)).replace(/^export /, "");
}
const coreSource = (name: string) => sourceOf(CORE, name);
/** The end of the core's list, from the activity bounds to its answer (services/attention.js:2229-2392). */
const TAIL_START = '        const activitySince = parseActivityBoundary(options.activitySince, "activitySince");';
const TAIL_END = "\n    }\n    return {\n        list: (companyId, options = {}) => list(companyId, options),";
function coreTail(): string {
  const start = CORE.indexOf(TAIL_START);
  const end = CORE.indexOf(TAIL_END);
  if (start < 0 || end < start) throw new Error("the fixture's list does not end as the tests read it");
  return CORE.slice(start, end);
}
/** packages/shared/dist/types/attention.js:20 (2026.1207.0), which services/attention.js imports. */
const ATTENTION_PERSONAL_VIEWS = ["mine", "unassigned", "company", "archived", "all"];
const HELPERS = [
  "SEVERITY_RANK", "SOURCE_RANK", "ATTENTION_SOURCE_KINDS", "ATTENTION_PAGE_DEFAULT_LIMIT", "ATTENTION_PAGE_MAX_LIMIT",
  "emptyCounts", "timestamp", "compareAttentionItems", "blockedTaskCount", "orderBlockedAttentionByWeight", "startOfUtcDay", "endOfUtcDay",
  "endOfUtcWeek", "decideOrder", "compareDecideItems", "encodeCursor", "decodeCursor", "parseActivityBoundary", "audienceMatchesView",
  "isObligationEvidence", "keepObligationsTogether",
];
const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });
// The training-example read the list makes for its page (no example in these tests).
const trainingDb = { select: () => ({ from: () => ({ where: async () => [] }) }) };
const core = new Function(
  "badRequest", "Buffer", "ATTENTION_PERSONAL_VIEWS", "db", "and", "eq", "inArray", "decisionTrainingExamples",
  `${HELPERS.map(coreSource).join("\n")}\n` +
    "return { compareAttentionItems, encodeCursor, decodeCursor, listTail: async (enrichedItems, options, companyId, now, summaryOnly) => {\n" +
    'const includeDismissed = options.includeDismissed === true;\nconst view = options.view ?? "all";\n' +
    `${coreTail()}\n} };`,
)(badRequest, Buffer, ATTENTION_PERSONAL_VIEWS, trainingDb, () => null, () => null, () => null, { companyId: "c", createdByUserId: "u", sourceId: "s" });

/** groupProviderLimits (attention-provider-limits.js:135-161): each provider limit's cards, one obligation per episode and placement, and its lead. */
const groupProviderLimits: (items: Item[], legacyDismissals: Map<string, string>) => void = new Function(
  `${sourceOf(LIMITS, "obligationKey")}\n${sourceOf(LIMITS, "groupProviderLimits")}\nreturn groupProviderLimits;`,
)();
/**
 * The core's list over `cards`, its feed for the person: provider limits grouped and led over these
 * cards in the order given, the order the core collects them in (services/attention.js:2201), then
 * sorted as :2225 sorts them, then the end of the list.
 */
async function coreList(cards: Item[], options: Item): Promise<Item> {
  const current = structuredClone(cards);
  groupProviderLimits(current, new Map());
  const enriched = current.sort(core.compareAttentionItems);
  return core.listTail(enriched, options, C, NOW, options.summaryOnly === true || options.countsOnly === true);
}
/** The core's own answer for a route (services/attention.js:2394-2415), receipts as the route adds them (routes/attention.js:163-166). */
async function coreAnswer(route: Route, cards: Item[], options: Item, receipts: Item[] = []): Promise<Item> {
  if (route === "list") {
    const feed = await coreList(cards, options);
    return options.view === "mine" ? { ...feed, receipts } : feed;
  }
  if (route === "summary") {
    const { items: _items, nextCursor: _cursor, ...summary } = await coreList(cards, { ...options, all: true, allowUnscopedAll: true, countsOnly: true });
    return summary;
  }
  const { items, nextCursor: _cursor, ...summary } = await coreList(cards, { ...options, all: true, allowUnscopedAll: true, summaryOnly: true });
  return { ...summary, taskIds: [...new Set(items.flatMap((each: Item) => (each.relatedIssue ? [each.relatedIssue.id] : each.subject.kind === "issue" ? [each.subject.id] : [])))] };
}

/** What the route hands the service (routes/attention.js:51-160, 2026.1207.0) for a query. */
function routeOptions(route: Route, query: Item = {}): Item {
  if (route !== "list") return { userId: ME, actor: ACTOR };
  return {
    userId: ME, includeDismissed: query.includeDismissed === true, actor: ACTOR, archived: query.archived === true, view: query.view, all: query.all === true,
    allowUnscopedAll: query.all === true, activitySince: query.activitySince, activityUntil: query.activityUntil, queue: query.queue, cursor: query.cursor,
    sort: query.sort, limit: query.limit,
  };
}
/** The patch's reads (visibility-attention-filter): the route's options, every card, no page, and the module's own extra. */
function readOptions(route: Route, options: Item, extra: Item = {}): Item {
  return { ...options, all: true, allowUnscopedAll: true, cursor: undefined, limit: undefined, ...(route === "list" ? {} : { summaryOnly: true }), ...extra };
}

// Audiences (services/attention.js:949-1003) and the person's own dismissals (:87-110).
const mine = { kind: "user", userId: ME, reason: "addressee" };
const bobs = { kind: "user", userId: "bob", reason: "assignee" };
const pool = { kind: "pool", userId: null, reason: "none" };
const company = { kind: "company", userId: null, reason: "none" };
const mineAndCompany = { kind: "user", userId: ME, reason: "budget_owner", alsoInCompany: true };
const archivedByMe = { kind: "dismiss", dismissedAt: "2026-12-09T00:00:00.000Z", snoozedUntil: null, isActive: true };
const snoozedByMe = (until: string) => ({ kind: "snooze", dismissedAt: "2026-12-09T00:00:00.000Z", snoozedUntil: until, isActive: true });
const providerLimit = (state: string, runId = "r") => ({ episode: `ep-${runId}`, grouping: "retry_chain", attempts: 1, resetAt: null, retryAt: null, state, runId, agentId: "ag", agentName: "Ag" });
/** A provider limit in a shared episode (attention-provider-limits.js:57-70): an account's window across tasks, or one task's retry chain. */
const sharedLimit = (state: string, runId: string, { episode = "window-1", grouping = "account_window", attempts = 1 }: { episode?: string; grouping?: string; attempts?: number } = {}) =>
  ({ episode, grouping, attempts, resetAt: "2026-12-10T15:00:00.000Z", retryAt: state === "scheduled" ? "2026-12-10T15:00:00.000Z" : null, state, runId, agentId: "ag", agentName: "Ag" });

const issue = (id: string) => ({
  kind: "issue", id, companyId: C, title: `Task ${id}`, identifier: `PAP-${id}`, status: "todo", href: `/PAP/issues/PAP-${id}`,
  metadata: { priority: "medium", assigneeAgentId: null, assigneeUserId: null },
});
/** A card as services/attention.js createItem (:288-326), the audience pass and enrichAttentionItems shape one. */
function item(sourceKind: string, dedupKey: string, subject: Item, extra: Item = {}): Item {
  return {
    companyId: C, sourceKind, subject, whyNow: "why", decisionVerbs: [], inlineResolvable: true, entryRule: "in", exitRule: "out", dedupKey,
    severity: "medium", activityAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    relatedIssue: null, project: null, workspace: null, id: `${sourceKind}:${dedupKey}`, dismissalKey: `attention:${dedupKey}`, dismissal: null,
    audience: pool, stale: null, required: false, changeFingerprint: "", closeModes: ["archive", "snooze"], obligationKey: null, obligationLeadId: null,
    expiresAt: null, ruleKey: null, originAgentName: null, requester: null, queues: [], shelf: false, retentionDays: 30, keep: false, archivedAt: null,
    retentionVersion: 0, decideBy: null, decideByAttribution: null, snoozedUntil: null, detail: null, trainingExampleId: null, resolverAudience: null,
    rank: 0, ...extra,
  };
}
const other = (kind: string, id: string, metadata: Item = {}) => ({ kind, id, companyId: C, title: `${kind} ${id}`, identifier: null, status: "open", href: null, metadata });
const interaction = (task: string, n = "1", extra: Item = {}) =>
  item("issue_thread_interaction", `interaction:${task}-${n}`, other("interaction", `${task}-${n}`, { kind: "ask_user_questions", issueId: task, createdByAgentId: null, createdByUserId: null, isPlanTarget: false, targetDocumentKey: null, requestKind: null }), { relatedIssue: issue(task), ...extra });
/** A decision's id: a UUID, as the core's are, made from its task and number. */
function decisionId(task: string | null, n: string): string {
  const hex = createHash("sha1").update(`decision ${task} ${n}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
/** Each decision's target tasks by decision id, as decision_target_issues holds them (packages/db/src/schema/decisions.ts:86-96). */
const TARGETS = new Map<string, string[]>();
/** A decision about `task` (its origin), its effects aimed at `targets`. */
const decision = (task: string | null, n = "1", targets: string[] = [], extra: Item = {}) => {
  const id = decisionId(task, n);
  TARGETS.set(id, targets);
  return item("decision", `decision:${task}-${n}`, other("decision", id, { originIssueId: task, originAgentId: "ag", bundleId: "b1", bundleTitle: "Bundle" }), { relatedIssue: task ? issue(task) : null, ...extra });
};
const recovery = (source: string, recovered: string | null, extra: Item = {}) =>
  item("recovery_action", `recovery:stranded:${source}:cause:f`, other("recovery_action", `rec-${source}`, { kind: "stranded", cause: "cause", ownerType: "user", ownerUserId: null, sourceIssueId: source, recoveryIssueId: recovered }), { relatedIssue: issue(source), ...extra });
const review = (task: string, extra: Item = {}, stalled = false) =>
  item("review", `review:${task}`, stalled ? { ...issue(task), metadata: { ...issue(task).metadata, reviewAttentionState: "stalled" } } : issue(task), extra);
const failedRun = (task: string | null, n = "1", extra: Item = {}) =>
  item("failed_run", `run:run-${task}-${n}`, other("run", `run-${task}-${n}`, { agentId: "ag", agentName: "Ag", issueId: task, errorCode: null, error: "boom", retryExhaustedReason: null }), { severity: "high", relatedIssue: task ? issue(task) : null, ...extra });
const blockedOwner = (task: string, blocker: string | null, extra: Item = {}) =>
  item("blocker_attention", `blocked-owner:${task}:2026-11-20T00:00:00.000Z`, issue(task), { severity: "high", detail: { kind: "blocker", blockingIssue: blocker === null ? null : { id: blocker, identifier: `PAP-${blocker}`, title: `Task ${blocker}` }, images: [] }, ...extra });
const terminalBlocker = (terminal: string, blocked: string, count: number, extra: Item = {}) =>
  item("blocker_attention", `blocker:${terminal}`, issue(terminal), { severity: "high", relatedIssue: issue(blocked), detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: count, images: [] }, ...extra });
const approval = (task: string | null, extra: Item = {}) => item("approval", `approval:ap-${task}`, other("approval", `ap-${task}`, { type: "hire_agent", requestedByAgentId: null, requestedByUserId: ME, issueId: task }), { audience: mine, ...extra });
const joinRequest = () => item("join_request", "join:j1", other("join_request", "j1", { requestType: "human", requestingUserId: "ann", adapterType: null }), { audience: company });
const budgetAlert = () => item("budget_alert", "budget:p1:w:hard", other("budget_incident", "inc1", { policyId: "p1" }), { audience: mineAndCompany });
const agentError = () => item("agent_error_alert", "agent_error:ag", other("agent", "ag", { role: "worker", errorReason: "PAP-h failed" }), { audience: company });
/** Joins `members` into one obligation led by the first (services/attention.js:1107-1130, attention-provider-limits.js groupProviderLimits). */
function obligation(key: string, members: Item[]): Item[] {
  return members.map((member) => ({ ...member, obligationKey: key, obligationLeadId: members[0]!.id, audience: members[0]!.audience }));
}

/** A receipt as services/attention-receipts.js list builds one (2026.1207.0). */
const receipt = (sourceKind: string, sourceId: string, task: string | null, extra: Item = {}) => ({
  id: `act-${sourceId}`, dismissalKey: `attention:receipt:act-${sourceId}`, outcome: "answered", sourceKind, sourceId, title: `Card ${sourceId}`, reason: null,
  actorUserId: "bob", transferredToUserId: null, issue: task ? { id: task, identifier: `PAP-${task}`, title: `Task ${task}`, href: `/PAP/issues/PAP-${task}` } : null,
  href: task ? `/PAP/issues/PAP-${task}` : null, createdAt: "2026-12-09T00:00:00.000Z", expiresAt: "2026-12-16T00:00:00.000Z", ...extra,
});
/** Decisions as coreLookups.findDecision reads them, by id. */
const DECISIONS = new Map<string, { companyId: string; originIssueId: string | null; ruleKey: string | null; targets: Array<{ issueId: string; companyId: string }> }>();
const decided = (task: string | null, n: string, targets: string[] = [], ruleKey: string | null = null) => {
  const id = decisionId(task, n);
  DECISIONS.set(id, { companyId: C, originIssueId: task, ruleKey, targets: targets.map((issueId) => ({ issueId, companyId: C })) });
  return id;
};

/** A decision with a target row of another company. */
const decidedElsewhere = (task: string, n: string) => {
  const id = decisionId(task, n);
  DECISIONS.set(id, { companyId: C, originIssueId: task, ruleKey: null, targets: [{ issueId: "v2", companyId: "99990000-9999-4999-8999-999900000000" }] });
  return id;
};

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

interface RunOptions {
  lookup?: (decisionIds: string[]) => Promise<TargetRow[]>;
  receipts?: Item[];
}
/** The filter as the patch calls it, the core's list over `cards` behind fetchFeed. */
async function run(route: Route, cards: Item[], visible: string[], query: Item = {}, { lookup = targetsOf, receipts = [] }: RunOptions = {}) {
  const options = routeOptions(route, query);
  const { decide, asked } = allowing(visible);
  const reads: Item[] = [];
  const looked: string[][] = [];
  const found: string[] = [];
  let receiptReads = 0;
  const outcome: any = await filterAttention({
    route, companyId: C, options, decide,
    fetchFeed: async (extra: Item = {}) => {
      const read = readOptions(route, options, extra);
      reads.push(read);
      return coreList(cards, read);
    },
    fetchReceipts: async () => {
      receiptReads += 1;
      return structuredClone(receipts);
    },
    decisionTargets: async (decisionIds: string[]) => {
      looked.push([...decisionIds]);
      return lookup(decisionIds);
    },
    findDecision: async (decisionId: string) => {
      found.push(decisionId);
      return structuredClone(DECISIONS.get(decisionId) ?? null);
    },
  });
  return { outcome, asked, reads, looked, found, receiptReads: () => receiptReads };
}
const ids = (outcome: any) => (outcome.answer.items as Item[]).map((each) => each.id);
const zeroCounts = () => Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind: string) => [kind, 0]));
const zeroViews = () => ({ mine: 0, unassigned: 0, company: 0, archived: 0, all: 0 });
/** The views the list route takes (routes/attention.js:19). */
const ATTENTION_FEED_VIEWS = ["mine", "unassigned", "company", "archived", "all", "waiting"];
/** The module's reads: every card, every view, dismissed and automatic ones included, no date or queue filter. */
const EVERY_CARD = { view: "all", includeDismissed: true, activitySince: undefined, activityUntil: undefined, queue: undefined, sort: undefined };
/** The filter's answer for `cards` equals the core's own answer over `seen`, the cards the person may see, but for the time it was made. */
async function expectCoreOver(route: Route, cards: Item[], seen: Item[], visible: string[], query: Item = {}, receipts: { given?: Item[]; kept?: Item[] } = {}) {
  const { outcome } = await run(route, cards, visible, query, { receipts: receipts.given ?? [] });
  const expected = await coreAnswer(route, seen, routeOptions(route, query), receipts.kept ?? []);
  const label = `${route} ${JSON.stringify(query)}`;
  expect(outcome.answer, label).toBeDefined();
  const { generatedAt, ...ours } = outcome.answer;
  const { generatedAt: _generatedAt, ...theirs } = expected;
  expect(ours, label).toEqual(theirs);
  expect(Object.keys(outcome.answer), label).toEqual(Object.keys(expected));
  expect(Number.isFinite(Date.parse(generatedAt)), label).toBe(true);
  return outcome.answer;
}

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

describe("the tests' copy of the core's list", () => {
  it("runs the core's own code: its views, counts and pages over the cards it is given", async () => {
    const cards = [interaction("v1", "1", { audience: mine }), interaction("v2", "1", { audience: pool }), interaction("v3", "1", { audience: mine, dismissal: archivedByMe })];
    const feed = await coreList(cards, { userId: ME, all: true });
    expect(feed.viewCounts).toEqual({ mine: 1, unassigned: 1, company: 0, archived: 1, all: 2 });
    expect(feed.deskBadgeCount).toBe(1);
    expect(feed.items.map((each: Item) => each.id)).toEqual([cards[0]!.id, cards[1]!.id]);
    expect((await coreList(cards, { userId: ME, view: "archived", all: true })).items.map((each: Item) => each.id)).toEqual([cards[2]!.id]);
  });
});

describe("filterAttention: which items a restricted person gets", () => {
  it("gives exactly the items whose every task the person may see, in the core's order, asking issue:read once for each distinct task", async () => {
    const at = (day: number) => ({ activityAt: `2026-12-0${day}T00:00:00.000Z` });
    const cards = [interaction("v1", "1", at(9)), interaction("h1", "1", at(8)), decision("v2", "1", [], at(7)), decision("h2", "1", [], at(6)), review("v1", at(5)), failedRun("v3", "1", at(4)), failedRun("h3", "1", at(3)), recovery("v1", null, at(2)), recovery("h1", null, at(1))];
    const { outcome, asked } = await run("list", cards, ["v1", "v2", "v3"], { all: true });
    expect(ids(outcome)).toEqual([cards[0], cards[2], cards[4], cards[5], cards[7]].map((each) => each!.id));
    expect(asked.map(({ resource }) => resource.issueId).sort()).toEqual(["h1", "h2", "h3", "v1", "v2", "v3"]);
    for (const { action, resource } of asked) expect({ action, resource }).toEqual({ action: "issue:read", resource: { type: "issue", companyId: C, issueId: resource.issueId } });
  });

  it("never gives an item that names no task, or a kind restricted people are refused: approvals, join requests, budget and agent-error alerts, and any kind it does not know", async () => {
    const cards = [approval("v1"), approval(null), joinRequest(), budgetAlert(), agentError(), decision(null), failedRun(null),
      item("productivity_review", "productivity:x", other("agent", "ag")), item("something_new", "new:1", issue("v1"))];
    // The core counts a kind it does not know as NaN; no such kind reaches the core's own copy here.
    const { outcome, asked } = await run("list", cards.slice(0, 8), ["v1"], { all: true });
    expect(ids(outcome)).toEqual([]);
    expect(asked).toEqual([]);
    expect(outcome.answer.totalCount).toBe(0);
    expect(outcome.answer.viewCounts).toEqual(zeroViews());
    const unknown = await filterAttention({ route: "list", companyId: C, options: { userId: ME, all: true }, fetchFeed: async () => ({ companyId: C, generatedAt: "x", nextCursor: null, items: [cards[8]] }), decide: allowing(["v1"]).decide });
    expect((unknown as any).answer.items).toEqual([]);
  });

  it("leaves out an item whose kind does not match its subject or that lacks the task it is about", async () => {
    const wrongSubject = { ...interaction("v1"), subject: issue("v1") };
    const noTask = { ...interaction("v1", "2"), subject: other("interaction", "x", { kind: "ask_user_questions" }) };
    const relatedWithoutId = { ...decision("v1"), relatedIssue: { kind: "issue" } };
    const feed = { companyId: C, generatedAt: "x", nextCursor: null, items: [wrongSubject, noTask, relatedWithoutId, null, "x", 3, { sourceKind: "review" }] };
    const outcome: any = await filterAttention({ route: "list", companyId: C, options: { userId: ME, all: true }, fetchFeed: async () => feed, decide: allowing(["v1", "x"]).decide, decisionTargets: targetsOf });
    expect(ids(outcome)).toEqual([]);
  });

  it("keeps an item addressed to the person only through its task: no item without a task is addressed to a person", async () => {
    const at = (day: number) => ({ activityAt: `2026-12-0${day}T00:00:00.000Z`, audience: mine });
    const cards = [recovery("v1", null, at(4)), recovery("h1", null, at(3)), interaction("v2", "1", at(2)), interaction("h2", "1", at(1))];
    const { outcome } = await run("list", cards, ["v1", "v2"], { all: true });
    expect(ids(outcome)).toEqual([cards[0]!.id, cards[2]!.id]);
    expect(outcome.answer.deskBadgeCount).toBe(2);
  });

  it("needs both tasks of a recovery action, the one recovered and the recovery task", async () => {
    const { outcome } = await run("list", [recovery("v1", "v2"), recovery("v2", "h1"), recovery("h2", "v1")], ["v1", "v2"], { all: true });
    expect(ids(outcome)).toEqual(["recovery_action:recovery:stranded:v1:cause:f"]);
  });

  it("keeps a visible blocked task's own request to unblock it without naming its blocker, and leaves out every terminal-blocker item", async () => {
    const cards = [blockedOwner("v1", "v2"), blockedOwner("v3", "h1"), blockedOwner("h2", "v1"), terminalBlocker("v1", "v2", 4), terminalBlocker("v2", "v1", 1)];
    const { outcome } = await run("list", cards, ["v1", "v2", "v3"], { all: true });
    expect(ids(outcome).sort()).toEqual([`blocker_attention:blocked-owner:v1:2026-11-20T00:00:00.000Z`, `blocker_attention:blocked-owner:v3:2026-11-20T00:00:00.000Z`]);
    // The first blocker is chosen over every blocker, hidden ones included (services/attention.js:1752, blockingIssueMap).
    for (const each of outcome.answer.items) expect(each.detail).toEqual({ kind: "blocker", blockingIssue: null, images: [] });
  });

  it("leaves out a review the core marks stalled, which it does only when nothing covers the task, an open recovery task included", async () => {
    const { outcome } = await run("list", [review("v1"), review("v2", {}, true)], ["v1", "v2"], { all: true });
    expect(ids(outcome)).toEqual(["review:review:v1"]);
  });

  it("passes every other field of a kept item on as the core made it, with its rank among the kept items", async () => {
    const kept = interaction("v1", "1", { activityAt: "2026-12-01T00:00:00.000Z", audience: mine, queues: [{ key: "q", title: "Q" }], decideBy: "today", stale: { reason: "aged" }, required: true, requester: { kind: "agent", id: "ag", name: "Ag" } });
    const { outcome } = await run("list", [interaction("h1", "1", { activityAt: "2026-12-05T00:00:00.000Z" }), kept], ["v1"], { all: true });
    expect(outcome.answer.items).toEqual([{ ...kept, rank: 1 }]);
  });

  it("shows an obligation's evidence only with its lead, and leads a provider limit's cards among those the person may see", async () => {
    // services/attention.js:2236-2246: evidence shows and hides with its lead (Rule 11). A review waiting on
    // an approval is the approval's evidence (:1924-1931); the approval is refused to restricted people.
    const byApproval = obligation("approval:ap-v1", [approval("v1"), review("v1", { audience: mine })]);
    // A failed run on a visible task leads its blocked request on the same task: both are kept.
    const byBlock = obligation("blocked:v3", [failedRun("v3", "1", { audience: mine }), blockedOwner("v3", null, { audience: mine })]);
    for (const placed of [mine, pool, company, bobs]) {
      // A provider limit's cards (attention-provider-limits.js:135-161), which the core leads with the hidden
      // task's run, the first that needs a retry: the person gets what the core answers without it, the
      // visible run leading (waiting, unless placed on someone else).
      const byLimit = [failedRun("h1", "1", { providerLimit: providerLimit("needs_retry"), audience: placed }), failedRun("v2", "1", { providerLimit: providerLimit("scheduled"), audience: placed })];
      const cards = [...byApproval, ...byLimit, ...byBlock];
      const seen = [byLimit[1]!, ...byBlock];
      for (const query of [{ all: true }, { all: true, includeDismissed: true }, ...ATTENTION_FEED_VIEWS.map((view) => ({ view, all: true })), { view: "mine", includeDismissed: true }]) {
        const answer = await expectCoreOver("list", cards, seen, ["v1", "v2", "v3"], query);
        expect(JSON.stringify(answer), JSON.stringify(query)).not.toContain("h1");
      }
      for (const route of ["summary", "taskIndex"] as Route[]) {
        const answer = await expectCoreOver(route, cards, seen, ["v1", "v2", "v3"]);
        expect(answer.waitingCount, `${route} ${placed.kind} ${placed.userId}`).toBe(placed === bobs ? undefined : 1);
        expect(answer.viewCounts, route).toEqual({ ...zeroViews(), mine: 1, all: 1 });
      }
      const { outcome } = await run("list", cards, ["v1", "v2", "v3"], { all: true, includeDismissed: true });
      expect(ids(outcome).sort()).toEqual([byLimit[1]!.id, byBlock[0]!.id, byBlock[1]!.id].sort());
      expect(outcome.answer.items.find((each: Item) => each.id === byLimit[1]!.id).obligationLeadId).toBe(byLimit[1]!.id);
    }
  });
});

describe("filterAttention: a provider limit's cards are led among the cards the person may see", () => {
  // attention-provider-limits.js:135-161 (2026.1207.0) makes one obligation of a provider limit's cards per
  // episode (an account's window, across tasks, or one task's retry chain) and placement, led by the first
  // that needs a retry (else the first), and in a retry chain by the most attempts, then the latest
  // activity. The core then shows, hides and counts every member by its lead (services/attention.js:2236-2309),
  // so a lead on a hidden task would decide what the person gets for the cards they may see. The person
  // gets what the core answers over the visible cards alone, collected in the core's sort order (the
  // order the filter sees them in; the order the core collects them in, it cannot see): adding or
  // removing a hidden card, or collecting the cards in another order, changes nothing.
  const day = (n: number) => `2026-12-0${n}T00:00:00.000Z`;
  const run_ = (task: string, n: string, state: string, extra: Item, limit: { episode?: string; grouping?: string; attempts?: number } = {}) =>
    failedRun(task, n, { ...extra, providerLimit: sharedLimit(state, `run-${task}-${n}`, limit) });
  const hold = (source: string, recovered: string, state: string, extra: Item, limit: { episode?: string; grouping?: string; attempts?: number }) =>
    recovery(source, recovered, { ...extra, providerLimit: sharedLimit(state, `run-${source}-hold`, limit) });
  const groups: Record<string, { hidden: Item[]; seen: Item[] }> = {
    // An account's window led by a hidden task's run that needs a retry: the visible runs wait.
    // Collected in another order than the core sorts them in: v3 first, v2 (later activity) sorting first.
    window: { hidden: [run_("h1", "w1", "needs_retry", { audience: mine, activityAt: day(7) })], seen: [run_("v3", "w1", "scheduled", { audience: mine, activityAt: day(5) }), run_("v2", "w1", "scheduled", { audience: mine, activityAt: day(6) })] },
    // A retry chain led by a hold on a hidden recovery task with more attempts: the visible run needs a retry.
    chain: {
      hidden: [hold("v4", "h2", "scheduled", { audience: pool, activityAt: day(4) }, { episode: "chain-2", grouping: "retry_chain", attempts: 2 })],
      seen: [run_("v4", "c2", "needs_retry", { audience: pool, activityAt: day(3) }, { episode: "chain-2", grouping: "retry_chain" })],
    },
    // Led by a hidden run archived by retention: the visible one is not archived.
    retired: { hidden: [run_("h3", "w3", "needs_retry", { audience: company, archivedAt: day(1), activityAt: day(9) }, { episode: "window-3" })], seen: [run_("v5", "w3", "needs_retry", { audience: company, activityAt: day(2) }, { episode: "window-3" })] },
    // Led by a hidden run that is not archived: the visible one is.
    open: { hidden: [run_("h4", "w4", "needs_retry", { audience: mine, activityAt: day(9) }, { episode: "window-4" })], seen: [run_("v6", "w4", "needs_retry", { audience: mine, archivedAt: day(1), activityAt: day(1) }, { episode: "window-4" })] },
    // The person's snooze covers the visible run (scheduled, as when they snoozed it), not the hidden lead (now needing a retry).
    snoozed: {
      hidden: [run_("h5", "w5", "needs_retry", { audience: mine, activityAt: day(8), dismissal: { ...snoozedByMe("2026-12-11T08:00:00.000Z"), isActive: false } }, { episode: "window-5" })],
      seen: [run_("v7", "w5", "scheduled", { audience: mine, activityAt: day(7), dismissal: snoozedByMe("2026-12-11T08:00:00.000Z") }, { episode: "window-5" })],
    },
    // A retry chain whose two visible runs tie on attempts and activity: a hidden hold that needs a retry
    // makes the scheduled one lead; without it the one that needs a retry leads.
    tied: {
      hidden: [hold("v8", "h6", "needs_retry", { audience: mine, activityAt: day(3) }, { episode: "chain-6", grouping: "retry_chain" })],
      seen: [run_("v8", "L", "scheduled", { audience: mine, activityAt: day(4) }, { episode: "chain-6", grouping: "retry_chain", attempts: 2 }), run_("v8", "X", "needs_retry", { audience: mine, activityAt: day(4) }, { episode: "chain-6", grouping: "retry_chain", attempts: 2 })],
    },
    // Led by a hidden run outside the date filter and in a queue the visible run is not in.
    filtered: {
      hidden: [run_("h7", "w7", "needs_retry", { audience: pool, activityAt: day(2), queues: [{ key: "q1", title: "Q1" }] }, { episode: "window-7" })],
      seen: [run_("v9", "w7", "needs_retry", { audience: pool, activityAt: day(8) }, { episode: "window-7" })],
    },
    // A retry chain led by a hidden hold with the most attempts: of the visible runs, the one with more
    // attempts leads, though the other is the first that needs a retry.
    longest: {
      hidden: [hold("v12", "h9", "needs_retry", { audience: company, activityAt: day(6) }, { episode: "chain-9", grouping: "retry_chain", attempts: 3 })],
      seen: [run_("v12", "a", "needs_retry", { audience: company, activityAt: day(5) }, { episode: "chain-9", grouping: "retry_chain" }), run_("v12", "b", "scheduled", { audience: company, activityAt: day(4) }, { episode: "chain-9", grouping: "retry_chain", attempts: 2 })],
    },
    // Likewise, of two visible runs with as many attempts, the later leads, though the other needs a retry.
    later: {
      hidden: [hold("v13", "h10", "needs_retry", { audience: pool, activityAt: day(3) }, { episode: "chain-10", grouping: "retry_chain", attempts: 2 })],
      seen: [run_("v13", "s", "scheduled", { audience: pool, activityAt: day(5) }, { episode: "chain-10", grouping: "retry_chain" }), run_("v13", "n", "needs_retry", { audience: pool, activityAt: day(4) }, { episode: "chain-10", grouping: "retry_chain" })],
    },
    // Led by a visible run: a hidden member changes nothing.
    visibleLead: { hidden: [run_("h8", "w8", "scheduled", { audience: mine, activityAt: day(5) }, { episode: "window-8" })], seen: [run_("v10", "w8", "needs_retry", { audience: mine, activityAt: day(6) }, { episode: "window-8" })] },
  };
  // The hidden members first, as the core may collect them; then the visible ones and a card of no provider limit.
  const cards = [...Object.values(groups).flatMap(({ hidden, seen }) => [...hidden, ...seen]), interaction("v11", "1", { audience: mine, activityAt: day(5) })];
  const seen = cards.filter((each) => !Object.values(groups).some(({ hidden }) => hidden.includes(each)));
  /** The visible cards as the core would collect them in its sort order. */
  const sorted = (list: Item[]) => [...list].sort(core.compareAttentionItems);
  const visible = ["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v9", "v10", "v11", "v12", "v13"];
  const hiddenNames = /\bh([1-9]|10)\b|run-h/;

  it("answers every view, filter and page as the core does over the visible cards alone, in its sort order", async () => {
    const queries: Item[] = [
      {}, ...ATTENTION_FEED_VIEWS.map((view) => ({ view })), ...ATTENTION_FEED_VIEWS.map((view) => ({ view, includeDismissed: true })),
      { archived: true }, { archived: true, includeDismissed: true }, { archived: true, view: "archived" }, { activitySince: day(5) }, { activityUntil: day(3), includeDismissed: true },
      { queue: "q1" }, { queue: "q1", includeDismissed: true }, { sort: "decide" }, { sort: "decide", includeDismissed: true, limit: 3 }, { all: true, includeDismissed: true }, { limit: 2 },
    ];
    for (const query of queries) {
      const answer = await expectCoreOver("list", cards, sorted(seen), visible, query);
      expect(JSON.stringify(answer), JSON.stringify(query)).not.toMatch(hiddenNames);
    }
    for (const route of ["summary", "taskIndex"] as Route[]) {
      const answer = await expectCoreOver(route, cards, sorted(seen), visible);
      expect(JSON.stringify(answer), route).not.toMatch(hiddenNames);
    }
  });

  it("counts each group once, as its visible lead: the badge, each view, waiting and the next snooze", async () => {
    const { outcome } = await run("summary", cards, visible);
    expect(outcome.answer).toMatchObject({
      waitingCount: 4, nextSnoozeAt: "2026-12-11T08:00:00.000Z", deskBadgeCount: 3,
      viewCounts: { mine: 3, unassigned: 2, company: 1, archived: 1, all: 6 },
    });
    // With the hidden cards, the core counts other figures for the same visible cards.
    const { generatedAt: _generatedAt, ...withHidden } = await coreAnswer("summary", cards, routeOptions("summary"));
    expect(withHidden.viewCounts).not.toEqual(outcome.answer.viewCounts);
  });

  it("names only visible cards as leads, each group's members after their lead", async () => {
    const { outcome } = await run("list", cards, visible, { all: true, includeDismissed: true, archived: false });
    const items: Item[] = outcome.answer.items;
    const byId = new Map(items.map((each) => [each.id, each]));
    for (const each of items.filter((one) => one.providerLimit)) {
      expect(byId.has(each.obligationLeadId), each.id).toBe(true);
      const lead = items.findIndex((one) => one.id === each.obligationLeadId);
      expect(items.indexOf(each), each.id).toBeGreaterThanOrEqual(lead);
    }
    expect(byId.get(groups.window!.seen[0]!.id)!.obligationLeadId).toBe(groups.window!.seen[1]!.id);
    expect(byId.get(groups.tied!.seen[0]!.id)!.obligationLeadId).toBe(groups.tied!.seen[1]!.id);
    expect(byId.get(groups.longest!.seen[0]!.id)!.obligationLeadId).toBe(groups.longest!.seen[1]!.id);
    expect(byId.get(groups.later!.seen[1]!.id)!.obligationLeadId).toBe(groups.later!.seen[0]!.id);
    expect(byId.get(groups.visibleLead!.seen[0]!.id)!.obligationLeadId).toBe(groups.visibleLead!.seen[0]!.id);
  });

  it("answers the same whatever hidden cards each group has, or none, in whatever order the core collects them", async () => {
    const names = Object.keys(groups);
    // A hidden run in every group that the core would make its lead: collected first, needing a retry, the most attempts.
    const leader = (name: string, index: number, state = "needs_retry", attempts = 9) => {
      const first = groups[name]!.seen[0]!;
      return run_(`hx${index}`, "x", state, { audience: first.audience, activityAt: day(1) }, { episode: first.providerLimit.episode, grouping: first.providerLimit.grouping, attempts });
    };
    const worlds: Array<[string, Item[]]> = [
      ["no hidden card", seen],
      ["no hidden card, collected the other way round", [...seen].reverse()],
      ["no hidden card, in sort order", sorted(seen)],
      ["every hidden card", cards],
      ...names.map((name): [string, Item[]] => [`no hidden card in ${name}`, cards.filter((each) => !groups[name]!.hidden.includes(each))]),
      ["a hidden lead for every group", [...names.map((name, index) => leader(name, index)), ...cards]],
      ["a hidden lead for every group, no other hidden card", [...names.map((name, index) => leader(name, index)), ...seen]],
      ["a hidden scheduled run last in every group", [...cards, ...names.map((name, index) => leader(name, index + 20, "scheduled", 0))]],
    ];
    const requests: Array<[Route, Item]> = [
      ...ATTENTION_FEED_VIEWS.map((view): [Route, Item] => ["list", { view, all: true }]), ["list", { all: true, includeDismissed: true }], ["list", { all: true, archived: true }],
      ["list", { all: true, activitySince: day(5), includeDismissed: true }], ["list", { all: true, queue: "q1" }], ["list", { limit: 3 }], ["summary", {}], ["taskIndex", {}],
    ];
    for (const [route, query] of requests) {
      const answers: Array<[string, unknown]> = [];
      for (const [name, world] of worlds) {
        const { outcome } = await run(route, world, visible, query);
        const { generatedAt: _generatedAt, ...answer } = outcome.answer;
        answers.push([name, answer]);
      }
      for (const [name, answer] of answers.slice(1)) expect(answer, `${route} ${JSON.stringify(query)}: ${name}`).toEqual(answers[0]![1]);
    }
  });

  it("leads two visible runs of a window by its sort order, with or without a hidden run that needs a retry collected first", async () => {
    // The re-review's case: v2 and v1 collected in that order, v1 (later activity) sorting first. The core
    // leads them with v2 without the hidden run h1, and with h1 when it is collected first.
    const v2 = run_("v2", "p", "scheduled", { audience: mine, activityAt: day(5) }, { episode: "probe" });
    const h1 = run_("h1", "p", "needs_retry", { audience: mine, activityAt: day(1) }, { episode: "probe" });
    for (const archived of [{}, { archivedAt: day(7) }]) {
      const v1 = run_("v1", "p", "scheduled", { audience: mine, activityAt: day(6), ...archived }, { episode: "probe" });
      const queries: Item[] = [
        ...ATTENTION_FEED_VIEWS.flatMap((view) => [{ view }, { view, includeDismissed: true }]), { archived: true }, { archived: true, includeDismissed: true },
        { activitySince: "2026-12-05T12:00:00.000Z", includeDismissed: true }, { activitySince: "2026-12-05T12:00:00.000Z", view: "waiting" },
      ];
      for (const [route, query] of [...queries.map((each): [Route, Item] => ["list", each]), ["summary", {}], ["taskIndex", {}]] as Array<[Route, Item]>) {
        const label = `${route} ${JSON.stringify(query)} ${JSON.stringify(archived)}`;
        const { outcome: withH1 } = await run(route, [h1, v2, v1], ["v1", "v2"], query);
        const { outcome: without } = await run(route, [v2, v1], ["v1", "v2"], query);
        const { generatedAt: _a, ...a } = withH1.answer;
        const { generatedAt: _b, ...b } = without.answer;
        expect(a, label).toEqual(b);
        // The core's answer over the two visible runs collected in its sort order: v1 leads.
        await expectCoreOver(route, [h1, v2, v1], [v1, v2], ["v1", "v2"], query);
      }
      const { outcome } = await run("list", [v2, v1], ["v1", "v2"], { all: true, includeDismissed: true, archived: "archivedAt" in archived });
      expect(outcome.answer.items.map((each: Item) => [each.id, each.obligationLeadId])).toEqual([[v1.id, v1.id], [v2.id, v1.id]]);
    }
  });
});

describe("filterAttention: the answer is the core's own answer over the items the person may see", () => {
  // The person sees v1-v7 and none of h1-h7. Each visible card has a hidden counterpart in the same
  // view and state, so every count, the badge, the waiting count and the next snooze would differ if
  // a hidden card were counted.
  const days = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  const make = (t: (n: number) => string, offset: number): Item[] => [
    interaction(t(1), "mine", { audience: mine, activityAt: days(1 + offset), decideBy: "today" }),
    interaction(t(2), "pool", { audience: pool, activityAt: days(2 + offset), queues: [{ key: "q1", title: "Q1" }] }),
    decision(t(3), "company", [], { audience: company, activityAt: days(3 + offset), decideBy: "this_week" }),
    review(t(4), { audience: bobs, activityAt: days(4 + offset) }),
    recovery(t(5), null, { audience: mineAndCompany, activityAt: days(5 + offset) }),
    interaction(t(6), "archived", { audience: mine, dismissal: archivedByMe, activityAt: days(6 + offset) }),
    interaction(t(1), "snoozed", { audience: mine, dismissal: snoozedByMe(offset ? "2026-12-10T13:00:00.000Z" : "2026-12-12T09:00:00.000Z"), activityAt: days(7 + offset) }),
    failedRun(t(2), "waiting", { providerLimit: providerLimit("scheduled", `w-${t(2)}`), audience: mine, activityAt: days(8 + offset) }),
    failedRun(t(3), "retry", { providerLimit: providerLimit("needs_retry", `n-${t(3)}`), audience: pool, activityAt: days(9 + offset) }),
    ...obligation(`blocked:${t(7)}`, [failedRun(t(7), "lead", { audience: mine, activityAt: days(10 + offset) }), blockedOwner(t(7), null, { audience: mine, activityAt: days(11 + offset) })]),
    interaction(t(4), "retired", { audience: mine, archivedAt: days(1), activityAt: days(12 + offset) }),
    interaction(t(5), "triaged", { audience: mine, snoozedUntil: "2026-12-20T00:00:00.000Z", activityAt: days(13 + offset) }),
    decision(t(6), "deadline", [t(7)], { audience: mine, decideBy: "2026-12-11", activityAt: days(14 + offset), expiresAt: "2026-12-30T00:00:00.000Z" }),
  ];
  const seen = make((n) => `v${n}`, 0);
  const hidden = make((n) => `h${n}`, 14);
  const visible = ["v1", "v2", "v3", "v4", "v5", "v6", "v7"];
  // Cards the person never gets whatever their tasks, and a visible decision aimed at a hidden task.
  const refused = [approval("v1"), joinRequest(), budgetAlert(), agentError(), terminalBlocker("v1", "v2", 3, { audience: mine }), decision("v2", "aimed", ["h1"], { audience: mine }), review("v3", { audience: mine }, true)];
  const cards = [...hidden.slice(0, 5), ...seen, ...refused, ...hidden.slice(5)];

  const queries: Item[] = [
    {}, { view: "mine" }, { view: "unassigned" }, { view: "company" }, { view: "archived" }, { view: "waiting" }, { view: "all" },
    { includeDismissed: true }, { view: "mine", includeDismissed: true }, { archived: true }, { queue: "q1" },
    { activitySince: "2026-12-03T00:00:00.000Z", activityUntil: "2026-12-09T00:00:00Z" }, { sort: "decide" }, { sort: "decide", limit: 2 },
    { limit: 3 }, { all: true }, { all: true, view: "mine", sort: "decide" },
  ];

  it("lists, counts and pages each view and filter as the core does over the visible cards alone", async () => {
    for (const query of queries) await expectCoreOver("list", cards, seen, visible, query);
  });

  it("answers the summary and the task index as the core does over the visible cards alone", async () => {
    const summary = await expectCoreOver("summary", cards, seen, visible);
    // The figures the hidden cards would change: For you (the badge), each view, waiting and the next snooze.
    expect(summary).toMatchObject({ deskBadgeCount: 4, viewCounts: { mine: 4, unassigned: 2, company: 2, archived: 2, all: 8 }, waitingCount: 2, nextSnoozeAt: "2026-12-12T09:00:00.000Z" });
    await expectCoreOver("taskIndex", cards, seen, visible);
  });

  it("gives a person who may see every task the core's own answer on every route", async () => {
    const everything = [...seen, ...hidden];
    for (const query of queries) await expectCoreOver("list", everything, everything, [...visible, "h1", "h2", "h3", "h4", "h5", "h6", "h7"], query);
    for (const route of ["summary", "taskIndex"] as Route[]) await expectCoreOver(route, everything, everything, [...visible, "h1", "h2", "h3", "h4", "h5", "h6", "h7"]);
  });

  it("pages through the core's pages of the visible cards, cursor by cursor", async () => {
    for (const sort of ["activity", "decide"]) {
      let cursor: string | undefined;
      let pages = 0;
      let total = 0;
      do {
        const answer = await expectCoreOver("list", cards, seen, visible, { sort, limit: 2, ...(cursor ? { cursor } : {}) });
        cursor = answer.nextCursor ?? undefined;
        total = answer.totalCount;
        pages += 1;
      } while (cursor);
      expect(pages, sort).toBe(Math.ceil(total / 2));
      expect(pages, sort).toBeGreaterThan(2);
    }
  });

  it("orders the kinds a restricted person gets, and their severities, as the core does when their activity ties", async () => {
    const same = { activityAt: "2026-12-05T00:00:00.000Z", audience: mine };
    const kinds = [review("v1", same), interaction("v1", "1", same), decision("v1", "1", [], same), blockedOwner("v1", null, same), recovery("v1", null, same), failedRun("v1", "1", same)];
    const severities = ["low", "medium", "high", "critical"];
    for (const cards of [kinds.map((each) => ({ ...each, severity: "medium" })), kinds.map((each, index) => ({ ...each, severity: severities[index % 4] }))]) {
      for (const query of [{ all: true }, { all: true, sort: "decide" }]) await expectCoreOver("list", cards, cards, ["v1"], query);
    }
  });

  it("leaves out waitingCount and nextSnoozeAt as the core does when nothing waits", async () => {
    const plain = [interaction("v1", "1", { audience: mine }), interaction("h1", "1", { audience: mine, dismissal: snoozedByMe("2026-12-11T00:00:00.000Z") }), failedRun("h2", "1", { providerLimit: providerLimit("scheduled"), audience: mine })];
    for (const route of ["list", "summary", "taskIndex"] as Route[]) {
      const answer = await expectCoreOver(route, plain, plain.slice(0, 1), ["v1"]);
      expect(answer, route).not.toHaveProperty("waitingCount");
      expect(answer, route).not.toHaveProperty("nextSnoozeAt");
    }
  });

  it("reads every card the person has, in two reads the core's archive filter splits, and selects the view itself", async () => {
    const query = { view: "unassigned", queue: "q1", sort: "decide", limit: 2, activitySince: "2026-12-03T00:00:00.000Z" };
    const { reads } = await run("list", cards, visible, query);
    const options = routeOptions("list", query);
    expect(reads).toEqual([readOptions("list", options, { ...EVERY_CARD, archived: false }), readOptions("list", options, { ...EVERY_CARD, archived: true })]);
    for (const route of ["summary", "taskIndex"] as Route[]) {
      const { reads: summaryReads } = await run(route, cards, visible);
      expect(summaryReads, route).toEqual([readOptions(route, routeOptions(route), { ...EVERY_CARD, archived: false }), readOptions(route, routeOptions(route), { ...EVERY_CARD, archived: true })]);
    }
  });
});

describe("filterAttention: receipts on For you", () => {
  // routes/attention.js:163-166 (2026.1207.0) adds the core's receipts to the For you view only;
  // services/attention-receipts.js list keeps one only when the person's task SQL reads its task,
  // which need-to-know does not reach.
  it("keeps the receipts of questions on visible tasks and of decisions whose every task is visible, in the core's order", async () => {
    const receipts = [
      receipt("issue_thread_interaction", "i-v1", "v1"),
      receipt("issue_thread_interaction", "i-h1", "h1"),
      receipt("decision", decided("v1", "r1", ["v2"]), "v1", { outcome: "decided" }),
      receipt("decision", decided("v1", "r2", ["h2"]), "v1", { outcome: "decided" }),
      receipt("decision", decided("h1", "r3"), "h1", { outcome: "decided" }),
      receipt("decision", decided("v2", "r4", [], "attention.bulk_archive"), "v2", { outcome: "decided" }),
      receipt("decision", decisionId("v2", "gone"), "v2"),
      receipt("approval", "ap-1", null, { outcome: "approved" }),
      receipt("approval", "ap-2", "v1", { outcome: "approved" }),
      receipt("budget_alert", "inc-1", null, { outcome: "limit_raised" }),
      receipt("issue_thread_interaction", "i-none", null),
      receipt("recovery_action", "rec-1", "v1"),
    ];
    const answer = await expectCoreOver("list", [interaction("v1", "1", { audience: mine })], [interaction("v1", "1", { audience: mine })], ["v1", "v2"], { view: "mine" }, { given: receipts, kept: [receipts[0]!, receipts[2]!] });
    expect(answer.receipts.map((each: Item) => each.sourceId)).toEqual([receipts[0]!.sourceId, receipts[2]!.sourceId]);
  });

  it("asks for receipts on the For you view only, and judges each task once with the items'", async () => {
    const receipts = [receipt("issue_thread_interaction", "i-v1", "v1")];
    for (const query of [{}, { view: "all" }, { view: "unassigned" }]) {
      const { outcome, receiptReads } = await run("list", [interaction("v1")], ["v1"], query, { receipts });
      expect(outcome.answer, JSON.stringify(query)).not.toHaveProperty("receipts");
      expect(receiptReads()).toBe(0);
    }
    for (const route of ["summary", "taskIndex"] as Route[]) {
      const { outcome, receiptReads } = await run(route, [interaction("v1")], ["v1"], {}, { receipts });
      expect(outcome.answer, route).not.toHaveProperty("receipts");
      expect(receiptReads()).toBe(0);
    }
    const { asked, found, receiptReads } = await run("list", [interaction("v1"), interaction("h1")], ["v1"], { view: "mine" }, { receipts: [...receipts, receipt("decision", decided("v1", "r5", ["h3"]), "v1")] });
    expect(receiptReads()).toBe(1);
    expect(found).toEqual([decisionId("v1", "r5")]);
    expect(asked.map(({ resource }) => resource.issueId).sort()).toEqual(["h1", "h3", "v1"]);
  });

  it("leaves out a decision receipt when the decision is another company's or a target row is", async () => {
    const foreign = decided("v1", "r6", ["v2"]);
    DECISIONS.set(foreign, { ...DECISIONS.get(foreign)!, companyId: "2222bbbb-2222-4222-8222-22222222bbbb" });
    const foreignTarget = decided("v1", "r7", ["v2"]);
    DECISIONS.get(foreignTarget)!.targets[0]!.companyId = "2222bbbb-2222-4222-8222-22222222bbbb";
    const upper = decided("v1", "r8", ["v2"]);
    DECISIONS.set(upper, { ...DECISIONS.get(upper)!, companyId: C.toUpperCase() });
    const receipts = [receipt("decision", foreign, "v1"), receipt("decision", foreignTarget, "v1"), receipt("decision", upper, "v1")];
    const { outcome } = await run("list", [], ["v1", "v2"], { view: "mine" }, { receipts });
    expect(outcome.answer.receipts).toEqual([receipts[2]]);
  });

  it("answers For you with no receipts when they cannot be read or judged, never the core's", async () => {
    const empty = (receipts: unknown) => ({ answer: { companyId: C, generatedAt: new Date(NOW).toISOString(), totalCount: 0, deskBadgeCount: 0, viewCounts: zeroViews(), nextCursor: null, countsBySourceKind: zeroCounts(), items: [], receipts } });
    const options = routeOptions("list", { view: "mine" });
    const fetchFeed = async (extra: Item = {}) => coreList([interaction("v1")], readOptions("list", options, extra));
    for (const [what, fetchReceipts, findDecision] of [
      ["the read fails", async () => { throw new Error("db down"); }, undefined],
      ["no list", async () => ({ receipts: [] }), undefined],
      ["no lookup", async () => [receipt("decision", decided("v1", "r9"), "v1")], undefined],
      ["the lookup fails", async () => [receipt("decision", decided("v1", "r9"), "v1")], async () => { throw new Error("db down"); }],
    ] as const) {
      const outcome = await filterAttention({ route: "list", companyId: C, options, fetchFeed, fetchReceipts, findDecision, decide: allowing(["v1"]).decide } as any);
      expect(outcome, what).toEqual(empty([]));
    }
    expect(await filterAttention({ route: "list", companyId: C, options, fetchFeed, decide: allowing(["v1"]).decide })).toEqual(empty([]));
  });
});

describe("filterAttention: nothing in an answer depends on hidden items", () => {
  // Two worlds with the same visible items, and different hidden ones, in number, place, view and state.
  const visible = ["v1", "v2", "v3", "v4"];
  const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  const shown = [
    interaction("v1", "1", { audience: mine, activityAt: at(9) }), decision("v2", "1", [], { audience: pool, activityAt: at(8) }), review("v3", { audience: company, activityAt: at(7) }),
    failedRun("v4", "1", { audience: mineAndCompany, activityAt: at(6) }), blockedOwner("v1", null, { audience: mine, activityAt: at(5) }), recovery("v2", null, { audience: bobs, activityAt: at(4) }),
    interaction("v3", "2", { decideBy: "today", audience: mine, dismissal: snoozedByMe("2026-12-12T00:00:00.000Z"), activityAt: at(3) }), decision("v4", "2", [], { audience: mine, activityAt: at(2) }),
    decision("v1", "3", ["v2", "v3"], { audience: mine, dismissal: archivedByMe, activityAt: at(1) }),
    failedRun("v2", "w", { providerLimit: providerLimit("scheduled", "wv"), audience: mine, activityAt: at(10) }),
    failedRun("v1", "lim", { providerLimit: sharedLimit("scheduled", "run-v1-lim", { episode: "two" }), audience: pool, activityAt: at(11) }),
    failedRun("v3", "lim", { providerLimit: sharedLimit("needs_retry", "run-v3-lim", { episode: "two" }), audience: pool, activityAt: at(12) }),
  ];
  const worldA = [interaction("h1", "1", { audience: mine, activityAt: at(9) }), terminalBlocker("v1", "h2", 9, { audience: mine }), ...shown.slice(0, 5), approval("v1"), decision("v1", "a", ["h7"], { audience: mine }),
    failedRun("h9", "lim", { providerLimit: sharedLimit("needs_retry", "run-h9-lim", { episode: "two" }), audience: pool, activityAt: at(13) }), ...shown.slice(5),
    interaction("h2", "s", { audience: mine, dismissal: snoozedByMe("2026-12-10T13:00:00.000Z") })];
  const worldB = [decision("h3", "1", [], { audience: pool }), review("h4", { audience: company, activityAt: at(12) }), decision("v2", "b", ["v1", "h8"], { audience: mine }), ...shown.slice(0, 3), joinRequest(),
    recovery("v1", "h5", { audience: mine }), ...shown.slice(3), failedRun("h6", "1", { audience: mine, activityAt: at(2) }), decision("v3", "c", ["h9"], { audience: pool }), agentError(),
    terminalBlocker("v2", "v3", 2), failedRun("h6", "w", { providerLimit: providerLimit("scheduled", "wh"), audience: mine }), interaction("h7", "x", { audience: mine, dismissal: archivedByMe }),
    failedRun("h10", "lim", { providerLimit: sharedLimit("scheduled", "run-h10-lim", { episode: "two" }), audience: pool, activityAt: at(1) })];

  it("answers every route the same in both worlds: items, ranks, counts, views, the badge, waiting, task ids and cursors", async () => {
    const requests: Array<[Route, Item]> = [
      ["list", {}], ["list", { limit: 3 }], ["list", { all: true }], ["list", { sort: "decide", limit: 1 }], ["list", { limit: 100 }],
      ["list", { view: "mine" }], ["list", { view: "archived" }], ["list", { view: "waiting" }], ["list", { view: "unassigned", includeDismissed: true }],
      ["summary", {}], ["taskIndex", {}],
    ];
    for (const [route, query] of requests) {
      const a = await run(route, worldA, visible, query);
      const b = await run(route, worldB, visible, query);
      const { generatedAt: _a, ...answerA } = a.outcome.answer;
      const { generatedAt: _b, ...answerB } = b.outcome.answer;
      expect(answerA, `${route} ${JSON.stringify(query)}`).toEqual(answerB);
    }
  });

  it("pages through the same items with the same cursors in both worlds", async () => {
    const pages = async (world: Item[]) => {
      const seen: unknown[] = [];
      let cursor: string | undefined;
      do {
        const { outcome } = await run("list", world, visible, { limit: 3, ...(cursor ? { cursor } : {}) });
        const { generatedAt: _generatedAt, ...answer } = outcome.answer;
        seen.push(answer);
        cursor = outcome.answer.nextCursor ?? undefined;
      } while (cursor);
      return seen;
    };
    const a = await pages(worldA);
    expect(a).toEqual(await pages(worldB));
    expect(a.flatMap((page: any) => page.items.map((each: Item) => each.id))).toEqual((await coreList(shown, { userId: ME, all: true })).items.map((each: Item) => each.id));
  });

  it("counts only the kept items, every kind the core counts at zero when none, every view the core counts", async () => {
    const { outcome } = await run("summary", worldA, visible);
    expect(Object.keys(outcome.answer.countsBySourceKind)).toEqual([...ATTENTION_SOURCE_KINDS]);
    expect(Object.keys(outcome.answer.viewCounts)).toEqual([...ATTENTION_VIEWS]);
    expect(outcome.answer).toEqual({ ...(await coreAnswer("summary", shown, routeOptions("summary"))), generatedAt: outcome.answer.generatedAt });
  });

  it("lists the task ids of the kept items only, as the core does: the related task, or the subject when it is a task", async () => {
    const { outcome } = await run("taskIndex", worldB, visible);
    // The related task of each kept item, in order: a decision's target tasks are judged, not listed.
    expect(outcome.answer.taskIds.sort()).toEqual(["v1", "v2", "v3", "v4"]);
    expect(Object.keys(outcome.answer)).toEqual(["companyId", "waitingCount", "nextSnoozeAt", "generatedAt", "totalCount", "deskBadgeCount", "viewCounts", "countsBySourceKind", "taskIds"]);
  });
});

describe("filterAttention: a decision is judged by its origin task and every target task", () => {
  // Core 2026.1207.0 records the tasks a decision's options act on in decision_target_issues
  // (services/decisions.js); the Inbox item names its origin task only (services/attention.js:1535).
  it("leaves out a decision about a visible task aimed at a hidden one, and keeps one whose targets are all visible", async () => {
    const cards = [
      decision("v1", "1", ["h1"], { activityAt: "2026-12-05T00:00:00.000Z" }), // Ann's case: she sees the origin, not the target
      decision("v1", "2", ["v2"], { activityAt: "2026-12-04T00:00:00.000Z" }),
      decision("v1", "3", ["v2", "h1"], { activityAt: "2026-12-03T00:00:00.000Z" }), // one of two targets hidden
      decision("h1", "4", ["v1"], { activityAt: "2026-12-02T00:00:00.000Z" }), // the origin hidden
      decision("v1", "5", [], { activityAt: "2026-12-01T00:00:00.000Z" }), // no target
    ];
    const { outcome, asked, looked } = await run("list", cards, ["v1", "v2"], { all: true });
    expect(ids(outcome)).toEqual(["decision:decision:v1-2", "decision:decision:v1-5"]);
    // Each distinct task once, the targets with the origins.
    expect(asked.map(({ resource }) => resource.issueId).sort()).toEqual(["h1", "v1", "v2"]);
    // One lookup, for every decision in both reads, each once.
    expect(looked).toHaveLength(1);
    expect([...looked[0]!].sort()).toEqual(cards.map((each) => each.subject.id).sort());
    for (const route of ["summary", "taskIndex"] as Route[]) {
      const { outcome: other } = await run(route, cards, ["v1", "v2"]);
      expect(other.answer.totalCount, route).toBe(2);
      expect(other.answer.countsBySourceKind.decision, route).toBe(2);
      expect(other.answer.viewCounts.all, route).toBe(2);
    }
  });

  it("does not look targets up for a feed without decisions", async () => {
    const { looked } = await run("list", [interaction("v1"), review("v1")], ["v1"], { all: true });
    expect(looked).toEqual([]);
    // Nor is the lookup needed then.
    const options = routeOptions("list", { all: true });
    const outcome: any = await filterAttention({ route: "list", companyId: C, options, fetchFeed: async (extra: Item = {}) => coreList([interaction("v1")], readOptions("list", options, extra)), decide: allowing(["v1"]).decide });
    expect(ids(outcome)).toEqual(["issue_thread_interaction:interaction:v1-1"]);
  });

  it("leaves out a decision when a target row is another company's, and a decision whose id is no UUID", async () => {
    const kept = decision("v1", "6", ["v2"]);
    const foreign = decision("v1", "7", ["v2"]);
    const lookup = async (decisionIds: string[]) => (await targetsOf(decisionIds)).map((row) => (row.decisionId === foreign.subject.id ? { ...row, companyId: "2222bbbb-2222-4222-8222-22222222bbbb" } : row));
    const { outcome } = await run("list", [kept, foreign], ["v1", "v2"], { all: true }, { lookup });
    expect(ids(outcome)).toEqual([kept.id]);
    // The company is compared as Postgres compares a uuid, whatever its case.
    const upper = async (decisionIds: string[]) => (await targetsOf(decisionIds)).map((row) => ({ ...row, companyId: row.companyId.toUpperCase(), decisionId: row.decisionId.toUpperCase() }));
    expect(ids((await run("list", [kept], ["v1", "v2"], { all: true }, { lookup: upper })).outcome)).toEqual([kept.id]);
    const notUuid = { ...decision("v1", "8"), subject: { ...decision("v1", "8").subject, id: "d-v1-8" } };
    const { outcome: dropped, looked } = await run("list", [notUuid], ["v1"], { all: true });
    expect(ids(dropped)).toEqual([]);
    expect(looked).toEqual([]);
  });

  it("answers an empty Inbox when the target lookup fails or was not handed over", async () => {
    const cards = [decision("v1", "9", ["v2"]), interaction("v1")];
    const empty = (route: Route) => {
      const counts = { companyId: C, generatedAt: new Date(NOW).toISOString(), totalCount: 0, deskBadgeCount: 0, viewCounts: zeroViews() };
      return { answer: route === "list" ? { ...counts, nextCursor: null, countsBySourceKind: zeroCounts(), items: [] } : route === "taskIndex" ? { ...counts, countsBySourceKind: zeroCounts(), taskIds: [] } : { ...counts, countsBySourceKind: zeroCounts() } };
    };
    for (const route of ["list", "summary", "taskIndex"] as Route[]) {
      const { outcome } = await run(route, cards, ["v1", "v2"], {}, { lookup: async () => { throw new Error("db down"); } });
      expect(outcome, route).toEqual(empty(route));
      expect(Object.keys(outcome.answer), route).toEqual(Object.keys(empty(route).answer));
      const options = routeOptions(route);
      const missing = await filterAttention({ route, companyId: C, options, fetchFeed: async (extra: Item = {}) => coreList(cards, readOptions(route, options, extra)), decide: allowing(["v1", "v2"]).decide });
      expect(missing, `${route} without a lookup`).toEqual(empty(route));
    }
    expect(errors).toHaveBeenCalledWith("[kyoube] visibility check failed", expect.anything());
  });

  it("leaves out every agent proposal to archive aging Inbox items, whatever its origin task, without judging the items it names", async () => {
    // Core 2026.1207.0 routes/decisions.js:43-120: POST /companies/:id/decision-archive-proposals makes a
    // decision with rule key attention.bulk_archive, no effects (so no decision_target_issues rows), its
    // items only as targetSnapshots["attention:<kind>:<id>"] with the agent's reason, repeated in its body.
    // Its origin is the proposing agent's run's task, which may be one the person sees.
    expect(CORE).toContain("ruleKey: decision.ruleKey,"); // the Inbox item carries the decision's rule key
    const proposal = { ...decision("v1", "archive"), ruleKey: "attention.bulk_archive", detail: { kind: "generic", summaryExcerpt: "- **decision:…** — about h1", images: [] } };
    const cards = [proposal, decision("v1", "kept"), { ...decision("v2", "rule"), ruleKey: "pricing.approve" }];
    for (const route of ["list", "summary", "taskIndex"] as Route[]) {
      const { outcome } = await run(route, cards, ["v1", "v2"], route === "list" ? { all: true } : {});
      expect(outcome.answer.countsBySourceKind.decision, route).toBe(2);
      if (route === "list") expect(ids(outcome).sort()).toEqual(["decision:decision:v1-kept", "decision:decision:v2-rule"]);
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
  const cards = ["v1", "v2", "v3", "v4", "v5"].map((task, index) => interaction(task, "1", { activityAt: `2026-12-0${9 - index}T00:00:00.000Z` }));
  const visible = ["v1", "v2", "v3", "v4", "v5"];

  it("pages the kept items with the core's default and cursor, the cursor as the core spells it", async () => {
    const first = await run("list", [...cards, interaction("h1", "1", { activityAt: "2026-12-08T12:00:00.000Z" })], visible, { limit: 2 });
    expect(ids(first.outcome)).toEqual([cards[0]!.id, cards[1]!.id]);
    expect(first.outcome.answer.nextCursor).toBe(core.encodeCursor("activity", { id: cards[1]!.id }));
    expect(first.outcome.answer.items.map((each: Item) => each.rank)).toEqual([1, 2]);
    const second = await run("list", cards, visible, { limit: 2, cursor: first.outcome.answer.nextCursor });
    expect(ids(second.outcome)).toEqual([cards[2]!.id, cards[3]!.id]);
    expect(second.outcome.answer.items.map((each: Item) => each.rank)).toEqual([3, 4]);
    const last = await run("list", cards, visible, { limit: 2, cursor: second.outcome.answer.nextCursor });
    expect(ids(last.outcome)).toEqual([cards[4]!.id]);
    expect(last.outcome.answer.nextCursor).toBeNull();
    const many = Array.from({ length: 60 }, (_, index) => interaction(`v${index}`));
    const byDefault = await run("list", many, many.map((each) => each.subject.metadata.issueId));
    expect(byDefault.outcome.answer.items).toHaveLength(50);
    expect(byDefault.outcome.answer.totalCount).toBe(60);
    const decideSorted = await run("list", cards, visible, { sort: "decide", limit: 1 });
    expect(decideSorted.outcome.answer.nextCursor).toBe(core.encodeCursor("decide", { id: cards[0]!.id }));
  });

  it("refuses a cursor as the core does: one it cannot read, and one of an item the person does not get, hidden or unknown alike", async () => {
    const hidden = core.encodeCursor("activity", { id: interaction("h1").id });
    const unknown = core.encodeCursor("activity", { id: "issue_thread_interaction:nothing" });
    for (const cursor of [hidden, unknown]) {
      expect((await run("list", [...cards, interaction("h1")], visible, { cursor })).outcome).toEqual({ badRequest: "Attention cursor no longer matches the filtered feed" });
    }
    const unreadable = ["garbage", core.encodeCursor("decide", { id: cards[0]!.id }), Buffer.from(JSON.stringify({ v: 2, sort: "activity", id: "x" })).toString("base64url"), Buffer.from(JSON.stringify({ v: 1, sort: "activity", id: "" })).toString("base64url")];
    for (const cursor of unreadable) {
      expect(() => core.decodeCursor(cursor, "activity")).toThrow("Invalid attention cursor");
      expect((await run("list", cards, visible, { cursor })).outcome, cursor).toEqual({ badRequest: "Invalid attention cursor" });
    }
  });

  it("refuses what the core refuses, in its order and words, before reading anything: an activity bound, a sort, all with a cursor or limit, a limit out of range", async () => {
    const refused: Array<[Item, string]> = [
      ...[0, 101, 1.5].map((limit): [Item, string] => [{ limit }, "limit must be an integer between 1 and 100"]),
      [{ all: true, limit: 5 }, "all cannot be combined with cursor or limit"],
      [{ all: true, cursor: "x" }, "all cannot be combined with cursor or limit"],
      [{ sort: "newest" }, "sort must be 'activity' or 'decide'"],
      // services/attention.js:438-448 and :2229-2233.
      [{ activitySince: "x" }, "activitySince must be an ISO timestamp"],
      [{ activityUntil: "2026-12-01" }, "activityUntil must be an ISO timestamp"],
      [{ activitySince: "2026-13-45T00:00:00Z" }, "activitySince must be an ISO timestamp"],
      [{ activitySince: "2026-12-09T00:00:00Z", activityUntil: "2026-12-01T00:00:00Z" }, "activitySince must be before or equal to activityUntil"],
      [{ activitySince: "x", sort: "newest", limit: 0 }, "activitySince must be an ISO timestamp"],
      [{ sort: "newest", all: true, limit: 0 }, "sort must be 'activity' or 'decide'"],
    ];
    for (const [query, message] of refused) {
      const { outcome, reads } = await run("list", cards, visible, query);
      expect(outcome, JSON.stringify(query)).toEqual({ badRequest: message });
      expect(reads, JSON.stringify(query)).toEqual([]);
      // The core's own list refuses it with the same words.
      await expect(coreList(cards, routeOptions("list", query)), JSON.stringify(query)).rejects.toThrow(message);
    }
    // Bounds the core reads: offsets, fractions of a second, the same instant twice.
    await expectCoreOver("list", cards, cards, visible, { activitySince: "2026-12-06T00:00:00.5+00:00", activityUntil: "2026-12-08T01:00:00-01:00" });
    await expectCoreOver("list", cards, cards, visible, { activitySince: "2026-12-07T00:00:00.000Z", activityUntil: "2026-12-07T00:00:00Z" });
  });
});

describe("filterAttention: failures", () => {
  const cards = [interaction("v1"), interaction("h1")];
  const empty = (route: Route) => {
    const counts = { companyId: C, generatedAt: new Date(NOW).toISOString(), totalCount: 0, deskBadgeCount: 0, viewCounts: zeroViews() };
    return { answer: route === "list" ? { ...counts, nextCursor: null, countsBySourceKind: zeroCounts(), items: [] } : route === "taskIndex" ? { ...counts, countsBySourceKind: zeroCounts(), taskIds: [] } : { ...counts, countsBySourceKind: zeroCounts() } };
  };

  it("answers an empty Inbox, never the core's, when the decision, either read or the feed fails, and logs once a minute", async () => {
    const feed = async () => ({ ...(await coreList(cards, { userId: ME, all: true })), nextCursor: null });
    const failures: Array<[string, (extra?: Item) => Promise<unknown>, (action: string, resource: Record<string, unknown>) => Promise<{ allowed: boolean }>]> = [
      ["decision", feed, async () => { throw new Error("decide down"); }],
      ["read", async () => { throw new Error("db down"); }, allowing(["v1"]).decide],
      ["the read of archived cards", async (extra?: Item) => { if (extra?.archived === true) throw new Error("db down"); return feed(); }, allowing(["v1"]).decide],
      ["a 400 on a read", async (extra?: Item) => { if (extra?.archived === false) throw badRequest("no"); return feed(); }, allowing(["v1"]).decide],
      ["no items", async () => ({ ...(await feed()), items: undefined }), allowing(["v1"]).decide],
      ["no archived items", async (extra?: Item) => (extra?.archived === true ? { ...(await feed()), items: undefined } : feed()), allowing(["v1"]).decide],
      ["not an object", async () => null, allowing(["v1"]).decide],
      ["cut into pages", async () => ({ ...(await feed()), nextCursor: "abc" }), allowing(["v1"]).decide],
      ["a 403", async () => { throw Object.assign(new Error("no"), { status: 403 }); }, allowing(["v1"]).decide],
    ];
    for (const route of ["list", "summary", "taskIndex"] as Route[]) {
      for (const [what, fetchFeed, decide] of failures) {
        const outcome = await filterAttention({ route, companyId: C, options: routeOptions(route), fetchFeed, decide });
        expect(outcome, `${route}: ${what}`).toEqual(empty(route));
      }
    }
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith("[kyoube] visibility check failed", expect.anything());
  });
});

describe("attentionCard: a restricted person's Inbox card actions", () => {
  // routes/attention.js:172-343 (2026.1207.0): claiming, closing (withdraw, archive, snooze) and transferring
  // a card. The service finds the card with the core's own task SQL, which need-to-know does not reach, so
  // for a restricted person the patch (visibility-attention-filter) asks this file first. Its answer: go on
  // to the core (`core`, with the input to give it and the task to name), the core's 409 for a source
  // someone else closed (`closed`), or the core's own 404 for a card that does not exist (`missing`), so a
  // card on a hidden task is answered as no card at all.
  const Q_VISIBLE = "5555aaaa-5555-4555-8555-55555555aaaa";
  const Q_HIDDEN = "6666bbbb-6666-4666-8666-66666666bbbb";
  const Q_OTHER = "7777cccc-7777-4777-8777-77777777cccc";
  const Q_UNKNOWN = "8888dddd-8888-4888-8888-88888888dddd";
  const D_OTHER = "99990000-9999-4999-8999-999900000000";
  /** issue_thread_interactions as coreLookups.interactionTask reads them, by id. */
  const INTERACTIONS: Record<string, { companyId: string; issueId: string }> = {
    [Q_VISIBLE]: { companyId: C, issueId: "v1" },
    [Q_HIDDEN]: { companyId: C, issueId: "h1" },
    [Q_OTHER]: { companyId: D_OTHER, issueId: "h2" },
  };
  async function card(method: string, input: Item, { cards = [], visible = ["v1", "v2", "v3"], lookupFails = false }: { cards?: Item[]; visible?: string[]; lookupFails?: boolean } = {}) {
    const { attentionCard } = (await import("../dist/decide.mjs")) as any;
    const { decide, asked } = allowing(visible);
    const reads: Item[] = [];
    const lookedUp: string[] = [];
    const outcome = await attentionCard({
      method, companyId: C, input: { actor: ACTOR, ...input }, decide,
      fetchFeed: async (extra: Item = {}) => {
        const read = { userId: ME, actor: ACTOR, all: true, allowUnscopedAll: true, ...extra };
        reads.push(read);
        return coreList(cards, read);
      },
      decisionTargets: targetsOf,
      findDecision: async (decisionId: string) => {
        lookedUp.push(`decision ${decisionId}`);
        if (lookupFails) throw new Error("db down");
        return structuredClone(DECISIONS.get(decisionId) ?? null);
      },
      findInteraction: async (interactionId: string) => {
        lookedUp.push(`interaction ${interactionId}`);
        if (lookupFails) throw new Error("db down");
        return INTERACTIONS[interactionId] ?? null;
      },
    });
    return { outcome, asked, reads, lookedUp };
  }
  const CORE_ANSWER = { answer: "core" };
  const MISSING = { answer: "missing" };

  it("is exported for the patch", async () => {
    expect(typeof ((await import("../dist/decide.mjs")) as any).attentionCard).toBe("function");
  });

  it("claim and transfer: answer a question on a hidden task as no card, and pass one on a visible task, an unknown one and another company's to the core, asking issue:read on its task", async () => {
    for (const method of ["claim", "transfer"]) {
      const input = (sourceId: string) => ({ sourceKind: "issue_thread_interaction", sourceId, userId: ME, toUserId: "bob" });
      const hidden = await card(method, input(Q_HIDDEN));
      expect(hidden.outcome, method).toEqual(MISSING);
      expect(hidden.asked).toEqual([{ action: "issue:read", resource: { type: "issue", companyId: C, issueId: "h1" } }]);
      expect(hidden.lookedUp).toEqual([`interaction ${Q_HIDDEN}`]);
      const shown = await card(method, input(Q_VISIBLE));
      expect(shown.outcome, method).toEqual(CORE_ANSWER);
      expect(shown.asked).toEqual([{ action: "issue:read", resource: { type: "issue", companyId: C, issueId: "v1" } }]);
      // The core reads the question in the path's company only, and answers its own 404 for it.
      for (const sourceId of [Q_UNKNOWN, Q_OTHER]) {
        const made = await card(method, input(sourceId));
        expect(made.outcome, `${method} ${sourceId}`).toEqual(CORE_ANSWER);
        expect(made.asked).toEqual([]);
      }
      expect((await card(method, input(Q_HIDDEN))).reads).toEqual([]);
    }
  });

  it("claim and transfer: leave to the core, unlooked-at, what it refuses before it looks the card up: a kind with no addressee, and a claim for someone else", async () => {
    for (const [method, input] of [
      ["claim", { sourceKind: "decision", sourceId: Q_HIDDEN, userId: ME }],
      ["transfer", { sourceKind: "approval", sourceId: Q_HIDDEN, toUserId: "bob" }],
      ["claim", { sourceKind: "issue_thread_interaction", sourceId: Q_HIDDEN, userId: "bob" }],
    ] as Array<[string, Item]>) {
      const made = await card(method, input);
      expect(made.outcome, `${method} ${JSON.stringify(input)}`).toEqual(CORE_ANSWER);
      expect(made.lookedUp).toEqual([]);
      expect(made.asked).toEqual([]);
    }
  });

  it("withdrawTarget and alreadyClosedError: answer a question or a decision on a hidden task, and every approval, as no card; pass visible and unknown ones to the core", async () => {
    const shown = decided("v1", "w1", ["v2"]);
    const aimedAtHidden = decided("v1", "w2", ["h1"]);
    const fromHidden = decided("h1", "w3", ["v1"]);
    const archive = decided("v1", "w4", [], "attention.bulk_archive");
    const noTask = decided(null, "w5", []);
    const otherTarget = decidedElsewhere("v1", "w6");
    for (const method of ["withdrawTarget", "alreadyClosedError"]) {
      const answer = async (sourceKind: string, sourceId: string) => (await card(method, { sourceKind, sourceId })).outcome;
      expect(await answer("issue_thread_interaction", Q_HIDDEN), method).toEqual(MISSING);
      expect(await answer("issue_thread_interaction", Q_VISIBLE), method).toEqual(CORE_ANSWER);
      expect(await answer("issue_thread_interaction", Q_UNKNOWN), method).toEqual(CORE_ANSWER);
      expect(await answer("decision", shown), method).toEqual(CORE_ANSWER);
      for (const hidden of [aimedAtHidden, fromHidden, archive, noTask, otherTarget]) expect(await answer("decision", hidden), `${method} ${hidden}`).toEqual(MISSING);
      // A decision the core does not find in the company: its own 404.
      expect(await answer("decision", Q_UNKNOWN), method).toEqual(CORE_ANSWER);
      // Approvals are refused to restricted people everywhere, so withdrawing one is too, unlooked-at.
      const approvalCard = await card(method, { sourceKind: "approval", sourceId: Q_UNKNOWN });
      expect(approvalCard.outcome, method).toEqual(MISSING);
      expect(approvalCard.lookedUp).toEqual([]);
    }
    // A card with no request to withdraw: the core's own 422, whatever the card.
    for (const sourceKind of ["failed_run", "review", "budget_alert", "join_request"]) {
      const made = await card("withdrawTarget", { sourceKind, sourceId: Q_HIDDEN });
      expect(made.outcome, sourceKind).toEqual(CORE_ANSWER);
      expect(made.lookedUp).toEqual([]);
    }
  });

  it("hideForUser: archives or snoozes a card only from the cards the person may see, and names that card's task", async () => {
    const cards = [interaction("v1", "1", { audience: mine }), interaction("h1", "1", { audience: mine })];
    const [shown, hidden] = cards.map((each) => each.subject.id as string);
    const visibleCard = await card("hideForUser", { sourceKind: "issue_thread_interaction", sourceId: shown, userId: ME, mode: "archive", fingerprint: "seen" }, { cards });
    expect(visibleCard.outcome).toEqual({ answer: "core", input: { actor: ACTOR, sourceKind: "issue_thread_interaction", sourceId: shown, userId: ME, mode: "archive", fingerprint: "seen" }, issueId: "v1" });
    // Both of the module's reads: every card the person has.
    expect(visibleCard.reads.map((read) => read.archived)).toEqual([false, true]);
    // A card on a hidden task the core's own feed holds: no card. It is not a question the core finds in
    // the company (its lookup is by id, not this test's subject ids), so no 409 either.
    const hiddenCard = await card("hideForUser", { sourceKind: "issue_thread_interaction", sourceId: hidden, userId: ME, mode: "archive" }, { cards });
    expect(hiddenCard.outcome).toEqual(MISSING);
  });

  it("hideForUser: archives a provider limit's card as its lead among the cards the person may see, with that lead's fingerprint and task, never a hidden lead's", async () => {
    // The core leads with the hidden task's run, the first that needs a retry (attention-provider-limits.js:146).
    const cards = [failedRun("h1", "1", { providerLimit: providerLimit("needs_retry"), audience: mine, changeFingerprint: "hidden-fp" }), failedRun("v2", "1", { providerLimit: providerLimit("scheduled"), audience: mine, changeFingerprint: "visible-fp" }), failedRun("v3", "1", { providerLimit: providerLimit("scheduled"), audience: mine, changeFingerprint: "other-fp", activityAt: "2026-11-01T00:00:00.000Z" })];
    for (const [sourceId, fingerprint, expected] of [["run-v2-1", undefined, "visible-fp"], ["run-v3-1", undefined, "visible-fp"], ["run-v3-1", "seen", "seen"]] as Array<[string, string | undefined, string]>) {
      const made = await card("hideForUser", { sourceKind: "failed_run", sourceId, userId: ME, mode: "snooze", until: "2026-12-11T00:00:00.000Z", fingerprint }, { cards });
      expect(made.outcome, `${sourceId} ${fingerprint}`).toEqual({ answer: "core", input: { actor: ACTOR, sourceKind: "failed_run", sourceId, userId: ME, mode: "snooze", until: "2026-12-11T00:00:00.000Z", fingerprint: expected }, issueId: "v2" });
    }
    // The hidden lead itself: no card.
    expect((await card("hideForUser", { sourceKind: "failed_run", sourceId: "run-h1-1", userId: ME, mode: "archive" }, { cards })).outcome).toEqual(MISSING);
  });

  it("hideForUser: for a card the person does not have, gives the core's 409 only for a question or decision they may see, and no card for anything else", async () => {
    const closed = decided("v1", "h-closed", ["v2"]);
    const hiddenDecision = decided("h1", "h-hidden", []);
    for (const [sourceKind, sourceId, expected] of [
      ["issue_thread_interaction", Q_VISIBLE, { answer: "closed" }],
      ["issue_thread_interaction", Q_HIDDEN, MISSING],
      ["issue_thread_interaction", Q_UNKNOWN, MISSING],
      ["issue_thread_interaction", Q_OTHER, MISSING],
      ["decision", closed, { answer: "closed" }],
      ["decision", hiddenDecision, MISSING],
      ["approval", Q_UNKNOWN, MISSING],
      ["failed_run", Q_UNKNOWN, MISSING],
      ["review", "v1", MISSING],
    ] as Array<[string, string, Item]>) {
      expect((await card("hideForUser", { sourceKind, sourceId, userId: ME, mode: "archive" })).outcome, `${sourceKind} ${sourceId}`).toEqual(expected);
    }
  });

  it("answers no card, and logs, when a lookup, a read or the decision fails", async () => {
    expect((await card("claim", { sourceKind: "issue_thread_interaction", sourceId: Q_VISIBLE, userId: ME }, { lookupFails: true })).outcome).toEqual(MISSING);
    const { attentionCard } = (await import("../dist/decide.mjs")) as any;
    const failing = async () => { throw new Error("down"); };
    const base = { companyId: C, fetchFeed: failing, decide: failing, decisionTargets: targetsOf, findDecision: async () => null, findInteraction: async () => INTERACTIONS[Q_VISIBLE] };
    expect(await attentionCard({ ...base, method: "claim", input: { actor: ACTOR, sourceKind: "issue_thread_interaction", sourceId: Q_VISIBLE, userId: ME } })).toEqual(MISSING);
    expect(await attentionCard({ ...base, method: "hideForUser", input: { actor: ACTOR, sourceKind: "issue_thread_interaction", sourceId: Q_VISIBLE, userId: ME, mode: "archive" } })).toEqual(MISSING);
    expect(await attentionCard({ ...base, decide: async () => ({ allowed: true }), method: "transfer", input: { actor: ACTOR, sourceKind: "issue_thread_interaction", sourceId: Q_VISIBLE }, findInteraction: undefined })).toEqual(MISSING);
    expect(errors).toHaveBeenCalled();
  });
});

describe("the Inbox of core 2026.1207.0, as the filter reads it", () => {
  it("counts the kinds the core counts, in its order", () => {
    const literal = /\nconst ATTENTION_SOURCE_KINDS = (\[[^\]]*\]);\n/.exec(CORE)?.[1];
    expect(literal).toBeDefined();
    expect(ATTENTION_SOURCE_KINDS).toEqual(new Function(`return ${literal};`)());
  });

  it("counts the views the core counts, in its order", () => {
    expect(ATTENTION_VIEWS).toEqual(ATTENTION_PERSONAL_VIEWS);
    expect(CORE).toContain("const viewCounts = { mine: 0, unassigned: 0, company: 0, archived: 0, all: 0 };");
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
      // Evidence shows and hides with its lead.
      "        const obligationLeadOf = (item) => isObligationEvidence(item) ? enrichedById.get(item.obligationLeadId) ?? item : item;",
      // The counts are made over every card before the view, date and queue filters (the module's second read).
      "        for (const item of enrichedItems) {\n            if (obligationLeadOf(item) !== item)\n                continue;\n            if (item.archivedAt)\n                continue;",
      // Answers: the feed, the summary and the task index.
      "        const summary = { companyId, ...waiting, generatedAt: new Date().toISOString(), totalCount: visibleItems.length, deskBadgeCount: viewCounts.mine, viewCounts, countsBySourceKind };",
      "            return { ...summary, nextCursor: null, items: visibleItems };",
      "            const { items: _items, nextCursor: _cursor, ...summary } = await list(companyId, {\n                ...options, all: true, allowUnscopedAll: true, countsOnly: true,",
      "            return { ...summary, taskIds: [...new Set(items.flatMap(item => item.relatedIssue\n                        ? [item.relatedIssue.id] : item.subject.kind === \"issue\" ? [item.subject.id] : []))] };",
    ]) {
      expect(CORE, fact).toContain(fact);
    }
  });

  it("is the kind and view lists the patch answers with while this module cannot be loaded", async () => {
    const { ATTENTION_FALLBACK_KINDS, ATTENTION_FALLBACK_VIEWS } = await import(new URL("../../../docker/core-patches/patches.mjs", import.meta.url).href);
    expect(ATTENTION_FALLBACK_KINDS).toEqual([...ATTENTION_SOURCE_KINDS]);
    expect(ATTENTION_FALLBACK_VIEWS).toEqual([...ATTENTION_VIEWS]);
  });
});
