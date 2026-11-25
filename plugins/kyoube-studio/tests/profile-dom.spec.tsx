// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ProfileAgentLike } from "../src/profile.js";
import { AgentProfilePage } from "../src/ui/index.js";
import { _resetBoardData } from "../src/ui/board-data.js";

type BridgeGlobal = typeof globalThis & { __paperclipPluginBridge__?: { sdkUi?: Record<string, unknown> }; IS_REACT_ACT_ENVIRONMENT?: boolean };
(globalThis as BridgeGlobal).IS_REACT_ACT_ENVIRONMENT = true;

const context = { companyId: "c1", companyPrefix: "BAP", projectId: null, entityId: null, entityType: null, userId: "u1" };
const WRITER: ProfileAgentLike = { id: "a1", name: "Writer", urlKey: "writer", title: null, role: "general", icon: "sparkles", status: "idle", lastHeartbeatAt: null };
const realFetch = globalThis.fetch;
let root: Root | null = null;
let host: HTMLElement | null = null;

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

function mount(pathname = "/BAP/team/writer") {
  (globalThis as BridgeGlobal).__paperclipPluginBridge__ = {
    sdkUi: {
      useHostContext: () => context,
      useHostLocation: () => ({ pathname, search: "", hash: "" }),
      useHostNavigation: () => ({ resolveHref: (to: string) => `/BAP${to}`, navigate: () => {}, linkProps: (to: string) => ({ href: `/BAP${to}`, onClick: () => {} }) }),
      usePluginData: (key: string) => ({ data: key === "agent" ? { found: true, agent: WRITER, access: null } : { agents: [WRITER] }, loading: false, error: null, refresh: () => {} }),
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
});

describe("the agent profile, in a browser", () => {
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
});
