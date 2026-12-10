// tests/unit/apps-store-model.spec.ts
import { describe, expect, it } from "vitest";
import {
  buildStoreView, categoriesOf, countLabel, newerDraft, opensCompact, opensLabel, tintOf,
  type StoreApp,
} from "../../src/ui/apps/store-model.js";

function app(name: string, category: string | null, opens30d: number, description: string | null, extra: Partial<StoreApp> = {}): StoreApp {
  return {
    slug: name.toLowerCase().replace(/\s+/g, "-"), name, description, icon: "🧩", status: "published",
    currentVersion: 1, latestVersion: 1, category, opens30d, ...extra,
  };
}

const published: StoreApp[] = [
  app("Weekly Review", "Operations", 64, "The owner's Friday review: approve, edit or reject outreach drafts, articles and owner proposals."),
  app("Systems Orders", "Sales", 41, "Log enquiries, build quotes from products, custom builds, services and discounts, lock and send."),
  app("Sales Prospecting", "Sales", 37, "Companies to approach, who to talk to, and why."),
  app("Systems Parts", "Systems", 22, "The parts catalogue: ideas kept apart from confirmed parts, with dated prices."),
  app("Blog Article Tracker", "Marketing", 18, "Shared article pipeline, deployment evidence and live Umami results."),
  app("Systems Builds", "Systems", 15, "Compose builds from parts. The fit rules check every change."),
  app("Marketing Activities", "Marketing", 9, "Campaigns, content pipeline, channels and owners."),
  app("Systems Catalogue", "Systems", 6, "Turn sellable builds and resold systems into priced products."),
];
const draft = app("Margin Calculator", "Systems", 0, "Price a build from parts, fee and target margin.", { status: "draft", currentVersion: null, latestVersion: 3 });
const all = [...published, draft];
const names = (apps: readonly StoreApp[]) => apps.map((a) => a.name);
const view = (apps: readonly StoreApp[], o: Partial<{ editor: boolean; chip: string; query: string }> = {}) =>
  buildStoreView(apps, { editor: false, chip: "all", query: "", ...o } as never);

