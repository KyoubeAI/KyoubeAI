// The decision the core imports from /opt/kyoube/visibility/decide.mjs: inside its authorization
// decision, its live-events websocket, its search route, its Inbox routes and the gate in front of
// its task and project routes. A security boundary, so it imports only its sibling modules and node built-ins
// (build.mjs bundles it with nothing external), and none of its functions ever rejects: a failure
// answers closed (the gate: 503 wherever need-to-know may be on) and is logged at most once a
// minute, because the core patches only catch a failure to import this file.

import { ATTENTION_SOURCE_KINDS, ATTENTION_VIEWS, attentionCardAction, filterAttentionFeed, type AttentionInput, type AttentionOutcome, type CardInput, type CardOutcome } from "./attention.js";
import { CLOSED, HIDDEN, isCoveredAction, isRestricted, MAX_ANCESTORS, projectVisible, taskVisible, type Denial, type Person, type TaskFacts } from "./decide.js";
import { lowerCased } from "./ids.js";
import { stripLiveEvent } from "./live-events.js";
import { decideEach, type Subject } from "./decide-each.js";
import { createPolicyReader, type PolicyReader } from "./loader.js";
import type { CompanyPolicy } from "./policy.js";
import { coreLookups, routeGate as createRouteGate, type RouteGateDeps } from "./route-gate.js";

export { coreLookups, ATTENTION_SOURCE_KINDS, ATTENTION_VIEWS };

/** What the core's authorization closure hands over: its membership lookup and drizzle. */
export interface CoreHelpers {
  /** A role that is not a string counts as no role. */
  getActiveMembership(companyId: string, principalType: "user", principalId: string): Promise<Membership | null>;
  db: any;
  tables: { issues: any };
  ops: { and: any; eq: any; inArray: any; sql: any };
}

type Membership = { membershipRole?: string | null };

export type LiveEvent = { type: string; companyId: string; createdAt?: string; payload?: unknown; [key: string]: unknown };

export type SearchResult = {
  results: Array<{ id: string; type: string; artifact?: { issueId?: string | null } | null; issue?: Record<string, unknown> | null; [key: string]: unknown }>;
  countsByType?: Record<string, number>;
  [key: string]: unknown;
};

/** The facets of the core's search answer (services/company-search.js emptyFilterOptionCounts; displayStatus from 2026.1117.0). */
export const FILTER_FACETS = ["status", "displayStatus", "priority", "assigneeAgentId", "assigneeUserId", "projectId", "labelId", "updatedWithin"] as const;
/** The types the core counts (services/company-search.js emptySearchCounts). */
export const SEARCH_TYPES = ["issue", "comment", "document", "artifact", "agent", "project"] as const;
/** The person's validated search request, as the core's route hands it on (`q`, `scope`, `sort`, `limit`, `offset` and its filters). */
export type SearchRequest = Record<string, unknown>;

/**
 * What the core's answer echoes of the request (services/company-search.js): the query, its
 * normalized form, scope, sort, limit and offset, taken from the person's own request; the normalized
 * form from the core's candidate answer when there is one, and otherwise worked out as the core does
 * (services/task-search.js:11 in 2026.1023.0: the first 200 characters, trimmed, spaces collapsed,
 * lower case).
 */
function requestEcho(request: SearchRequest, candidates: SearchResult | null): Record<string, unknown> {
  const q = request?.q;
  const normalizedQuery = typeof candidates?.normalizedQuery === "string" ? candidates.normalizedQuery : typeof q === "string" ? q.slice(0, 200).trim().replace(/\s+/g, " ").toLowerCase() : "";
  return { query: q, normalizedQuery, scope: request?.scope, sort: request?.sort, limit: request?.limit, offset: request?.offset };
}

/**
 * A search answer built only from `results`, which are already the person's: the request it echoes,
 * every count recomputed from the kept items (the facets from the kept tasks' own fields; labels and
 * recency are not on an item, so they stay empty) and no zero-results hint, since the core's figures
 * count every match, hidden ones included. `hasMore` is the caller's, worked out from matches the
 * person may see.
 */
