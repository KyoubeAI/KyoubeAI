// The Inbox (core 2026.1207.0: routes/attention.js and services/attention.js, "Needs you") for a
// restricted person in a need-to-know company, built only from the items whose every task they may
// see. The core filters its feed with its own private-task SQL, which need-to-know does not reach, so
// the patch (visibility-attention-filter) hands this file two of the core's reads of the person's
// feed (the view they asked for, and every card they have, for the per-view counts), the core's
// receipts for For you, and the core's decision. Hidden items are never counted, ranked, paged or
// named: every figure, rank, page, cursor and receipt comes from the items the person may see (what
// the core decides about those items is noted where it may rest on others: `withLeads`, `receiptTasks`).
// No dependencies: bundled into decide.mjs.

import { decideEach, type Subject } from "./decide-each.js";
import { toCanonicalUuid } from "./ids.js";

/** The kinds the core's feed counts, in its order (services/attention.js:27-39, ATTENTION_SOURCE_KINDS). */
export const ATTENTION_SOURCE_KINDS = [
  "approval",
  "decision",
  "issue_thread_interaction",
  "join_request",
  "recovery_action",
  "productivity_review",
  "blocker_attention",
  "review",
  "failed_run",
  "budget_alert",
  "agent_error_alert",
] as const;

/**
 * The views the core counts, in its order: For you (the badge), Unassigned, Company, the person's own
 * Archived, and Everyone (ATTENTION_PERSONAL_VIEWS, packages/shared/dist/types/attention.js:20;
 * services/attention.js:2284).
 */
export const ATTENTION_VIEWS = ["mine", "unassigned", "company", "archived", "all"] as const;
type View = (typeof ATTENTION_VIEWS)[number];

/**
 * The rule key of an agent's proposal to archive aging Inbox items (core 2026.1207.0 routes/decisions.js:111,
 * POST /companies/:id/decision-archive-proposals, the only code that makes one). Such a decision has no
 * effects, so no decision_target_issues rows: the items it would archive are only in its target
 * snapshots (`attention:<kind>:<id>`) and its body, each with the agent's reason, and may belong to
 * tasks hidden from the person whatever its origin task. A restricted person is refused every such
 * decision, here and at the route gate's `decision` kind, rather than judged item by item.
 */
export const ATTENTION_ARCHIVE_RULE_KEY = "attention.bulk_archive";

/** services/attention.js:64-65, ATTENTION_PAGE_DEFAULT_LIMIT and ATTENTION_PAGE_MAX_LIMIT. */
const PAGE_DEFAULT_LIMIT = 50;
const PAGE_MAX_LIMIT = 100;

/**
 * The second read: every card the person has, in every view, before the date and queue filters, as
 * the core counts its views (services/attention.js:2276-2309 counts over every card but the ones
 * archived by retention, whatever the request asked for). `includeDismissed` keeps the cards the
 * person archived or snoozed and the automatic ones; the cards a triage snooze hides stay in it too,
 * and `countsOf` skips them as the core does.
 */
const COUNT_READ = {
  view: "all",
  includeDismissed: true,
  archived: false,
  activitySince: undefined,
  activityUntil: undefined,
  queue: undefined,
  sort: undefined,
  summaryOnly: true,
} as const;

/** The three routes the patch filters: GET /companies/:id/attention, /attention/summary and /attention/tasks. */
export type AttentionRoute = "list" | "summary" | "taskIndex";
/** The answer for the route, or the message of the 400 the core would answer the same request with. */
export type AttentionOutcome = { answer: Record<string, unknown> } | { badRequest: string };

type Item = Record<string, any>;

function record(value: unknown): Record<string, any> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

