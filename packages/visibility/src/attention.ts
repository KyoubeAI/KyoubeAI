// The Inbox (core 2026.1207.0: routes/attention.js and services/attention.js, "Needs you") for a
// restricted person in a need-to-know company, built only from the items whose every task they may
// see. The core filters its feed with its own private-task SQL, which need-to-know does not reach, so
// the patch (visibility-attention-filter) hands this file the core's reads of every card the person
// has, the core's receipts for For you, and the core's decision. Hidden items are never counted,
// ranked, paged or named: the view, every figure, rank, page, cursor and receipt are worked out here,
// by the core's own rules, from the items the person may see (what the core decides about those items
// is noted where it may rest on others: `withLeads`, `receiptTasks`). No dependencies: bundled into
// decide.mjs.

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
 * The reads: every card the person has. The core shows, hides and counts each card by the card that
 * leads its obligation (services/attention.js:2236-2309), and a provider limit's lead may be on a task
 * the person may not see (`withLeads`), so this file selects the view itself, over every card: every
 * view, the cards the person archived or snoozed, the automatic ones and those a triage snooze hides
 * (`includeDismissed`), no date or queue filter. The one filter a read cannot leave out is retention's
 * archive (:2260), also judged by the lead: one read with `archived: false` and one with `archived:
 * true` hold every card between them.
 */
const EVERY_CARD = {
  view: "all",
  includeDismissed: true,
  activitySince: undefined,
  activityUntil: undefined,
  queue: undefined,
  sort: undefined,
} as const;

/** services/attention.js:40-58: the core's order of severities and kinds. */
const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const SOURCE_RANK: Record<string, number> = {
  failed_run: 0, recovery_action: 1, blocker_attention: 2, budget_alert: 3, agent_error_alert: 4, approval: 5, decision: 6,
  issue_thread_interaction: 7, review: 8, productivity_review: 9, join_request: 10,
};
const DAY_MS = 24 * 60 * 60 * 1_000;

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

/** compareAttentionItems (services/attention.js:327-338): the core's order, latest activity first. */
function compareAttentionItems(left: Item, right: Item): number {
  const timeDiff = timestamp(right.activityAt) - timestamp(left.activityAt);
  if (timeDiff !== 0) return timeDiff;
  const severityDiff = SEVERITY_RANK[left.severity]! - SEVERITY_RANK[right.severity]!;
  if (severityDiff !== 0) return severityDiff;
  const sourceDiff = SOURCE_RANK[left.sourceKind]! - SOURCE_RANK[right.sourceKind]!;
  if (sourceDiff !== 0) return sourceDiff;
  return left.dedupKey.localeCompare(right.dedupKey);
}

/** The core's decide order (services/attention.js:378-422): a deadline first, by UTC day and ISO week, then by expiry and severity. */
function startOfUtcDay(now: number): number {
  const value = new Date(now);
  return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
}
function endOfUtcDay(now: number): number {
  return startOfUtcDay(now) + DAY_MS - 1;
}
function endOfUtcWeek(now: number): number {
  const start = startOfUtcDay(now);
  const weekday = new Date(start).getUTCDay();
  return start + ((weekday === 0 ? 0 : 7 - weekday) + 1) * DAY_MS - 1;
}
function decideOrder(item: Item, now: number): [number, number] {
  if (item.decideBy === "today") return [0, endOfUtcDay(now)];
  if (item.decideBy === "this_week") return [0, endOfUtcWeek(now)];
  if (item.decideBy && /^\d{4}-\d{2}-\d{2}$/.test(item.decideBy)) {
    const deadline = Date.parse(`${item.decideBy}T23:59:59.999Z`);
    if (Number.isFinite(deadline)) return [0, deadline];
  }
  if (item.decideBy === "whenever") return [1, Number.MAX_SAFE_INTEGER];
  return [2, Number.MAX_SAFE_INTEGER];
}
function compareDecideItems(left: Item, right: Item, now: number): number {
  const [leftBucket, leftDeadline] = decideOrder(left, now);
  const [rightBucket, rightDeadline] = decideOrder(right, now);
  if (leftBucket !== rightBucket) return leftBucket - rightBucket;
  if (leftDeadline !== rightDeadline) return leftDeadline - rightDeadline;
  const leftExpiry = left.expiresAt ? timestamp(left.expiresAt) : Number.MAX_SAFE_INTEGER;
  const rightExpiry = right.expiresAt ? timestamp(right.expiresAt) : Number.MAX_SAFE_INTEGER;
  if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry;
  const severityDiff = SEVERITY_RANK[left.severity]! - SEVERITY_RANK[right.severity]!;
  if (severityDiff !== 0) return severityDiff;
  return compareAttentionItems(left, right);
}

