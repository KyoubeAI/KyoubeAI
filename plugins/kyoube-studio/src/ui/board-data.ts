/**
 * Tasks, pending approvals and task comments, read in the browser through the
 * core's board API as the signed-in person (docs/api/issues.md,
 * docs/api/approvals.md). The core answers only what that person may see, so
 * the roster, Home and the profiles show a person whose visibility is
 * restricted only their share. The worker serves agents and access only.
 */
import { useEffect, useMemo, useState } from "react";
import { useHostContext } from "@paperclipai/plugin-sdk/ui";
import { gettingStarted, LATEST_UPDATES, toMs, type ApprovalLike, type IssueLike } from "../model.js";
import type { CommentLike, ProfileAgentLike } from "../profile.js";
import { BoardApiError, readBoardResponse } from "./board-api.js";
import { useCompanyParams, usePoll, usePolledData } from "./shared.js";

/** How long one company's snapshot is reused, so the roster and Home, which both poll, share one read. */
export const SNAPSHOT_MS = 8_000;
/**
 * The work not yet finished, read whole: what the cards and "Needs you" are drawn from, however long
 * ago it last changed. Newest change first, up to the core's largest page (ISSUE_LIST_MAX_LIMIT).
 * The core's index view lists the same rows with every field Studio reads (IssueLike) and their
 * `lastActivityAt` (services/issues.js:5608-5645, kept by toCompactIssue, routes/issues.js:1846-1848),
 * without the description and run details Studio does not read, in about half the time and bytes.
 */
/** The most open tasks a snapshot reads (the core's largest page). */
export const OPEN_LIMIT = 1000;
const OPEN_WORK = `status=backlog,todo,in_progress,in_review,blocked&sortField=updated&sortDir=desc&limit=${OPEN_LIMIT}&view=index`;
/** The newest tasks of every status, in the index view: Home's latest updates and the team page's finished tasks. */
const RECENT = "sortField=updated&sortDir=desc&limit=50&view=index";
/**
 * The newest tasks read instead for a person the core filters row by row (see `readSnapshot`): as many
 * as the snapshot read before (500), in the index view.
 */
const FILTERED_RECENT = "sortField=updated&sortDir=desc&limit=500&view=index";
/** The seven days Home counts finished tasks over. */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Done tasks Home reads for its week when the recent page does not reach back that far (what a snapshot held before). */
const WEEK_LIMIT = 500;
/**
 * Done tasks read a page at a time, newest change first, for Home's "See it through" step when the
 * snapshot shows none a person gave an agent: as many as a snapshot held before.
 */
const SEEN_THROUGH_PAGE = 500;
/**
 * The deepest Home looks for the "See it through" step: this many pages of done tasks (2,000), four
 * times the 500 tasks of any status the read before this one saw. A company whose task a person gave an
 * agent lies deeper shows the step not yet done, as that read showed it for any it did not hold.
 */
const SEEN_THROUGH_PAGES = 4;
/** A look that a failed read cut short goes on this many rows back, so a task that moved up meanwhile is not skipped. */
const RESUME_OVERLAP = 50;
/** An agent's tasks on its profile, at most the core's largest page. */
const AGENT_LIMIT = 1000;

export interface BoardSnapshot {
  /** Every open task, and the newest tasks of every status (RECENT, or FILTERED_RECENT). */
  issues: IssueLike[];
  approvals: ApprovalLike[];
  /** The core refused the approvals: a person whose visibility is restricted sees none. */
  approvalsHidden: boolean;
  /** The open work read stopped at its limit (`cutShort`): counts drawn from it are the least there is. */
  openCapped: boolean;
  /**
   * Every task this person may see that changed after this time (ms) is in `issues`; null when every
   * task is. Home reads further back (`loadHomeHistory`) only for what lies before it.
   */
  completeAfter: number | null;
}