function id(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * The tasks an item names or is derived from, every one of which the person must be allowed to read;
 * null for an item a restricted person never gets. By kind, as services/attention.js builds them:
 * - an interaction (subject `interaction`) is about its task (metadata.issueId); one addressed to
 *   the person still needs that task, and the core gives a person only interactions addressed to them
 *   or to nobody;
 * - a decision (subject `decision`, its id a UUID) about its origin task (metadata.originIssueId; a
 *   bundle's decisions share it, services/decisions.js createBundle) and every task its options act
 *   on, which the item does not carry: `filterAttentionFeed` adds them from decision_target_issues;
 *   a proposal to archive aging items (rule key ATTENTION_ARCHIVE_RULE_KEY, which the item carries)
 *   is never given;
 * - a recovery action (subject `recovery_action`) about the task recovered and the recovery task
 *   (metadata.sourceIssueId, recoveryIssueId);
 * - a failed run (subject `run`) about the task it ran for (metadata.issueId);
 * - a review (subject the task) about that task, unless the core marks it stalled: it does so only
 *   when nothing covers the task, and an open recovery task for it, which may be hidden, is cover
 *   (services/recovery/issue-graph-liveness.js), so whether a stalled review exists says whether one
 *   does; with a user reviewer, assignee or pending approval it is never stalled;
 * - a blocked task's own request to unblock it (subject the task, dedup key `blocked-owner:`), its
 *   blocker left out (see `shown`); a terminal-blocker item (`blocker:`) is chosen and counted over
 *   every blocked task, hidden ones included, so it is left out.
 * Approvals (refused to restricted people everywhere), join requests, budget and agent-error alerts
 * and any kind not listed name no task, and none can be addressed to a person: left out, as is an
 * item missing what its kind needs. The related task and an issue subject are always among the tasks.
 */
export function attentionTasks(item: unknown): string[] | null {
  const it = record(item);
  const subject = record(it?.subject);
  if (it === null || subject === null) return null;
  const metadata = record(subject.metadata) ?? {};
  const tasks = new Set<string>();
  const need = (...values: unknown[]): boolean => {
    for (const value of values) {
      const task = id(value);
      if (task === null) return false;
      tasks.add(task);
    }
    return true;
  };
  let about: unknown[];
  switch (it.sourceKind) {
    case "issue_thread_interaction":
      if (subject.kind !== "interaction") return null;
      about = [metadata.issueId];
      break;
    case "decision":
      if (subject.kind !== "decision" || toCanonicalUuid(subject.id) === null || it.ruleKey === ATTENTION_ARCHIVE_RULE_KEY) return null;
      about = [metadata.originIssueId];
      break;
    case "recovery_action":
      if (subject.kind !== "recovery_action") return null;
      about = metadata.recoveryIssueId === null || metadata.recoveryIssueId === undefined ? [metadata.sourceIssueId] : [metadata.sourceIssueId, metadata.recoveryIssueId];
      break;
    case "failed_run":
      if (subject.kind !== "run") return null;
      about = [metadata.issueId];
      break;
    case "review":
      if (subject.kind !== "issue" || metadata.reviewAttentionState === "stalled") return null;
      about = [subject.id];
      break;
    case "blocker_attention":
      if (subject.kind !== "issue" || typeof it.dedupKey !== "string" || !it.dedupKey.startsWith("blocked-owner:")) return null;
      if (record(it.detail)?.blockedTaskCount !== undefined) return null;
      about = [subject.id];
      break;
    default:
      return null;
  }
  if (!need(...about)) return null;
  if (subject.kind === "issue" && !need(subject.id)) return null;
  if (it.relatedIssue !== null && it.relatedIssue !== undefined && !need(record(it.relatedIssue)?.id)) return null;
  return [...tasks];
}

/** A kept item as the person gets it: a blocked task's request without its blocker, which the core picks over every blocker. */
function shown(item: Item, rank?: number): Item {
  const detail = record(item.detail);
  const out: Item = item.sourceKind === "blocker_attention" && detail !== null ? { ...item, detail: { ...detail, blockingIssue: null } } : { ...item };
  if (rank !== undefined) out.rank = rank;
  return out;
}

/** services/attention.js:81-86. */
function timestamp(value: unknown): number {
  if (!value) return 0;
  const time = new Date(value as string).getTime();
  return Number.isFinite(time) ? time : 0;
}

/** isObligationEvidence (services/attention.js:1132-1134): a card that shows, hides and counts with its obligation's lead. */
function isEvidence(item: Item): boolean {
  return item.obligationLeadId !== null && item.obligationLeadId !== undefined && item.obligationLeadId !== item.id;
}

/**
 * The kept items of one read: those `kept` marks, and of an obligation's evidence only what goes with
 * a lead the person gets. The core shows and hides evidence with its lead (services/attention.js:2236-2246,
 * Rule 11) and counts the obligation once, as its lead; without its lead the person would get evidence
 * whose action is on a card they may not open, counted in its own right. So a review waiting on an
 * approval goes with the approval (refused to restricted people), and a provider limit's cards across
 * tasks go with a lead run on a hidden task. What the core decides about a kept card from the members
 * left out is passed on as the core made it: which member leads, and the placement (`audience`) the
 * members share (services/attention.js:1107-1130; attention-provider-limits.js groupProviderLimits).
 */
function withLeads(items: unknown[], kept: boolean[]): Item[] {
  const leads = new Set(items.flatMap((each, index) => (kept[index] && !isEvidence(each as Item) ? [(each as Item).id] : [])));
  return items.filter((each, index) => kept[index] && (!isEvidence(each as Item) || leads.has((each as Item).obligationLeadId))) as Item[];
}

/** audienceMatchesView (services/attention.js:986-1003): whether a card's placement belongs in a view. */
function audienceMatchesView(audience: unknown, view: View, userId: unknown): boolean {
  if (view === "all" || view === "archived") return true;
  const placed = record(audience);
  if (placed === null) return false;
  if (view === "mine") return placed.kind === "user" && placed.userId !== null && placed.userId !== undefined && placed.userId === userId;
  if (view === "unassigned") return placed.kind === "pool";
  return placed.kind === "company" || placed.alsoInCompany === true;
}

/**
 * The per-view counts, the waiting count and the next snooze, by the core's rule
 * (services/attention.js:2235-2243 and :2276-2309) over the kept cards of the count read: each
 * obligation once, as its lead; none archived by retention or hidden by a triage snooze; a card the
 * person archived or snoozed counts in Archived, its snooze end in the next snooze, and in nothing
 * else; an automatic retry counts in nothing but waiting. For you is the badge.
 */
function countsOf(items: Item[], userId: unknown, now: number): { waitingCount: number; nextSnoozeAt: string | null; viewCounts: Record<View, number> } {
  const byId = new Map(items.map((item) => [item.id, item]));
  const leadOf = (item: Item): Item => (isEvidence(item) ? byId.get(item.obligationLeadId) ?? item : item);
  const hidden = (item: Item): boolean => record(item.dismissal)?.isActive === true;
  const automatic = (item: Item): boolean => {
    const limit = record(item.providerLimit);
    return limit !== null && limit.state !== "needs_retry";
  };
  const waiting = (item: Item): boolean => {
    if (hidden(item)) return record(item.dismissal)?.kind === "snooze";
    const placed = record(item.audience);
    return automatic(item) && (placed?.kind !== "user" || placed.userId === userId);
  };
  let waitingCount = 0;
  let nextSnoozeAt: string | null = null;
  const viewCounts = Object.fromEntries(ATTENTION_VIEWS.map((view) => [view, 0])) as Record<View, number>;
  for (const item of items) {
    if (leadOf(item) !== item) continue;
    if (item.archivedAt) continue;
    if (item.snoozedUntil && timestamp(item.snoozedUntil) > now) continue;
    if (waiting(item)) waitingCount += 1;
    if (hidden(item)) {
      viewCounts.archived += 1;
      const until = record(item.dismissal)?.snoozedUntil;
      if (typeof until === "string" && until !== "" && (nextSnoozeAt === null || until < nextSnoozeAt)) nextSnoozeAt = until;
      continue;
    }
    if (automatic(item)) continue;
    for (const view of ATTENTION_VIEWS) {
      if (view !== "archived" && audienceMatchesView(item.audience, view, userId)) viewCounts[view] += 1;
    }
  }
  return { waitingCount, nextSnoozeAt, viewCounts };
}

/** The core's cursor (services/attention.js:423-437): the sort and the last item's id. */
function encodeCursor(sort: string, item: Item): string {
  return Buffer.from(JSON.stringify({ v: 1, sort, id: item.id }), "utf8").toString("base64url");
}
function decodeCursor(cursor: string, sort: string): string | null {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return decoded.v !== 1 || decoded.sort !== sort || typeof decoded.id !== "string" || !decoded.id ? null : decoded.id;
  } catch {
    return null;
  }
}

/**
 * A route's answer from its figures, in the core's shape and key order: the summary
 * (services/attention.js:2310-2311, served by /attention/summary, :2402-2407), the task index (:2408-2415)
 * and the feed (:2380-2392), with For you's receipts last, where routes/attention.js:163-166 puts them.
 * The core leaves waitingCount and nextSnoozeAt out when there is none.
 */
function answerOf(
  route: AttentionRoute,
  figures: { companyId: string; generatedAt: string; totalCount: number; waitingCount: number; nextSnoozeAt: string | null; viewCounts: Record<View, number>; countsBySourceKind: Record<string, number> },
  rest: { nextCursor?: string | null; items?: Item[]; taskIds?: string[]; receipts?: unknown[] } = {},
): Record<string, unknown> {
  const { companyId, generatedAt, totalCount, waitingCount, nextSnoozeAt, viewCounts, countsBySourceKind } = figures;
  const waiting = { ...(waitingCount ? { waitingCount } : {}), ...(nextSnoozeAt ? { nextSnoozeAt } : {}) };
  if (route !== "list") {
    const summary = { companyId, ...waiting, generatedAt, totalCount, deskBadgeCount: viewCounts.mine, viewCounts, countsBySourceKind };
    return route === "taskIndex" ? { ...summary, taskIds: rest.taskIds ?? [] } : summary;
  }
  return {
    companyId, generatedAt, totalCount, ...waiting, deskBadgeCount: viewCounts.mine, viewCounts, nextCursor: rest.nextCursor ?? null, countsBySourceKind,
    items: rest.items ?? [], ...(rest.receipts !== undefined ? { receipts: rest.receipts } : {}),
  };
}

/**
 * What a route answers with nothing in it: after a failure, and (patches.mjs) while this module cannot
 * be loaded. `withReceipts` for the For you view, which the route gives receipts.
 */
export function emptyAttention(route: AttentionRoute, companyId: string, now: number, withReceipts = false): Record<string, unknown> {
  const counts = {
    companyId, generatedAt: new Date(now).toISOString(), totalCount: 0, waitingCount: 0, nextSnoozeAt: null,
    viewCounts: Object.fromEntries(ATTENTION_VIEWS.map((view) => [view, 0])) as Record<View, number>,
    countsBySourceKind: Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind) => [kind, 0])),
  };
  return answerOf(route, counts, route === "list" && withReceipts ? { receipts: [] } : {});
}