export function searchAnswer(echo: Record<string, unknown>, results: SearchResult["results"], hasMore = false): SearchResult {
  const countsByType: Record<string, number> = Object.fromEntries(SEARCH_TYPES.map((type) => [type, 0]));
  const filterOptionCounts: Record<string, Record<string, number>> = Object.fromEntries(FILTER_FACETS.map((facet) => [facet, {}]));
  for (const item of results) {
    countsByType[item.type] = (countsByType[item.type] ?? 0) + 1;
    if (item.type !== "issue" || typeof item.issue !== "object" || item.issue === null) continue;
    for (const facet of ["status", "displayStatus", "priority", "assigneeAgentId", "assigneeUserId", "projectId"] as const) {
      const value = item.issue[facet];
      if (typeof value === "string" && value !== "") filterOptionCounts[facet]![value] = (filterOptionCounts[facet]![value] ?? 0) + 1;
    }
  }
  return { ...echo, results, countsByType, filterOptionCounts, zeroResults: null, hasMore };
}

/**
 * The lowest score of a task the core's search found as typed. In 2026.1207.0, as in 2026.1117.0 and 2026.1023.0, a
 * task row scores (services/task-search.js:55-75, taskSearchScore) a band of 8000 to 2000 when every word of the
 * query is in it as typed (the lowest, `token_coverage = n`, :67), and 1000 when it is there only
 * through the typo-tolerant fallback (`fuzzy_title`, :68), plus at most 10 for each of
 * COMPANY_SEARCH_MAX_TOKENS (8) whole title words, 30 and 10 (:71-73): at most 1120. The core's own
 * test on 2000 (services/company-search.js:355 and :381, `score >= 3000 || score < 2000`) is not this
 * cut: it puts fuzzy rows with the direct matches to choose whether a result opens the task or the
 * comment or document it matched in. The core's fallback runs only when no task at all matches as
 * typed, hidden ones and their comments and documents included (task-search.js:177-186), so a fuzzy row tells
 * whether hidden content has the word; a restricted person's search leaves them out.
 * tests/fixtures/core-search-scores-<core version>.json records the bands for the pinned core.
 */
export const LITERAL_TASK_SCORE_FLOOR = 2000;

/**
 * Whether a task row is in the core's answer only through its typo-tolerant fallback. Without search
 * text the core scores every task 0 and has no fallback; a row whose score is not a number is
 * counted as fuzzy, so it is left out.
 */
function fuzzyOnly(item: SearchResult["results"][number], searchText: boolean): boolean {
  if (!searchText) return false;
  const score = item.score;
  return !(typeof score === "number" && Number.isFinite(score) && score >= LITERAL_TASK_SCORE_FLOOR);
}


function pageNumber(value: unknown, min: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min ? value : null;
}

/**
 * How long a role and a company's task snapshot are trusted, counted from the moment the read that
 * gave them started: no decision ever uses a value read longer ago than this.
 */
const CACHE_MS = 2_000;
/**
 * From this age a decision made outside a transaction starts one read of the value's successor in
 * the background while the value keeps answering, so that under steady use no decision waits for a
 * read: the read has CACHE_MS - REFRESH_MS to come in before the value stops being trusted.
 */
const REFRESH_MS = 1_750;
/** Entries this old are dropped (they stopped being trusted long before), looked for at most this often. */
const PRUNE_MS = 60_000;
/** How often an open live-events socket re-decides whether its person is restricted. */
const LIVE_RECHECK_MS = 30_000;
const FAILURE_LOG_MS = 60_000;

interface Cached<T> {
  /** When the read that gives `value` started. */
  at: number;
  value: Promise<T>;
  /** The read succeeded. */
  resolved: boolean;
  /** While this entry's read runs, the entry it is replacing, which answers while it is still trusted. */
  previous: Cached<T> | null;
}

/** Every task of a company, by id, with the columns `taskVisible` judges. */
type Snapshot = Map<string, TaskFacts>;

let reader: PolicyReader = createPolicyReader();
let now: () => number = Date.now;
let lastFailureLogAt = Number.NEGATIVE_INFINITY;
let lastPruneAt = Number.NEGATIVE_INFINITY;
const memberships = new Map<string, Cached<Membership | null>>();
const snapshots = new Map<string, Cached<Snapshot>>();

/** Starts `load` as the newest entry for `key`; a failed read is forgotten, putting back the entry it was replacing. */
function track<T>(cache: Map<string, Cached<T>>, key: string, at: number, load: () => Promise<T>, previous: Cached<T> | null): Cached<T> {
  const entry: Cached<T> = { at, value: load(), resolved: false, previous };
  cache.set(key, entry);
  entry.value.then(
    () => {
      entry.resolved = true;
      entry.previous = null;
    },
    () => {
      if (cache.get(key) !== entry) return;
      if (entry.previous !== null) cache.set(key, entry.previous);
      else cache.delete(key);
    },
  );
  return entry;
}

