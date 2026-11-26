import { afterEach, describe, expect, it } from "vitest";
import { _resetBoardData, homeHistoryNeeds, homeSeenThrough, loadAgentTasks, loadBoardSnapshot, loadHomeHistory, loadHomeSeenThrough, loadIssueComments, type BoardSnapshot } from "../src/ui/board-data.js";
import { buildHome } from "../src/model.js";
import { answerIssueList, busyCompany, type CoreIssue } from "./fake-core.js";
import { readBoardResponse } from "../src/ui/board-api.js";

const COMPANY = "c1";
/** The signed-in person and the company: what every board read is kept under. */
const AS_U1 = { userId: "u1", companyId: COMPANY };
const AS_U2 = { userId: "u2", companyId: COMPANY };
const OPEN = `/api/companies/${COMPANY}/issues?status=backlog,todo,in_progress,in_review,blocked&sortField=updated&sortDir=desc&limit=1000&view=index`;
const RECENT = `/api/companies/${COMPANY}/issues?sortField=updated&sortDir=desc&limit=50&view=index`;
const APPROVALS = `/api/companies/${COMPANY}/approvals?status=pending`;

const ISSUE = { id: "i1", identifier: "BAP-1", title: "Three posts", status: "in_progress", assigneeAgentId: "a1", hiddenAt: null, updatedAt: "2026-10-22T09:00:00.000Z" };
const APPROVAL = { id: "ap1", type: "request_board_approval", status: "pending", requestedByAgentId: "a1", payload: { title: "New pricing page" }, createdAt: "2026-10-22T08:00:00.000Z" };

type Answers = Record<string, { status?: number; body: unknown; more?: boolean; headers?: Record<string, string> }>;

/** A fake `fetch` answering the core's board routes from `answers` (changeable between calls), recording every call. */
function fakeFetch(answers: Answers) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const answer = answers[url] ?? { status: 404, body: { error: "Not found" } };
    const headers: Record<string, string> = { "Content-Type": "application/json", ...answer.headers };
    if (answer.more !== undefined) headers["X-Paperclip-Has-More"] = String(answer.more);
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers });
  }) as typeof fetch;
  return { impl, calls, urls: () => calls.map((call) => call.url) };
}

afterEach(() => _resetBoardData());

