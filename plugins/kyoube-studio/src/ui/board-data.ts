/**
 * Tasks, pending approvals and task comments, read in the browser through the
 * core's board API as the signed-in person (docs/api/issues.md,
 * docs/api/approvals.md). The core answers only what that person may see, so
 * the roster, Home and the profiles show a person whose visibility is
 * restricted only their share. The worker serves agents and access only.
 */
import { useEffect, useReducer, useState } from "react";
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
 * The core's index view lists the same rows with every field Studio reads (IssueLike), without the
 * description and run details it does not, in about half the time and bytes.
 */
const OPEN_WORK = "status=backlog,todo,in_progress,in_review,blocked&sortField=updated&sortDir=desc&limit=1000&view=index";
/** The newest tasks of every status: Home's latest updates and the team page's finished tasks. Read in full: only the full view carries `lastActivityAt`, which `reach` needs. */
const RECENT_LIMIT = 50;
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
/** An agent's tasks on its profile, at most the core's largest page. */
const AGENT_LIMIT = 1000;

export interface BoardSnapshot {
  /** Every open task, and the newest tasks of every status (RECENT_LIMIT, or FILTERED_RECENT). */
  issues: IssueLike[];
  approvals: ApprovalLike[];
  /** The core refused the approvals: a person whose visibility is restricted sees none. */
  approvalsHidden: boolean;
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
    recentPage(filtered ? FILTERED_RECENT : `sortField=updated&sortDir=desc&limit=${RECENT_LIMIT}`),
    boardList<ApprovalLike>(`/api/companies/${encodeURIComponent(companyId)}/approvals?status=pending`, fetchImpl).catch((error: unknown) => {
      if (error instanceof BoardApiError && error.status === 403) return null;
      throw error;
    }),
  ]);
  const recent = first.more === null && !filtered ? await recentPage(FILTERED_RECENT) : first;
  return {
    snapshot: { issues: withoutRepeats(open.rows, recent.rows), approvals: approvals ?? [], approvalsHidden: approvals === null, completeAfter: reach(recent) },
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
 * Done tasks, newest change first, a page at a time until one is a task a person gave an agent, by the
 * model's own rule (`gettingStarted`: a person created it, an agent has it), or none follow. The
 * core's own "made by a person" filter is narrower (no agent creator, and made by hand or at
 * onboarding), so it is not used. `once` reads only the newest page: enough once every done task has
 * been read without one, since a task that becomes one changes, which puts it first. A person the core
 * filters row by row gets no word of more pages, so one page is read for them. Returns the newest
 * page and any later row that decides the step, and whether the list was read to its end.
 */
async function readSeenThrough(companyId: string, once: boolean, fetchImpl: typeof fetch): Promise<{ rows: IssueLike[]; ended: boolean }> {
  const rows: IssueLike[] = [];
  for (let offset = 0; ; offset += SEEN_THROUGH_PAGE) {
    const page = await boardPage<IssueLike>(`${issuesPath(companyId)}?status=done&sortField=updated&sortDir=desc&limit=${SEEN_THROUGH_PAGE}&view=index${offset > 0 ? `&offset=${offset}` : ""}`, fetchImpl);
    rows.push(...(offset === 0 ? page.rows : page.rows.filter((row) => seenThrough([row]))));
    if (seenThrough(page.rows) || page.more !== true || once) return { rows, ended: page.more === false && !seenThrough(page.rows) };
  }
}

/** Home's further reads, in the index view (see OPEN_WORK); `scanned` as `readSeenThrough`'s `once`. */
async function readHomeHistory(companyId: string, needs: { week: boolean; seenThrough: boolean }, scanned: boolean, now: number, fetchImpl: typeof fetch): Promise<{ rows: IssueLike[]; ended: boolean }> {
  const since = encodeURIComponent(new Date(now - WEEK_MS).toISOString());
  const [week, people] = await Promise.all([
    needs.week ? boardList<IssueLike>(`${issuesPath(companyId)}?status=done&updatedSince=${since}&sortField=updated&sortDir=desc&limit=${WEEK_LIMIT}&view=index`, fetchImpl) : [],
    needs.seenThrough ? readSeenThrough(companyId, scanned, fetchImpl) : { rows: [], ended: false },
  ]);
  return { rows: withoutRepeats(week, people.rows), ended: people.ended };
}

/**
 * Everything below is kept per person and company (or per person and task):
 * what the core answers depends on who asks, and its sign-out does not reload
 * the page, so the next person to sign in on the tab meets this memory.
 */