function prune(at: number): void {
  if (at - lastPruneAt < PRUNE_MS) return;
  lastPruneAt = at;
  for (const cache of [memberships, snapshots] as Array<Map<string, Cached<unknown>>>) {
    for (const [key, entry] of cache) if (at - entry.at >= PRUNE_MS) cache.delete(key);
  }
}

/**
 * Whether a read on `db` may be left running after the decision that started it has returned: only
 * on the core's pooled database. The core also decides inside transactions
 * (`authorizationService(tx).decide(...)`), and a read nobody waits for must never run on a
 * transaction its caller may have committed or rolled back by then. In core 2026.1117.0
 * (drizzle-orm 0.45.2, postgres-js) the database (`PostgresJsDatabase`) has `select` and
 * `transaction` methods, a `$client` that `drizzle()` sets on it alone, and no `rollback`; a
 * transaction or savepoint (`PostgresJsTransaction`, a `PgTransaction`) has `rollback()` and no
 * `$client`. Anything not plainly the database counts as a transaction. Exported for the image
 * build's check of those shapes on the core's own handles (docker/visibility/handle-shape.mjs), which
 * fails the build when a core bump changes them; nothing else calls it from outside.
 */
export function outsideTransaction(db: unknown): boolean {
  if (typeof db !== "object" || db === null) return false;
  const handle = db as { $client?: unknown; select?: unknown; transaction?: unknown };
  return handle.$client !== undefined && handle.$client !== null && typeof handle.select === "function" && typeof handle.transaction === "function" && !("rollback" in handle);
}

/**
 * The value for `key`, always from a read that started less than CACHE_MS ago. A trusted value
 * answers at once; with none, the decision waits for a new read, which concurrent decisions share,
 * and a read that fails refuses (the callers' catch answers closed). The first decision made outside
 * a transaction (`background`) to find the value REFRESH_MS old starts one read of its successor in
 * the background and is answered with the value, as is every decision while that read runs, until
 * the value is CACHE_MS old; from then on they wait for that read, and a read that is itself
 * CACHE_MS old is given up for a new one. A decision inside a transaction never starts a read it
 * does not wait for: it is answered with a value it finds REFRESH_MS old and leaves the reload to
 * the next decision outside one. A read that fails is forgotten, so the next decision asks again,
 * and the value it was to replace still answers only until it is CACHE_MS old.
 */
function cached<T>(cache: Map<string, Cached<T>>, key: string, load: () => Promise<T>, background: boolean): Promise<T> {
  const at = now();
  prune(at);
  const latest = cache.get(key);
  if (latest !== undefined && at - latest.at < CACHE_MS) {
    if (!latest.resolved) {
      const previous = latest.previous;
      return previous !== null && at - previous.at < CACHE_MS ? previous.value : latest.value;
    }
    if (background && at - latest.at >= REFRESH_MS) track(cache, key, at, load, latest);
    return latest.value;
  }
  return track(cache, key, at, load, null).value;
}