/** GET a board API path with the session; a non-2xx throws `BoardApiError` with the core's message. */
export async function boardGet<T>(path: string, fetchImpl: typeof fetch = fetch): Promise<T> {
  return readBoardResponse<T>(await fetchImpl(path, { credentials: "include", headers: { Accept: "application/json" } }));
}

/**
 * A board API list, and whether the core says more rows follow (its X-Paperclip-Has-More; null when
 * it does not say, as for a person whose tasks it filters row by row). Anything but a list (say, a
 * proxy's error page) is a failed read, not an empty list.
 */
async function boardPage<T>(path: string, fetchImpl: typeof fetch): Promise<{ rows: T[]; more: boolean | null }> {
  const response = await fetchImpl(path, { credentials: "include", headers: { Accept: "application/json" } });
  const rows = await readBoardResponse<unknown>(response);
  if (!Array.isArray(rows)) throw new Error(`${path} did not answer a list`);
  const more = response.headers.get("X-Paperclip-Has-More");
  return { rows: rows as T[], more: more === "true" ? true : more === "false" ? false : null };
}

/**
 * Whether a read of at most `limit` rows stopped short of every row: the core says more follow, or,
 * for a person it filters row by row (who gets no word either way), the page came back full. Such a
 * person's page that comes back short may still have been cut before the filter, since the core
 * limits the whole company's list first (routes/issues.js:5913-5934): nothing tells, so it counts as
 * whole. That is the limit every read for them had before (the snapshot read 500 of any status).
 */
function cutShort(page: { rows: unknown[]; more: boolean | null }, limit: number): boolean {
  return page.more === true || (page.more === null && page.rows.length >= limit);
}

async function boardList<T>(path: string, fetchImpl: typeof fetch): Promise<T[]> {
  return (await boardPage<T>(path, fetchImpl)).rows;
}

/** A row of the core's issue list: the task, and when anything last happened on it (its sort key). */
type IssueRow = IssueLike & { lastActivityAt?: Date | string | null };

const issuesPath = (companyId: string) => `/api/companies/${encodeURIComponent(companyId)}/issues`;

/** `first`, then the rows of `rest` that are not in it. */
function withoutRepeats(first: IssueLike[], ...rest: IssueLike[][]): IssueLike[] {
  const seen = new Set(first.map((row) => row.id));
  const out = [...first];
  for (const rows of rest) for (const row of rows) if (!seen.has(row.id)) { seen.add(row.id); out.push(row); }
  return out;
}

/**
 * How far back the recent page holds every task: null when the core says nothing follows it. The core
 * lists the latest activity first, so every task that changed after the page's oldest row is on it.
 */
function reach(page: { rows: IssueRow[]; more: boolean | null }): number | null {
  if (page.more === false) return null;
  const times = page.rows.map((row) => toMs(row.lastActivityAt ?? row.updatedAt)).filter((ms): ms is number => ms !== null);
  return times.length > 0 ? Math.min(...times) : Infinity;
}

/**
 * One company's snapshot, and whether the core filtered its rows for this person. `filtered` says the
 * last read found it so: the newest 500 are then read at once, not after the 50.
 *
 * The core sends X-Paperclip-Has-More on every page, the last one included, to a person who may see
 * the whole company (core 2026.1117.0, routes/issues.js:1881-1890, 5913-5931 and 6360-6362). For anyone
 * else (KyoubeAI's need-to-know refuses a restricted person `company_scope:read`) it cuts the page from
 * the whole company's list and then drops the tasks they may not see, and sends no header: the newest
 * 50 can hold none of theirs. So a recent page without the header is read again at 500, as the
 * snapshot was before, and so is one whose header a proxy dropped.
 */