/** A 400 the core's own read answers (an activity window it cannot read): depends on the request alone. */
function badRequestOf(error: unknown): string | null {
  const thrown = record(error);
  return thrown !== null && thrown.status === 400 && typeof thrown.message === "string" ? thrown.message : null;
}

/** One of the core's reads, whole: its items, never cut into pages. */
function feedOf(value: unknown): { generatedAt: unknown; items: unknown[] } {
  const read = record(value);
  if (read === null || !Array.isArray(read.items)) throw new Error("the core's attention feed came without its items");
  if (read.nextCursor !== null && read.nextCursor !== undefined) throw new Error("the core's attention feed was cut into pages");
  return { generatedAt: read.generatedAt, items: read.items };
}

/** A decision as coreLookups.findDecision reads it (route-gate.ts). */
type FoundDecision = { companyId: string; originIssueId: string | null; ruleKey?: string | null; targets: Array<{ issueId: string; companyId: string }> } | null;

/**
 * The tasks a receipt names, every one of which the person must be allowed to read; null for a receipt
 * a restricted person never gets. services/attention-receipts.js list (2026.1207.0) keeps a receipt only
 * when the person's task SQL reads its task, which need-to-know does not reach, and the receipt carries
 * the card's title and the actor's reason. By kind, as the feed judges the card it was:
 * - a question's receipt is about its task (`issue`);
 * - a decision's about its origin task (`issue`) and every task its options act on, read with the
 *   decision itself (findDecision: the decision of another company, or an agent's proposal to archive
 *   aging items, is never given);
 * - approvals, budget alerts and any other kind are left out, as their cards are, and so is a receipt
 *   whose task the core did not name.
 * The core reads at most 20 receipts (RECEIPT_LIMIT, services/attention-receipts.js:16) before this
 * filter, so a receipt left out here can keep a later visible one off the list.
 */
