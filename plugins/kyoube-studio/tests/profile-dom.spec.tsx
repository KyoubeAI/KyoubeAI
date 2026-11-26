// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProfileAgentLike } from "../src/profile.js";
import { AgentProfilePage, StudioTeam } from "../src/ui/index.js";
import { _resetBoardData } from "../src/ui/board-data.js";

type BridgeGlobal = typeof globalThis & { __paperclipPluginBridge__?: { sdkUi?: Record<string, unknown> }; IS_REACT_ACT_ENVIRONMENT?: boolean };
(globalThis as BridgeGlobal).IS_REACT_ACT_ENVIRONMENT = true;

const context = { companyId: "c1", companyPrefix: "BAP", projectId: null, entityId: null, entityType: null, userId: "u1" };
const WRITER: ProfileAgentLike = { id: "a1", name: "Writer", urlKey: "writer", title: null, role: "general", icon: "sparkles", status: "idle", lastHeartbeatAt: null };
const realFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLElement | null = null;

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
/** The worker reads the profile asked the host to read again, in order. */
let refreshed: string[] = [];

function mount(pathname = "/BAP/team/writer", access: Record<string, unknown> | null = null) {
  (globalThis as BridgeGlobal).__paperclipPluginBridge__ = {
    sdkUi: {
      useHostContext: () => context,
      useHostLocation: () => ({ pathname, search: "", hash: "" }),
      useHostNavigation: () => ({ resolveHref: (to: string) => `/BAP${to}`, navigate: () => {}, linkProps: (to: string) => ({ href: `/BAP${to}`, onClick: () => {} }) }),
      usePluginData: (key: string) => ({ data: key === "agent" ? { found: true, agent: WRITER, agents: [WRITER] } : key === "agent-access" ? access : { agents: [WRITER] }, loading: false, error: null, refresh: () => { refreshed.push(key); } }),
      usePluginToast: () => () => null,
      usePluginAction: () => async () => ({}),
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    return url.includes("/issues?") || url.includes("/approvals?") ? answer([]) : answer({});
  }) as typeof fetch;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  return act(async () => { root!.render(createElement(AgentProfilePage as never, { context } as never)); });
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  root = null;
  host = null;
  delete (globalThis as BridgeGlobal).__paperclipPluginBridge__;
  globalThis.fetch = realFetch;
  _resetBoardData();
  refreshed = [];
  vi.useRealTimers();
});

/**
 * The sidebar's roster on the page, then the profile opened: the worker's `agent` read is still in
 * flight (null data) unless `agentLands`, and its `agent-access` read always is. Returns every URL the
 * browser fetched and every worker read the views asked for, with its params.
 */
async function openFromSidebar(agentLands = false) {
  const urls: string[] = [];
  const reads: Array<{ key: string; params: Record<string, unknown> | undefined }> = [];
  const pending = { data: null, loading: true, error: null, refresh: () => {} };
  const roster = { data: { agents: [WRITER] }, loading: false, error: null, refresh: () => {} };
  const agent = { data: { found: true, agent: WRITER, agents: [WRITER] }, loading: false, error: null, refresh: () => {} };
  (globalThis as BridgeGlobal).__paperclipPluginBridge__ = {
    sdkUi: {
      useHostContext: () => context,
      useHostLocation: () => ({ pathname: "/BAP/team/writer", search: "", hash: "" }),
      useHostNavigation: () => ({ resolveHref: (to: string) => `/BAP${to}`, navigate: () => {}, linkProps: (to: string) => ({ href: `/BAP${to}`, onClick: () => {} }) }),
      usePluginData: (key: string, params?: Record<string, unknown>) => {
        reads.push({ key, params });
        return key === "agents" ? roster : key === "agent" && agentLands ? agent : pending;
      },
      usePluginToast: () => () => null,
      usePluginAction: () => async () => ({}),
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(StudioTeam as never, { context } as never)); });
  await settle();
  await act(async () => { root!.render(createElement("div", null, createElement(StudioTeam as never, { context } as never), createElement(AgentProfilePage as never, { context } as never))); });
  await settle();
  return { urls, reads };
}

describe("the agent profile, in a browser", () => {
  it("reads the agent's tasks beside the worker's agent read when the sidebar already knows its id", async () => {
    const { urls } = await openFromSidebar();
    expect(urls).toContain("/api/companies/c1/issues?participantAgentId=a1&sortField=updated&sortDir=desc&limit=1000&view=index");
  });

  it("starts its permissions read with them, before the agent read lands", async () => {
    const { reads } = await openFromSidebar();
    const access = reads.filter((read) => read.key === "agent-access");
    expect(access.length).toBeGreaterThan(0);
    // Only ever for the agent: never asked before its id is known.
    expect(access.every((read) => read.params?.agentId === "a1")).toBe(true);
  });

  it("keeps the permission panel's place while its read is in flight", async () => {
    await openFromSidebar(true);
    const panel = host!.querySelector('section[aria-label="Permissions"]');
    expect(panel?.getAttribute("aria-busy")).toBe("true");
    expect(panel?.querySelector('[role="switch"]')).toBeNull();
  });

  it("keeps the Assign form open, with what was typed, when the duty switch is flipped", async () => {
    await mount();
    await settle();
    const assign = [...host!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Assign task") && button.getAttribute("aria-expanded") !== null)!;
    await act(async () => { assign.click(); });
    const title = host!.querySelector<HTMLInputElement>("#ks-assign-title")!;
    expect(title).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(title, "Draft the launch post");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host!.querySelector<HTMLButtonElement>('[role="switch"]')!.click(); });
    await settle();
    expect(host!.querySelector<HTMLInputElement>("#ks-assign-title")?.value).toBe("Draft the launch post");
  });

  it("reads its permissions when it opens and after a change there, not on every poll", async () => {
    vi.useFakeTimers();
    await mount("/BAP/team/writer", { canChangeAgents: false, canManage: true, askLevel: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
    // Three polls of the agent; its permissions are not read again.
    expect(refreshed.filter((key) => key === "agent")).toHaveLength(3);
    expect(refreshed).not.toContain("agent-access");
    await act(async () => { host!.querySelector<HTMLButtonElement>('[aria-label="Can change agents"]')!.click(); });
    expect(refreshed.filter((key) => key === "agent-access")).toHaveLength(1);
  });
});
