// @vitest-environment happy-dom
// tests/unit/ui-apps-gallery.spec.tsx
//
// The Apps page as a store: the header, the category chips, "Most used", one shelf per category,
// the Drafts shelf for editors, search, and the empty and error states.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppsPage } from "../../src/ui/apps/AppsPage.js";
import { tintOf } from "../../src/ui/apps/store-model.js";
import { ALL, PUBLISHED, storeApp } from "./helpers/store-apps.js";

type BridgeGlobal = typeof globalThis & { __paperclipPluginBridge__?: { sdkUi?: Record<string, unknown> }; IS_REACT_ACT_ENVIRONMENT?: boolean };
const context = { companyId: "c1", companyPrefix: "acme", projectId: null, entityId: null, entityType: null, userId: "u1" };

interface Setup { level?: "read" | "write" | "schema"; list?: unknown[]; fail?: unknown; uses?: Record<string, Array<{ name: string; access: string }>> }
function installBridge(setup: Setup) {
  (globalThis as BridgeGlobal).__paperclipPluginBridge__ = {
    sdkUi: {
      usePluginToast: () => () => null,
      usePluginData: () => ({ data: { level: setup.level ?? "read" }, loading: false, error: null, refresh: () => {} }),
      useHostContext: () => ({ companyId: "c1", userId: "u1" }),
      useHostLocation: () => ({ pathname: "/acme/app-artifact", search: "", hash: "" }),
      useHostNavigation: () => ({ linkProps: (to: string) => ({ href: `/acme${to}` }), navigate: () => {} }),
      usePluginAction: (key: string) => async () => {
        if (key === "apps.list") {
          if (setup.fail !== undefined) throw setup.fail;
          return setup.list ?? ALL;
        }
        if (key === "apps.uses") return setup.uses ?? {};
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
const text = () => container.textContent ?? "";
const chipKeys = () => all("[data-kyoube-chip]").map((chip) => chip.getAttribute("data-kyoube-chip"));
const shelfKeys = () => all("[data-kyoube-shelf]").map((shelf) => shelf.getAttribute("data-kyoube-shelf"));
const slugsIn = (selector: string) => all(`${selector} a[data-kyoube-app]`).map((link) => link.getAttribute("data-kyoube-app"));
async function click(element: HTMLElement | null) {
  if (!element) throw new Error("nothing to click");
  await act(async () => { element.click(); });
}
async function search(value: string) {
  await act(async () => {
    const box = one("[data-kyoube-search]") as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the Apps page", () => {
  it("has the title, the count of published apps, a search field and the chips in order", async () => {
    await render();
    expect(one('[data-kyoube-page="apps"]')).not.toBeNull();
    expect(one("h1")!.textContent).toBe("Apps");
    expect(one(".ka-count")!.textContent).toBe("8 apps");
    expect(one("[data-kyoube-search]")!.getAttribute("placeholder")).toBe("Search apps");
    expect(chipKeys()).toEqual(["all", "category:Marketing", "category:Operations", "category:Sales", "category:Systems"]);
    expect(one('[data-kyoube-chip="all"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(one('[data-kyoube-chip="category:Systems"]')!.textContent).toBe("Systems 3");
    expect(document.getElementById("kyoube-apps-gallery")).not.toBeNull();
  });

  it("shows one shelf per category, each app once, its rows ordered by opens", async () => {
    await render();
    expect(shelfKeys()).toEqual(["category:Marketing", "category:Operations", "category:Sales", "category:Systems"]);
    expect(slugsIn('[data-kyoube-shelf="category:Systems"]')).toEqual(["systems-parts", "systems-builds", "systems-catalogue"]);
    const shelf = one('[data-kyoube-shelf="category:Systems"]')!;
    expect(shelf.querySelector("h2")!.textContent).toBe("Systems");
    expect(shelf.querySelector(".ka-head-note")!.textContent).toBe("3 apps");
    const row = shelf.querySelector<HTMLElement>('[data-kyoube-app="systems-parts"]')!;
    expect(row.tagName).toBe("A");
    expect(row.getAttribute("href")).toBe("/acme/app-artifact/systems-parts");
    expect(row.querySelector(".ka-opens-wide")!.textContent).toBe("22 opens");
    // On a phone the count is a bare number, with the word kept for a screen reader.
    const phone = row.querySelector(".ka-opens-phone")!;
    expect(phone.firstChild!.textContent).toBe("22");
    expect(phone.querySelector(".ka-sr")!.textContent).toBe(" opens");
    expect(phone.textContent).toBe("22 opens");
    expect(row.querySelector(".ka-tile")!.getAttribute("data-tint")).toBe(tintOf("Systems"));
  });

  it("selecting a category chip presses it, shows only that shelf and hides Most used", async () => {
    await render();
    await click(one('[data-kyoube-chip="category:Systems"]'));
    expect(one('[data-kyoube-chip="category:Systems"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(one('[data-kyoube-chip="all"]')!.getAttribute("aria-pressed")).toBe("false");
    expect(shelfKeys()).toEqual(["category:Systems"]);
    expect(one("[data-kyoube-most-used]")).toBeNull();
    await click(one('[data-kyoube-chip="all"]'));
    expect(one("[data-kyoube-most-used]")).not.toBeNull();
    expect(shelfKeys()).toHaveLength(4);
  });

  it("Most used holds the three most opened apps as cards, which are in their shelves too", async () => {
    await render();
    const mostUsed = one("[data-kyoube-most-used]")!;
    expect(mostUsed.querySelector("h2")!.textContent).toBe("Most used");
    expect(mostUsed.querySelector(".ka-head-note")!.textContent).toBe("last 30 days");
    expect(slugsIn("[data-kyoube-most-used]")).toEqual(["weekly-review", "systems-orders", "sales-prospecting"]);
    const card = mostUsed.querySelector<HTMLElement>('[data-kyoube-app="weekly-review"]')!;
    expect(card.textContent).toContain("64 opens");
    expect(card.textContent).toContain("Operations");
    expect(card.getAttribute("href")).toBe("/acme/app-artifact/weekly-review");
    expect(card.getAttribute("data-tint")).toBe(tintOf("Operations"));
    expect(card.querySelector(".ka-cat")!.getAttribute("title")).toBe("Operations");
    expect(slugsIn('[data-kyoube-shelf="category:Operations"]')).toEqual(["weekly-review"]);
  });

  it("on day one has no Most used, and every row reads Not opened yet", async () => {
    await render({ list: PUBLISHED.map((entry) => ({ ...entry, opens30d: 0 })) });
    expect(one("[data-kyoube-most-used]")).toBeNull();
    const rows = all("[data-kyoube-shelf] a[data-kyoube-app]");
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row.querySelector(".ka-opens-wide")!.textContent).toBe("Not opened yet");
      expect(row.querySelector(".ka-opens-phone")!.textContent).toBe("Not opened yet");
      expect(row.querySelector(".ka-sr")).toBeNull();
    }
  });

  it("reads one open on a phone as \"1 open\" to a screen reader", async () => {
    await render({ list: [...PUBLISHED, storeApp("Once", "Systems", 1, null)] });
    const phone = one('[data-kyoube-shelf] [data-kyoube-app="once"] .ka-opens-phone')!;
    expect(phone.firstChild!.textContent).toBe("1");
    expect(phone.textContent).toBe("1 open");
  });

  it("an app with no description and no icon has no description line and shows ◫", async () => {
    await render({ list: [...PUBLISHED, storeApp("Bare", "Systems", 2, null, { icon: null })] });
    const row = one('[data-kyoube-shelf] [data-kyoube-app="bare"]')!;
    expect(row.querySelector(".ka-desc")).toBeNull();
    expect(row.querySelector(".ka-tile")!.textContent).toBe("◫");
    expect(one('[data-kyoube-shelf] [data-kyoube-app="systems-parts"] .ka-desc')!.textContent).toBe("The parts catalogue: ideas kept apart from confirmed parts, with dated prices.");
  });

  it("gives an editor the Drafts shelf and the Draft tags", async () => {
    const newer = storeApp("Old Faithful", "Operations", 3, "Runs since day one.", { currentVersion: 2, latestVersion: 4 });
    await render({ level: "schema", list: [...ALL, newer] });
    expect(chipKeys()).toEqual(["all", "category:Marketing", "category:Operations", "category:Sales", "category:Systems", "drafts"]);
    expect(shelfKeys()[shelfKeys().length - 1]).toBe("drafts");
    const drafts = one('[data-kyoube-shelf="drafts"]')!;
    expect(slugsIn('[data-kyoube-shelf="drafts"]')).toEqual(["margin-calculator"]);
    expect(drafts.textContent).toContain("Draft · v3");
    expect(drafts.textContent).toContain("Not published");
    expect(drafts.textContent).not.toContain("Not opened yet");
    expect(drafts.querySelector(".ka-tile")!.getAttribute("data-tint")).toBe(tintOf("Systems"));
    expect(one('[data-kyoube-shelf="category:Operations"] [data-kyoube-app="old-faithful"]')!.textContent).toContain("Draft v4");
  });

  it("shows a reader neither drafts nor Draft tags", async () => {
    const newer = storeApp("Old Faithful", "Operations", 3, "Runs since day one.", { currentVersion: 2, latestVersion: 4 });
    await render({ level: "read", list: [...ALL, newer] });
    expect(one('[data-kyoube-shelf="drafts"]')).toBeNull();
    expect(one('[data-kyoube-chip="drafts"]')).toBeNull();
    expect(text()).not.toContain("Draft · v3");
    expect(text()).not.toContain("Not published");
    expect(text()).not.toContain("Draft v4");
  });

  it("puts apps with no category on the Other shelf, which tells only an editor they have no category yet", async () => {
    const loose = storeApp("Loose End", null, 5, "Nobody filed it.");
    await render({ level: "write", list: [...PUBLISHED, loose] });
    expect(chipKeys()[chipKeys().length - 1]).toBe("other");
    expect(one('[data-kyoube-shelf="other"] h2')!.textContent).toBe("Other");
    expect(one('[data-kyoube-shelf="other"] .ka-head-note')!.textContent).toBe("1 app · no category yet");
    expect(one('[data-kyoube-shelf="other"] [data-kyoube-app="loose-end"] .ka-tile')!.getAttribute("data-tint")).toBe("zinc");
    act(() => root.unmount());
    root = createRoot(container);
    await render({ level: "read", list: [...PUBLISHED, loose] });
    expect(one('[data-kyoube-shelf="other"] .ka-head-note')!.textContent).toBe("1 app");
  });

  it("cuts a 32-character category in its chip with an ellipsis and keeps the full name in its title", async () => {
    const long = "Customer Success and Onboarding!";
    expect(long).toHaveLength(32);
    await render({ list: [...PUBLISHED, storeApp("Welcome Kit", long, 1, "First steps.")] });
    const chip = one(`[data-kyoube-chip="category:${long}"]`)!;
    expect(chip.getAttribute("title")).toBe(long);
    expect(chip.querySelector(".ka-chip-label")!.textContent).toBe(long);
    const css = document.getElementById("kyoube-apps-gallery")!.textContent ?? "";
    expect(css).toMatch(/\.ka-chip-label \{[^}]*text-overflow: ellipsis/);
    expect(css).toMatch(/\.ka-chip \{[^}]*max-width:/);
  });

  it("puts an actions slot after every row's and card's link, outside the link: empty for a reader, the ⋯ button for an editor", async () => {
    await render({ level: "read" });
    let links = all("a[data-kyoube-app]");
    expect(links.length).toBe(3 + 8);
    for (const link of links) {
      const slot = link.nextElementSibling as HTMLElement;
      expect(slot.getAttribute("data-kyoube-app-actions")).toBe(link.getAttribute("data-kyoube-app"));
      expect(slot.childElementCount).toBe(0);
    }
    act(() => root.unmount());
    root = createRoot(container);
    await render({ level: "schema" });
    links = all("a[data-kyoube-app]");
    expect(links.length).toBe(3 + 9);
    for (const link of links) {
      const slug = link.getAttribute("data-kyoube-app")!;
      const slot = link.nextElementSibling as HTMLElement;
      expect(slot.getAttribute("data-kyoube-app-actions")).toBe(slug);
      expect(slot.querySelectorAll("button")).toHaveLength(1);
      expect(link.contains(slot)).toBe(false);
      expect(link.querySelector("button")).toBeNull();
    }
  });

  it("leaves room for focus rings in the rows that scroll sideways on a phone", async () => {
    await render();
    const css = document.getElementById("kyoube-apps-gallery")!.textContent ?? "";
    const phone = css.slice(css.indexOf("@media (max-width: 639px)"));
    // A 2px ring 2px out needs 4px of padding inside a scroller, which clips at its padding box.
    expect(phone).toMatch(/\.ka-chips \{[^}]*overflow-x: auto[^}]*padding: 4px 16px;[^}]*\}/);
    expect(phone).toMatch(/\.ka-chips \{[^}]*margin: -4px -16px 2px;[^}]*\}/);
    expect(phone).toMatch(/\.ka-feat \{[^}]*overflow-x: auto[^}]*padding: 4px 16px 4px 4px;[^}]*\}/);
    expect(phone).toMatch(/\.ka-feat \{[^}]*margin: -4px -16px -4px -4px;[^}]*\}/);
  });

  it("carries the Connects to line on Most used cards and on rows", async () => {
    await render({ uses: { "weekly-review": [{ name: "stripe", access: "read" }, { name: "crm", access: "read-write" }] } });
    const lines = all('[data-kyoube-app="weekly-review"] [data-kyoube-uses]');
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line.textContent).toBe("Connects to stripe (read), crm (read-write)");
    expect(all("[data-kyoube-uses]")).toHaveLength(2);
  });

  it("still shows the apps when apps.uses fails", async () => {
    installBridge({});
    const sdkUi = (globalThis as BridgeGlobal).__paperclipPluginBridge__!.sdkUi!;
    const base = sdkUi.usePluginAction as (key: string) => () => Promise<unknown>;
    sdkUi.usePluginAction = (key: string) => key === "apps.uses" ? async () => { throw new Error("no uses"); } : base(key);
    await act(async () => root.render(createElement(AppsPage, { context } as never)));
    expect(all("[data-kyoube-shelf] a[data-kyoube-app]")).toHaveLength(8);
    expect(one("[data-kyoube-uses]")).toBeNull();
  });

  it("the phone's search button reveals the field", async () => {
    await render();
    const toggle = one("[data-kyoube-search-toggle]")!;
    expect(toggle.getAttribute("aria-label")).toBe("Search apps");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(one("[data-kyoube-search]")!.hasAttribute("data-open")).toBe(false);
    await click(toggle);
    expect(one("[data-kyoube-search-toggle]")!.getAttribute("aria-expanded")).toBe("true");
    expect(one("[data-kyoube-search]")!.hasAttribute("data-open")).toBe(true);
  });
});