async function receiptTasks(receipts: unknown[], companyId: string, findDecision: AttentionInput["findDecision"]): Promise<Array<string[] | null>> {
  const sameCompany = (value: unknown): boolean => typeof value === "string" && value.toLowerCase() === companyId.toLowerCase();
  const decisions = new Map<string, Promise<FoundDecision>>();
  return Promise.all(
    receipts.map(async (each) => {
      const it = record(each);
      const task = id(record(it?.issue)?.id);
      if (it === null || task === null) return null;
      if (it.sourceKind === "issue_thread_interaction") return [task];
      if (it.sourceKind !== "decision") return null;
      const decisionId = typeof it.sourceId === "string" ? toCanonicalUuid(it.sourceId) : null;
      if (decisionId === null) return null;
      if (findDecision === undefined) throw new Error("the Inbox filter has no decision lookup");
      if (!decisions.has(decisionId)) decisions.set(decisionId, findDecision(decisionId));
      const found = record(await decisions.get(decisionId));
      if (found === null || !sameCompany(found.companyId) || found.ruleKey === ATTENTION_ARCHIVE_RULE_KEY) return null;
      if (!Array.isArray(found.targets)) throw new Error("the decision lookup came back without its targets");
      const tasks = new Set([task]);
      if (found.originIssueId !== null && found.originIssueId !== undefined) {
        const origin = id(found.originIssueId);
        if (origin === null) return null;
        tasks.add(origin);
      }
      for (const target of found.targets) {
        const targetTask = id(record(target)?.issueId);
        if (targetTask === null || !sameCompany(record(target)?.companyId)) return null;
        tasks.add(targetTask);
      }
      return [...tasks];
    }),
  );
}