/** isObligationEvidence (services/attention.js:1132-1134): a card that shows, hides and counts with its obligation's lead. */
function isEvidence(item: Item): boolean {
  return item.obligationLeadId !== null && item.obligationLeadId !== undefined && item.obligationLeadId !== item.id;
}

/** A provider limit's state and attempts, as groupProviderLimits reads them. */
function limitOf(item: Item): Record<string, any> | null {
  return record(item.providerLimit);
}

/**
 * groupProviderLimits' choice of a lead (attention-provider-limits.js:146-154, 2026.1207.0): the first
 * card that needs a retry, else the first; in a retry chain, the most attempts, then the latest
 * activity. `members` in the core's sort order (compareAttentionItems), which settles which is first.
 */
function providerLead(members: Item[]): Item {
  let lead = members.find((item) => limitOf(item)?.state === "needs_retry") ?? members[0]!;
  if (limitOf(lead)?.grouping === "retry_chain") {
    for (const item of members) {
      const difference = limitOf(item)!.attempts - limitOf(lead)!.attempts;
      if (difference > 0 || (difference === 0 && item.activityAt > lead.activityAt)) lead = item;
    }
  }
  return lead;
}

/**
 * The cards the person may see (`kept`, in the core's sort order), each obligation led among them
 * alone (services/attention.js:2236-2246, Rule 11: evidence shows, hides and counts with its lead).
 * - A provider limit's cards (attention-provider-limits.js:135-161: one obligation per episode, an
 *   account's window across tasks or one task's retry chain, and per placement, which every member
 *   shares) are led by the core's own rule over the visible members alone, taken in the core's sort
 *   order (`providerLead`), and each member names that lead. The core's own lead is never kept: the
 *   core takes "first" in the order it collects the cards in, which this file cannot see and in which
 *   a hidden member's place decides which visible card leads. So the lead, and what the group shows
 *   and counts, depend on the visible members alone; where every member is visible it can differ from
 *   the core's own pick (in an account's window, the first in collection order; in a retry chain,
 *   only between runs that tie on attempts and activity).
 * - Any other obligation's evidence goes only with a lead the person gets: without it the person
 *   would get evidence whose action is on a card they may not open, counted in its own right. So a
 *   review waiting on an approval goes with the approval (refused to restricted people). What the
 *   core decides about a kept card from the members left out is passed on as the core made it: the
 *   placement (`audience`) such an obligation's members share (services/attention.js:1107-1130).
 */
function withLeads(kept: Item[]): Item[] {
  const groups = new Map<string, Item[]>();
  for (const item of kept) {
    if (limitOf(item) === null || typeof item.obligationKey !== "string") continue;
    groups.set(item.obligationKey, [...(groups.get(item.obligationKey) ?? []), item]);
  }
  const ledBy = new Map<string, string>();
  for (const members of groups.values()) {
    const lead = providerLead(members);
    for (const member of members) ledBy.set(member.id, lead.id);
  }
  const leads = new Set(kept.flatMap((item) => (ledBy.has(item.id) ? (ledBy.get(item.id) === item.id ? [item.id] : []) : isEvidence(item) ? [] : [item.id])));
  return kept.flatMap((item) => {
    const lead = ledBy.get(item.id);
    if (lead !== undefined) return [lead === item.obligationLeadId ? item : { ...item, obligationLeadId: lead }];
    return !isEvidence(item) || leads.has(item.obligationLeadId) ? [item] : [];
  });
}

/** audienceMatchesView (services/attention.js:986-1003): whether a card's placement belongs in a view. */
function audienceMatchesView(audience: unknown, view: string, userId: unknown): boolean {
  if (view === "all" || view === "archived") return true;
  const placed = record(audience) ?? {};
  if (view === "mine") return placed.kind === "user" && placed.userId !== null && placed.userId !== undefined && placed.userId === userId;
  if (view === "unassigned") return placed.kind === "pool";
  if (view === "company") return placed.kind === "company" || placed.alsoInCompany === true;
  return false;
}