describe("board data", () => {
  it("loads open work, the newest tasks and pending approvals with the session and caches for eight seconds", async () => {
    const board = fakeFetch({ [OPEN]: { body: [ISSUE], more: false }, [RECENT]: { body: [ISSUE], more: false }, [APPROVALS]: { body: [APPROVAL] } });
    const clock = { now: 1_000 };
    const load = () => loadBoardSnapshot(AS_U1, { fetchImpl: board.impl, now: () => clock.now });
    // A task on both pages is listed once; a recent page with nothing after it holds every task.
    expect(await load()).toEqual({ issues: [ISSUE], approvals: [APPROVAL], approvalsHidden: false, openCapped: false, completeAfter: null });
    expect(board.urls()).toEqual([OPEN, RECENT, APPROVALS]);
    expect(board.calls.every((call) => call.init?.credentials === "include" && (call.init?.method ?? "GET") === "GET")).toBe(true);
    clock.now += 7_999;
    expect(await load()).toEqual({ issues: [ISSUE], approvals: [APPROVAL], approvalsHidden: false, openCapped: false, completeAfter: null });
    expect(board.calls).toHaveLength(3);
    clock.now += 1;
    await load();
    expect(board.urls()).toEqual([OPEN, RECENT, APPROVALS, OPEN, RECENT, APPROVALS]);
  });

  it("says how far back the recent page holds every task when more follow it, or when the core does not say", async () => {
    const older = { ...ISSUE, id: "i0", status: "done", updatedAt: "2026-10-20T09:00:00.000Z", lastActivityAt: "2026-10-21T09:00:00.000Z" };
    // Without the header, the core filtered the rows for this person: the newest 500 are read instead.
    const filtered = `/api/companies/${COMPANY}/issues?sortField=updated&sortDir=desc&limit=500&view=index`;
    for (const more of [true, undefined]) {
      _resetBoardData();
      const board = fakeFetch({ [OPEN]: { body: [ISSUE] }, [RECENT]: { body: more ? [ISSUE, older] : [] }, [filtered]: { body: [ISSUE, older] }, [APPROVALS]: { body: [] } });
      const snapshot = await loadBoardSnapshot(AS_U1, { fetchImpl: board.impl });
      expect(snapshot.issues.map((row) => row.id)).toEqual(["i1", "i0"]);
      // The core sorts by the latest activity on a task, which can be after its own last change.
      expect(snapshot.completeAfter).toBe(Date.parse("2026-10-21T09:00:00.000Z"));
    }
  });

  it("treats a 403 from approvals as hidden, not as an error", async () => {
    const board = fakeFetch({ [OPEN]: { body: [ISSUE] }, [RECENT]: { body: [ISSUE], more: false }, [APPROVALS]: { status: 403, body: { error: "Forbidden" } } });
    expect(await loadBoardSnapshot(AS_U1, { fetchImpl: board.impl })).toEqual({ issues: [ISSUE], approvals: [], approvalsHidden: true, openCapped: false, completeAfter: null });
  });

  it("does not cache a failed load", async () => {
    const answers: Answers = { [OPEN]: { status: 500, body: { error: "Database unavailable" } }, [RECENT]: { body: [], more: false }, [APPROVALS]: { body: [] } };
    const board = fakeFetch(answers);
    await expect(loadBoardSnapshot(AS_U1, { fetchImpl: board.impl })).rejects.toMatchObject({ status: 500, message: "Database unavailable" });
    answers[OPEN] = { body: [ISSUE] };
    expect(await loadBoardSnapshot(AS_U1, { fetchImpl: board.impl })).toEqual({ issues: [ISSUE], approvals: [], approvalsHidden: false, openCapped: false, completeAfter: null });
    expect(board.urls()).toEqual([OPEN, RECENT, APPROVALS, OPEN, RECENT, APPROVALS]);
  });

  it("says how long the core asked to be left alone when it turns a read away", async () => {
    // What core 2026.1117.0 answers past 8 issue lists in flight for one person and client (routes/issues.js:6340-6358).
    const busy = { status: 429, body: { error: "Too many concurrent issue-list requests for this actor/client", retryAfterSeconds: 1 }, headers: { "Retry-After": "1" } };
    const board = fakeFetch({ [OPEN]: busy, [RECENT]: { body: [], more: false }, [APPROVALS]: { body: [] } });
    await expect(loadBoardSnapshot(AS_U1, { fetchImpl: board.impl })).rejects.toMatchObject({ status: 429, retryAfterMs: 1_000 });
    _resetBoardData();
    const other = fakeFetch({ [OPEN]: { status: 503, body: { error: "Unavailable" } }, [RECENT]: { body: [], more: false }, [APPROVALS]: { body: [] } });
    await expect(loadBoardSnapshot(AS_U1, { fetchImpl: other.impl })).rejects.toMatchObject({ status: 503, retryAfterMs: null });
  });

  it("takes a Retry-After in whole seconds, at most a minute of it, and anything else as no header", async () => {
    const asked = async (value: string | null) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (value !== null) headers["Retry-After"] = value;
      const error: unknown = await readBoardResponse(new Response(JSON.stringify({ error: "Busy" }), { status: 429, headers })).catch((thrown: unknown) => thrown);
      return (error as { retryAfterMs: number | null }).retryAfterMs;
    };
    expect(await asked("1")).toBe(1_000);
    expect(await asked("0")).toBe(0);
    expect(await asked("60")).toBe(60_000);
    // A proxy's day, or a value no server means, does not stop a view polling.
    expect(await asked("86400")).toBe(60_000);
    expect(await asked("9".repeat(400))).toBeNull();
    expect(await asked("-1")).toBeNull();
    expect(await asked("1.5")).toBeNull();
    expect(await asked(new Date(Date.now() + 120_000).toUTCString())).toBeNull();
    expect(await asked("")).toBeNull();
    expect(await asked(null)).toBeNull();
  });

  it("fresh bypasses the cache", async () => {
    const answers: Answers = { [OPEN]: { body: [] }, [RECENT]: { body: [], more: false }, [APPROVALS]: { body: [] } };
    const board = fakeFetch(answers);
    await loadBoardSnapshot(AS_U1, { fetchImpl: board.impl });
    answers[OPEN] = { body: [ISSUE] };
    expect((await loadBoardSnapshot(AS_U1, { fetchImpl: board.impl })).issues).toEqual([]);
    expect((await loadBoardSnapshot(AS_U1, { fetchImpl: board.impl, fresh: true })).issues).toEqual([ISSUE]);
    expect(board.calls).toHaveLength(6);
  });

  it("a load for another person drops the first person's entries", async () => {
    const board = fakeFetch({ [OPEN]: { body: [ISSUE] }, [RECENT]: { body: [ISSUE], more: false }, [APPROVALS]: { body: [APPROVAL] } });
    const clock = { now: 1_000 };
    const load = (who: typeof AS_U1) => loadBoardSnapshot(who, { fetchImpl: board.impl, now: () => clock.now });
    await load(AS_U1);
    // The next person on the tab gets a read of their own, never the first person's cached one.
    clock.now += 1_000;
    await load(AS_U2);
    expect(board.calls).toHaveLength(6);
    // And the first person's read is gone from memory: well inside eight seconds, it is read again.
    clock.now += 1_000;
    await load(AS_U1);
    expect(board.calls).toHaveLength(9);
  });

  it("loads a task's comments", async () => {
    const comments = [{ body: "Drafted post 1 of 3", authorAgentId: "a1", createdAt: "2026-10-22T09:01:00.000Z" }];
    const board = fakeFetch({ "/api/issues/i%2F1/comments": { body: comments } });
    expect(await loadIssueComments({ userId: "u1", issueId: "i/1" }, board.impl)).toEqual(comments);
    expect(board.calls).toEqual([{ url: "/api/issues/i%2F1/comments", init: expect.objectContaining({ credentials: "include" }) }]);
  });
});