export interface AttentionInput {
  route: AttentionRoute;
  companyId: string;
  /** What the route handed the core's service: the person, and for the list its view, filters, sort, cursor, limit and `all`. */
  options: Record<string, any>;
  /**
   * The core's feed for the same person and filters, every item in one read (`all`, no cursor or
   * limit; summaryOnly for the summary and the task index, as the core's own summary reads it), the
   * options of `extra` over the route's: called once as it is, for the view asked for, and once with
   * COUNT_READ, for the counts.
   */
  fetchFeed: (extra?: Record<string, unknown>) => Promise<unknown>;
  /** The core's receipts for the person (services/attention-receipts.js list), asked for the For you view only. */
  fetchReceipts?: () => Promise<unknown>;
  decide: (action: string, resource: Record<string, unknown>) => Promise<{ allowed: boolean }>;
  /**
   * Every decision_target_issues row of the decisions asked about (coreLookups.decisionTargets): the
   * tasks each decision's options act on, with the row's company. Asked once, only when a read holds
   * a decision; without it such a feed answers an empty Inbox.
   */
  decisionTargets?: (decisionIds: string[]) => Promise<Array<{ decisionId: string; issueId: string; companyId: string }>>;
  /** One decision with its rule key and target tasks (coreLookups.findDecision), for a decision's receipt. */
  findDecision?: (decisionId: string) => Promise<FoundDecision>;
  now: () => number;
  report: (error: unknown) => void;
}

