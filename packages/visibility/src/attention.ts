// The Inbox (core 2026.1117.0: routes/attention.js and services/attention.js, "Needs you") for a
// restricted person in a need-to-know company, built only from the items whose every task they may
// see. The core filters its feed with its own private-task SQL, which need-to-know does not reach, so
// the patch (visibility-attention-filter) hands this file the core's whole feed for the person, read
// once, and the core's decision; what comes back depends on the items the person may see and on
// nothing else: hidden items leave no trace in any count, badge, rank, page or cursor. No
// dependencies: bundled into decide.mjs.

import { decideEach, type Subject } from "./decide-each.js";
import { toCanonicalUuid } from "./ids.js";

/** The kinds the core's feed counts, in its order (services/attention.js:18-30, ATTENTION_SOURCE_KINDS). */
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
 * The rule key of an agent's proposal to archive aging Inbox items (core 2026.1117.0 routes/decisions.js:110,
 * POST /companies/:id/decision-archive-proposals, the only code that makes one). Such a decision has no
 * effects, so no decision_target_issues rows: the items it would archive are only in its target
 * snapshots (`attention:<kind>:<id>`) and its body, each with the agent's reason, and may belong to
 * tasks hidden from the person whatever its origin task. A restricted person is refused every such
 * decision, here and at the route gate's `decision` kind, rather than judged item by item.
 */
export const ATTENTION_ARCHIVE_RULE_KEY = "attention.bulk_archive";

/** services/attention.js:55-56, ATTENTION_PAGE_DEFAULT_LIMIT and ATTENTION_PAGE_MAX_LIMIT. */
const PAGE_DEFAULT_LIMIT = 50;
const PAGE_MAX_LIMIT = 100;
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

// The core's desk badge (services/attention.js:72-77 and :299-336): an item new today or to be decided by the end of today, in UTC.
function timestamp(value: unknown): number {
  if (!value) return 0;
  const time = new Date(value as string).getTime();
  return Number.isFinite(time) ? time : 0;
}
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
  if (typeof item.decideBy === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.decideBy)) {
    const deadline = Date.parse(`${item.decideBy}T23:59:59.999Z`);
    if (Number.isFinite(deadline)) return [0, deadline];
  }
  if (item.decideBy === "whenever") return [1, Number.MAX_SAFE_INTEGER];
  return [2, Number.MAX_SAFE_INTEGER];
}
function onTheDesk(item: Item, now: number): boolean {
  const [bucket, deadline] = decideOrder(item, now);
  const created = timestamp(item.createdAt);
  return (created > 0 && created >= startOfUtcDay(now)) || (bucket === 0 && deadline <= endOfUtcDay(now));
}

/** The core's cursor (services/attention.js:353-367): the sort and the last item's id. */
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

/** The summary the core puts on each answer, worked out from `items` alone. */
function summaryOf(companyId: string, generatedAt: string, items: Item[], now: number): Record<string, unknown> {
  const countsBySourceKind: Record<string, number> = Object.fromEntries(ATTENTION_SOURCE_KINDS.map((kind) => [kind, 0]));
  for (const item of items) countsBySourceKind[item.sourceKind] = (countsBySourceKind[item.sourceKind] ?? 0) + 1;
  return { companyId, generatedAt, totalCount: items.length, deskBadgeCount: items.filter((item) => onTheDesk(item, now)).length, countsBySourceKind };
}

/** What a route answers with nothing in it: after a failure, and (patches.mjs) while this module cannot be loaded. */
export function emptyAttention(route: AttentionRoute, companyId: string, now: number): Record<string, unknown> {
  const summary = summaryOf(companyId, new Date(now).toISOString(), [], now);
  return route === "list" ? { ...summary, nextCursor: null, items: [] } : route === "taskIndex" ? { ...summary, taskIds: [] } : summary;
}

/** A 400 the core's own read answers (an activity window it cannot read): depends on the request alone. */
function badRequestOf(error: unknown): string | null {
  const thrown = record(error);
  return thrown !== null && thrown.status === 400 && typeof thrown.message === "string" ? thrown.message : null;
}

export interface AttentionInput {
  route: AttentionRoute;
  companyId: string;
  /** What the route handed the core's service: the person, and for the list its filters, sort, cursor, limit and `all`. */
  options: Record<string, any>;
  /**
   * The core's feed for the same person and filters, every item in one read (`all`, no cursor or
   * limit; summaryOnly for the summary and the task index, as the core's own summary reads it).
   */
  fetchFeed: () => Promise<unknown>;
  decide: (action: string, resource: Record<string, unknown>) => Promise<{ allowed: boolean }>;
  /**
   * Every decision_target_issues row of the decisions asked about (coreLookups.decisionTargets): the
   * tasks each decision's options act on, with the row's company. Asked once, only when the feed
   * holds a decision; without it such a feed answers an empty Inbox.
   */
  decisionTargets?: (decisionIds: string[]) => Promise<Array<{ decisionId: string; issueId: string; companyId: string }>>;
  now: () => number;
  report: (error: unknown) => void;
}

