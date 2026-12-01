// @vitest-environment happy-dom
// useBusy is the Apps plugin's tests/unit/ui-double-submit.spec.tsx case; useStableAction,
// useCompanyNavigation and ensureStyles are new tests of what the copies did.
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostNavigation, PluginActionFn } from "@paperclipai/plugin-sdk/ui";
import { ensureStyles, useBusy, useCompanyNavigation, useStableAction } from "../src/ui/index.js";

type BridgeGlobal = typeof globalThis & { __paperclipPluginBridge__?: { sdkUi?: Record<string, unknown> }; IS_REACT_ACT_ENVIRONMENT?: boolean };

/** What the fake host's `usePluginAction` was asked for and called with. */
let calls: Array<{ key: string; render: number; params: unknown }>;
let renders: number;
let companyPrefix: string | null;
let pathname: string;
let hrefs: string[];

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  calls = [];
  renders = 0;
  companyPrefix = "acme";
  pathname = "/acme/dashboard";
  hrefs = [];
  (globalThis as BridgeGlobal).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as BridgeGlobal).__paperclipPluginBridge__ = {
    sdkUi: {
      // A new function on every render, which the host is free to do (ruling P1-R15).
      usePluginAction: (key: string) => {
        const render = renders;
        return async (params?: Record<string, unknown>) => {
          calls.push({ key, render, params });
          return { key, render };
        };
      },
      useHostContext: () => ({ companyId: "c1", companyPrefix, projectId: null, entityId: null, entityType: null, userId: "u1" }),
      useHostLocation: () => ({ pathname, search: "", hash: "" }),
      useHostNavigation: () => ({
        resolveHref: (to: string) => { hrefs.push(to); return `host:${to}`; },
        navigate: (to: string) => { hrefs.push(`navigate ${to}`); },
        linkProps: (to: string) => ({ href: `host:${to}`, onClick: () => {} }),
      }),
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

describe("useBusy", () => {
  it("runs one call at a time: a second run while one is pending returns undefined without calling", async () => {
    let api!: ReturnType<typeof useBusy>;
    function Probe() { api = useBusy(); return null; }
    await act(async () => root.render(createElement(Probe)));
    let finish!: (value: string) => void;
    let count = 0;
    let first!: Promise<string | undefined>;
    let second!: Promise<string | undefined>;
    await act(async () => {
      first = api.run(() => { count += 1; return new Promise<string>((resolve) => { finish = resolve; }); });
      second = api.run(async () => { count += 1; return "again"; });
    });
    expect(await second).toBeUndefined();
    expect(count).toBe(1);
    expect(api.busy).toBe(true);
    await act(async () => { finish("done"); });
    expect(await first).toBe("done");
    expect(api.busy).toBe(false);
    // Free again afterwards, and also after a call that throws.
    await act(async () => { await expect(api.run(async () => { throw new Error("no"); })).rejects.toThrow("no"); });
    expect(await api.run(async () => "third")).toBe("third");
  });
});

describe("useStableAction", () => {
  it("keeps one function across renders, though the host makes a new one each time", async () => {
    const seen: PluginActionFn[] = [];
    function Probe({ n }: { n: number }) {
      renders += 1;
      seen.push(useStableAction("files.list"));
      return createElement("span", null, String(n));
    }
    await act(async () => root.render(createElement(Probe, { n: 1 })));
    await act(async () => root.render(createElement(Probe, { n: 2 })));
    await act(async () => root.render(createElement(Probe, { n: 3 })));
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(new Set(seen).size).toBe(1);
  });

  it("calls the action of the latest render, with the caller's params and answer", async () => {
    let action!: PluginActionFn;
    function Probe({ n }: { n: number }) {
      renders += 1;
      action = useStableAction("files.read");
      return createElement("span", null, String(n));
    }
    await act(async () => root.render(createElement(Probe, { n: 1 })));
    await act(async () => root.render(createElement(Probe, { n: 2 })));
    const answer = await action({ path: "a.txt" });
    expect(calls).toEqual([{ key: "files.read", render: renders, params: { path: "a.txt" } }]);
    expect(answer).toEqual({ key: "files.read", render: renders });
  });

  it("does not re-run an effect that lists it", async () => {
    let runs = 0;
    function Probe({ n }: { n: number }) {
      renders += 1;
      const load = useStableAction("files.list");
      useEffect(() => { runs += 1; void load({}); }, [load]);
      return createElement("span", null, String(n));
    }
    await act(async () => root.render(createElement(Probe, { n: 1 })));
    await act(async () => root.render(createElement(Probe, { n: 2 })));
    await act(async () => root.render(createElement(Probe, { n: 3 })));
    expect(runs).toBe(1);
    expect(calls).toHaveLength(1);
  });
});

describe("useCompanyNavigation", () => {
  async function navigation(): Promise<HostNavigation> {
    let nav!: HostNavigation;
    function Probe() { nav = useCompanyNavigation(); return null; }
    await act(async () => root.render(createElement(Probe)));
    return nav;
  }

  it("leaves links alone where the host knows the company", async () => {
    const nav = await navigation();
    expect(nav.resolveHref("/team/a1")).toBe("host:/team/a1");
  });

  it("adds the company prefix from the URL where the host has none (the Dashboard's widgets)", async () => {
    companyPrefix = null;
    const nav = await navigation();
    expect(nav.resolveHref("/team/a1")).toBe("host:/acme/team/a1");
    expect(nav.linkProps("/team/a1").href).toBe("host:/acme/team/a1");
    nav.navigate("/inbox");
    expect(hrefs).toContain("navigate /acme/inbox");
  });

  it("does not prefix a link that has it already, a protocol-relative one or a relative one", async () => {
    companyPrefix = null;
    const nav = await navigation();
    expect(nav.resolveHref("/acme/team/a1")).toBe("host:/acme/team/a1");
    expect(nav.resolveHref("//elsewhere/x")).toBe("host://elsewhere/x");
    expect(nav.resolveHref("team/a1")).toBe("host:team/a1");
  });

  it("takes no prefix from a URL of one segment", async () => {
    companyPrefix = null;
    pathname = "/dashboard";
    const nav = await navigation();
    expect(nav.resolveHref("/team/a1")).toBe("host:/team/a1");
  });
});

describe("ensureStyles", () => {
  it("adds the stylesheet once, under its id", () => {
    ensureStyles("kit-test-styles", ".a { color: red; }");
    ensureStyles("kit-test-styles", ".b { color: blue; }");
    const styles = document.head.querySelectorAll("#kit-test-styles");
    expect(styles).toHaveLength(1);
    expect(styles[0]!.textContent).toBe(".a { color: red; }");
    styles[0]!.remove();
  });

  it("writes to the document it is given, and does nothing without one", () => {
    const other = document.implementation.createHTMLDocument("other");
    ensureStyles("kit-other", ".c {}", other);
    expect(other.getElementById("kit-other")?.textContent).toBe(".c {}");
    expect(document.getElementById("kit-other")).toBeNull();
    expect(() => ensureStyles("kit-none", ".d {}", undefined)).not.toThrow();
  });
});