/**
 * The route's answer for a restricted person, in the core's shape: the items of the view asked for
 * whose every task the core's decision lets them read (attentionTasks; each distinct task of both
 * reads and the receipts asked once, a few at a time), with an obligation's evidence only beside a
 * lead they get, in the core's order, ranked among themselves and paged in their terms; the per-view
 * counts, the badge, the waiting count and the next snooze by the core's rule over the kept cards of
 * the count read; and on For you the receipts whose every task they may read. The core's own figures,
 * cursor and ranks are never passed on. The core's 400s for the same request come back as
 * `badRequest`; any other failure answers an empty Inbox. Never rejects.
 */
export async function filterAttentionFeed(input: AttentionInput): Promise<AttentionOutcome> {
  const { route, companyId, options, fetchFeed, fetchReceipts, decide, decisionTargets, findDecision, now, report } = input;
  const withReceipts = route === "list" && options?.view === "mine";
  try {
    // The view asked for, as the core selects it, and every card for the counts: two reads at once.
    const [asked, counted] = await Promise.allSettled([fetchFeed(), fetchFeed({ ...COUNT_READ })]);
    if (asked.status === "rejected") {
      const message = badRequestOf(asked.reason);
      if (message !== null) return { badRequest: message };
      throw asked.reason;
    }
    if (counted.status === "rejected") throw counted.reason;
    const shownRead = feedOf(asked.value);
    const countRead = feedOf(counted.value);
    const generatedAt = typeof shownRead.generatedAt === "string" ? shownRead.generatedAt : new Date(now()).toISOString();

    // The list's checks, as services/attention.js list makes them once the feed is read.
    let sort = "activity";
    let limit = PAGE_DEFAULT_LIMIT;
    let after: string | null = null;
    if (route === "list") {
      sort = options?.sort ?? "activity";
      if (sort !== "activity" && sort !== "decide") return { badRequest: "sort must be 'activity' or 'decide'" };
      if (options?.all) {
        if (options.cursor || options.limit !== undefined) return { badRequest: "all cannot be combined with cursor or limit" };
      } else {
        limit = options?.limit ?? PAGE_DEFAULT_LIMIT;
        if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX_LIMIT) return { badRequest: `limit must be an integer between 1 and ${PAGE_MAX_LIMIT}` };
        if (options?.cursor) {
          after = typeof options.cursor === "string" ? decodeCursor(options.cursor, sort) : null;
          if (after === null) return { badRequest: "Invalid attention cursor" };
        }
      }
    }

    let receipts: unknown[] = [];
    if (withReceipts) {
      if (fetchReceipts === undefined) throw new Error("the Inbox filter has no receipts read");
      const read = await fetchReceipts();
      if (!Array.isArray(read)) throw new Error("the core's receipts came without a list");
      receipts = read;
    }

    const reads = [shownRead.items, countRead.items];
    const tasks = reads.map((items) => items.map(attentionTasks));
    // A decision is judged by its targets too (services/decisions.js lets its maker aim it only at
    // tasks they may read; decision-history.js refuses one with any target the reader may not): one
    // read for every decision in both reads. A row of another company leaves its decision out.
    const decisionAt = new Map<string, Array<[number, number]>>();
    reads.forEach((items, read) =>
      items.forEach((each, index) => {
        if (tasks[read]![index] === null || (each as Item)?.sourceKind !== "decision") return;
        const decision = toCanonicalUuid((each as Item).subject.id)!;
        decisionAt.set(decision, [...(decisionAt.get(decision) ?? []), [read, index]]);
      }),
    );
    if (decisionAt.size > 0) {
      if (decisionTargets === undefined) throw new Error("the Inbox filter has no decision target lookup");
      const rows = await decisionTargets([...decisionAt.keys()]);
      if (!Array.isArray(rows)) throw new Error("the decision target lookup came back without rows");
      for (const row of rows) {
        const decision = toCanonicalUuid(row?.decisionId);
        for (const [read, index] of (decision === null ? undefined : decisionAt.get(decision)) ?? []) {
          const target = id(row.issueId);
          const sameCompany = typeof row.companyId === "string" && row.companyId.toLowerCase() === companyId.toLowerCase();
          const each = tasks[read]![index];
          tasks[read]![index] = each === null || each === undefined || target === null || !sameCompany ? null : [...new Set([...each, target])];
        }
      }
    }
    const receiptNeeds = await receiptTasks(receipts, companyId, findDecision);

    const subjects = new Map<string, Subject>();
    for (const each of [...tasks.flat(), ...receiptNeeds]) {
      for (const issueId of each ?? []) {
        const key = `issue:read:${issueId}`;
        if (!subjects.has(key)) subjects.set(key, { key, action: "issue:read", resource: { type: "issue", companyId, issueId } });
      }
    }
    const allowed = await decideEach([...subjects.values()], decide);
    const visible = (each: string[] | null | undefined): boolean => each !== null && each !== undefined && each.every((issueId) => allowed.get(`issue:read:${issueId}`) === true);
    const kept = withLeads(shownRead.items, tasks[0]!.map(visible));
    const counts = countsOf(withLeads(countRead.items, tasks[1]!.map(visible)), options?.userId, now());
    const countsBySourceKind: Record<string, number> = Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind) => [kind, 0]));
    for (const each of kept) countsBySourceKind[each.sourceKind] = (countsBySourceKind[each.sourceKind] ?? 0) + 1;
    const figures = { companyId, generatedAt, totalCount: kept.length, ...counts, countsBySourceKind };

    if (route === "summary") return { answer: answerOf(route, figures) };
    if (route === "taskIndex") {
      const taskIds = [...new Set(kept.flatMap((each) => (record(each.relatedIssue) ? [each.relatedIssue.id] : each.subject.kind === "issue" ? [each.subject.id] : [])))];
      return { answer: answerOf(route, figures, { taskIds }) };
    }
    // The core ranks its feed, then pages it; the kept items keep its order and are ranked among themselves.
    const ranked = kept.map((each, index) => shown(each, index + 1));
    const keptReceipts = withReceipts ? receipts.filter((_, index) => visible(receiptNeeds[index])) : undefined;
    if (options?.all) return { answer: answerOf(route, figures, { nextCursor: null, items: ranked, receipts: keptReceipts }) };
    let start = 0;
    if (after !== null) {
      const at = ranked.findIndex((each) => each.id === after);
      if (at < 0) return { badRequest: "Attention cursor no longer matches the filtered feed" };
      start = at + 1;
    }
    const items = ranked.slice(start, start + limit);
    const nextCursor = start + items.length < ranked.length && items.length > 0 ? encodeCursor(sort, items[items.length - 1]!) : null;
    return { answer: answerOf(route, figures, { nextCursor, items, receipts: keptReceipts }) };
  } catch (error) {
    try {
      report(error);
    } catch {
      // A failing logger changes nothing.
    }
    try {
      return { answer: emptyAttention(route, companyId, now(), withReceipts) };
    } catch {
      return { answer: emptyAttention(route, companyId, Date.now(), withReceipts) };
    }
  }
}