async function readSnapshot(companyId: string, filtered: boolean, fetchImpl: typeof fetch): Promise<{ snapshot: BoardSnapshot; filtered: boolean }> {
  const recentPage = (query: string) => boardPage<IssueRow>(`${issuesPath(companyId)}?${query}`, fetchImpl);
  const [open, first, approvals] = await Promise.all([
    boardPage<IssueRow>(`${issuesPath(companyId)}?${OPEN_WORK}`, fetchImpl),
    recentPage(filtered ? FILTERED_RECENT : RECENT),
    boardList<ApprovalLike>(`/api/companies/${encodeURIComponent(companyId)}/approvals?status=pending`, fetchImpl).catch((error: unknown) => {
      if (error instanceof BoardApiError && error.status === 403) return null;
      throw error;
    }),
  ]);
  const recent = first.more === null && !filtered ? await recentPage(FILTERED_RECENT) : first;
  return {
    snapshot: { issues: withoutRepeats(open.rows, recent.rows), approvals: approvals ?? [], approvalsHidden: approvals === null, openCapped: cutShort(open, OPEN_LIMIT), completeAfter: reach(recent) },
    filtered: recent.more === null,
  };
}

/** Whether a task a person gave an agent has been finished (the model's "See it through" step). */
const seenThrough = (issues: IssueLike[]) => gettingStarted([], issues).seenThrough;

/**
 * What Home must read beyond `snapshot` at `now`: the done tasks of its week when the recent page
 * does not reach back that far, and, while its getting-started strip may show (`stepsShown`), done
 * tasks when the snapshot holds none a person gave an agent.
 */
export function homeHistoryNeeds(snapshot: BoardSnapshot, now: number, stepsShown: boolean): { week: boolean; seenThrough: boolean } {
  if (snapshot.completeAfter === null) return { week: false, seenThrough: false };
  return { week: snapshot.completeAfter >= now - WEEK_MS, seenThrough: stepsShown && !seenThrough(snapshot.issues) };
}

/**
 * How far Home's look for the "See it through" step has got below the newest page of done tasks: the
 * offset of the next page to read, and whether the look is over (the list ended, or it went
 * SEEN_THROUGH_PAGES deep, without a task that decides the step).
 */
interface SeenThroughWalk { next: number; over: boolean }

/**
 * Done tasks, newest change first: the newest page, then, until `walk` is over, the pages below it
 * from where it got to, until one holds a task a person gave an agent, by the model's own rule
 * (`gettingStarted`: a person created it, an agent has it). The core's own "made by a person" filter
 * is narrower (no agent creator, and made by hand or at onboarding), so it is not used. At most
 * SEEN_THROUGH_PAGES reads, and `walk` moves on after each that lands, so a look a failed read cut
 * short goes on from there. Once it is over only the newest page is read: a task that becomes one
 * changes, which puts it first. A person the core filters row by row gets no word of more pages, so
 * only the newest is read for them. Returns the newest page and any later row that decides the step.
 */
async function readSeenThrough(companyId: string, walk: SeenThroughWalk, fetchImpl: typeof fetch): Promise<IssueLike[]> {
  const page = (offset: number) => boardPage<IssueLike>(`${issuesPath(companyId)}?status=done&sortField=updated&sortDir=desc&limit=${SEEN_THROUGH_PAGE}&view=index${offset > 0 ? `&offset=${offset}` : ""}`, fetchImpl);
  const newest = await page(0);
  if (seenThrough(newest.rows) || walk.over || newest.more !== true) {
    if (newest.more === false) walk.over = true;
    return newest.rows;
  }
  let offset = walk.next > SEEN_THROUGH_PAGE ? walk.next - RESUME_OVERLAP : SEEN_THROUGH_PAGE;
  for (let reads = 1; reads < SEEN_THROUGH_PAGES; reads++) {
    const deeper = await page(offset);
    walk.next = offset + SEEN_THROUGH_PAGE;
    const deciding = deeper.rows.filter((row) => seenThrough([row]));
    if (deciding.length > 0) return [...newest.rows, ...deciding];
    if (deeper.more !== true || walk.next >= SEEN_THROUGH_PAGES * SEEN_THROUGH_PAGE) {
      walk.over = true;
      break;
    }
    offset = walk.next;
  }
  return newest.rows;
}

/** A read of tasks, and whether it stopped at its limit (`cutShort`). */
export interface TaskPage { rows: IssueLike[]; capped: boolean }

