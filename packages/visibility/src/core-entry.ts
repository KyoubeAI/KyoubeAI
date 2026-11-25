// The decision the core imports from /opt/kyoube/visibility/decide.mjs: inside its authorization
// decision, its live-events websocket, its search route and the gate in front of its task and
// project routes. A security boundary, so it imports only its sibling modules and node built-ins
// (build.mjs bundles it with nothing external), and none of its functions ever rejects: a failure
// answers closed (the gate: 503 wherever need-to-know may be on) and is logged at most once a
// minute, because the core patches only catch a failure to import this file.

import { CLOSED, HIDDEN, isCoveredAction, isRestricted, MAX_ANCESTORS, projectVisible, taskVisible, type Denial, type Person, type TaskFacts } from "./decide.js";
import { stripLiveEvent } from "./live-events.js";
import { createPolicyReader, type PolicyReader } from "./loader.js";
import type { CompanyPolicy } from "./policy.js";
import { coreLookups, routeGate as createRouteGate, type RouteGateDeps } from "./route-gate.js";

export { coreLookups };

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

/** The facets of the core's search answer (services/company-search.js emptyFilterOptionCounts). */
export const FILTER_FACETS = ["status", "priority", "assigneeAgentId", "assigneeUserId", "projectId", "labelId", "updatedWithin"] as const;
/** The types the core counts (services/company-search.js emptySearchCounts). */
export const SEARCH_TYPES = ["issue", "comment", "document", "artifact", "agent", "project"] as const;
/** The fields of the core's search answer that describe the request, not what it found. */
const SEARCH_REQUEST_KEYS = ["query", "normalizedQuery", "scope", "sort", "limit", "offset"] as const;

/**
 * A search answer built only from `results`, which are already the person's: the request fields
 * copied, every count recomputed from the kept items (the facets from the kept tasks' own fields;
 * labels and recency are not on an item, so they stay empty) and no zero-results hint, since the
 * core's figures count every match, hidden ones included. `hasMore` is the caller's, worked out
 * from matches the person may see.
 */
export function searchAnswer(result: SearchResult, results: SearchResult["results"], hasMore = false): SearchResult {
  const answer: Record<string, unknown> = {};
  for (const key of SEARCH_REQUEST_KEYS) if (Object.hasOwn(result ?? {}, key)) answer[key] = result[key];
  const countsByType: Record<string, number> = Object.fromEntries(SEARCH_TYPES.map((type) => [type, 0]));
  const filterOptionCounts: Record<string, Record<string, number>> = Object.fromEntries(FILTER_FACETS.map((facet) => [facet, {}]));
  for (const item of results) {
    countsByType[item.type] = (countsByType[item.type] ?? 0) + 1;
    if (item.type !== "issue" || typeof item.issue !== "object" || item.issue === null) continue;
    for (const facet of ["status", "priority", "assigneeAgentId", "assigneeUserId", "projectId"] as const) {
      const value = item.issue[facet];
      if (typeof value === "string" && value !== "") filterOptionCounts[facet]![value] = (filterOptionCounts[facet]![value] ?? 0) + 1;
    }
  }
  return { ...answer, results, countsByType, filterOptionCounts, zeroResults: null, hasMore };
}

/**
 * How many of the core's pages one restricted search reads. The patch asks for the core's largest
 * page (50 in 2026.1023.0), so a restricted search looks through the first 250 matches.
 */
const MAX_SEARCH_PAGES = 5;

function pageNumber(value: unknown, min: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min ? value : null;
}

/** How long a role and a company's task snapshot are trusted. */
const CACHE_MS = 2_000;
/** How often an open live-events socket re-decides whether its person is restricted. */
const LIVE_RECHECK_MS = 30_000;
const FAILURE_LOG_MS = 60_000;

interface Cached<T> {
  at: number;
  value: Promise<T>;
}

/** Every task of a company, by id, with the columns `taskVisible` judges. */
type Snapshot = Map<string, TaskFacts>;

let reader: PolicyReader = createPolicyReader();
let now: () => number = Date.now;
let lastFailureLogAt = Number.NEGATIVE_INFINITY;
const memberships = new Map<string, Cached<Membership | null>>();
const snapshots = new Map<string, Cached<Snapshot>>();

/** Concurrent decisions share one query; a failed one is forgotten so the next decision asks again. */
function cached<T>(cache: Map<string, Cached<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit !== undefined && now() - hit.at < CACHE_MS) return hit.value;
  const entry: Cached<T> = { at: now(), value: load() };
  cache.set(key, entry);
  entry.value.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry.value;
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

/**
 * A company id as the database and the policy files spell it. The core may hand over one from a
 * request in another case, which Postgres reads as the same company.
 */
function lowerCased<T>(companyId: T): T {
  return (typeof companyId === "string" ? companyId.toLowerCase() : companyId) as T;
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
  });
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

