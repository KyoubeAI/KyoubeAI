// @vitest-environment happy-dom
// Ruling P1-R15: the host does not promise the same action function on every render. The chip
// takes license.status through useStableAction, so a host that hands out a new function each
// render does not make it ask for the status again on every render.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { licenseStatus } from "@kyoube/license";
import { LicenceChip } from "../src/ui/LicenceChip.js";
import type { LicenceView } from "../src/shared.js";

type BridgeGlobal = typeof globalThis & { __paperclipPluginBridge__?: { sdkUi?: Record<string, unknown> }; IS_REACT_ACT_ENVIRONMENT?: boolean };

const atLimit: LicenceView = {
  visible: true,
  status: licenseStatus({ key: null, instanceId: "inst-1", userCount: 5, now: new Date("2026-10-03T00:00:00Z"), trustedKeys: {} }),
  instanceId: "inst-1",
  snapshotAt: "2026-10-03T11:59:00.000Z",
  users: [],
};

let container: HTMLElement;
let root: Root;
let statusCalls: number;

beforeEach(() => {
  statusCalls = 0;
  (globalThis as BridgeGlobal).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as BridgeGlobal).__paperclipPluginBridge__ = {
    sdkUi: {
      useHostContext: () => ({ companyId: "c1", companyPrefix: "acme", userId: "u1" }),
      useHostNavigation: () => ({ resolveHref: (to: string) => `/acme${to}`, navigate: () => {}, linkProps: (to: string) => ({ href: `/acme${to}`, onClick: () => {} }) }),
      // A new function on every render. Bounded, so a chip that asks on every render stops instead of looping for ever.
      usePluginAction: () => async () => (++statusCalls > 5 ? new Promise(() => {}) : atLimit),
    },
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (globalThis as BridgeGlobal).__paperclipPluginBridge__;
});

describe("LicenceChip with a host that makes a new action function on every render", () => {
  it("asks for the status once, shows the chip, and does not ask again on a render that changes nothing", async () => {
    await act(async () => root.render(createElement(LicenceChip, {})));
    await act(async () => root.render(createElement(LicenceChip, {})));
    expect(container.textContent).toContain("Users 5/5");
    expect(statusCalls).toBe(1);
  });
});