/** The tasks done in the seven days before `now`, newest change first, in the index view (see OPEN_WORK). */
async function readWeek(companyId: string, now: number, fetchImpl: typeof fetch): Promise<TaskPage> {
  const since = encodeURIComponent(new Date(now - WEEK_MS).toISOString());
  const page = await boardPage<IssueLike>(`${issuesPath(companyId)}?status=done&updatedSince=${since}&sortField=updated&sortDir=desc&limit=${WEEK_LIMIT}&view=index`, fetchImpl);
  return { rows: page.rows, capped: cutShort(page, WEEK_LIMIT) };
}

/**
 * Everything below is kept per person and company (or per person and task):
 * what the core answers depends on who asks, and its sign-out does not reload
 * the page, so the next person to sign in on the tab meets this memory.
 */
const keyOf = (userId: string | null, id: string) => `${userId ?? ""}:${id}`;
const homeKey = (userId: string | null, companyId: string) => keyOf(userId, `home:${companyId}`);
const weekKey = (userId: string | null, companyId: string) => keyOf(userId, `week:${companyId}`);
const agentKey = (userId: string | null, companyId: string, agentId: string) => keyOf(userId, `agent:${companyId}:${agentId}`);
const rosterKey = (userId: string | null, companyId: string) => keyOf(userId, `roster:${companyId}`);
/** Each person's latest read of a company, reused for SNAPSHOT_MS. */
const snapshots = new Map<string, { at: number; value: Promise<BoardSnapshot> }>();

/** Each person's last answers of one kind that loaded, by key, which the views show while the next read is in flight. */
function lastAnswers<T>() {
  const answers = new Map<string, { at: number; data: T }>();
  return {
    /** Keeps `data` as `userId`'s latest answer under `key`, read at `at`. */
    keep(userId: string | null, key: string, at: number, data: T): void {
      // Not kept once someone else's read has started (they signed in meanwhile),
      // and a slower, older read never replaces a newer answer.
      if (holder === userId && (answers.get(key)?.at ?? -Infinity) <= at) answers.set(key, { at, data });
    },
    get: (key: string): T | null => answers.get(key)?.data ?? null,
    clear: () => answers.clear(),
  };
}
/** A company's snapshot (keyOf). */
const latestSnapshots = lastAnswers<BoardSnapshot>();
/** The tasks done in Home's week (weekKey). */
const latestWeek = lastAnswers<TaskPage>();
/** The done tasks Home read for its "See it through" step (homeKey). */
const latestSeenThrough = lastAnswers<IssueLike[]>();
/**
 * An agent's tasks (agentKey), and, when the read stopped at its limit with more following, the last
 * activity on its oldest row: every task of the agent's that changed after it is in `rows`.
 */
const latestAgentTasks = lastAnswers<{ rows: IssueLike[]; cutAt: number | null }>();
/** The company's agents as the worker last listed them for the person (rosterKey), for `rosterAgentId`. */
const latestRosters = lastAnswers<ProfileAgentLike[]>();
/** Each person's last comments on a task that loaded. */
const comments = new Map<string, CommentLike[]>();
const NO_COMMENTS: CommentLike[] = [];
const NO_ISSUES: IssueLike[] = [];
/**
 * The companies (homeKey) where the person has seen a task they gave an agent finished: the "See it
 * through" step stays done, and Home stops looking for one.
 */
const provenSeenThrough = new Set<string>();
/** How far each look for the step has got (homeKey; `readSeenThrough`): kept through a failed read, and for the tab. */
const seenThroughWalks = new Map<string, SeenThroughWalk>();
/** The companies (keyOf) whose last snapshot found the core filtering the person's tasks row by row (`readSnapshot`). */
const rowFiltered = new Set<string>();
/** Whose reads the memory holds (undefined: no one's yet). */
let holder: string | null | undefined;

