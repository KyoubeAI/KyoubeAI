// @vitest-environment happy-dom
// tests/unit/ui-apps-category-menu.spec.tsx
//
// The ⋯ menu that changes an app's category on the Apps page, for people who can edit apps, and the
// app's icon tile in the open-app bar.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppsPage } from "../../src/ui/apps/AppsPage.js";
import { categoriesOf, tintOf, type StoreApp } from "../../src/ui/apps/store-model.js";
import { ALL, PUBLISHED, storeApp } from "./helpers/store-apps.js";

type BridgeGlobal = typeof globalThis & { __paperclipPluginBridge__?: { sdkUi?: Record<string, unknown> }; IS_REACT_ACT_ENVIRONMENT?: boolean };
type Params = Record<string, unknown>;
const context = { companyId: "c1", companyPrefix: "acme", projectId: null, entityId: null, entityType: null, userId: "u1" };

/** What the worker answers for apps.set_category: the app record, which the page must not take its opens from. */
function record(list: readonly StoreApp[], params: Params) {
  const app = list.find((entry) => entry.slug === params.slug)!;
  const { opens30d: _opens, ...rest } = app;
  return { ...rest, id: `id-${app.slug}`, companyId: "c1", category: params.category as string | null };
}

interface Setup {
  level?: "read" | "write" | "schema";
  list?: StoreApp[];
  listFails?: unknown;
  pathname?: string;
  setCategory?: (params: Params) => unknown;
}
let calls: Array<{ action: string; params: Params }> = [];
function installBridge(setup: Setup = {}) {
  calls = [];
  const list = setup.list ?? ALL;
  (globalThis as BridgeGlobal).__paperclipPluginBridge__ = {
    sdkUi: {
      usePluginToast: () => () => null,
      usePluginData: () => ({ data: { level: setup.level ?? "write" }, loading: false, error: null, refresh: () => {} }),
      useHostContext: () => ({ companyId: "c1", userId: "u1" }),
      useHostLocation: () => ({ pathname: setup.pathname ?? "/acme/app-artifact", search: "", hash: "" }),
      useHostNavigation: () => ({ linkProps: (to: string) => ({ href: `/acme${to}` }), navigate: () => {} }),
      usePluginAction: (key: string) => async (params: Params = {}) => {
        calls.push({ action: key, params });
        if (key === "apps.list") {
          if (setup.listFails !== undefined) throw setup.listFails;
          return list;
        }
        if (key === "apps.uses") return {};
        if (key === "apps.set_category") return (setup.setCategory ?? ((p: Params) => record(list, p)))(params);
        if (key === "apps.runtime") return { context: { companyId: "c1", app: { slug: "weekly-review", name: "Weekly Review", version: 1 }, tables: [] }, source: "<p>running</p>" };
        return null;
      },
    },
  };
}

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  (globalThis as BridgeGlobal).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (globalThis as BridgeGlobal).__paperclipPluginBridge__;
});

async function render(setup: Setup = {}) {
  installBridge(setup);
  await act(async () => root.render(createElement(AppsPage, { context } as never)));
}
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const one = (selector: string) => container.querySelector<HTMLElement>(selector);
const slugsIn = (selector: string) => all(`${selector} a[data-kyoube-app]`).map((link) => link.getAttribute("data-kyoube-app"));
const chipKeys = () => all("[data-kyoube-chip]").map((chip) => chip.getAttribute("data-kyoube-chip"));
const sent = (action: string) => calls.filter((call) => call.action === action).map((call) => call.params);
/** The ⋯ button for an app: on its shelf row unless `where` names another part of the page. */
const more = (slug: string, where = "[data-kyoube-shelf]") => one(`${where} [data-kyoube-app-actions="${slug}"] button`);
const menu = () => one('[role="menu"]');
const options = () => all('[role="menuitemradio"]');
const item = (label: string) => all('[role="menu"] button').find((button) => button.textContent?.trim() === label) ?? null;
const option = (label: string) => options().find((button) => button.textContent?.trim() === label) ?? null;