function reportFailure(error: unknown): void {
  const at = now();
  if (at - lastFailureLogAt < FAILURE_LOG_MS) return;
  lastFailureLogAt = at;
  console.error("[kyoube] visibility check failed", error);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** The core passes null for a field it has no value for. */
function present(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}

/** A restricted person in a need-to-know company, with what the queries need. */
interface Restricted {
  companyId: string;
  person: Person;
  policy: CompanyPolicy;
  helpers: CoreHelpers;
}

/** The columns of a task that `taskVisible` judges: where it hangs and the four that name a person. */
function factColumns(issues: any): Record<keyof TaskFacts, unknown> {
  return { id: issues.id, projectId: issues.projectId, parentId: issues.parentId, createdByUserId: issues.createdByUserId, assigneeUserId: issues.assigneeUserId, responsibleUserId: issues.responsibleUserId, conversationUserId: issues.conversationUserId };
}

function factsOf(id: string, row: Partial<TaskFacts>): TaskFacts {
  return {
    id,
    projectId: row.projectId ?? null,
    parentId: row.parentId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    assigneeUserId: row.assigneeUserId ?? null,
    responsibleUserId: row.responsibleUserId ?? null,
    conversationUserId: row.conversationUserId ?? null,
  };
}

/**
 * Every task of the company with its real facts, in one query shared by everyone in the company. A
 * task and the people it names are read together, so no task can be in the snapshot without the
 * columns that say who it belongs to.
 */
function snapshot({ companyId, helpers }: Restricted): Promise<Snapshot> {
  return cached(snapshots, companyId, async () => {
    const { db, tables: { issues }, ops: { eq } } = helpers;
    const rows: Array<Partial<TaskFacts> & { id: string }> = await db.select(factColumns(issues)).from(issues).where(eq(issues.companyId, companyId));
    return new Map(rows.map((row) => [row.id, factsOf(row.id, row)]));
  }, outsideTransaction(helpers.db));
}

/** A task the snapshot does not know yet (created after it was taken), read on its own. */
async function loadTask({ companyId, helpers }: Restricted, id: string): Promise<TaskFacts | null> {
  const { db, tables: { issues }, ops: { and, eq } } = helpers;
  const rows: Array<Partial<TaskFacts>> = await db.select(factColumns(issues)).from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, id)));
  const row = rows.find((candidate) => candidate.id === id);
  return row === undefined ? null : factsOf(id, row);
}

/** The task and as many ancestors as `taskVisible` looks at, then the rule. */
async function visible(ctx: Restricted, issueId: unknown): Promise<boolean> {
  if (!nonEmptyString(issueId)) return false;
  const known = await snapshot(ctx);
  const chain: TaskFacts[] = [];
  const seen = new Set<string>();
  let id: string | null = issueId;
  while (id !== null && !seen.has(id) && chain.length <= MAX_ANCESTORS) {
    seen.add(id);
    const facts: TaskFacts | null = known.get(id) ?? (await loadTask(ctx, id));
    if (facts === null) break;
    chain.push(facts);
    id = facts.parentId;
  }
  return taskVisible(ctx.policy, ctx.person, chain);
}

function projectOnList(ctx: Restricted, projectId: unknown): boolean {
  return projectVisible(ctx.policy, ctx.person, nonEmptyString(projectId) ? projectId : null);
}

/** The operation core 2026.1117.0 declares for a run's tool decisions (routes/tool-access.js:2327). */
const RUN_DECISIONS_OPERATION = "GET /companies/:companyId/tools/runs/:runId/decisions";

async function restrictedDecision(ctx: Restricted, action: string, resource: Record<string, unknown>): Promise<Denial | null> {
  switch (action) {
    case "connections:audit":
      // The one connections:audit operation the route gate has already judged for this person: a
      // run's tool decisions, refused there (404) when a task the run worked for is hidden from them.
      // The core declares the operation at the route's registration and puts it in the resource
      // (routes/tool-access.js:2327, routes/connection-management-authz.js:116 in 2026.1117.0).
      return resource.type === "connection_management" && resource.operation === RUN_DECISIONS_OPERATION ? null : HIDDEN;
    case "company_scope:read":
    case "audit:view_agent_actions":
    case "tools:view_audit":
    case "commentary:view":
      return HIDDEN;
    case "project:read":
      return projectOnList(ctx, resource.projectId) ? null : HIDDEN;
    case "issue:read":
    case "issue:comment":
    case "issue:mutate":
      return (await visible(ctx, resource.issueId)) ? null : HIDDEN;
    case "tasks:assign":
      // Assigning an existing task depends on that task alone: a person given a task in a project
      // outside their groups sees it through involvement and may assign it. A new subtask follows
      // its parent whatever project the core gives it; a new root task needs its project, or has
      // none and is the person's own.
      if (present(resource.issueId)) return (await visible(ctx, resource.issueId)) ? null : HIDDEN;
      if (present(resource.parentIssueId)) return (await visible(ctx, resource.parentIssueId)) ? null : HIDDEN;
      if (present(resource.projectId)) return projectOnList(ctx, resource.projectId) ? null : HIDDEN;
      return null;
    default:
      // A covered action this switch does not know yet.
      return HIDDEN;
  }
}