/** Before a read for `userId`: if the memory holds another person's reads, drop every one of them. */
function holdFor(userId: string | null): void {
  if (holder === userId) return;
  forgetAll();
  holder = userId;
}

function forgetAll(): void {
  snapshots.clear();
  latestSnapshots.clear();
  latestWeek.clear();
  latestSeenThrough.clear();
  latestAgentTasks.clear();
  latestRosters.clear();
  comments.clear();
  provenSeenThrough.clear();
  seenThroughWalks.clear();
  rowFiltered.clear();
  inFlight.clear();
}

/** Whose view of which company a snapshot is. */
export interface BoardKey { userId: string | null; companyId: string }

/** One company's open work, newest tasks and pending approvals as the person sees them; `fresh` skips (and replaces) the short-lived cache. */
export function loadBoardSnapshot({ userId, companyId }: BoardKey, opts: { fetchImpl?: typeof fetch; fresh?: boolean; now?: () => number } = {}): Promise<BoardSnapshot> {
  const now = opts.now ?? Date.now;
  holdFor(userId);
  const key = keyOf(userId, companyId);
  const cached = snapshots.get(key);
  if (!opts.fresh && cached && now() - cached.at < SNAPSHOT_MS) return cached.value;
  const at = now();
  const value = readSnapshot(companyId, rowFiltered.has(key), opts.fetchImpl ?? fetch).then(({ snapshot, filtered }) => {
    if (holder === userId) {
      if (filtered) rowFiltered.add(key);
      else rowFiltered.delete(key);
    }
    return snapshot;
  });
  snapshots.set(key, { at, value });
  value.then(
    (data) => latestSnapshots.keep(userId, key, at, data),
    // A failed read must not be served from the cache for the next 8 s.
    () => { if (snapshots.get(key)?.value === value) snapshots.delete(key); },
  );
  return value;
}

/**
 * The tasks done in Home's week, as the person sees them. It needs no snapshot, so Home can read it
 * beside one (`useHomeHistory`).
 */
export async function loadHomeWeek({ userId, companyId }: BoardKey, opts: { fetchImpl?: typeof fetch; now?: () => number } = {}): Promise<TaskPage> {
  const at = (opts.now ?? Date.now)();
  holdFor(userId);
  const week = await readWeek(companyId, at, opts.fetchImpl ?? fetch);
  latestWeek.keep(userId, weekKey(userId, companyId), at, week);
  return week;
}

/**
 * The done tasks Home reads for its "See it through" step (`readSeenThrough`), as the person sees them:
 * none when `snapshot` shows the step done, the strip is hidden (`stepsShown` false) or the step was
 * seen done before, after which Home no longer looks for it.
 */
export async function loadHomeSeenThrough({ userId, companyId }: BoardKey, snapshot: BoardSnapshot, opts: { fetchImpl?: typeof fetch; now?: () => number; stepsShown?: boolean } = {}): Promise<IssueLike[]> {
  const at = (opts.now ?? Date.now)();
  holdFor(userId);
  const key = homeKey(userId, companyId);
  const needed = homeHistoryNeeds(snapshot, at, (opts.stepsShown ?? true) && !provenSeenThrough.has(key)).seenThrough;
  let walk = seenThroughWalks.get(key);
  if (!walk) seenThroughWalks.set(key, (walk = { next: 0, over: false }));
  const rows = needed ? await readSeenThrough(companyId, walk, opts.fetchImpl ?? fetch) : NO_ISSUES;
  if (holder === userId && (seenThrough(snapshot.issues) || seenThrough(rows))) provenSeenThrough.add(key);
  latestSeenThrough.keep(userId, key, at, rows);
  return rows;
}

/**
 * Both of Home's further reads as `snapshot` needs them (see `homeHistoryNeeds`), at once: the tasks it
 * needs beyond the snapshot, none when the snapshot holds them already.
 */