async function click(element: HTMLElement | null) {
  if (!element) throw new Error("nothing to click");
  await act(async () => { element.click(); });
}
async function key(element: Element | null, name: string) {
  if (!element) throw new Error("nothing to press a key on");
  await act(async () => { element.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });
}
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function pick(slug: string, label: string, where?: string) {
  await click(more(slug, where));
  await click(option(label));
}
async function addNew(slug: string, name: string, where?: string) {
  await click(more(slug, where));
  await click(item("+ New category…"));
  const field = one("[data-kyoube-category-menu] input") as HTMLInputElement;
  await type(field, name);
  await act(async () => { field.form!.requestSubmit(); });
}

describe("the category menu", () => {
  it("is not offered to someone who cannot edit apps", async () => {
    await render({ level: "read" });
    expect(all("a[data-kyoube-app]").length).toBeGreaterThan(0);
    expect(all('button[aria-label^="Change category for"]')).toHaveLength(0);
  });

  it("gives an editor a ⋯ button beside each row's and card's link, never inside it", async () => {
    await render({ level: "write" });
    const links = all("a[data-kyoube-app]");
    expect(links.length).toBe(3 + 9);
    for (const link of links) {
      const name = ALL.find((entry) => entry.slug === link.getAttribute("data-kyoube-app"))!.name;
      const button = (link.nextElementSibling as HTMLElement).querySelector("button")!;
      expect(button.getAttribute("aria-label")).toBe(`Change category for ${name}`);
      expect(button.getAttribute("aria-haspopup")).toBe("menu");
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(link.contains(button)).toBe(false);
    }
    expect(all('button[aria-label="Change category for Weekly Review"]')).toHaveLength(2);
  });

  it("opens a menu of the company's categories, each with its tint dot, the current one checked", async () => {
    await render();
    await click(more("weekly-review"));
    expect(more("weekly-review")!.getAttribute("aria-expanded")).toBe("true");
    const opened = menu()!;
    expect(opened.closest("[data-kyoube-app-actions]")!.getAttribute("data-kyoube-app-actions")).toBe("weekly-review");
    expect(options().map((entry) => entry.textContent?.trim())).toEqual(categoriesOf(ALL));
    for (const entry of options()) {
      const name = entry.textContent!.trim();
      expect(entry.querySelector(".ka-dot")!.getAttribute("data-tint")).toBe(tintOf(name));
      expect(entry.getAttribute("aria-checked")).toBe(name === "Operations" ? "true" : "false");
      expect(entry.getAttribute("title")).toBe(name);
    }
    expect(document.activeElement).toBe(option("Operations"));
    expect(item("Remove category")).not.toBeNull();
    expect(item("+ New category…")).not.toBeNull();
    expect(all('[role="menu"]')).toHaveLength(1);
  });

  it("moves the app to the shelf picked, keeps its opens, and closes the menu with focus back on its ⋯", async () => {
    await render();
    await pick("weekly-review", "Sales");
    expect(sent("apps.set_category")).toEqual([{ slug: "weekly-review", category: "Sales" }]);
    expect(menu()).toBeNull();
    expect(slugsIn('[data-kyoube-shelf="category:Sales"]')).toEqual(["weekly-review", "systems-orders", "sales-prospecting"]);
    expect(one('[data-kyoube-shelf="category:Operations"]')).toBeNull();
    const row = one('[data-kyoube-shelf="category:Sales"] [data-kyoube-app="weekly-review"]')!;
    expect(row.querySelector(".ka-opens-wide")!.textContent).toBe("64 opens");
    expect(row.querySelector(".ka-tile")!.getAttribute("data-tint")).toBe(tintOf("Sales"));
    expect(one('[data-kyoube-most-used] [data-kyoube-app="weekly-review"] .ka-cat')!.textContent).toBe("Sales");
    expect(document.activeElement).toBe(more("weekly-review", '[data-kyoube-shelf="category:Sales"]'));
  });

  it("closes without asking when the app's own category is picked", async () => {
    await render();
    await pick("weekly-review", "Operations");
    expect(sent("apps.set_category")).toEqual([]);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(more("weekly-review"));
  });

  it("offers Remove category only when the app has one; it sends null and the app moves to Other", async () => {
    const loose = storeApp("Loose End", null, 5, "Nobody filed it.");
    await render({ list: [...ALL, loose] });
    await click(more("loose-end"));
    expect(item("Remove category")).toBeNull();
    expect(options().every((entry) => entry.getAttribute("aria-checked") === "false")).toBe(true);
    await key(menu(), "Escape");

    await click(more("systems-parts"));
    await click(item("Remove category"));
    expect(sent("apps.set_category")).toEqual([{ slug: "systems-parts", category: null }]);
    expect(slugsIn('[data-kyoube-shelf="other"]')).toEqual(["systems-parts", "loose-end"]);
    expect(one('[data-kyoube-shelf="other"] [data-kyoube-app="systems-parts"] .ka-tile')!.getAttribute("data-tint")).toBe("zinc");
  });

  it("adds a new category from + New category…: a text field, Enter sends it", async () => {
    await render();
    await click(more("weekly-review"));
    expect(one("[data-kyoube-category-menu] input")).toBeNull();
    await click(item("+ New category…"));
    const field = one("[data-kyoube-category-menu] input") as HTMLInputElement;
    expect(field).not.toBeNull();
    expect(document.activeElement).toBe(field);
    await type(field, "Finance");
    await act(async () => { field.form!.requestSubmit(); });
    expect(sent("apps.set_category")).toEqual([{ slug: "weekly-review", category: "Finance" }]);
    expect(menu()).toBeNull();
    expect(chipKeys()).toContain("category:Finance");
    expect(slugsIn('[data-kyoube-shelf="category:Finance"]')).toEqual(["weekly-review"]);
  });

  it("sends nothing for a new category of only spaces", async () => {
    await render();
    await click(more("weekly-review"));
    await click(item("+ New category…"));
    const field = one("[data-kyoube-category-menu] input") as HTMLInputElement;
    await type(field, "   ");
    await act(async () => { field.form!.requestSubmit(); });
    expect(sent("apps.set_category")).toEqual([]);
    expect(menu()).not.toBeNull();
  });

  it("shows the worker's refusal inside the menu, which stays open, and the app stays put", async () => {
    await render({ setCategory: () => { throw { code: "WORKER_ERROR", message: "invalid: category must be at most 32 characters" }; } });
    await click(more("weekly-review"));
    await click(item("+ New category…"));
    const field = one("[data-kyoube-category-menu] input") as HTMLInputElement;
    await type(field, "A category name far longer than thirty-two");
    await act(async () => { field.form!.requestSubmit(); });
    const opened = one("[data-kyoube-category-menu]")!;
    expect(menu()).not.toBeNull();
    // The cleaner's own words, without the worker's code in front of them.
    expect(opened.querySelector('[role="alert"]')!.textContent).toBe("category must be at most 32 characters");
    expect(opened.textContent).not.toContain("WORKER_ERROR");
    expect(slugsIn('[data-kyoube-shelf="category:Operations"]')).toEqual(["weekly-review"]);
    expect(options().every((entry) => entry.getAttribute("aria-disabled") !== "true")).toBe(true);
  });

  it("shows a refusal without the host's prefix either", async () => {
    await render({ setCategory: () => { throw { code: "WORKER_ERROR", message: "Plugin action failed: invalid: category must be at most 32 characters" }; } });
    await addNew("weekly-review", "A category name far longer than thirty-two");
    expect(one('[data-kyoube-category-menu] [role="alert"]')!.textContent).toBe("category must be at most 32 characters");
  });

  it("keeps the menu open while a pick is in flight, whatever is pressed, and shows a refusal that arrives then", async () => {
    let refuse: (reason: unknown) => void = () => {};
    await render({ setCategory: () => new Promise((_resolve, reject) => { refuse = reject; }) });
    await click(more("weekly-review"));
    await click(option("Sales"));
    await act(async () => { one("h1")!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(menu()).not.toBeNull();
    await act(async () => { option("Sales")!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: one('[data-kyoube-chip="all"]') })); });
    expect(menu()).not.toBeNull();
    await key(option("Sales"), "Escape");
    expect(menu()).not.toBeNull();
    await key(more("weekly-review"), "Escape");
    expect(menu()).not.toBeNull();
    // Another app's ⋯ does not take the one open menu away from the pick either.
    await click(more("systems-parts"));
    expect(menu()!.closest("[data-kyoube-app-actions]")!.getAttribute("data-kyoube-app-actions")).toBe("weekly-review");
    await act(async () => { refuse({ code: "WORKER_ERROR", message: "forbidden: You don't have access to this app. Ask a company admin." }); });
    expect(menu()).not.toBeNull();
    expect(one('[data-kyoube-category-menu] [role="alert"]')!.textContent).toBe("You don't have access to this app. Ask a company admin.");
    expect(slugsIn('[data-kyoube-shelf="category:Operations"]')).toEqual(["weekly-review"]);
    // Settled, the menu closes as before.
    await act(async () => { one("h1")!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(menu()).toBeNull();
  });

  it("leaves focus where the person put it while a pick was in flight", async () => {
    let accept: () => void = () => {};
    await render({ setCategory: (params) => new Promise((resolve) => { accept = () => resolve(record(ALL, params)); }) });
    await click(more("weekly-review"));
    await click(option("Sales"));
    const search = one("[data-kyoube-search]") as HTMLInputElement;
    await act(async () => { search.focus(); });
    expect(menu()).not.toBeNull();
    await act(async () => { accept(); });
    expect(menu()).toBeNull();
    expect(slugsIn('[data-kyoube-shelf="category:Sales"]')).toContain("weekly-review");
    expect(document.activeElement).toBe(search);
  });

  it("closes a menu a chip took off the page while its pick was in flight, so a refusal does not bring it back", async () => {
    let refuse: (reason: unknown) => void = () => {};
    await render({ setCategory: () => new Promise((_resolve, reject) => { refuse = reject; }) });
    await click(more("weekly-review"));
    await click(option("Sales"));
    await click(one('[data-kyoube-chip="category:Sales"]'));
    expect(menu()).toBeNull();
    await act(async () => { refuse({ code: "WORKER_ERROR", message: "forbidden: You don't have access to this app. Ask a company admin." }); });
    await click(one('[data-kyoube-chip="all"]'));
    expect(slugsIn('[data-kyoube-shelf="category:Operations"]')).toEqual(["weekly-review"]);
    expect(menu()).toBeNull();
    expect(more("weekly-review")!.getAttribute("aria-expanded")).toBe("false");
    // The ⋯ opens it again as usual.
    await click(more("weekly-review"));
    expect(menu()).not.toBeNull();
  });

  it("does not bring back a menu taken off the page when its app shows again while the pick is in flight", async () => {
    let refuse: (reason: unknown) => void = () => {};
    await render({ setCategory: () => new Promise((_resolve, reject) => { refuse = reject; }) });
    await click(more("weekly-review"));
    await click(option("Sales"));
    await click(one('[data-kyoube-chip="category:Sales"]'));
    await click(one('[data-kyoube-chip="all"]'));
    expect(menu()).toBeNull();
    // Its ⋯ waits for the pick to settle, so nothing is sent twice.
    await click(more("weekly-review"));
    expect(menu()).toBeNull();
    expect(sent("apps.set_category")).toHaveLength(1);
    await act(async () => { refuse({ code: "WORKER_ERROR", message: "forbidden: You don't have access to this app. Ask a company admin." }); });
    expect(menu()).toBeNull();
    expect(slugsIn('[data-kyoube-shelf="category:Operations"]')).toEqual(["weekly-review"]);
  });

  it("puts focus on the moved app's ⋯ when the move takes away what the person had moved focus to", async () => {
    let accept: () => void = () => {};
    await render({ setCategory: (params) => new Promise((resolve) => { accept = () => resolve(record(ALL, params)); }) });
    await click(more("weekly-review"));
    await click(option("Sales"));
    // Weekly Review is Operations' only app, so its chip goes when the app moves.
    await act(async () => { one('[data-kyoube-chip="category:Operations"]')!.focus(); });
    await act(async () => { accept(); });
    expect(one('[data-kyoube-chip="category:Operations"]')).toBeNull();
    expect(document.activeElement).toBe(more("weekly-review", '[data-kyoube-shelf="category:Sales"]'));
  });

  it("holds every option while a pick is in flight, so a second click sends nothing", async () => {
    let release: (value: unknown) => void = () => {};
    await render({ setCategory: (params) => new Promise((resolve) => { release = () => resolve(record(ALL, params)); }) });
    await click(more("weekly-review"));
    await click(option("Sales"));
    expect(options().every((entry) => entry.getAttribute("aria-disabled") === "true")).toBe(true);
    expect(item("Remove category")!.getAttribute("aria-disabled")).toBe("true");
    await click(option("Marketing"));
    expect(sent("apps.set_category")).toEqual([{ slug: "weekly-review", category: "Sales" }]);
    await act(async () => { one("h1")!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(menu()).not.toBeNull();
    await act(async () => { release(undefined); });
    expect(menu()).toBeNull();
    expect(slugsIn('[data-kyoube-shelf="category:Sales"]')).toContain("weekly-review");
    expect(document.activeElement).toBe(more("weekly-review", '[data-kyoube-shelf="category:Sales"]'));
  });

  it("closes on Escape and puts focus back on the ⋯ button", async () => {
    await render();
    await click(more("weekly-review"));
    await key(document.activeElement, "Escape");
    expect(menu()).toBeNull();
    expect(more("weekly-review")!.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more("weekly-review"));
  });

  it("closes on Escape pressed on its ⋯ button", async () => {
    await render();
    await click(more("weekly-review"));
    await act(async () => { more("weekly-review")!.focus(); });
    expect(menu()).not.toBeNull();
    await key(more("weekly-review"), "Escape");
    expect(menu()).toBeNull();
    expect(more("weekly-review")!.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more("weekly-review"));
  });

  it("closes when focus moves elsewhere on the page", async () => {
    await render();
    await click(more("weekly-review"));
    await act(async () => { option("Operations")!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: one('[data-kyoube-chip="all"]') })); });
    expect(menu()).toBeNull();
  });

  it("closes on Escape from the new category field too", async () => {
    await render();
    await click(more("weekly-review"));
    await click(item("+ New category…"));
    await key(one("[data-kyoube-category-menu] input"), "Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(more("weekly-review"));
  });

  it("closes when someone presses outside it, and keeps one menu open at a time", async () => {
    await render();
    await click(more("weekly-review"));
    await act(async () => { one("h1")!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(menu()).toBeNull();

    await click(more("weekly-review"));
    await click(more("systems-parts"));
    expect(all('[role="menu"]')).toHaveLength(1);
    expect(menu()!.closest("[data-kyoube-app-actions]")!.getAttribute("data-kyoube-app-actions")).toBe("systems-parts");
    expect(more("weekly-review")!.getAttribute("aria-expanded")).toBe("false");
    await click(more("systems-parts"));
    expect(menu()).toBeNull();
  });

  it("moves between items with the arrow keys", async () => {
    await render();
    await click(more("weekly-review"));
    expect(document.activeElement).toBe(option("Operations"));
    await key(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(option("Sales"));
    await key(document.activeElement, "ArrowUp");
    await key(document.activeElement, "ArrowUp");
    expect(document.activeElement).toBe(option("Marketing"));
    await key(document.activeElement, "End");
    expect(document.activeElement).toBe(item("+ New category…"));
    await key(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(option("Marketing"));
    await key(document.activeElement, "Home");
    expect(document.activeElement).toBe(option("Marketing"));
  });

  it("cuts a 32-character category with an ellipsis and keeps its full name in a title", async () => {
    const long = "Customer Success and Onboarding!";
    expect(long).toHaveLength(32);
    await render({ list: [...ALL, storeApp("Welcome Kit", long, 1, "First steps.")] });
    await click(more("welcome-kit"));
    const entry = option(long)!;
    expect(entry.getAttribute("title")).toBe(long);
    expect(entry.getAttribute("aria-checked")).toBe("true");
    expect(entry.querySelector(".ka-menu-name")!.textContent).toBe(long);
    const css = document.getElementById("kyoube-apps-gallery")!.textContent ?? "";
    expect(css).toMatch(/\.ka-menu-name \{[^}]*text-overflow: ellipsis/);
    expect(css).toMatch(/\.ka-menu \{[^}]*width: 240px/);
  });

  it("is 240px wide with its padding and border, so its right edge lines up with its ⋯ on any page", async () => {
    await render();
    const css = document.getElementById("kyoube-apps-gallery")!.textContent ?? "";
    expect(css).toMatch(/\.ka-menu \{[^}]*box-sizing: border-box/);
  });

  it("puts focus on the selected chip when the moved app leaves what the chip shows", async () => {
    await render();
    await click(one('[data-kyoube-chip="category:Sales"]'));
    await pick("systems-orders", "Marketing");
    expect(slugsIn("[data-kyoube-shelf]")).toEqual(["sales-prospecting"]);
    expect(document.activeElement).toBe(one('[data-kyoube-chip="category:Sales"]'));
  });

  it("puts focus on the selected chip when the moved app leaves the search results", async () => {
    await render();
    const search = one("[data-kyoube-search]") as HTMLInputElement;
    await type(search, "sales");
    expect(slugsIn("[data-kyoube-results]")).toEqual(["systems-orders", "sales-prospecting"]);
    await pick("systems-orders", "Marketing", "[data-kyoube-results]");
    expect(slugsIn("[data-kyoube-results]")).toEqual(["sales-prospecting"]);
    expect(document.activeElement).toBe(one('[data-kyoube-chip="all"]'));
  });

  it("works from a Most used card as well", async () => {
    await render();
    await pick("weekly-review", "Marketing", "[data-kyoube-most-used]");
    expect(sent("apps.set_category")).toEqual([{ slug: "weekly-review", category: "Marketing" }]);
    expect(one('[data-kyoube-most-used] [data-kyoube-app="weekly-review"] .ka-cat')!.textContent).toBe("Marketing");
    expect(document.activeElement).toBe(more("weekly-review", "[data-kyoube-most-used]"));
  });
});

describe("moving the last app out of the selected category (Review Focus 1)", () => {
  it("leaves the page on All, and a later move back does not select that chip again", async () => {
    await render();
    await click(one('[data-kyoube-chip="category:Operations"]'));
    expect(one('[data-kyoube-chip="category:Operations"]')!.getAttribute("aria-pressed")).toBe("true");

    await pick("weekly-review", "Sales");
    expect(chipKeys()).not.toContain("category:Operations");
    expect(one('[data-kyoube-chip="all"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(one("[data-kyoube-most-used]")).not.toBeNull();
    expect(all("[data-kyoube-shelf]").length).toBeGreaterThan(1);

    // Operations is no longer a category any app has, so the menu no longer lists it: it comes back as a new one.
    await click(more("weekly-review", '[data-kyoube-shelf="category:Sales"]'));
    expect(option("Operations")).toBeNull();
    await key(menu(), "Escape");
    await addNew("weekly-review", "Operations", '[data-kyoube-shelf="category:Sales"]');
    expect(sent("apps.set_category")).toEqual([{ slug: "weekly-review", category: "Sales" }, { slug: "weekly-review", category: "Operations" }]);
    expect(chipKeys()).toContain("category:Operations");
    expect(one('[data-kyoube-chip="category:Operations"]')!.getAttribute("aria-pressed")).toBe("false");
    expect(one('[data-kyoube-chip="all"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(one("[data-kyoube-most-used]")).not.toBeNull();
  });
});

describe("the open-app bar", () => {
  const bar = () => one("[data-kyoube-runner-bar]")!;

  it("shows the app's icon on a tile in its category's tint, next to its name", async () => {
    await render({ pathname: "/acme/app-artifact/weekly-review", list: [...PUBLISHED.slice(1), { ...PUBLISHED[0]!, icon: "✅" }] });
    const tile = bar().querySelector("[data-kyoube-app-tile]")!;
    expect(tile).not.toBeNull();
    expect(tile.textContent).toBe("✅");
    expect(tile.getAttribute("data-tint")).toBe(tintOf("Operations"));
    expect(tile.getAttribute("aria-hidden")).toBe("true");
    expect(bar().textContent).toContain("Weekly Review");
    expect(sent("apps.list")).toHaveLength(1);
    expect(sent("apps.runtime")).toEqual([{ slug: "weekly-review" }]);
  });

  it("shows ◫ on a zinc tile for an app with no icon and no category", async () => {
    await render({ pathname: "/acme/app-artifact/weekly-review", list: [{ ...PUBLISHED[0]!, icon: null, category: null }] });
    const tile = bar().querySelector("[data-kyoube-app-tile]")!;
    expect(tile.textContent).toBe("◫");
    expect(tile.getAttribute("data-tint")).toBe("zinc");
  });

  it("is as before, the name only, when apps.list fails or does not hold the app", async () => {
    await render({ pathname: "/acme/app-artifact/weekly-review", listFails: { code: "WORKER_ERROR", message: "forbidden: no" } });
    expect(bar().querySelector("[data-kyoube-app-tile]")).toBeNull();
    expect(bar().querySelector("strong")!.textContent).toBe("Weekly Review");
    expect(one("iframe")).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await render({ pathname: "/acme/app-artifact/weekly-review", list: PUBLISHED.slice(1) });
    expect(bar().querySelector("[data-kyoube-app-tile]")).toBeNull();
    expect(bar().querySelector("strong")!.textContent).toBe("Weekly Review");
  });
});