describe("searching the Apps page", () => {
  it("lists one match as \"1 app matches\" in place of Most used and the shelves", async () => {
    await render();
    await search("umami");
    expect(one("[data-kyoube-results] h2")!.textContent).toBe("1 app matches");
    expect(slugsIn("[data-kyoube-results]")).toEqual(["blog-article-tracker"]);
    expect(one("[data-kyoube-most-used]")).toBeNull();
    expect(one("[data-kyoube-shelf]")).toBeNull();
  });

  it("lists several matches as \"N apps match\", ordered by opens", async () => {
    await render({ level: "read" });
    await search("systems");
    expect(one("[data-kyoube-results] h2")!.textContent).toBe("4 apps match");
    expect(slugsIn("[data-kyoube-results]")).toEqual(["systems-orders", "systems-parts", "systems-builds", "systems-catalogue"]);
    expect(all("[data-kyoube-results] [data-kyoube-app-actions]")).toHaveLength(4);
    expect(one("[data-kyoube-most-used]")).toBeNull();
    expect(one("[data-kyoube-shelf]")).toBeNull();
  });

  it("says so when nothing matches", async () => {
    await render();
    await search("zzz");
    expect(text()).toContain('No apps match "zzz".');
    expect(one("[data-kyoube-results] a[data-kyoube-app]")).toBeNull();
    expect(one("[data-kyoube-shelf]")).toBeNull();
  });

  it("brings the shelves back when the search is cleared", async () => {
    await render();
    await search("umami");
    await search("");
    expect(one("[data-kyoube-results]")).toBeNull();
    expect(one("[data-kyoube-most-used]")).not.toBeNull();
    expect(shelfKeys()).toHaveLength(4);
  });
});

describe("the Apps page with nothing to show", () => {
  it("tells an editor how to get a first app", async () => {
    await render({ level: "schema", list: [] });
    expect(text()).toContain("Ask an agent to build an app, or create one from the Data page's tables.");
    expect(text()).not.toContain("No apps published yet.");
  });

  it("tells everyone else no app is published yet", async () => {
    await render({ level: "read", list: [] });
    expect(text()).toContain("No apps published yet.");
    expect(text()).not.toContain("Ask an agent");
  });

  it("shows the error when the list cannot load", async () => {
    await render({ fail: new Error("the list is down") });
    expect(text()).toContain("the list is down");
    expect(text()).not.toContain("No apps published yet.");
  });
});