/** The board branch of the core's authorization decision. Null means the core's own rules apply. */
export async function decideBoard(input: {
  actor: { type: string; userId?: string | null };
  action: string;
  resource: Record<string, unknown> | null | undefined;
  companyId: string | null | undefined;
  helpers: CoreHelpers;
}): Promise<Denial | null> {
  try {
    const { actor, action, helpers } = input;
    const companyId = lowerCased(input.companyId);
    const userId = actor?.userId;
    if (actor?.type !== "board" || !nonEmptyString(userId) || !nonEmptyString(companyId) || !isCoveredAction(action)) return null;
    const state = await reader.read(companyId);
    if (state.state === "open") return null;
    // The core's getActiveMembership reads through the same handle as `helpers.db`.
    const membership = await cached(memberships, `${companyId}:${userId}`, async () => helpers.getActiveMembership(companyId, "user", userId), outsideTransaction(helpers.db));
    if (membership === null || membership === undefined) return null;
    const role = membership.membershipRole;
    const person: Person = { userId, role: typeof role === "string" ? role : null };
    const restricted = isRestricted(state, person);
    if (restricted === false) return null;
    if (restricted === "closed" || state.state !== "need_to_know") return CLOSED;
    return await restrictedDecision({ companyId, person, policy: state.policy, helpers }, action, input.resource ?? {});
  } catch (error) {
    reportFailure(error);
    return isCoveredAction(input?.action) ? CLOSED : null;
  }
}

/** True unless the person sees everything; a failed lookup counts as restricted. */
async function liveRestricted({ companyId, userId, lookupPerson }: { companyId: string; userId: string; lookupPerson: () => Promise<{ role: string | null; instanceAdmin: boolean }> }): Promise<boolean> {
  try {
    const state = await reader.read(lowerCased(companyId));
    if (state.state === "open") return false;
    if (!nonEmptyString(userId)) return true;
    const found = await lookupPerson();
    return isRestricted(state, { userId, role: typeof found?.role === "string" ? found.role : null, instanceAdmin: found?.instanceAdmin === true }) !== false;
  } catch (error) {
    reportFailure(error);
    return true;
  }
}

function strippedOrNothing(event: LiveEvent): LiveEvent | null {
  try {
    return stripLiveEvent(event);
  } catch {
    return null;
  }
}

/** One socket's filter: events unchanged for a person who sees everything, stripped otherwise. */
export function liveEventFilter(input: { companyId: string; userId: string; lookupPerson: () => Promise<{ role: string | null; instanceAdmin: boolean }> }): (event: LiveEvent) => Promise<LiveEvent | null> {
  let decided: { at: number; restricted: Promise<boolean> } | null = null;
  function restricted(): Promise<boolean> {
    if (decided === null || now() - decided.at >= LIVE_RECHECK_MS) decided = { at: now(), restricted: liveRestricted(input) };
    return decided.restricted;
  }
  return async (event) => {
    try {
      return (await restricted()) ? stripLiveEvent(event) : event;
    } catch (error) {
      reportFailure(error);
      return strippedOrNothing(event);
    }
  };
}

/**
 * Search for a restricted person, answered from one consistent set of candidates. `fetchCandidates`
 * is the core's search for the same request from its first match, with a limit that keeps every
 * candidate (VISIBILITY_SEARCH_CANDIDATES in docker/core-patches/patches.mjs): the core reads each
 * kind of match to its own cap in that kind's own order and cuts nothing after merging them, so the
 * set does not depend on the page asked for. It is called once, and only for a request with a
 * whole-number offset and a positive limit. Tasks found only through the core's typo-tolerant
 * fallback are left out (LITERAL_TASK_SCORE_FLOOR); every other candidate goes through the core's
 * own decision, each distinct task or project once and at most DECISION_CONCURRENCY at a time. The
 * visible ones, in the core's merged order, are the person's matches: the answer is matches
 * [offset, offset + limit) of them, `hasMore` says whether more than offset + limit are visible, and
 * counts and facets are recounted from the answer's own results. Of the core's answer only the
 * normalized query is used; the rest of the request is echoed from `request`. A visible match beyond
 * its kind's cap is not a candidate and is not found (SECURITY.md). A candidate answer that says
 * there is more was cut after the merge and is no longer one consistent set, so it finds nothing, as
 * does any failure.
 */