const keyOf = (userId: string | null, id: string) => `${userId ?? ""}:${id}`;
const homeKey = (userId: string | null, companyId: string) => keyOf(userId, `home:${companyId}`);
const agentKey = (userId: string | null, companyId: string, agentId: string) => keyOf(userId, `agent:${companyId}:${agentId}`);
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
/** Home's further tasks (homeKey). */
const latestHistory = lastAnswers<IssueLike[]>();
/** An agent's tasks (agentKey). */
const latestAgentTasks = lastAnswers<IssueLike[]>();
/** Each person's last comments on a task that loaded. */
const comments = new Map<string, CommentLike[]>();
const NO_COMMENTS: CommentLike[] = [];
const NO_ISSUES: IssueLike[] = [];
/**
 * The companies (homeKey) where the person has seen a task they gave an agent finished: the "See it
 * through" step stays done, and Home stops looking for one.
 */
const provenSeenThrough = new Set<string>();
/** The companies (homeKey) whose done tasks were all read without one that proves the step (`readSeenThrough`). */
const seenThroughScanned = new Set<string>();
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
  latestHistory.clear();
  latestAgentTasks.clear();
  comments.clear();
  provenSeenThrough.clear();
  seenThroughScanned.clear();
  rowFiltered.clear();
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
 * The tasks Home needs beyond `snapshot` (see `homeHistoryNeeds`), as the person sees them: none when
 * the snapshot holds them already. `stepsShown` says whether the getting-started strip may show; once
 * the snapshot or a read has shown the "See it through" step done, Home no longer looks for it.
 */
export async function loadHomeHistory({ userId, companyId }: BoardKey, snapshot: BoardSnapshot, opts: { fetchImpl?: typeof fetch; now?: () => number; stepsShown?: boolean } = {}): Promise<IssueLike[]> {
  const at = (opts.now ?? Date.now)();
  holdFor(userId);
  const key = homeKey(userId, companyId);
  const needs = homeHistoryNeeds(snapshot, at, (opts.stepsShown ?? true) && !provenSeenThrough.has(key));
  const { rows, ended } = needs.week || needs.seenThrough ? await readHomeHistory(companyId, needs, seenThroughScanned.has(key), at, opts.fetchImpl ?? fetch) : { rows: NO_ISSUES, ended: false };
  if (holder === userId && (seenThrough(snapshot.issues) || seenThrough(rows))) provenSeenThrough.add(key);
  if (holder === userId && ended) seenThroughScanned.add(key);
  latestHistory.keep(userId, key, at, rows);
  return rows;
}

/** Whether the person has seen, on Home, a task they gave an agent finished (`loadHomeHistory`). */
export function homeSeenThrough({ userId, companyId }: BoardKey): boolean {
  return holder === userId && provenSeenThrough.has(homeKey(userId, companyId));
}

/** The tasks an agent is assigned or created (and, as the core counts it, took part in), newest change first, as the person sees them. */
export async function loadAgentTasks({ userId, companyId, agentId }: BoardKey & { agentId: string }, opts: { fetchImpl?: typeof fetch; now?: () => number } = {}): Promise<IssueLike[]> {
  const at = (opts.now ?? Date.now)();
  holdFor(userId);
  const rows = await boardList<IssueLike>(`${issuesPath(companyId)}?participantAgentId=${encodeURIComponent(agentId)}&sortField=updated&sortDir=desc&limit=${AGENT_LIMIT}&view=index`, opts.fetchImpl ?? fetch);
  latestAgentTasks.keep(userId, agentKey(userId, companyId, agentId), at, rows);
  return rows;
}

