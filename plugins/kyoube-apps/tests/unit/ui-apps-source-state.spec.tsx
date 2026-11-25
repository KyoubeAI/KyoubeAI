// @vitest-environment happy-dom
// tests/unit/ui-apps-source-state.spec.tsx
//
// The Source & versions panel's editor state: what an unsaved edit does to Publish and Roll back,
// what a reload may overwrite, the version notes, double clicks, and whether saving a draft restarts
// the running app.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppsPage } from "../../src/ui/apps/AppsPage.js";
import { createFakeHost, type FakeHost } from "./helpers/ui-host.js";

let host: FakeHost;
let container: HTMLElement;
let root: Root;
let stored: { manifest: Record<string, unknown>; source: string };
let releaseUpdate: Array<() => void>;

beforeEach(() => {
  host = createFakeHost("c1");
  host.install();
  host.pathname = "/acme/app-artifact/triage";
  stored = { manifest: { name: "Triage" }, source: "<p>v3</p>" };
  releaseUpdate = [];
  host.data["data.access"] = () => ({ level: "schema" });
  host.actions["apps.runtime"] = async () => { throw { code: "WORKER_ERROR", message: "not_found: app \"triage\" is not published" }; };
  host.actions["apps.get"] = async () => ({
    app: { slug: "triage", name: "Triage", description: null, icon: null, status: "published", currentVersion: 2, latestVersion: 3 },
    version: { version: 3, manifest: stored.manifest, source: stored.source, notes: null, createdAt: "2026-10-05T00:00:00Z" },
  });
  host.actions["apps.update"] = (params) => new Promise((resolve) => {
    releaseUpdate.push(() => { stored = { manifest: params.manifest as Record<string, unknown>, source: String(params.source) }; resolve({}); });
  });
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
async function typeInto(element: HTMLTextAreaElement | HTMLInputElement, value: string) {
  await act(async () => {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const sourceBox = () => container.querySelectorAll<HTMLTextAreaElement>("textarea")[1]!;
const notesBox = () => container.querySelector<HTMLInputElement>('input[placeholder="version notes"]')!;
const flush = async () => { await act(async () => { await Promise.resolve(); }); };
const sent = (action: string) => host.actionCalls.filter((call) => call.action === action).map((call) => call.params);

async function openSource() {
  await act(async () => root.render(createElement(AppsPage as never, { context: host.context() } as never)));
  await click(button("Source & versions"));
}

describe("unsaved edits in the source panel", () => {
  it("disables Publish and Roll back with a hint until the draft is saved", async () => {
    await openSource();
    expect(button("Publish latest")!.disabled).toBe(false);
    expect(button("Roll back one version")!.disabled).toBe(false);

    await typeInto(sourceBox(), "<p>edited</p>");

    expect(button("Publish latest")!.disabled).toBe(true);
    expect(button("Roll back one version")!.disabled).toBe(true);
    expect(container.textContent).toContain("Save draft first");

    await typeInto(sourceBox(), "<p>v3</p>");
    expect(button("Publish latest")!.disabled).toBe(false);
    expect(container.textContent).not.toContain("Save draft first");
  });

  it("does not let a reload overwrite what was typed while a save was in flight", async () => {
    await openSource();
    await typeInto(sourceBox(), "<p>first</p>");
    await click(button("Save draft"));
    await typeInto(sourceBox(), "<p>first, then more</p>");
    await act(async () => { releaseUpdate.shift()!(); });
    await flush();

    expect(sourceBox().value).toBe("<p>first, then more</p>");
    expect(button("Publish latest")!.disabled).toBe(true);
  });

  it("shows the saved text and empties the version notes once a save has gone through", async () => {
    await openSource();
    await typeInto(notesBox(), "tidy the table");
    await typeInto(sourceBox(), "<p>saved</p>");
    await click(button("Save draft"));
    await act(async () => { releaseUpdate.shift()!(); });
    await flush();

    expect(sent("apps.update")[0]!.notes).toBe("tidy the table");
    expect(notesBox().value).toBe("");
    expect(sourceBox().value).toBe("<p>saved</p>");
    expect(button("Publish latest")!.disabled).toBe(false);
  });
});

describe("saving a draft while the app runs", () => {
  const running = { context: { companyId: "c1", app: { slug: "triage", name: "Triage", version: 2 }, tables: [] }, source: "<p>running</p>" };

  it("keeps the running app: the same frame stays mounted and the app is not asked for again", async () => {
    host.actions["apps.runtime"] = async () => running;
    await openSource();
    const frame = container.querySelector("iframe");
    expect(frame).not.toBeNull();
    const asked = sent("apps.runtime").length;

    await typeInto(sourceBox(), "<p>draft</p>");
    await click(button("Save draft"));
    await act(async () => { releaseUpdate.shift()!(); });
    await flush();

    expect(sent("apps.update").length).toBe(1);
    expect(container.querySelector("iframe")).toBe(frame);
    expect(sent("apps.runtime").length).toBe(asked);
  });

  it("refreshes the app after a publish without taking the frame down while it loads", async () => {
    host.actions["apps.runtime"] = async () => running;
    host.actions["apps.publish_preview"] = async () => ({ version: 3, changed: true, provider: null, available: true, sets: [] });
    host.actions["apps.publish"] = async () => ({});
    await openSource();
    const frame = container.querySelector("iframe");
    const asked = sent("apps.runtime").length;

    await click(button("Publish latest"));
    await flush();

    expect(sent("apps.publish").length).toBe(1);
    expect(sent("apps.runtime").length).toBe(asked + 1);
    expect(container.querySelector("iframe")).toBe(frame);
  });
});
