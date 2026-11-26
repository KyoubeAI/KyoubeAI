// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProfileAgentLike } from "../src/profile.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const builds = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/profile.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/profile.js")>();
  return { ...real, buildProfile: (...args: Parameters<typeof real.buildProfile>) => { builds.count += 1; return real.buildProfile(...args); } };
});
const { AgentProfilePage } = await import("../src/ui/index.js");
const { _resetBoardData } = await import("../src/ui/board-data.js");

const context = { companyId: "c1", companyPrefix: "BAP", projectId: null, entityId: null, entityType: null, userId: "u1" };
const WRITER: ProfileAgentLike = { id: "a1", name: "Writer", urlKey: "writer", title: null, role: "general", icon: "sparkles", status: "running", lastHeartbeatAt: null };
const TASK = { id: "i1", identifier: "BAP-1", title: "Three posts", status: "in_progress", assigneeAgentId: "a1", executionRunId: "run-1", hiddenAt: null, updatedAt: new Date().toISOString() };
const NOTE = { body: "Drafted post 1 of 3", authorAgentId: "a1", createdAt: new Date().toISOString() };
const AGENT_READ = { data: { found: true, agent: WRITER, agents: [WRITER] }, loading: false, error: null, refresh: () => {} };
const NO_READ = { data: null, loading: false, error: null, refresh: () => {} };
const realFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  root = null;
  host = null;
  delete (globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__;
  globalThis.fetch = realFetch;
  _resetBoardData();
});

describe("the agent profile's model", () => {
  it("is built once when the agent and its tasks are in, and not again when the notes land", async () => {
    (globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
      sdkUi: {
        useHostContext: () => context,
        useHostLocation: () => ({ pathname: "/BAP/team/writer", search: "", hash: "" }),
        useHostNavigation: () => ({ resolveHref: (to: string) => `/BAP${to}`, navigate: () => {}, linkProps: (to: string) => ({ href: `/BAP${to}`, onClick: () => {} }) }),
        // The host keeps an answer as state: the same object on every render until the next read.
        usePluginData: (key: string) => (key === "agent" ? AGENT_READ : NO_READ),
        usePluginToast: () => () => null,
        usePluginAction: () => async () => ({}),
      },
    };
    let notes: () => void = () => {};
    const notesIn = new Promise<void>((resolve) => { notes = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/comments")) { await notesIn; return answer([NOTE]); }
      return answer(url.includes("/issues?") ? [TASK] : []);
    }) as typeof fetch;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(createElement(AgentProfilePage as never, { context } as never)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(host.textContent).toContain("Three posts");
    expect(builds.count).toBe(1);
    notes();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(host.textContent).toContain("Drafted post 1 of 3");
    expect(builds.count).toBe(1);
  });
});