export async function loadHomeHistory(key: BoardKey, snapshot: BoardSnapshot, opts: { fetchImpl?: typeof fetch; now?: () => number; stepsShown?: boolean } = {}): Promise<IssueLike[]> {
  const needsWeek = homeHistoryNeeds(snapshot, (opts.now ?? Date.now)(), false).week;
  const [week, people] = await Promise.all([needsWeek ? loadHomeWeek(key, opts) : null, loadHomeSeenThrough(key, snapshot, opts)]);
  return withoutRepeats(week?.rows ?? NO_ISSUES, people);
}

/** Whether the person has seen, on Home, a task they gave an agent finished (`loadHomeSeenThrough`). */
export function homeSeenThrough({ userId, companyId }: BoardKey): boolean {
  return holder === userId && provenSeenThrough.has(homeKey(userId, companyId));
}

/** The tasks an agent is assigned or created (and, as the core counts it, took part in), newest change first, as the person sees them. */
export async function loadAgentTasks({ userId, companyId, agentId }: BoardKey & { agentId: string }, opts: { fetchImpl?: typeof fetch; now?: () => number } = {}): Promise<IssueLike[]> {
  const at = (opts.now ?? Date.now)();
  holdFor(userId);
  const page = await boardPage<IssueRow>(`${issuesPath(companyId)}?participantAgentId=${encodeURIComponent(agentId)}&sortField=updated&sortDir=desc&limit=${AGENT_LIMIT}&view=index`, opts.fetchImpl ?? fetch);
  latestAgentTasks.keep(userId, agentKey(userId, companyId, agentId), at, { rows: page.rows, cutAt: cutShort(page, AGENT_LIMIT) ? reach(page) : null });
  return page.rows;
}

/** The id of the agent `agentRef` (its id or URL key) names in the company's agents the roster last read for the person, if it is there. */
export function rosterAgentId({ userId, companyId }: BoardKey, agentRef: string): string | null {
  if (holder !== userId) return null;
  return latestRosters.get(rosterKey(userId, companyId))?.find((agent) => agent.urlKey === agentRef || agent.id === agentRef)?.id ?? null;
}

/** The comments on one task, in whatever order the core lists them (the profile sorts its notes itself). */
export async function loadIssueComments({ userId, issueId }: { userId: string | null; issueId: string }, fetchImpl: typeof fetch = fetch): Promise<CommentLike[]> {
  holdFor(userId);
  const rows = await boardList<CommentLike>(`/api/issues/${encodeURIComponent(issueId)}/comments`, fetchImpl);
  if (holder === userId) comments.set(keyOf(userId, issueId), rows);
  return rows;
}

/**
 * How long a read in flight holds back the next under its key: a fetch the server never answers
 * must not stop a view polling for good.
 */
const MAX_FLIGHT_MS = 60_000;
/** The read in flight under each key, whichever view started it, and when (`usePolledRead`). */
const inFlight = new Map<string, { value: Promise<unknown>; at: number }>();

/** The read in flight under `key` that started at most MAX_FLIGHT_MS ago, if any. */
function flying(key: string): Promise<unknown> | null {
  const running = inFlight.get(key);
  return running && Date.now() - running.at <= MAX_FLIGHT_MS ? running.value : null;
}

/** `read()` under `key`, unless one is `flying` there: then that one. */
function readOnce(key: string, read: () => Promise<unknown>): Promise<unknown> {
  const running = flying(key);
  if (running) return running;
  const value = read().finally(() => { if (inFlight.get(key)?.value === value) inFlight.delete(key); });
  inFlight.set(key, { value, at: Date.now() });
  return value;
}

/**
 * Calls `read` when `key` changes or `wanted` turns true, and on each poll while `wanted` (`usePoll`:
 * skipped while the tab is hidden, slower while reads keep failing, never sooner than the core's
 * Retry-After, and counted afresh for each key). A poll never starts a read while one is in flight
 * under the same key (from any view; for up to MAX_FLIGHT_MS): it waits for that one's answer;
 * `reload` (fresh, for after a change) reads once that one has landed. It says why the last read under `key` failed, while it
 * keeps failing. Each read that lands sets state, so the view draws what it kept.
 */
