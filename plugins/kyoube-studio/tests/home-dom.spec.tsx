// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProfileAgentLike } from "../src/profile.js";
import { StudioHome } from "../src/ui/index.js";
import { _resetBoardData } from "../src/ui/board-data.js";
import { answerIssueList, busyCompany, type CoreIssue } from "./fake-core.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const context = { companyId: "c1", companyPrefix: "BAP", projectId: null, entityId: null, entityType: null, userId: "u1" };
const AGENTS: { data: { agents: ProfileAgentLike[] }; loading: false; error: null; refresh: () => void } = {
  data: { agents: [{ id: "a1", name: "Writer", urlKey: "writer", title: null, icon: "sparkles", status: "idle", lastHeartbeatAt: null }, { id: "m1", name: "Manager", urlKey: "manager", title: null, icon: null, status: "idle", lastHeartbeatAt: null }] },
  loading: false,
  error: null,
  refresh: () => {},
};
const DAY = 24 * 60 * 60 * 1000;
const STALE: CoreIssue = { id: "i-stale", identifier: "BAP-7", title: "Waiting on the bank details", status: "blocked", assigneeAgentId: "m1", hiddenAt: null, createdAt: new Date(Date.now() - 90 * DAY).toISOString(), updatedAt: new Date(Date.now() - 60 * DAY).toISOString() };
const realFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLElement | null = null;
/** What the core holds now. */
let issues: CoreIssue[] = [];
/** How Home's further reads (the week's done tasks and the done tasks for its step) are answered: from `issues`, not yet (they stay in flight), or with a failure. */
let week: "answer" | "pending" | "fail" = "answer";
/** When set, the core filters the rows row by row for the person, keeping these (tests/fake-core.ts). */
let visible: ((issue: CoreIssue) => boolean) | undefined;
/** Every URL fetched, in order; and whether the snapshot's open-work read is held in flight. */
let urls: string[] = [];
let holdOpen = false;

async function mount() {
  (globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
    sdkUi: {
      useHostContext: () => context,
      useHostLocation: () => ({ pathname: "/BAP/dashboard", search: "", hash: "" }),
      useHostNavigation: () => ({ resolveHref: (to: string) => `/BAP${to}`, navigate: () => {}, linkProps: (to: string) => ({ href: `/BAP${to}`, onClick: () => {} }) }),
      usePluginData: () => AGENTS,
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (holdOpen && url.includes("status=backlog,")) return new Promise<Response>(() => {});
    if (url.includes("?status=done&")) {
      if (week === "pending") return new Promise<Response>(() => {});
      if (week === "fail") return new Response(JSON.stringify({ error: "Database unavailable" }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    return answerIssueList(url, issues, visible) ?? new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(StudioHome as never, { context } as never)); });
}

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(50); });
const text = () => host!.textContent ?? "";
const needsYou = () => host!.querySelector('[aria-label="Needs you"]')?.textContent ?? "";

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  root = null;
  host = null;
  delete (globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__;
  globalThis.fetch = realFetch;
  _resetBoardData();
  week = "answer";
  visible = undefined;
  urls = [];
  holdOpen = false;
  vi.useRealTimers();
});

describe("Home, in a browser, while its week is read", () => {
  it("reads the week beside the snapshot on first load, not after it", async () => {
    vi.useFakeTimers();
    issues = [...busyCompany(600, ["a1", "m1"]), STALE];
    holdOpen = true;
    await mount();
    await settle();
    expect(urls.some((url) => url.includes("status=done&updatedSince="))).toBe(true);
  });

  it("does not read the week again when the last snapshot of the company held all of it", async () => {
    vi.useFakeTimers();
    issues = [...busyCompany(30, ["a1", "m1"]), STALE];
    await mount();
    await settle();
    await act(async () => { root!.unmount(); });
    urls = [];
    root = createRoot(host!);
    await act(async () => { root!.render(createElement(StudioHome as never, { context } as never)); });
    await settle();
    expect(urls.filter((url) => url.includes("updatedSince="))).toEqual([]);
    expect(text()).toContain("your team finished 24 tasks this week");
  });

  it("shows what needs you and the team at once on a busy company, while its week is still read", async () => {
    vi.useFakeTimers();
    issues = [...busyCompany(600, ["a1", "m1"]), STALE];
    week = "pending";
    await mount();
    await settle();
    expect(needsYou()).toContain("Waiting on the bank details");
    expect(host!.querySelector('[aria-label="Your team right now"]')?.textContent).toContain("Writer");
    expect(text()).toContain("counting what your team finished this week");
    expect(text()).not.toContain("your team finished 0 tasks");
    // The newest 50 decide the latest updates already; the "See it through" step waits for its read.
    expect(host!.querySelector('[aria-label="Latest updates"]')?.textContent).toContain("Done: BAP-1000");
    expect(host!.querySelector('[aria-label="Getting started"]')?.textContent).toContain("Checking…");
  });

  it("holds the latest updates until the week lands when the snapshot cannot decide them", async () => {
    vi.useFakeTimers();
    // A person who may see three tasks of a busy company: the newest 500 hold only those.
    const mine = (id: string, hours: number): CoreIssue => ({ id, identifier: id.toUpperCase(), title: `Mine ${id}`, status: "done", assigneeAgentId: "a1", createdByUserId: "u1", hiddenAt: null, createdAt: new Date(Date.now() - (hours + 1) * 3_600_000).toISOString(), updatedAt: new Date(Date.now() - hours * 3_600_000).toISOString(), completedAt: new Date(Date.now() - hours * 3_600_000).toISOString() });
    issues = [...busyCompany(600, ["a1", "m1"]), mine("p-1", 1), mine("p-2", 2), mine("p-3", 3), STALE];
    visible = (issue) => issue.createdByUserId === "u1" || issue.id === STALE.id;
    week = "pending";
    await mount();
    await settle();
    expect(needsYou()).toContain("Waiting on the bank details");
    expect(host!.querySelector('[aria-label="Latest updates"]')?.textContent).toContain("Loading the latest updates…");
    week = "answer";
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await settle();
    expect(host!.querySelector('[aria-label="Latest updates"]')?.textContent).toContain("Done: P-1");
    expect(text()).toContain("your team finished 3 tasks this week");
  });

  it("keeps what needs you on screen when a quiet company gets busy and its week must be read for the first time", async () => {
    vi.useFakeTimers();
    issues = [...busyCompany(30, ["a1", "m1"]), STALE];
    week = "pending";
    await mount();
    await settle();
    expect(text()).toContain("your team finished 24 tasks this week");
    // 600 tasks touched since: the newest 50 no longer reach back a week, and nothing was kept for it.
    issues = [...busyCompany(600, ["a1", "m1"]), STALE];
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await settle();
    expect(needsYou()).toContain("Waiting on the bank details");
    expect(text()).toContain("counting what your team finished this week");
  });

  it("says the week could not be counted when its read fails, and still shows what needs you", async () => {
    vi.useFakeTimers();
    issues = [...busyCompany(600, ["a1", "m1"]), STALE];
    week = "fail";
    await mount();
    await settle();
    expect(needsYou()).toContain("Waiting on the bank details");
    expect(text()).toContain("couldn’t count what your team finished this week, retrying");
    expect(host!.querySelector('[aria-label="Getting started"]')?.textContent).toContain("Couldn’t check yet, retrying…");
    // Once a later read answers, the count is in.
    week = "answer";
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await settle();
    expect(text()).toContain("your team finished 480 tasks this week");
  });
});
