/**
 * The Apps page's model: chips, "Most used", category shelves and search results, worked out
 * from the app list. Pure: no React, no clock, no network.
 */

export interface StoreApp {
  slug: string;
  name: string;
  description: string | null;
  icon: string | null;
  status: string;
  currentVersion: number | null;
  latestVersion: number;
  category: string | null;
  opens30d: number;
}
export type Tint = "teal" | "sky" | "violet" | "amber" | "rose" | "zinc";
export type ChipKey = "all" | "other" | "drafts" | `category:${string}`;
export interface Chip { key: ChipKey; label: string; count: number }
export interface Shelf { key: ChipKey; title: string; tint: Tint; apps: StoreApp[]; note: "no-category" | null }
export interface StoreView {
  total: number;
  selected: ChipKey;
  chips: Chip[];
  mostUsed: StoreApp[];
  shelves: Shelf[];
  results: StoreApp[] | null;
}

const TINTS = ["teal", "sky", "violet", "amber", "rose"] as const;
const MOST_USED = 3;

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
const byOpensThenName = (a: StoreApp, b: StoreApp) => b.opens30d - a.opens30d || byName(a.name, b.name);

/** A stable colour for a category: a hash of its lower-cased name; zinc for none. */
export function tintOf(category: string | null): Tint {
  if (!category) return "zinc";
  let hash = 0;
  for (const ch of category.toLowerCase()) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return TINTS[hash % TINTS.length]!;
}

/** Every non-null category, drafts included, sorted ignoring case. */
export function categoriesOf(apps: readonly StoreApp[]): string[] {
  return [...new Set(apps.map((a) => a.category).filter((c): c is string => c !== null))].sort(byName);
}

export function opensLabel(opens: number): string {
  if (opens <= 0) return "Not opened yet";
  return opens === 1 ? "1 open" : `${opens.toLocaleString("en-US")} opens`;
}

export function opensCompact(opens: number): string {
  return opens <= 0 ? "Not opened yet" : opens.toLocaleString("en-US");
}

/** The latest version number when a published app has a newer draft; otherwise null. */
export function newerDraft(app: StoreApp): number | null {
  return app.status === "published" && app.currentVersion !== null && app.latestVersion > app.currentVersion
    ? app.latestVersion
    : null;
}

export function countLabel(n: number): string {
  return n === 1 ? "1 app" : `${n} apps`;
}

function matches(app: StoreApp, words: readonly string[]): boolean {
  const haystack = `${app.name}\n${app.description ?? ""}\n${app.category ?? ""}`.toLowerCase();
  return words.every((w) => haystack.includes(w));
}

export function buildStoreView(
  apps: readonly StoreApp[],
  opts: { editor: boolean; chip: ChipKey; query: string },
): StoreView {
  const published = apps.filter((a) => a.status === "published");
  const drafts = opts.editor ? apps.filter((a) => a.status === "draft") : [];
  const categories = categoriesOf(published);
  const loose = published.filter((a) => a.category === null);

  const chips: Chip[] = [{ key: "all", label: "All", count: published.length }];
  for (const c of categories) {
    chips.push({ key: `category:${c}`, label: c, count: published.filter((a) => a.category === c).length });
  }
  if (loose.length > 0) chips.push({ key: "other", label: "Other", count: loose.length });
  if (drafts.length > 0) chips.push({ key: "drafts", label: "Drafts", count: drafts.length });

  const selected: ChipKey = chips.some((c) => c.key === opts.chip) ? opts.chip : "all";

  const shelves: Shelf[] = [
    ...categories.map((c): Shelf => ({
      key: `category:${c}`, title: c, tint: tintOf(c), note: null,
      apps: published.filter((a) => a.category === c).sort(byOpensThenName),
    })),
    ...(loose.length > 0
      ? [{ key: "other", title: "Other", tint: "zinc", note: "no-category", apps: [...loose].sort(byOpensThenName) } satisfies Shelf]
      : []),
    ...(drafts.length > 0
      ? [{ key: "drafts", title: "Drafts", tint: "zinc", note: null, apps: [...drafts].sort(byOpensThenName) } satisfies Shelf]
      : []),
  ];
  const shown = selected === "all" ? shelves : shelves.filter((s) => s.key === selected);

  const mostUsed = selected === "all"
    ? published.filter((a) => a.opens30d >= 1).sort(byOpensThenName).slice(0, MOST_USED)
    : [];

  const words = opts.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const scope = selected === "all" ? [...published, ...drafts] : shown.flatMap((s) => s.apps);
  const results = words.length === 0 ? null : scope.filter((a) => matches(a, words)).sort(byOpensThenName);

  return { total: published.length, selected, chips, mostUsed, shelves: shown, results };
}
