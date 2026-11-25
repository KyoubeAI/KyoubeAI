// @vitest-environment happy-dom
// tests/unit/ui-company-switch.spec.tsx
//
// Switching company with a Kyoube page open: the host re-renders the same page with a new
// `companyId` and does not remount it, so any state the page holds (an open source panel, a search
// box, a half-filled group, the last company's rows) would otherwise carry into the other company,
// and the person's next click would act on the new company with the old company's screen in front
// of them. Every page is keyed on the company, so a switch is a fresh mount.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppsPage } from "../../src/ui/apps/AppsPage.js";
import { DataAccessSettingsPage } from "../../src/ui/DataAccessSettingsPage.js";
import { DataPage } from "../../src/ui/DataPage.js";
import { GroupsSettingsPage } from "../../src/ui/groups/GroupsSettingsPage.js";
import { createFakeHost, type FakeHost } from "./helpers/ui-host.js";

let host: FakeHost;
let container: HTMLElement;
let root: Root;
/** Releases the answer a pending call is waiting on. */
let release: Array<() => void> = [];
const later = <T,>(value: T) => new Promise<T>((resolve) => { release.push(() => resolve(value)); });

beforeEach(() => {
  host = createFakeHost("c1");
  host.install();
  release = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  host.uninstall();
});

const render = (page: unknown) => act(async () => root.render(createElement(page as never, { context: host.context() } as never)));
const switchTo = async (page: unknown, companyId: string) => { host.companyId = companyId; await render(page); };
const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === label) ?? null;
async function click(element: HTMLElement | null) {
  if (!element) throw new Error("nothing to click");
  await act(async () => { element.click(); });
}
const text = () => container.textContent ?? "";

const field = { name: "title", displayName: "Title", description: null, kind: "text", required: false, options: {}, position: 0 };
const table = { name: "tickets", displayName: "Tickets", description: null, fields: [field], createdAt: "", updatedAt: "" };

describe("switching company with a page open", () => {
  it("restarts the app page: the open source panel closes and the app is asked for again as the new company", async () => {
    host.pathname = "/acme/app-artifact/triage";
    host.data["data.access"] = () => ({ level: "schema" });
    host.actions["apps.runtime"] = async () => { throw { code: "WORKER_ERROR", message: "not_found: app \"triage\" is not published" }; };
    host.actions["apps.get"] = async () => ({
      app: { slug: "triage", name: "Triage", description: null, icon: null, status: "published", currentVersion: 1, latestVersion: 1 },
      version: { version: 1, manifest: {}, source: "", notes: null, createdAt: "2026-10-05T00:00:00Z" },
    });
    await render(AppsPage);
    await click(button("Source & versions"));
    expect(container.querySelector("textarea")).not.toBeNull();
    host.actionCalls.length = 0;

    await switchTo(AppsPage, "c2");

    expect(container.querySelector("textarea")).toBeNull();
    expect(button("Source & versions")).not.toBeNull();
    const asked = host.actionCalls.filter((call) => call.action === "apps.runtime");
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((call) => call.companyId === "c2")).toBe(true);
  });

  it("empties the gallery instead of showing the last company's apps while the new list loads", async () => {
    host.data["data.access"] = () => ({ level: "read" });
    host.actions["apps.list"] = () => host.companyId === "c1" ? [{ slug: "crm", name: "Crm", description: null, icon: null, status: "published", currentVersion: 1, latestVersion: 1 }] : later([]);
    await render(AppsPage);
    expect(text()).toContain("Crm");

    await switchTo(AppsPage, "c2");

    expect(text()).not.toContain("Crm");
  });

  it("starts the Data page over: the search box and the selected table do not carry across", async () => {
    host.data["data.access"] = () => ({ level: "schema", hint: "" });
    host.data["data.tables"] = () => [table];
    host.data["data.rows"] = () => ({ rows: [] });
    host.data["data.count"] = () => ({ count: 0 });
    host.data["data.ai_cells"] = () => ({ provider: null, counts: {}, cells: {} });
    await render(DataPage);
    const search = () => container.querySelector<HTMLInputElement>('input[placeholder="Search…"]')!;
    await act(async () => {
      const box = search();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, "acme");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(search().value).toBe("acme");

    await switchTo(DataPage, "c2");

    expect(search().value).toBe("");
    const rows = host.dataCalls.filter((call) => call.name === "data.rows" && call.companyId === "c2");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((call) => call.params.companyId === "c2")).toBe(true);
  });

  it("empties Data access instead of showing the last company's agents", async () => {
    host.actions["groups.people_levels"] = () => [];
    host.actions["connections.status"] = () => ({ connections: [], problems: [], missing: [] });
    host.actions["connections.grants"] = () => ({ grants: [], agents: [] });
    host.actions["tasks.overview"] = () => [];
    host.actions["decisions.settings"] = () => ({ settings: { agents: false, columns: false, apps: false, guardrail: false, dailyCap: 10 }, provider: { configured: false, provider: null, model: null, keyResolves: false, problem: null }, usage: { used: 0, cap: 10 } });
    host.actions["data.grants"] = () => host.companyId === "c1"
      ? { settings: { defaultAgentLevel: "read", hardDelete: false }, grants: [], agents: [{ id: "a1", name: "Alice Agent", status: "idle" }] }
      : later({ settings: { defaultAgentLevel: "read", hardDelete: false }, grants: [], agents: [] });
    await render(DataAccessSettingsPage);
    expect(text()).toContain("Alice Agent");

    await switchTo(DataAccessSettingsPage, "c2");

    expect(text()).not.toContain("Alice Agent");
    const asked = host.actionCalls.filter((call) => call.action === "data.grants");
    expect(asked[asked.length - 1]!.companyId).toBe("c2");
  });

  it("closes the group being edited and empties the list when the company changes", async () => {
    host.actions["groups.list"] = () => host.companyId === "c1"
      ? { unlocked: true, groups: [{ id: "g1", name: "Sales", dataLevel: null, members: [], agents: [], apps: [], seesAll: false, projects: [] }], sync: null, visibility: { mode: "open", seesAll: [], restricted: [] } }
      : later({ unlocked: true, groups: [], sync: null, visibility: { mode: "open", seesAll: [], restricted: [] } });
    host.actions["groups.options"] = () => ({ members: [], agents: [], apps: [], projects: [] });
    await render(GroupsSettingsPage);
    await click(button("New group"));
    expect(container.querySelector("fieldset")).not.toBeNull();
    expect(text()).toContain("Sales");

    await switchTo(GroupsSettingsPage, "c2");

    expect(container.querySelector("fieldset")).toBeNull();
    expect(text()).not.toContain("Sales");
  });
});