/** How the core reads a card for its views and counts (services/attention.js:2235-2243), the card's lead in `cards` (:2238-2239). */
function viewer(cards: Item[], userId: unknown) {
  const byId = new Map(cards.map((item) => [item.id, item]));
  const leadOf = (item: Item): Item => (isEvidence(item) ? byId.get(item.obligationLeadId) ?? item : item);
  const hidden = (item: Item): boolean => record(item.dismissal)?.isActive === true;
  const automatic = (item: Item): boolean => {
    const limit = limitOf(item);
    return limit !== null && limit.state !== "needs_retry";
  };
  const waiting = (item: Item): boolean => {
    if (hidden(item)) return record(item.dismissal)?.kind === "snooze";
    const placed = record(item.audience);
    return automatic(item) && (placed?.kind !== "user" || placed.userId === userId);
  };
  return { leadOf, hidden, automatic, waiting };
}

/**
 * The per-view counts, the waiting count and the next snooze, by the core's rule
 * (services/attention.js:2276-2309) over every kept card, whatever the request asked for: each
 * obligation once, as its lead; none archived by retention or hidden by a triage snooze; a card the
 * person archived or snoozed counts in Archived, its snooze end in the next snooze, and in nothing
 * else; an automatic retry counts in nothing but waiting. For you is the badge.
 */