/**
 * The route's answer for a restricted person: the items whose every task the core's decision lets
 * them read (attentionTasks, each distinct task asked once, a few at a time), in the core's order,
 * with the core's summary worked out again from them alone, ranks counted among them, and for the
 * list the page and cursor in their terms, from the one read. The core's own figures, cursor and
 * ranks are never passed on. The core's 400s for the same request come back as `badRequest`; any
 * other failure answers an empty Inbox. Never rejects.
 */
export async function filterAttentionFeed(input: AttentionInput): Promise<AttentionOutcome> {
  const { route, companyId, options, fetchFeed, decide, decisionTargets, now, report } = input;
  try {
    let feed: unknown;
    try {
      feed = await fetchFeed();
    } catch (error) {
      const message = badRequestOf(error);
      if (message !== null) return { badRequest: message };
      throw error;
    }
    const read = record(feed);
    if (read === null || !Array.isArray(read.items)) throw new Error("the core's attention feed came without its items");
    if (read.nextCursor !== null && read.nextCursor !== undefined) throw new Error("the core's attention feed was cut into pages");
    const generatedAt = typeof read.generatedAt === "string" ? read.generatedAt : new Date(now()).toISOString();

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

    const tasks = read.items.map(attentionTasks);
    // A decision is judged by its targets too (services/decisions.js:166 lets its maker aim it only at
    // tasks they may read; decision-history.js:120 refuses one with any target the reader may not):
    // one read for every decision in the feed. A row of another company leaves its decision out.
    const decisionIds = new Map<string, number[]>();
    read.items.forEach((each, index) => {
      if (tasks[index] === null || each?.sourceKind !== "decision") return;
      const decision = toCanonicalUuid(each.subject.id)!;
      decisionIds.set(decision, [...(decisionIds.get(decision) ?? []), index]);
    });
    if (decisionIds.size > 0) {
      if (decisionTargets === undefined) throw new Error("the Inbox filter has no decision target lookup");
      const rows = await decisionTargets([...decisionIds.keys()]);
      if (!Array.isArray(rows)) throw new Error("the decision target lookup came back without rows");
      for (const row of rows) {
        const decision = toCanonicalUuid(row?.decisionId);
        for (const index of (decision === null ? undefined : decisionIds.get(decision)) ?? []) {
          const target = id(row.issueId);
          const sameCompany = typeof row.companyId === "string" && row.companyId.toLowerCase() === companyId.toLowerCase();
          tasks[index] = tasks[index] === null || target === null || !sameCompany ? null : [...new Set([...tasks[index]!, target])];
        }
      }
    }
    const subjects = new Map<string, Subject>();
    for (const each of tasks) {
      for (const issueId of each ?? []) {
        const key = `issue:read:${issueId}`;
        if (!subjects.has(key)) subjects.set(key, { key, action: "issue:read", resource: { type: "issue", companyId, issueId } });
      }
    }
    const allowed = await decideEach([...subjects.values()], decide);
    const kept: Item[] = read.items.filter((_, index) => {
      const each = tasks[index];
      return each !== null && each !== undefined && each.every((issueId) => allowed.get(`issue:read:${issueId}`) === true);
    });

    const summary = summaryOf(companyId, generatedAt, kept, now());
    if (route === "summary") return { answer: summary };
    if (route === "taskIndex") {
      const taskIds = [...new Set(kept.flatMap((each) => (record(each.relatedIssue) ? [each.relatedIssue.id] : each.subject.kind === "issue" ? [each.subject.id] : [])))];
      return { answer: { ...summary, taskIds } };
    }
    // The core ranks its feed, then pages it; the kept items keep its order and are ranked among themselves.
    const ranked = kept.map((each, index) => shown(each, index + 1));
    if (options?.all) return { answer: { ...summary, nextCursor: null, items: ranked } };
    let start = 0;
    if (after !== null) {
      const at = ranked.findIndex((each) => each.id === after);
      if (at < 0) return { badRequest: "Attention cursor no longer matches the filtered feed" };
      start = at + 1;
    }
    const items = ranked.slice(start, start + limit);
    const nextCursor = start + items.length < ranked.length && items.length > 0 ? encodeCursor(sort, items[items.length - 1]!) : null;
    return { answer: { ...summary, nextCursor, items } };
  } catch (error) {
    try {
      report(error);
    } catch {
      // A failing logger changes nothing.
    }
    try {
      return { answer: emptyAttention(route, companyId, now()) };
    } catch {
      return { answer: emptyAttention(route, companyId, Date.now()) };
    }
  }
}