export async function filterSearchResults(input: { companyId: string; request: SearchRequest; fetchCandidates: () => Promise<SearchResult>; decide: (action: string, resource: Record<string, unknown>) => Promise<{ allowed: boolean }> }): Promise<SearchResult> {
  const { companyId, request, fetchCandidates, decide } = input;
  try {
    const limit = pageNumber(request?.limit, 1);
    const offset = pageNumber(request?.offset, 0);
    if (limit === null || offset === null) return searchAnswer(requestEcho(request, null), []);
    const candidates = await fetchCandidates();
    if (!Array.isArray(candidates?.results)) throw new Error("the core's search answered without results");
    if (candidates.hasMore !== false) throw new Error("the core's search cut its candidates after merging them");
    const searchText = candidates.normalizedQuery !== "";
    const issue = (issueId: unknown): Subject | false => (nonEmptyString(issueId) ? { key: `issue:read:${issueId}`, action: "issue:read", resource: { type: "issue", companyId, issueId } } : false);
    // What decides each candidate: a question for the core's decision, true for an agent (every
    // member sees agents), false for what is never shown (another kind, a task found only by the
    // fallback, a row without an id). An artifact is decided through its task.
    const subjects = candidates.results.map((item): Subject | boolean => {
      switch (item?.type) {
        case "issue":
          return fuzzyOnly(item, searchText) ? false : issue(item.id);
        case "project":
          return nonEmptyString(item.id) ? { key: `project:read:${item.id}`, action: "project:read", resource: { type: "project", companyId, projectId: item.id } } : false;
        case "artifact":
          return issue(item.artifact?.issueId);
        case "agent":
          return true;
        default:
          return false;
      }
    });
    const distinct = new Map<string, Subject>();
    for (const subject of subjects) if (typeof subject === "object" && !distinct.has(subject.key)) distinct.set(subject.key, subject);
    const allowed = await decideEach([...distinct.values()], decide);
    const visible = candidates.results.filter((_, index) => {
      const subject = subjects[index]!;
      return typeof subject === "boolean" ? subject : allowed.get(subject.key) === true;
    });
    return searchAnswer(requestEcho(request, candidates), visible.slice(offset, offset + limit), visible.length > offset + limit);
  } catch (error) {
    reportFailure(error);
    try {
      return searchAnswer(requestEcho(request, null), []);
    } catch {
      return searchAnswer({}, []);
    }
  }
}

/**
 * The Inbox for a restricted person (attention.ts): the patch (visibility-attention-filter) calls it
 * only for a person the decision refuses company scope for need-to-know, with the core's reads of their
 * feed, their receipts and the core's decision. Logs and keeps time as the rest of this file does.
 * Never rejects.
 */
export function filterAttention(input: Omit<AttentionInput, "now" | "report">): Promise<AttentionOutcome> {
  return filterAttentionFeed({ ...input, now: () => now(), report: reportFailure });
}

/**
 * A restricted person's Inbox card action (attention.ts attentionCardAction): the patch
 * (visibility-attention-filter) asks it before the core's claim, close (withdraw, archive, snooze) and
 * transfer, for a person the decision refuses company scope for need-to-know. Never rejects.
 */
export function attentionCard(input: Omit<CardInput, "now" | "report">): Promise<CardOutcome> {
  return attentionCardAction({ ...input, now: () => now(), report: reportFailure });
}

/** For the gate after a failure: whether need-to-know may be on for the company, or for any company. */
async function gateNeedToKnow(companyId: string | null): Promise<boolean> {
  if (companyId === null) return reader.anyNeedToKnow();
  return (await reader.read(lowerCased(companyId))).state !== "open";
}

/** The gate in front of the core's task and project routes, its company-wide reads and a run's tool decisions (route-gate.ts), logging and reading the policy as the rest of this file does. */
export function routeGate(deps: RouteGateDeps): ReturnType<typeof createRouteGate> {
  return createRouteGate({ report: reportFailure, needToKnow: gateNeedToKnow, ...deps });
}

/** For the tests: fresh caches, a reader on a temp dir, a fake clock. */
export const _internals = {
  reset(): void {
    reader = createPolicyReader();
    now = Date.now;
    lastFailureLogAt = Number.NEGATIVE_INFINITY;
    lastPruneAt = Number.NEGATIVE_INFINITY;
    memberships.clear();
    snapshots.clear();
  },
  /** How many roles and company snapshots are held. */
  cacheSizes(): { memberships: number; snapshots: number } {
    return { memberships: memberships.size, snapshots: snapshots.size };
  },
  setReader(next: PolicyReader): void {
    reader = next;
  },
  setNow(next: () => number): void {
    now = next;
  },
};