function countsOf(cards: Item[], userId: unknown, now: number): { waitingCount: number; nextSnoozeAt: string | null; viewCounts: Record<View, number> } {
  const { leadOf, hidden, automatic, waiting } = viewer(cards, userId);
  let waitingCount = 0;
  let nextSnoozeAt: string | null = null;
  const viewCounts = Object.fromEntries(ATTENTION_VIEWS.map((view) => [view, 0])) as Record<View, number>;
  for (const item of cards) {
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

/** The request's own filters, as the core reads them. */
type Filters = { view: string; includeDismissed: boolean; archived: boolean; since: number | null; until: number | null; queue: string | null };

/**
 * The cards of the view and filters asked for (services/attention.js:2244-2272), in the order given:
 * each judged by its lead (waiting, archived by the person, the view's placement, dismissed and
 * automatic cards, retention's archive, a triage snooze, the activity bounds, the queue).
 */
function selection(cards: Item[], filters: Filters, userId: unknown, now: number): Item[] {
  const { leadOf, hidden, automatic, waiting } = viewer(cards, userId);
  return cards.filter((member) => {
    const item = leadOf(member);
    if (filters.view === "waiting") {
      if (!waiting(item)) return false;
    } else if (filters.view === "archived") {
      if (!hidden(item)) return false;
    } else {
      if (filters.view !== "all" && !audienceMatchesView(item.audience, filters.view, userId)) return false;
      if (!filters.includeDismissed && (hidden(item) || automatic(item))) return false;
    }
    if (filters.archived ? !item.archivedAt : Boolean(item.archivedAt)) return false;
    if (!filters.includeDismissed && item.snoozedUntil && timestamp(item.snoozedUntil) > now) return false;
    const activity = timestamp(item.activityAt);
    if (filters.since !== null && activity < filters.since) return false;
    if (filters.until !== null && activity > filters.until) return false;
    if (filters.queue !== null && !(Array.isArray(item.queues) && item.queues.some((queue: unknown) => record(queue)?.key === filters.queue))) return false;
    return true;
  });
}

/**
 * keepObligationsTogether (services/attention.js:1139-1156): each obligation's evidence right after
 * its lead, in the lead's place. The core first orders blockers by the tasks they hold up
 * (orderBlockedAttentionByWeight, :348-359), which moves only terminal-blocker items, none of which a
 * restricted person gets.
 */
function keepObligationsTogether(items: Item[]): Item[] {
  const evidenceByLeadId = new Map<string, Item[]>();
  for (const item of items) {
    if (isEvidence(item)) evidenceByLeadId.set(item.obligationLeadId, [...(evidenceByLeadId.get(item.obligationLeadId) ?? []), item]);
  }
  if (evidenceByLeadId.size === 0) return items;
  const ids = new Set(items.map((item) => item.id));
  const ordered: Item[] = [];
  for (const item of items) {
    if (isEvidence(item) && ids.has(item.obligationLeadId)) continue;
    ordered.push(item, ...(evidenceByLeadId.get(item.id) ?? []));
  }
  return ordered;
}

/** parseActivityBoundary (services/attention.js:438-448): a bound the core reads, or the words of its 400. */
function activityBoundary(value: unknown, field: string): number | null | { badRequest: string } {
  if (value === undefined) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return { badRequest: `${field} must be an ISO timestamp` };
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : { badRequest: `${field} must be an ISO timestamp` };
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

/** Every card the person has, in two reads: those led by a card retention has not archived, and those led by one it has. */
async function readCards(fetchFeed: AttentionInput["fetchFeed"]): Promise<{ generatedAt: unknown; cards: unknown[] }> {
  const [open, retired] = (await Promise.all([fetchFeed({ ...EVERY_CARD, archived: false }), fetchFeed({ ...EVERY_CARD, archived: true })])).map(feedOf);
  const known = new Set<unknown>();
  const cards = [...open!.items, ...retired!.items].filter((each) => {
    const cardId = record(each)?.id;
    if (typeof cardId === "string" && known.has(cardId)) return false;
    known.add(cardId);
    return true;
  });
  return { generatedAt: open!.generatedAt, cards };
}

/**
 * The tasks each card needs (attentionTasks), a decision's with every task its options act on.
 * services/decisions.js lets a decision's maker aim it only at tasks they may read, and
 * decision-history.js refuses one with any target the reader may not: one read for every decision. A
 * row of another company leaves its decision out.
 */
async function cardTasks(cards: unknown[], companyId: string, decisionTargets: AttentionInput["decisionTargets"]): Promise<Array<string[] | null>> {
  const tasks = cards.map(attentionTasks);
  const decisionAt = new Map<string, number[]>();
  cards.forEach((each, index) => {
    if (tasks[index] === null || (each as Item)?.sourceKind !== "decision") return;
    const decision = toCanonicalUuid((each as Item).subject.id)!;
    decisionAt.set(decision, [...(decisionAt.get(decision) ?? []), index]);
  });
  if (decisionAt.size > 0) {
    if (decisionTargets === undefined) throw new Error("the Inbox filter has no decision target lookup");
    const rows = await decisionTargets([...decisionAt.keys()]);
    if (!Array.isArray(rows)) throw new Error("the decision target lookup came back without rows");
    for (const row of rows) {
      const decision = toCanonicalUuid(row?.decisionId);
      for (const index of (decision === null ? undefined : decisionAt.get(decision)) ?? []) {
        const target = id(row.issueId);
        const sameCompany = typeof row.companyId === "string" && row.companyId.toLowerCase() === companyId.toLowerCase();
        const each = tasks[index];
        tasks[index] = each === null || each === undefined || target === null || !sameCompany ? null : [...new Set([...each, target])];
      }
    }
  }
  return tasks;
}

/** The core's issue:read about each distinct task of `needs`, a few at a time: whether a list of them is all the person may read (none: never). */
async function judgeTasks(needs: Array<string[] | null | undefined>, companyId: string, decide: AttentionInput["decide"]): Promise<(each: string[] | null | undefined) => boolean> {
  const subjects = new Map<string, Subject>();
  for (const each of needs) {
    for (const issueId of each ?? []) {
      const key = `issue:read:${issueId}`;
      if (!subjects.has(key)) subjects.set(key, { key, action: "issue:read", resource: { type: "issue", companyId, issueId } });
    }
  }
  const allowed = await decideEach([...subjects.values()], decide);
  return (each) => each !== null && each !== undefined && each.every((issueId) => allowed.get(`issue:read:${issueId}`) === true);
}

export interface AttentionInput {
  route: AttentionRoute;
  companyId: string;
  /** What the route handed the core's service: the person, and for the list its view, filters, sort, cursor, limit and `all`. */
  options: Record<string, any>;
  /**
   * The core's feed for the same person, every item in one read (`all`, no cursor or limit;
   * summaryOnly for the summary and the task index, as the core's own summary reads it), the options
   * of `extra` over the route's: called twice, with EVERY_CARD and each of `archived: false` and
   * `archived: true`.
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
 * The route's answer for a restricted person, in the core's shape: the core's checks of the request,
 * in its order and words; then, over every card the person has whose every task the core's decision
 * lets them read (attentionTasks; each distinct task of the cards and the receipts asked once, a few
 * at a time), each obligation led among those cards (`withLeads`), the core's own rules: the view and
 * filters asked for (`selection`), its order, ranks and pages; the per-view counts, the badge, the
 * waiting count and the next snooze (`countsOf`); the counts of each kind and the task index; and on
 * For you the receipts whose every task they may read. The core's own figures, selection, order,
 * cursor and ranks are never passed on. Any failure answers an empty Inbox. Never rejects.
 */
export async function filterAttentionFeed(input: AttentionInput): Promise<AttentionOutcome> {
  const { route, companyId, options, fetchFeed, fetchReceipts, decide, decisionTargets, findDecision, now, report } = input;
  const withReceipts = route === "list" && options?.view === "mine";
  try {
    // The list's checks, as services/attention.js list makes them (:2229-2233, :2315-2342), before reading.
    const filters: Filters = {
      view: options?.view ?? "all", includeDismissed: options?.includeDismissed === true, archived: options?.archived === true, since: null, until: null,
      queue: typeof options?.queue === "string" ? options.queue.trim() || null : null,
    };
    let sort = "activity";
    let limit = PAGE_DEFAULT_LIMIT;
    let after: string | null = null;
    if (route === "list") {
      const since = activityBoundary(options?.activitySince, "activitySince");
      if (since !== null && typeof since === "object") return since;
      const until = activityBoundary(options?.activityUntil, "activityUntil");
      if (until !== null && typeof until === "object") return until;
      if (since !== null && until !== null && since > until) return { badRequest: "activitySince must be before or equal to activityUntil" };
      filters.since = since;
      filters.until = until;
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

    const { generatedAt: readAt, cards } = await readCards(fetchFeed);
    const generatedAt = typeof readAt === "string" ? readAt : new Date(now()).toISOString();

    let receipts: unknown[] = [];
    if (withReceipts) {
      if (fetchReceipts === undefined) throw new Error("the Inbox filter has no receipts read");
      const read = await fetchReceipts();
      if (!Array.isArray(read)) throw new Error("the core's receipts came without a list");
      receipts = read;
    }

    const tasks = await cardTasks(cards, companyId, decisionTargets);
    const receiptNeeds = await receiptTasks(receipts, companyId, findDecision);
    const visible = await judgeTasks([...tasks, ...receiptNeeds], companyId, decide);
    const at = now();
    // The cards the person may see, in the core's order (services/attention.js:2225), each obligation led among them.
    const world = withLeads((cards.filter((_, index) => visible(tasks[index])) as Item[]).sort(compareAttentionItems));
    const counts = countsOf(world, options?.userId, at);
    const selected = selection(world, filters, options?.userId, at);
    const countsBySourceKind: Record<string, number> = Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind) => [kind, 0]));
    for (const each of selected) countsBySourceKind[each.sourceKind] = (countsBySourceKind[each.sourceKind] ?? 0) + 1;
    const figures = { companyId, generatedAt, totalCount: selected.length, ...counts, countsBySourceKind };

    if (route === "summary") return { answer: answerOf(route, figures) };
    if (route === "taskIndex") {
      const taskIds = [...new Set(selected.flatMap((each) => (record(each.relatedIssue) ? [each.relatedIssue.id] : each.subject.kind === "issue" ? [each.subject.id] : [])))];
      return { answer: answerOf(route, figures, { taskIds }) };
    }
    // The core's order (:2317-2321), ranked, then paged.
    const comparator = sort === "decide" ? (left: Item, right: Item) => compareDecideItems(left, right, at) : compareAttentionItems;
    const ranked = keepObligationsTogether([...selected].sort(comparator)).map((each, index) => shown(each, index + 1));
    const keptReceipts = withReceipts ? receipts.filter((_, index) => visible(receiptNeeds[index])) : undefined;
    if (options?.all) return { answer: answerOf(route, figures, { nextCursor: null, items: ranked, receipts: keptReceipts }) };
    let start = 0;
    if (after !== null) {
      const position = ranked.findIndex((each) => each.id === after);
      if (position < 0) return { badRequest: "Attention cursor no longer matches the filtered feed" };
      start = position + 1;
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

/**
 * The card actions the patch (visibility-attention-filter) asks about for a restricted person, as
 * routes/attention.js (2026.1207.0) calls the service's methods: claim (:172-206), close (:211-290:
 * withdrawTarget, alreadyClosedError after a 409, and hideForUser to archive or snooze) and transfer
 * (:293-343).
 */
export type CardMethod = "claim" | "transfer" | "withdrawTarget" | "alreadyClosedError" | "hideForUser";

/**
 * What the patch does: run the core's method (`core`; for hideForUser with the input to give it and the
 * task its answer names), throw the core's 409 for a source someone else closed, or its 404 if it finds
 * the source open (`closed`), or answer the core's own 404 for no card (`missing`: `notFound("Card not
 * found")`, as each method answers a card the person does not have).
 */
export type CardOutcome = { answer: "core"; input?: Record<string, unknown>; issueId?: string | null } | { answer: "closed" } | { answer: "missing" };

export interface CardInput {
  method: CardMethod;
  companyId: string;
  /** What the route handed the core's method: the source's kind and id, the person (`actor`, `userId`), and the action's own fields. */
  input: Record<string, any>;
  /** The core's feed for the person, read as filterAttentionFeed reads it (both reads, EVERY_CARD); only hideForUser reads it. */
  fetchFeed: AttentionInput["fetchFeed"];
  decide: AttentionInput["decide"];
  decisionTargets?: AttentionInput["decisionTargets"];
  findDecision?: AttentionInput["findDecision"];
  /** An Inbox question's company and task (coreLookups.interactionTask). */
  findInteraction?: (interactionId: string) => Promise<{ companyId: string; issueId: string } | null>;
  now: () => number;
  report: (error: unknown) => void;
}

/** ATTENTION_CLAIMABLE_SOURCE_KINDS (packages/shared/dist/types/attention.js:26, 2026.1207.0): the cards with an addressee to claim or transfer. */
const CLAIMABLE: ReadonlySet<string> = new Set(["issue_thread_interaction"]);
/** WITHDRAWABLE_SOURCE_KINDS (services/attention.js:2647-2651, 2026.1207.0): the cards with a request to withdraw. */
const WITHDRAWABLE: ReadonlySet<string> = new Set(["issue_thread_interaction", "decision", "approval"]);
const CORE: CardOutcome = { answer: "core" };
const MISSING: CardOutcome = { answer: "missing" };

/**
 * Whether the person may see the source a card action names, by every task it is about, as the Inbox
 * judges its card: a question by its task, a decision by its origin and every target (one of another
 * company, or with no task, or an agent's proposal to archive aging items: never). `unknown` for a source
 * that is not in the company, which the core does not find either and answers its own 404 for. An
 * approval, refused to restricted people everywhere, and any other kind are never seen.
 */
async function sourceSeen(input: CardInput, sourceKind: unknown, sourceId: unknown): Promise<"visible" | "hidden" | "unknown"> {
  const { companyId, decide, findDecision, findInteraction } = input;
  const sameCompany = (value: unknown): boolean => typeof value === "string" && value.toLowerCase() === companyId.toLowerCase();
  let needs: unknown[];
  if (sourceKind === "issue_thread_interaction") {
    if (findInteraction === undefined) throw new Error("the Inbox card check has no question lookup");
    const found = typeof sourceId === "string" ? record(await findInteraction(sourceId)) : null;
    if (found === null || !sameCompany(found.companyId)) return "unknown";
    needs = [found.issueId];
  } else if (sourceKind === "decision") {
    if (findDecision === undefined) throw new Error("the Inbox card check has no decision lookup");
    const decisionId = typeof sourceId === "string" ? toCanonicalUuid(sourceId) : null;
    const found = decisionId === null ? null : record(await findDecision(decisionId));
    if (found === null || !sameCompany(found.companyId)) return "unknown";
    if (found.ruleKey === ATTENTION_ARCHIVE_RULE_KEY) return "hidden";
    if (!Array.isArray(found.targets)) throw new Error("the decision lookup came back without its targets");
    if (found.targets.some((target: unknown) => !sameCompany(record(target)?.companyId))) return "hidden";
    needs = [...(found.originIssueId === null || found.originIssueId === undefined ? [] : [found.originIssueId]), ...found.targets.map((target: unknown) => record(target)?.issueId)];
    if (needs.length === 0) return "hidden";
  } else {
    return "hidden";
  }
  const tasks = needs.map(id);
  if (tasks.some((task) => task === null)) return "hidden";
  return (await judgeTasks([tasks as string[]], companyId, decide))(tasks as string[]) ? "visible" : "hidden";
}

/** attentionItemIssueId (services/attention.js:2699-2706, 2026.1207.0): the task a closed card's answer and activity entry name. */
function cardIssueId(item: Item): string | null {
  if (item.relatedIssue) return item.relatedIssue.id;
  if (item.subject?.kind === "issue") return item.subject.id;
  const metadata = record(item.subject?.metadata);
  const value = metadata?.issueId ?? metadata?.sourceIssueId;
  return typeof value === "string" ? value : null;
}

/**
 * hideForUser (services/attention.js:2491-2526) over the cards the person may see: the card is looked up
 * in their own feed (every view, dismissed cards included, retention's archive left out), and archived
 * or snoozed as the card that leads its obligation among those cards (`withLeads`), with that card's
 * fingerprint, never a hidden lead's. The core's method then dismisses the obligation's key, which every
 * member shares (attention-provider-limits.js:156; any other obligation's evidence is kept only with its
 * own lead, `withLeads`), with that fingerprint, and the answer names the visible lead's task. A card the
 * person does not have gets the core's 409 when someone else closed a question or decision they may see
 * (:2504-2508), and no card otherwise.
 */
async function hideCard(input: CardInput): Promise<CardOutcome> {
  const { companyId, input: action, fetchFeed, decide, decisionTargets, now } = input;
  const { cards } = await readCards(fetchFeed);
  const tasks = await cardTasks(cards, companyId, decisionTargets);
  const visible = await judgeTasks(tasks, companyId, decide);
  const world = withLeads((cards.filter((_, index) => visible(tasks[index])) as Item[]).sort(compareAttentionItems));
  const feed = selection(world, { view: "all", includeDismissed: true, archived: false, since: null, until: null, queue: null }, action.userId, now());
  const requested = feed.find((each) => each.sourceKind === action.sourceKind && record(each.subject)?.id === action.sourceId);
  const item = requested !== undefined && isEvidence(requested) ? (feed.find((each) => each.id === requested.obligationLeadId) ?? requested) : requested;
  if (requested === undefined || item === undefined) {
    if (action.sourceKind !== "issue_thread_interaction" && action.sourceKind !== "decision") return MISSING;
    return (await sourceSeen(input, action.sourceKind, action.sourceId)) === "visible" ? { answer: "closed" } : MISSING;
  }
  const fingerprint = item.providerLimit || item.id === requested.id ? (action.fingerprint ?? item.changeFingerprint) : item.changeFingerprint;
  return { answer: "core", input: { ...action, fingerprint }, issueId: cardIssueId(item) };
}

/**
 * A restricted person's card action: each method's own checks that come before it looks the card up
 * are left to the core (a kind with no addressee or no request to withdraw, a claim for someone else),
 * as is a source the core will not find in the company; a card on a task the person may not see is
 * answered as no card, the core's own 404, so whether it exists is never told. Any failure is no card
 * too. Never rejects.
 */
export async function attentionCardAction(input: CardInput): Promise<CardOutcome> {
  const action = record(input.input) ?? {};
  const kind = action.sourceKind;
  try {
    switch (input.method) {
      case "claim":
      case "transfer":
        // services/attention.js:2423-2427 and :2575-2577, before lockAttentionRoutingSource looks the card up.
        if (!CLAIMABLE.has(kind) || (input.method === "claim" && action.userId !== record(action.actor)?.userId)) return CORE;
        return (await sourceSeen(input, kind, action.sourceId)) === "hidden" ? MISSING : CORE;
      case "withdrawTarget":
        // :2535-2540, the 422 for a card with no request to withdraw, before sourceCloseState.
        if (!WITHDRAWABLE.has(kind)) return CORE;
        return (await sourceSeen(input, kind, action.sourceId)) === "hidden" ? MISSING : CORE;
      case "alreadyClosedError":
        return (await sourceSeen(input, kind, action.sourceId)) === "hidden" ? MISSING : CORE;
      case "hideForUser":
        return await hideCard(input);
      default:
        return MISSING;
    }
  } catch (error) {
    try {
      input.report(error);
    } catch {
      // A failing logger changes nothing.
    }
    return MISSING;
  }
}
