// tests/unit/helpers/store-apps.ts
//
// The example apps the Apps page specs share: the mockups' eight published apps with their invented
// opens, and one draft never published.
import type { StoreApp } from "../../../src/ui/apps/store-model.js";

export function storeApp(name: string, category: string | null, opens30d: number, description: string | null, extra: Partial<StoreApp> = {}): StoreApp {
  return {
    slug: name.toLowerCase().replace(/\s+/g, "-"), name, description, icon: "🧩", status: "published",
    currentVersion: 1, latestVersion: 1, category, opens30d, ...extra,
  };
}

export const PUBLISHED: StoreApp[] = [
  storeApp("Weekly Review", "Operations", 64, "The owner's Friday review: approve, edit or reject outreach drafts, articles and owner proposals."),
  storeApp("Systems Orders", "Sales", 41, "Log enquiries, build quotes from products, custom builds, services and discounts, lock and send."),
  storeApp("Sales Prospecting", "Sales", 37, "Companies to approach, who to talk to, and why."),
  storeApp("Systems Parts", "Systems", 22, "The parts catalogue: ideas kept apart from confirmed parts, with dated prices."),
  storeApp("Blog Article Tracker", "Marketing", 18, "Shared article pipeline, deployment evidence and live Umami results."),
  storeApp("Systems Builds", "Systems", 15, "Compose builds from parts. The fit rules check every change."),
  storeApp("Marketing Activities", "Marketing", 9, "Campaigns, content pipeline, channels and owners."),
  storeApp("Systems Catalogue", "Systems", 6, "Turn sellable builds and resold systems into priced products."),
];
export const DRAFT = storeApp("Margin Calculator", "Systems", 0, "Price a build from parts, fee and target margin.", { status: "draft", currentVersion: null, latestVersion: 3 });
export const ALL = [...PUBLISHED, DRAFT];