function usePolledRead(key: string, wanted: boolean, read: (fresh: boolean) => Promise<unknown>, intervalMs: number): { error: string | null; reload: () => void } {
  const [outcome, setOutcome] = useState<{ key: string; error: string | null; retryAfterMs: number | null }>({ key, error: null, retryAfterMs: null });
  const load = (fresh: boolean) => {
    if (!wanted) return;
    const running = flying(key);
    const start = () => readOnce(key, () => read(fresh));
    // On a failure the last answer stays (or the view says what it could not read); the next poll tries again.
    (running && fresh ? running.then(start, start) : start()).then(
      () => setOutcome({ key, error: null, retryAfterMs: null }),
      (error: unknown) => setOutcome({ key, error: error instanceof Error ? error.message : String(error), retryAfterMs: error instanceof BoardApiError ? error.retryAfterMs : null }),
    );
  };
  const current = outcome.key === key ? outcome : null;
  const error = current?.error ?? null;
  useEffect(() => load(false), [key, wanted]);
  usePoll(() => load(false), intervalMs, { failing: error !== null, retryAfterMs: current?.retryAfterMs }, key);
  return { error, reload: () => load(true) };
}

/**
 * The company's snapshot as the signed-in person sees it, read on mount and
 * polled like `usePolledData`: skipped while the tab is hidden, and the last
 * good answer kept on screen through a failed read. `refresh` reads fresh,
 * for after a change.
 */
export function useBoardSnapshot(companyId: string, intervalMs: number): { data: BoardSnapshot | null; error: string | null; refresh: () => void } {
  const { userId } = useHostContext();
  const key = keyOf(userId, companyId);
  const { error, reload } = usePolledRead(key, Boolean(companyId), (fresh) => loadBoardSnapshot({ userId, companyId }, { fresh }), intervalMs);
  return {
    data: companyId ? latestSnapshots.get(key) : null,
    error,
    refresh: reload,
  };
}

/** Whether a part of Home that the further reads decide is known, still loading, or could not be read. */
export type HistoryPart = "known" | "loading" | "failed";

/**
 * Whether `snapshot` alone decides Home's latest updates: its LATEST_UPDATES newest changes are all
 * after `completeAfter`, and a task it does not hold changed at or before then, so none can rank above them.
 */
export function settledUpdates(snapshot: BoardSnapshot): boolean {
  if (snapshot.completeAfter === null) return true;
  const times = snapshot.issues
    .filter((row) => row.hiddenAt == null)
    .map((row) => toMs(row.updatedAt))
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => b - a);
  return times.length >= LATEST_UPDATES && times[LATEST_UPDATES - 1]! > snapshot.completeAfter;
}

/**
 * The tasks Home adds to `board` (see `homeHistoryNeeds`), [] until they land, and which of the parts
 * they decide are known: the week's count (`week`) and the "See it through" step (`steps`), each
 * "loading" until its read lands and "failed" while it keeps failing with nothing kept. Each is read
 * when its need appears and on each poll while it lasts; the last answer is kept. `weekCapped` says the
 * week's read stopped at its limit with more following. `seenThrough` says the step has been seen done
 * (`homeSeenThrough`).
 *
 * The week needs no snapshot, so it is read beside it: whenever the last snapshot of the company kept
 * here needed it (as when the roster read it first), and on a first load before any snapshot is in,
 * when a busy company needs it and a quiet one's week is a short list.
 */