async function restrictedDecision(ctx: Restricted, action: string, resource: Record<string, unknown>): Promise<Denial | null> {
  switch (action) {
    case "company_scope:read":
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
    const membership = await cached(memberships, `${companyId}:${userId}`, async () => helpers.getActiveMembership(companyId, "user", userId));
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
 * Search for a restricted person, answered from the matches they may see and nothing else, so two
 * searches whose visible matches are the same answer alike however many hidden ones lie between
 * them. Of `result`, the core's answer to the request, only the request it echoes is used (query,
 * normalizedQuery, scope, sort, limit, offset). `offset` and `limit` count matches the person may
 * see: the core's matches are read from its first, in its order, a page at a time through
 * `fetchPage(rawOffset)`, each through the core's own decision, until `offset + limit + 1` visible
 * ones are found, the core has no more, or MAX_SEARCH_PAGES pages are read. `hasMore` is true
 * exactly when more than `offset + limit` were found; the page bound adds nothing to it. Counts
 * and facets are recounted from the answer's own results. A failure anywhere, or a request without
 * a whole-number offset and a positive limit, finds nothing.
 */
export async function filterSearchResults(input: { companyId: string; result: SearchResult; fetchPage: (offset: number) => Promise<SearchResult>; decide: (action: string, resource: Record<string, unknown>) => Promise<{ allowed: boolean }> }): Promise<SearchResult> {
  const { companyId, result, fetchPage, decide } = input;
  try {
    const decisions = new Map<string, Promise<boolean>>();
    const allowed = (action: string, id: unknown, resource: (id: string) => Record<string, unknown>): Promise<boolean> => {
      if (!nonEmptyString(id)) return Promise.resolve(false);
      const key = `${action}:${id}`;
      let decision = decisions.get(key);
      if (decision === undefined) {
        decision = decide(action, resource(id)).then((answer) => answer?.allowed === true);
        decisions.set(key, decision);
      }
      return decision;
    };
    const issue = (issueId: string) => ({ type: "issue", companyId, issueId });
    const visibleOf = async (results: SearchResult["results"]) => {
      const keep = await Promise.all(
        results.map((item) => {
          switch (item.type) {
            case "issue":
              return allowed("issue:read", item.id, issue);
            case "project":
              return allowed("project:read", item.id, (projectId) => ({ type: "project", companyId, projectId }));
            case "artifact":
              return allowed("issue:read", item.artifact?.issueId, issue);
            case "agent":
              return true;
            default:
              return false;
          }
        }),
      );
      return results.filter((_, index) => keep[index] === true);
    };
    const limit = pageNumber(result.limit, 1);
    const offset = pageNumber(result.offset, 0);
    if (limit === null || offset === null) return searchAnswer(result, []);
    const wanted = offset + limit + 1;
    const visible: SearchResult["results"] = [];
    const listed = new Set<string>();
    let rawOffset = 0;
    for (let read = 0; read < MAX_SEARCH_PAGES && visible.length < wanted; read += 1) {
      const page = await fetchPage(rawOffset);
      const rows = Array.isArray(page?.results) ? page.results : [];
      for (const item of await visibleOf(rows)) {
        // The core's pages are separate queries, so a match can move from one to the next.
        const key = `${item.type}:${String(item.id)}`;
        if (listed.has(key)) continue;
        listed.add(key);
        visible.push(item);
      }
      if (page?.hasMore !== true || rows.length === 0) break;
      rawOffset += rows.length;
    }
    return searchAnswer(result, visible.slice(offset, offset + limit), visible.length > offset + limit);
  } catch (error) {
    reportFailure(error);
    try {
      return searchAnswer(result, []);
    } catch {
      return searchAnswer({ results: [] }, []);
    }
  }
}

/** For the gate after a failure: whether need-to-know may be on for the company, or for any company. */
async function gateNeedToKnow(companyId: string | null): Promise<boolean> {
  if (companyId === null) return reader.anyNeedToKnow();
  return (await reader.read(lowerCased(companyId))).state !== "open";
}

/** The gate in front of the core's task and project routes (route-gate.ts), logging and reading the policy as the rest of this file does. */
export function routeGate(deps: RouteGateDeps): ReturnType<typeof createRouteGate> {
  return createRouteGate({ report: reportFailure, needToKnow: gateNeedToKnow, ...deps });
}

/** For the tests: fresh caches, a reader on a temp dir, a fake clock. */
export const _internals = {
  reset(): void {
    reader = createPolicyReader();
    now = Date.now;
    lastFailureLogAt = Number.NEGATIVE_INFINITY;
    memberships.clear();
    snapshots.clear();
  },
  setReader(next: PolicyReader): void {
    reader = next;
  },
  setNow(next: () => number): void {
    now = next;
  },
};
