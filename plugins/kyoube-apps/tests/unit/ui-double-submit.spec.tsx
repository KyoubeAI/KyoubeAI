// @vitest-environment happy-dom
// tests/unit/ui-double-submit.spec.tsx
//
// Two clicks in the same tick (a double click, or a tap that fires twice) on a button that writes:
// the second one must not send a second request, whatever state the first has reached.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppsPage } from "../../src/ui/apps/AppsPage.js";
import { DataPage } from "../../src/ui/DataPage.js";
import { GroupsSettingsPage } from "../../src/ui/groups/GroupsSettingsPage.js";
import { useBusy } from "../../src/ui/use-busy.js";
import { createFakeHost, type FakeHost } from "./helpers/ui-host.js";

let host: FakeHost;
let container: HTMLElement;
let root: Root;
const pending = <T,>(value: T) => new Promise<T>(() => { void value; });

const field = { name: "title", displayName: "Title", description: null, kind: "text", required: false, options: {}, position: 0 };
const table = { name: "tickets", displayName: "Tickets", description: null, fields: [field], createdAt: "", updatedAt: "" };

beforeEach(() => {
  host = createFakeHost("c1");
  host.install();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  host.uninstall();
});

const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === label) ?? null;
async function click(element: HTMLElement | null) {
  if (!element) throw new Error("nothing to click");
  await act(async () => { element.click(); });
}
/** Two clicks with no render between them. */
async function clickTwice(element: HTMLElement | null) {
  if (!element) throw new Error("nothing to click");
  await act(async () => { element.click(); element.click(); });
}
async function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const count = (action: string) => host.actionCalls.filter((call) => call.action === action).length;

async function mountData() {
  host.data["data.access"] = () => ({ level: "schema", hint: "" });
  host.data["data.tables"] = () => [table];
  host.data["data.rows"] = () => ({ rows: [] });
  host.data["data.count"] = () => ({ count: 0 });
  host.data["data.ai_cells"] = () => ({ provider: null, counts: {}, cells: {} });
  await act(async () => root.render(createElement(DataPage as never, { context: host.context() } as never)));
}

describe("useBusy", () => {
  it("runs one call at a time: a second run while one is pending returns undefined without calling", async () => {
    let api!: ReturnType<typeof useBusy>;
    function Probe() { api = useBusy(); return null; }
    await act(async () => root.render(createElement(Probe)));
    let finish!: (value: string) => void;
    let calls = 0;
    let first!: Promise<string | undefined>;
    let second!: Promise<string | undefined>;
    await act(async () => {
      first = api.run(() => { calls += 1; return new Promise<string>((resolve) => { finish = resolve; }); });
      second = api.run(async () => { calls += 1; return "again"; });
    });
    expect(await second).toBeUndefined();
    expect(calls).toBe(1);
    expect(api.busy).toBe(true);
    await act(async () => { finish("done"); });
    expect(await first).toBe("done");
    expect(api.busy).toBe(false);
    // Free again afterwards, and also after a call that throws.
    await act(async () => { await expect(api.run(async () => { throw new Error("no"); })).rejects.toThrow("no"); });
    expect(await api.run(async () => "third")).toBe("third");
  });
});

describe("double clicks on a write", () => {
  it("Insert sends one row", async () => {
    host.actions["data.insert"] = () => pending({});
    await mountData();
    await click(button("+ Row"));
    await clickTwice(button("Insert"));
    expect(count("data.insert")).toBe(1);
  });

  it("Create table sends one table", async () => {
    host.actions["data.create_table"] = () => pending({});
    await mountData();
    await click(button("+ Table"));
    await typeInto(container.querySelector<HTMLInputElement>('input[placeholder="table_name"]')!, "orders");
    await clickTwice(button("Create"));
    expect(count("data.create_table")).toBe(1);
  });

  it("Add field sends one field", async () => {
    host.actions["data.add_field"] = () => pending({});
    await mountData();
    await click(button("+ Field"));
    await typeInto(container.querySelector<HTMLInputElement>('input[placeholder="field_name"]')!, "status");
    await clickTwice(button("Add"));
    expect(count("data.add_field")).toBe(1);
  });

  it("Save draft sends one draft", async () => {
    host.pathname = "/acme/app-artifact/triage";
    host.data["data.access"] = () => ({ level: "schema" });
    host.actions["apps.runtime"] = async () => { throw { code: "WORKER_ERROR", message: "not_found: app \"triage\" is not published" }; };
    host.actions["apps.get"] = async () => ({
      app: { slug: "triage", name: "Triage", description: null, icon: null, status: "published", currentVersion: 2, latestVersion: 3 },
      version: { version: 3, manifest: {}, source: "", notes: null, createdAt: "2026-10-05T00:00:00Z" },
    });
    host.actions["apps.update"] = () => pending({});
    await act(async () => root.render(createElement(AppsPage as never, { context: host.context() } as never)));
    await click(button("Source & versions"));
    await clickTwice(button("Save draft"));
    expect(count("apps.update")).toBe(1);
  });

  it("the Groups save sends one group", async () => {
    host.actions["groups.list"] = () => ({ unlocked: true, groups: [], sync: null, visibility: { mode: "open", seesAll: [], restricted: [] } });
    host.actions["groups.options"] = () => ({ members: [], agents: [], apps: [], projects: [] });
    host.actions["groups.save"] = () => pending({});
    await act(async () => root.render(createElement(GroupsSettingsPage as never, { context: host.context() } as never)));
    await click(button("New group"));
    await typeInto(container.querySelector<HTMLInputElement>("input[maxlength]")!, "Sales");
    await clickTwice(button("Save"));
    expect(count("groups.save")).toBe(1);
  });
});