export function useHomeHistory(board: BoardSnapshot | null, stepsShown: boolean, intervalMs: number): { issues: IssueLike[]; week: HistoryPart; weekCapped: boolean; steps: HistoryPart; seenThrough: boolean } {
  const { userId, companyId } = useHostContext();
  const home = homeKey(userId, companyId ?? "");
  const week = weekKey(userId, companyId ?? "");
  const proven = companyId ? homeSeenThrough({ userId, companyId }) : false;
  const needs = board ? homeHistoryNeeds(board, Date.now(), stepsShown && !proven) : null;
  const weekError = usePolledRead(week, Boolean(companyId) && (needs?.week ?? true), () => loadHomeWeek({ userId, companyId: companyId ?? "" }), intervalMs).error;
  const stepsError = usePolledRead(home, Boolean(companyId) && board !== null && (needs?.seenThrough ?? false), () => loadHomeSeenThrough({ userId, companyId: companyId ?? "" }, board!, { stepsShown }), intervalMs).error;
  const weekPage = needs?.week ? latestWeek.get(week) : null;
  const weekRows = needs?.week ? weekPage?.rows ?? null : NO_ISSUES;
  const stepRows = needs?.seenThrough ? latestSeenThrough.get(home) : NO_ISSUES;
  const issues = useMemo(() => (weekRows?.length || stepRows?.length ? withoutRepeats(weekRows ?? NO_ISSUES, stepRows ?? NO_ISSUES) : NO_ISSUES), [weekRows, stepRows]);
  const part = (rows: IssueLike[] | null, error: string | null): HistoryPart => (rows ? "known" : error !== null ? "failed" : "loading");
  return {
    issues,
    week: needs ? part(weekRows, weekError) : "loading",
    weekCapped: weekPage?.capped ?? false,
    steps: needs ? part(stepRows, stepsError) : "loading",
    seenThrough: proven,
  };
}

/**
 * An agent's tasks (`loadAgentTasks`), read when the agent changes and on each poll; `refresh` reads
 * again, for after a change. `cutAt`, when the read stopped short of every task, is the last activity
 * on its oldest row (see `latestAgentTasks`).
 */
export function useAgentTasks(agentId: string | null, intervalMs: number): { data: IssueLike[] | null; cutAt: number | null; error: string | null; refresh: () => void } {
  const { userId, companyId } = useHostContext();
  const key = agentKey(userId, companyId ?? "", agentId ?? "");
  const { error, reload } = usePolledRead(key, Boolean(companyId && agentId), () => loadAgentTasks({ userId, companyId: companyId ?? "", agentId: agentId ?? "" }), intervalMs);
  const kept = companyId && agentId ? latestAgentTasks.get(key) : null;
  return {
    data: kept?.rows ?? null,
    cutAt: kept?.cutAt ?? null,
    error,
    refresh: reload,
  };
}

/** The signed-in person's comments on one task (none for `null`), read when the task changes and on each poll; the last answer is kept. */
export function useIssueComments(issueId: string | null, intervalMs: number): CommentLike[] {
  const { userId } = useHostContext();
  usePolledRead(keyOf(userId, issueId ?? ""), Boolean(issueId), () => loadIssueComments({ userId, issueId: issueId ?? "" }), intervalMs);
  return (issueId && comments.get(keyOf(userId, issueId))) || NO_COMMENTS;
}

/** The company's agents (from the worker) and its snapshot (read here), polled together: what the roster, Home and the profiles draw. */
export function useTeamData(intervalMs: number) {
  const host = useHostContext();
  const agents = usePolledData<{ agents: ProfileAgentLike[] }>("agents", useCompanyParams(), intervalMs);
  const board = useBoardSnapshot(host.companyId ?? "", intervalMs);
  const roster = agents.data?.agents ?? null;
  // Kept so a profile opened from the sidebar knows its agent's id before the worker's agent read lands.
  useEffect(() => {
    if (!roster || !host.companyId) return;
    holdFor(host.userId);
    latestRosters.keep(host.userId, rosterKey(host.userId, host.companyId), Date.now(), roster);
  }, [roster, host.userId, host.companyId]);
  return {
    agents: agents.data?.agents ?? null,
    board: board.data,
    /** Why the last read failed; the views show it only while they have nothing to draw. */
    error: agents.error?.message ?? board.error,
    refresh: () => { agents.refresh(); board.refresh(); },
  };
}

/** Clears every cache, between tests. */
export function _resetBoardData(): void {
  forgetAll();
  holder = undefined;
}