describe("buildStoreView", () => {
  it("counts published apps and lists chips alphabetically for a non-editor", () => {
    const v = view(all);
    expect(v.total).toBe(8);
    expect(v.selected).toBe("all");
    expect(v.chips.map((c) => [c.label, c.count])).toEqual([["All", 8], ["Marketing", 2], ["Operations", 1], ["Sales", 2], ["Systems", 3]]);
    expect(v.chips.some((c) => c.key === "drafts")).toBe(false);
    expect(v.shelves.some((s) => s.key === "drafts")).toBe(false);
    expect(v.results).toBeNull();
  });

  it("gives an editor a Drafts chip and shelf", () => {
    const v = view(all, { editor: true });
    expect(v.chips[v.chips.length - 1]).toEqual({ key: "drafts", label: "Drafts", count: 1 });
    const shelf = v.shelves[v.shelves.length - 1]!;
    expect(shelf).toMatchObject({ key: "drafts", title: "Drafts", tint: "zinc", note: null });
    expect(names(shelf.apps)).toEqual(["Margin Calculator"]);
    expect(shelf.apps[0]!.category).toBe("Systems");
    expect(tintOf(shelf.apps[0]!.category)).toBe(tintOf("Systems"));
  });

  it("puts uncategorised published apps under Other, after every category", () => {
    const loose = app("Zed Loose", null, 3, null);
    const v = view([...all, loose], { editor: true });
    expect(v.chips.map((c) => c.label)).toEqual(["All", "Marketing", "Operations", "Sales", "Systems", "Other", "Drafts"]);
    expect(v.chips.find((c) => c.key === "other")!.count).toBe(1);
    const other = v.shelves.find((s) => s.key === "other")!;
    expect(other).toMatchObject({ title: "Other", tint: "zinc", note: "no-category" });
    expect(v.shelves.map((s) => s.key)).toEqual(["category:Marketing", "category:Operations", "category:Sales", "category:Systems", "other", "drafts"]);
  });

  it("makes Most used the top three by opens, ties by name, and keeps them in their shelves", () => {
    const v = view(all);
    expect(names(v.mostUsed)).toEqual(["Weekly Review", "Systems Orders", "Sales Prospecting"]);
    expect(names(v.shelves.find((s) => s.key === "category:Sales")!.apps)).toEqual(["Systems Orders", "Sales Prospecting"]);
    const tied = [app("Beta", null, 5, null), app("alpha", null, 5, null), app("Gamma", null, 5, null), app("Delta", null, 5, null)];
    expect(names(view(tied).mostUsed)).toEqual(["alpha", "Beta", "Delta"]);
    expect(view(published.map((a) => ({ ...a, opens30d: 0 }))).mostUsed).toEqual([]);
  });

  it("sorts a shelf by opens, then name ignoring case", () => {
    const v = view(all, { editor: true });
    expect(names(v.shelves.find((s) => s.key === "category:Systems")!.apps)).toEqual(["Systems Parts", "Systems Builds", "Systems Catalogue"]);
    const tied = [app("b", "X", 1, null), app("A", "X", 1, null), app("c", "X", 2, null)];
    expect(names(view(tied).shelves[0]!.apps)).toEqual(["c", "A", "b"]);
  });

  it("narrows to one category chip with no Most used", () => {
    const v = view(all, { chip: "category:Systems" });
    expect(v.selected).toBe("category:Systems");
    expect(v.mostUsed).toEqual([]);
    expect(v.shelves.map((s) => s.key)).toEqual(["category:Systems"]);
  });

  it("falls back to All for an unknown or unavailable chip", () => {
    for (const [chip, editor] of [["category:Gone", false], ["drafts", false], ["other", false], ["drafts", true]] as const) {
      const apps = chip === "drafts" && editor ? published : all;
      const v = view(apps, { chip, editor });
      expect(v.selected).toBe("all");
      expect(v.shelves.length).toBeGreaterThan(1);
      expect(v.mostUsed.length).toBe(3);
    }
  });

  it("falls back to All when the last app leaves the selected category", () => {
    const moved = published.map((a) => (a.category === "Operations" ? { ...a, category: "Sales" } : a));
    const v = view(moved, { chip: "category:Operations" });
    expect(v.selected).toBe("all");
    expect(v.chips.some((c) => c.key === "category:Operations")).toBe(false);
    expect(v.shelves.length).toBe(3);
  });

  it("gives a draft-only category no chip", () => {
    const d = app("Solo", "Labs", 0, null, { status: "draft", currentVersion: null });
    const v = view([...published, d], { editor: true });
    expect(v.chips.some((c) => c.key === "category:Labs")).toBe(false);
    expect(v.chips.find((c) => c.key === "drafts")!.count).toBe(1);
  });

  it("treats a query of only spaces as no search", () => {
    const v = view(all, { query: "   " });
    expect(v.results).toBeNull();
    expect(v.shelves.length).toBe(4);
    expect(v.mostUsed.length).toBe(3);
  });

  it("matches every word against name, description or category", () => {
    expect(names(view(all, { query: "parts sys" }).results!)).toEqual(["Systems Parts", "Systems Builds"]);
    expect(names(view(all, { query: "  FRIDAY operations " }).results!)).toEqual(["Weekly Review"]);
    expect(view(all, { query: "zzz" }).results).toEqual([]);
  });

  it("narrows a search to the selected chip, and searches drafts only for an editor on All", () => {
    expect(names(view(all, { query: "builds", chip: "category:Sales" }).results!)).toEqual(["Systems Orders"]);
    expect(names(view(all, { query: "margin" }).results!)).toEqual([]);
    expect(names(view(all, { query: "margin", editor: true }).results!)).toEqual(["Margin Calculator"]);
    expect(names(view(all, { query: "build", editor: true, chip: "drafts" }).results!)).toEqual(["Margin Calculator"]);
    expect(names(view(all, { query: "build" }).results!)).toEqual(["Systems Orders", "Systems Builds", "Systems Catalogue"]);
  });
});

describe("helpers", () => {
  it("tints by category", () => {
    expect(tintOf(null)).toBe("zinc");
    expect(tintOf("Sales")).toBe(tintOf("sales"));
    expect(["teal", "sky", "violet", "amber", "rose"]).toContain(tintOf("Anything"));
    // One value pinned, so a change to the hash, which would recolour every company's shelves, is seen.
    expect(tintOf("Sales")).toBe("sky");
  });

  it("labels opens", () => {
    expect(opensLabel(0)).toBe("Not opened yet");
    expect(opensLabel(1)).toBe("1 open");
    expect(opensLabel(1234)).toBe("1,234 opens");
    expect(opensCompact(0)).toBe("Not opened yet");
    expect(opensCompact(1)).toBe("1");
    expect(opensCompact(1234)).toBe("1,234");
  });

  it("labels counts", () => {
    expect(countLabel(1)).toBe("1 app");
    expect(countLabel(8)).toBe("8 apps");
  });

  it("lists categories sorted ignoring case, drafts included", () => {
    expect(categoriesOf([...all, app("x", "alpha", 0, null), app("y", null, 0, null)])).toEqual(["alpha", "Marketing", "Operations", "Sales", "Systems"]);
  });

  it("reports a newer draft only on a published app", () => {
    expect(newerDraft(app("a", null, 0, null, { currentVersion: 2, latestVersion: 3 }))).toBe(3);
    expect(newerDraft(app("a", null, 0, null))).toBeNull();
    expect(newerDraft(draft)).toBeNull();
  });
});
