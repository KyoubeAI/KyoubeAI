// @vitest-environment happy-dom
// tests/unit/ui-data-page.spec.tsx
//
// The Data page's table view, in a DOM, against a fake host whose `usePluginData` refetches on the
// host's own key (see helpers/ui-host.ts).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DataPage } from "../../src/ui/DataPage.js";
import { createFakeHost, type FakeHost } from "./helpers/ui-host.js";

let host: FakeHost;
let container: HTMLElement;
let root: Root;

const field = { name: "title", displayName: "Title", description: null, kind: "text", required: false, options: {}, position: 0 };
const table = { name: "tickets", displayName: "Tickets", description: null, fields: [field], createdAt: "", updatedAt: "" };

beforeEach(() => {
  host = createFakeHost("c1");
  host.install();
  host.data["data.access"] = () => ({ level: "schema", hint: "" });
  host.data["data.tables"] = () => [table];
  host.data["data.rows"] = () => ({ rows: [] });
  host.data["data.count"] = () => ({ count: 0 });
  host.data["data.ai_cells"] = () => ({ provider: null, counts: {}, cells: {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  host.uninstall();
  vi.useRealTimers();
});

async function mount() { await act(async () => root.render(createElement(DataPage as never, { context: host.context() } as never))); }
async function type(selector: string, value: string) {
  await act(async () => {
    const box = container.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const keys = (name: string) => host.dataCalls.filter((call) => call.name === name).map((call) => call.key);

describe("searching a table", () => {
  it("refetches the rows and the count on the host's key for each settled search, not on every keystroke", async () => {
    vi.useFakeTimers();
    await mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const before = keys("data.rows").length;

    await type('input[placeholder="Search…"]', "a");
    await type('input[placeholder="Search…"]', "ab");
    // Still inside the 250 ms: nothing has been asked for yet.
    expect(keys("data.rows").length).toBe(before);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const afterAb = keys("data.rows");
    expect(afterAb.length).toBe(before + 1);

    await type('input[placeholder="Search…"]', "abc");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const rows = keys("data.rows");
    expect(new Set(rows).size).toBe(rows.length);
    expect(rows.length).toBe(before + 2);
    const counts = keys("data.count");
    expect(new Set(counts).size).toBe(counts.length);
    expect(counts.length).toBe(2 + 1);
    // The search the worker is asked for is the settled one.
    const last = host.dataCalls.filter((call) => call.name === "data.rows").at(-1)!;
    expect(last.params.q).toBe("abc");
    expect(JSON.stringify(last.params.where)).toContain("abc");
  });

  it("is a different request for a different search even though only nested keys differ", async () => {
    vi.useFakeTimers();
    await mount();
    await type('input[placeholder="Search…"]', "x");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const withX = keys("data.rows").at(-1)!;
    await type('input[placeholder="Search…"]', "y");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(keys("data.rows").at(-1)).not.toBe(withX);
  });
});

describe("paging", () => {
  it("shows the previous page after the only row on the last page is deleted", async () => {
    // 51 rows: the last page (the second) holds one.
    let all = Array.from({ length: 51 }, (_, index) => ({ id: `r${index}`, title: `row ${index}`, created_at: "2026-10-05T00:00:00Z" }));
    host.data["data.rows"] = (params) => ({ rows: all.slice(Number(params.offset), Number(params.offset) + Number(params.limit)) });
    host.data["data.count"] = () => ({ count: all.length });
    host.actions["data.delete"] = (params) => { all = all.filter((row) => !(params.ids as string[]).includes(row.id)); return {}; };
    await mount();
    const next = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === "Next")!;
    await act(async () => { next().click(); });
    expect(container.textContent).toContain("page 2 of 2");
    expect(container.textContent).toContain("row 50");

    const remove = [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === "delete")!;
    await act(async () => { remove.click(); });
    await act(async () => { await Promise.resolve(); });

    expect(container.textContent).toContain("page 1 of 1");
    expect(container.textContent).toContain("row 0");
    expect(container.textContent).not.toContain("No rows.");
    expect(host.dataCalls.filter((call) => call.name === "data.rows").at(-1)!.params.offset).toBe(0);
  });
});