/**
 * A `fetch` answering the issue list from `issues` as core 2026.1117.0 does, and no approvals; records
 * every URL. With `visible`, as it answers a person it filters row by row (tests/fake-core.ts).
 */
function core(issues: CoreIssue[], visible?: (issue: CoreIssue) => boolean) {
  const urls: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    expect(init?.credentials).toBe("include");
    return answerIssueList(url, issues, visible) ?? new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { impl, urls };
}

const DAY = 24 * 60 * 60 * 1000;
const AGENTS = [{ id: "a1", name: "Writer", status: "idle" }, { id: "a2", name: "Manager", status: "idle" }];
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const home = async (issues: CoreIssue[], stepsShown = true, visible?: (issue: CoreIssue) => boolean) => {
  const board = core(issues, visible);
  const snapshot = await loadBoardSnapshot(AS_U1, { fetchImpl: board.impl });
  const extra = await loadHomeHistory(AS_U1, snapshot, { fetchImpl: board.impl, stepsShown });
  const known = new Set(snapshot.issues.map((row) => row.id));
  return { snapshot, extra, urls: board.urls, view: buildHome(AGENTS, [...snapshot.issues, ...extra.filter((row) => !known.has(row.id))], snapshot.approvals, Date.now()) };
};

describe("what the views read in a busy company", () => {
  const stale: CoreIssue = { id: "i-stale", identifier: "BAP-7", title: "Waiting on the bank details", status: "blocked", assigneeAgentId: "a2", priority: "low", hiddenAt: null, createdAt: daysAgo(90), updatedAt: daysAgo(60) };

  it("reads every open task, so a long-untouched blocked one still needs you after 600 others were touched", async () => {
    const { snapshot, view } = await home([...busyCompany(600, ["a1", "a2"]), stale]);
    expect(snapshot.issues.map((row) => row.id)).toContain("i-stale");
    expect(view.needs.map((item) => `${item.kind}:${item.title}`)).toEqual(["blocked:Waiting on the bank details"]);
  });

  it("reads 50 newest tasks and the open ones, not 500", async () => {
    const { snapshot } = await home([...busyCompany(600, ["a1", "a2"]), stale]);
    // 600 busy tasks: 120 open, 480 done; the newest 50 add 40 done ones.
    expect(snapshot.issues).toHaveLength(121 + 40);
  });

  it("counts every task done this week, reading the week when the newest 50 do not reach back that far", async () => {
    const { urls, view } = await home(busyCompany(600, ["a1", "a2"]));
    expect(view.doneThisWeek).toBe(480);
    expect(urls.filter((url) => url.includes("status=done&updatedSince="))).toHaveLength(1);
  });

  it("reads nothing more for Home when the newest 50 are all there is, or reach back past the week", async () => {
    const quiet = await home([...busyCompany(30, ["a1", "a2"]), stale]);
    expect(quiet.urls).toHaveLength(3);
    expect(quiet.view.doneThisWeek).toBe(24);
    _resetBoardData();
    const old = busyCompany(60, ["a1", "a2"]).map((row, i) => (i >= 20 ? { ...row, updatedAt: daysAgo(10), completedAt: daysAgo(10) } : row));
    const reached = await home(old);
    expect(reached.snapshot.completeAfter).not.toBeNull();
    expect(reached.urls.filter((url) => url.includes("updatedSince="))).toEqual([]);
    expect(reached.view.doneThisWeek).toBe(16);
  });

  it("finds a task a person gave an agent that was finished long ago, for the getting-started strip", async () => {
    const given: CoreIssue = { id: "i-given", identifier: "BAP-2", title: "First task", status: "done", assigneeAgentId: "a1", createdByUserId: "u1", hiddenAt: null, createdAt: daysAgo(40), updatedAt: daysAgo(30), completedAt: daysAgo(30) };
    const busy = busyCompany(600, ["a1", "a2"]);
    const first = await home([...busy, given]);
    expect(first.view.steps).toEqual({ hireAgent: true, giveTask: true, seenThrough: true });
    expect(first.urls.filter((url) => url.includes("status=done&sortField="))).toHaveLength(1);
    // Once seen, the step stays done for this person and Home stops looking.
    expect(homeSeenThrough(AS_U1)).toBe(true);
    const board = core([...busy, given]);
    await loadHomeHistory(AS_U1, first.snapshot, { fetchImpl: board.impl });
    expect(board.urls.some((url) => url.includes("status=done&sortField="))).toBe(false);
    expect(homeSeenThrough(AS_U2)).toBe(false);
    _resetBoardData();
    // Once the strip is hidden for good, Home does not look.
    const hidden = await home([...busy, given], false);
    expect(hidden.urls.some((url) => url.includes("status=done&sortField="))).toBe(false);
  });

  it("finds the step done on a company of a few hundred tasks whichever way a person gave the agent its task, as the 500 did", async () => {
    // 200 tasks agents made today, and 60 done tasks people gave people yesterday.
    const busy = busyCompany(200, ["a1", "a2"]);
    const peoples: CoreIssue[] = Array.from({ length: 60 }, (_, i) => ({ id: `h${i}`, identifier: `H-${i}`, title: `For a person ${i}`, status: "done", assigneeAgentId: null, createdByUserId: "u1", originKind: "manual", hiddenAt: null, createdAt: daysAgo(2), updatedAt: daysAgo(1 + i / 1000), completedAt: daysAgo(1 + i / 1000) }));
    const given = { identifier: "BAP-2", title: "First task", status: "done", assigneeAgentId: "a1", createdByUserId: "u1", hiddenAt: null, createdAt: daysAgo(12), updatedAt: daysAgo(10), completedAt: daysAgo(10) };
    // Given in a chat (the core counts only manual and onboarding tasks as a person's), or by hand.
    for (const task of [{ ...given, id: "i-chat", originKind: "chat_channel" }, { ...given, id: "i-manual", originKind: "manual" }] as CoreIssue[]) {
      _resetBoardData();
      const { view } = await home([...busy, ...peoples, task]);
      expect(view.steps.seenThrough, task.id).toBe(true);
    }
  });

  it("pages through the done tasks until one decides the step, and once all were read without one, reads only the newest page", async () => {
    const DONE = `/api/companies/${COMPANY}/issues?status=done&sortField=updated&sortDir=desc&limit=500&view=index`;
    const busy = busyCompany(700, ["a1", "a2"]);
    const given: CoreIssue = { id: "i-given", identifier: "BAP-2", title: "First task", status: "done", assigneeAgentId: "a1", createdByUserId: "u1", hiddenAt: null, createdAt: daysAgo(40), updatedAt: daysAgo(30), completedAt: daysAgo(30) };
    const found = await home([...busy, given]);
    expect(found.view.steps.seenThrough).toBe(true);
    expect(found.urls.filter((url) => url.startsWith(DONE))).toEqual([DONE, `${DONE}&offset=500`]);
    _resetBoardData();
    const none = await home(busy);
    expect(none.view.steps.seenThrough).toBe(false);
    expect(none.urls.filter((url) => url.startsWith(DONE))).toEqual([DONE, `${DONE}&offset=500`]);
    const board = core(busy);
    await loadHomeHistory(AS_U1, none.snapshot, { fetchImpl: board.impl });
    expect(board.urls.filter((url) => url.startsWith(DONE))).toEqual([DONE]);
  });

  describe("on a company of 5,000 done tasks agents gave themselves", () => {
    const DONE = `/api/companies/${COMPANY}/issues?status=done&sortField=updated&sortDir=desc&limit=500&view=index`;
    const steps = (urls: string[]) => urls.filter((url) => url.startsWith(DONE));
    const now = Date.now();
    const agentsOwn: CoreIssue[] = Array.from({ length: 5000 }, (_, i) => {
      const at = new Date(now - (i + 1) * 60_000).toISOString();
      return { id: `own-${i}`, identifier: `BAP-${i + 10}`, title: `Own task ${i}`, status: "done", assigneeAgentId: "a1", createdByAgentId: "a2", hiddenAt: null, createdAt: at, updatedAt: at, completedAt: at };
    });
    /** A task a person gave an agent, finished just after the `after`th newest of the agents' own. */
    const givenAfter = (after: number): CoreIssue => {
      const at = new Date(now - (after + 1) * 60_000 - 30_000).toISOString();
      return { id: `given-${after}`, identifier: "BAP-2", title: "First task", status: "done", assigneeAgentId: "a1", createdByUserId: "u1", hiddenAt: null, createdAt: at, updatedAt: at, completedAt: at };
    };

    it("looks at most four pages (2,000 tasks) deep for the step, then only at the newest page, and shows it not yet done, as the 500 did", async () => {
      // The one task a person gave an agent is 3,000 deep: past where Home looks.
      const first = await home([...agentsOwn, givenAfter(3000)]);
      expect(first.view.steps.seenThrough).toBe(false);
      expect(steps(first.urls)).toEqual([DONE, `${DONE}&offset=500`, `${DONE}&offset=1000`, `${DONE}&offset=1500`]);
      const next = core([...agentsOwn, givenAfter(3000)]);
      await loadHomeSeenThrough(AS_U1, first.snapshot, { fetchImpl: next.impl });
      expect(steps(next.urls)).toEqual([DONE]);
    });

    it("keeps how far it got when a page fails midway, and goes on from there", async () => {
      const tasks = [...agentsOwn, givenAfter(1200)];
      let failing: string | null = `${DONE}&offset=1000`;
      const urls: string[] = [];
      const impl = (async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url === failing) {
          failing = null;
          return new Response(JSON.stringify({ error: "Database unavailable" }), { status: 500, headers: { "Content-Type": "application/json" } });
        }
        return answerIssueList(url, tasks) ?? new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch;
      const snapshot = await loadBoardSnapshot(AS_U1, { fetchImpl: impl });
      await expect(loadHomeSeenThrough(AS_U1, snapshot, { fetchImpl: impl })).rejects.toThrow(/Database unavailable/);
      expect(steps(urls)).toEqual([DONE, `${DONE}&offset=500`, `${DONE}&offset=1000`]);
      urls.length = 0;
      // The newest page again, then on from 1,000 (50 back, for tasks that moved up meanwhile), not from 500.
      const rows = await loadHomeSeenThrough(AS_U1, snapshot, { fetchImpl: impl });
      expect(steps(urls)).toEqual([DONE, `${DONE}&offset=950`]);
      expect(rows.map((row) => row.id)).toContain("given-1200");
      expect(homeSeenThrough(AS_U1)).toBe(true);
    });
  });

  it("homeHistoryNeeds asks for nothing when the snapshot holds every task", () => {
    const complete: BoardSnapshot = { issues: [], approvals: [], approvalsHidden: false, openCapped: false, completeAfter: null };
    expect(homeHistoryNeeds(complete, Date.now(), true)).toEqual({ week: false, seenThrough: false });
    const recent: BoardSnapshot = { ...complete, completeAfter: Date.now() - DAY };
    expect(homeHistoryNeeds(recent, Date.now(), true)).toEqual({ week: true, seenThrough: true });
    expect(homeHistoryNeeds({ ...recent, completeAfter: Date.now() - 8 * DAY }, Date.now(), false)).toEqual({ week: false, seenThrough: false });
  });

  describe("for a person the core filters row by row", () => {
    /**
     * A need-to-know company of 116 tasks agents made and touched in the last two days, `othersGiven`
     * tasks another person gave agents and saw done, and Pat's four: open and quiet, done 9 and 9.5
     * days ago, and cancelled 3 days ago. Pat may see only her own.
     */
    const patsCompany = (othersGiven: number): CoreIssue[] => {
      const at = (ms: number) => new Date(Date.now() - ms).toISOString();
      const rows: CoreIssue[] = [];
      for (let i = 0; i < 116; i++) {
        const status = i % 10 < 7 ? "done" : "todo";
        rows.push({ id: `b${i}`, identifier: `C-${i}`, title: `Busy ${i}`, status, assigneeAgentId: i % 2 ? "a1" : "a2", createdByAgentId: "a1", originKind: "manual", hiddenAt: null, createdAt: at((i + 1) * 20 * 60_000), updatedAt: at((i + 1) * 20 * 60_000), completedAt: status === "done" ? at((i + 1) * 20 * 60_000) : null });
      }
      for (let i = 0; i < othersGiven; i++) {
        rows.push({ id: `o${i}`, identifier: `O-${i}`, title: `Other's ${i}`, status: "done", assigneeAgentId: "a1", createdByUserId: "u-other", originKind: "manual", hiddenAt: null, createdAt: at(2 * DAY + i * 60_000), updatedAt: at(2 * DAY + i * 60_000), completedAt: at(2 * DAY + i * 60_000) });
      }
      rows.push(
        { id: "p1", identifier: "C-901", title: "Pat: open, quiet", status: "todo", assigneeAgentId: "a1", createdByUserId: "u-pat", originKind: "manual", hiddenAt: null, createdAt: daysAgo(25), updatedAt: daysAgo(20) },
        { id: "p2", identifier: "C-902", title: "Pat: done 9 days ago", status: "done", assigneeAgentId: "a1", createdByUserId: "u-pat", originKind: "manual", hiddenAt: null, createdAt: daysAgo(12), updatedAt: daysAgo(9), completedAt: daysAgo(9) },
        { id: "p3", identifier: "C-903", title: "Pat: done 9.5 days ago", status: "done", assigneeAgentId: "a2", createdByUserId: "u-pat", originKind: "manual", hiddenAt: null, createdAt: daysAgo(12), updatedAt: daysAgo(9.5), completedAt: daysAgo(9.5) },
        { id: "p4", identifier: "C-904", title: "Pat: cancelled 3 days ago", status: "cancelled", assigneeAgentId: "a2", createdByUserId: "u-pat", originKind: "manual", hiddenAt: null, createdAt: daysAgo(5), updatedAt: daysAgo(3) },
      );
      return rows;
    };
    const pats = (issue: CoreIssue) => issue.createdByUserId === "u-pat";

    it("shows all four of Pat's tasks under the latest updates and her step done, as the newest 500 did", async () => {
      for (const othersGiven of [0, 60]) {
        for (const stepsShown of [true, false]) {
          _resetBoardData();
          const { view } = await home(patsCompany(othersGiven), stepsShown, pats);
          expect(view.updates.map((update) => update.identifier).sort(), `${othersGiven} others, strip ${stepsShown ? "shown" : "hidden"}`).toEqual(["C-901", "C-902", "C-903", "C-904"]);
          expect(view.steps.seenThrough).toBe(true);
          expect(view.doneThisWeek).toBe(0);
        }
      }
    });

    it("reads the newest 500 once the core does not say whether more follow, and keeps reading them for that person until it does", async () => {
      const FILTERED = `/api/companies/${COMPANY}/issues?sortField=updated&sortDir=desc&limit=500&view=index`;
      const answers: Answers = { [OPEN]: { body: [ISSUE] }, [RECENT]: { body: [] }, [FILTERED]: { body: [ISSUE] }, [APPROVALS]: { status: 403, body: { error: "Forbidden" } } };
      const board = fakeFetch(answers);
      await loadBoardSnapshot(AS_U1, { fetchImpl: board.impl });
      expect(board.urls()).toEqual([OPEN, RECENT, APPROVALS, FILTERED]);
      // The next read goes straight to the 500, and the next person's starts again from 50.
      await loadBoardSnapshot(AS_U1, { fetchImpl: board.impl, fresh: true });
      expect(board.urls().slice(4)).toEqual([OPEN, FILTERED, APPROVALS]);
      await loadBoardSnapshot(AS_U2, { fetchImpl: board.impl });
      expect(board.urls().slice(7)).toEqual([OPEN, RECENT, APPROVALS, FILTERED]);
      // Once the core says again (the person may now see the whole company), back to 50.
      answers[FILTERED] = { body: [ISSUE], more: true };
      await loadBoardSnapshot(AS_U2, { fetchImpl: board.impl, fresh: true });
      answers[RECENT] = { body: [ISSUE], more: false };
      expect((await loadBoardSnapshot(AS_U2, { fetchImpl: board.impl, fresh: true })).completeAfter).toBeNull();
      expect(board.urls().slice(11)).toEqual([OPEN, FILTERED, APPROVALS, OPEN, RECENT, APPROVALS]);
    });
  });

  it("reads an agent's own tasks and those it created for its profile, as the person, and forgets them for the next person", async () => {
    const board = core([...busyCompany(600, ["a1", "a2"]), stale]);
    const rows = await loadAgentTasks({ ...AS_U1, agentId: "a2" }, { fetchImpl: board.impl });
    expect(board.urls).toEqual([`/api/companies/${COMPANY}/issues?participantAgentId=a2&sortField=updated&sortDir=desc&limit=1000&view=index`]);
    expect(rows.map((row) => row.id)).toContain("i-stale");
    // busyCompany has a1 create every task.
    expect(rows).toHaveLength(301);
    expect((await loadAgentTasks({ ...AS_U1, agentId: "a1" }, { fetchImpl: board.impl })).length).toBe(600);
  });
});