/** The comments on one task, in whatever order the core lists them (the profile sorts its notes itself). */
export async function loadIssueComments({ userId, issueId }: { userId: string | null; issueId: string }, fetchImpl: typeof fetch = fetch): Promise<CommentLike[]> {
  holdFor(userId);
  const rows = await boardList<CommentLike>(`/api/issues/${encodeURIComponent(issueId)}/comments`, fetchImpl);
  if (holder === userId) comments.set(keyOf(userId, issueId), rows);
  return rows;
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
  // Set after each read so the view draws what landed; the snapshot itself lives in `latestSnapshots`.
  const [outcome, setOutcome] = useState<{ key: string; error: string | null }>({ key, error: null });
  const load = (fresh: boolean) => {
    if (!companyId) return;
    loadBoardSnapshot({ userId, companyId }, { fresh }).then(
      () => setOutcome({ key, error: null }),
      (error: unknown) => setOutcome({ key, error: error instanceof Error ? error.message : String(error) }),
    );
  };
  const error = outcome.key === key ? outcome.error : null;
  useEffect(() => load(false), [key]);
  usePoll(() => load(false), intervalMs, error !== null);
  return {
    data: companyId ? latestSnapshots.get(key) : null,
    error,
    refresh: () => load(true),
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
 * "loading" until the read lands and "failed" while it keeps failing with nothing kept. Read when the
 * need appears and on each poll while it lasts; the last answer is kept. `seenThrough` says the step
 * has been seen done (`homeSeenThrough`).
 */
export function useHomeHistory(board: BoardSnapshot | null, stepsShown: boolean, intervalMs: number): { issues: IssueLike[]; week: HistoryPart; steps: HistoryPart; seenThrough: boolean } {
  const { userId, companyId } = useHostContext();
  const key = homeKey(userId, companyId ?? "");
  const [outcome, setOutcome] = useState<{ key: string; error: string | null }>({ key, error: null });
  const proven = companyId ? homeSeenThrough({ userId, companyId }) : false;
  const needs = board ? homeHistoryNeeds(board, Date.now(), stepsShown && !proven) : { week: false, seenThrough: false };
  const needed = needs.week || needs.seenThrough;
  const load = () => {
    if (!board || !companyId || !needed) return;
    // On a failure the last answer stays (or Home says what it could not read); the next poll tries again.
    loadHomeHistory({ userId, companyId }, board, { stepsShown }).then(
      () => setOutcome({ key, error: null }),
      (error: unknown) => setOutcome({ key, error: error instanceof Error ? error.message : String(error) }),
    );
  };
  const error = outcome.key === key ? outcome.error : null;
  useEffect(load, [key, needs.week, needs.seenThrough]);
  usePoll(load, intervalMs, error !== null);
  const landed = needed ? latestHistory.get(key) : NO_ISSUES;
  const part: HistoryPart = landed ? "known" : error !== null ? "failed" : "loading";
  return {
    issues: landed ?? NO_ISSUES,
    week: needs.week ? part : "known",
    steps: needs.seenThrough ? part : "known",
    seenThrough: proven,
  };
}

/** An agent's tasks (`loadAgentTasks`), read when the agent changes and on each poll; `refresh` reads again, for after a change. */
export function useAgentTasks(agentId: string | null, intervalMs: number): { data: IssueLike[] | null; error: string | null; refresh: () => void } {
  const { userId, companyId } = useHostContext();
  const key = agentKey(userId, companyId ?? "", agentId ?? "");
  const [outcome, setOutcome] = useState<{ key: string; error: string | null }>({ key, error: null });
  const load = () => {
    if (!companyId || !agentId) return;
    loadAgentTasks({ userId, companyId, agentId }).then(
      () => setOutcome({ key, error: null }),
      (error: unknown) => setOutcome({ key, error: error instanceof Error ? error.message : String(error) }),
    );
  };
  const error = outcome.key === key ? outcome.error : null;
  useEffect(load, [key]);
  usePoll(load, intervalMs, error !== null);
  return {
    data: companyId && agentId ? latestAgentTasks.get(key) : null,
    error,
    refresh: load,
  };
}

/** The signed-in person's comments on one task (none for `null`), read when the task changes and on each poll; the last answer is kept. */
export function useIssueComments(issueId: string | null, intervalMs: number): CommentLike[] {
  const { userId } = useHostContext();
  const [, landed] = useReducer((count: number) => count + 1, 0);
  const [failing, setFailing] = useState(false);
  const load = () => {
    if (!issueId) return;
    // On a failure the last answer stays; a later poll tries again.
    loadIssueComments({ userId, issueId }).then(() => { setFailing(false); landed(); }, () => setFailing(true));
  };
  useEffect(load, [userId, issueId]);
  usePoll(load, intervalMs, failing);
  return (issueId && comments.get(keyOf(userId, issueId))) || NO_COMMENTS;
}

/** The company's agents (from the worker) and its snapshot (read here), polled together: what the roster, Home and the profiles draw. */
export function useTeamData(intervalMs: number) {
  const host = useHostContext();
  const agents = usePolledData<{ agents: ProfileAgentLike[] }>("agents", useCompanyParams(), intervalMs);
  const board = useBoardSnapshot(host.companyId ?? "", intervalMs);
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
