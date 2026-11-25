import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain .mjs module without types
import { ROUTE_GATE_PATHS } from "../../../docker/core-patches/patches.mjs";
import { judgesMethod, type GateKind } from "../src/route-gate.js";

/**
 * Every route the pinned core serves (tests/fixtures/core-routes-<version>.json, written by
 * scripts/extract-core-routes.mjs) and what need-to-know does with it
 * (tests/fixtures/core-route-classes-<version>.json). Each route has exactly one class:
 * - decision: the handler asks the core's authorization decision for a covered action, which the
 *   visibility hook judges (the evidence names the call and its file and line);
 * - gate: the route gate stands in front of the handler (computed here from ROUTE_GATE_PATHS);
 * - filter: a visibility patch filters what it answers;
 * - none: no work object in what it reads, writes or answers;
 * - not-a-person: an agent, a run, a webhook, an instance admin or another caller that is not a
 *   restricted person in the company;
 * - own: keyed by the caller, it reaches only the caller's own records;
 * - residual: open on purpose, as the quoted sentence of SECURITY.md says;
 * - finding: reaches hidden work and is not handled yet.
 * `checked` is "read" when that route's handler was read, "pattern" when a rule of the file's
 * `rules` covers it (a whole file or family whose first handlers were read and found uniform).
 */

type Mount = "api" | "api-before-gate" | "app" | "upgrade";
interface CoreRoute { method: string; path: string; file: string; mount: Mount }
const CLASSES = ["decision", "gate", "filter", "none", "not-a-person", "own", "residual", "finding"] as const;
type RouteClass = (typeof CLASSES)[number];
interface ClassifiedRoute extends CoreRoute { class: RouteClass; checked: "read" | "pattern"; evidence: string; rule?: string; security?: string }
interface RouteClasses { coreVersion: string; rules: Record<string, string>; routes: ClassifiedRoute[] }

/**
 * How the route gate's `api.use(path, …)` meets a route of the API router: Express matches a `use`
 * path as a prefix on whole segments, case-insensitively, a parameter taking any one segment. Null
 * when the gate path does not cover every request the route answers (a gate literal where the route
 * has a parameter covers only that one value). `aligned` when each of the gate's parameters falls on
 * a parameter of the route, so the gate reads the same id as the handler; a gate parameter on a
 * literal segment (`/issues/:ref` on `/issues/labels`) reads that literal as an id instead.
 */
export function gateMatch(gatePath: string, routePath: string): { aligned: boolean } | null {
  const gate = gatePath.split("/").filter(Boolean);
  const route = routePath.split("/").filter(Boolean);
  if (route.length < gate.length) return null;
  let aligned = true;
  for (const [i, segment] of gate.entries()) {
    const routeSegment = route[i] ?? "";
    if (segment.startsWith(":")) {
      if (!routeSegment.startsWith(":")) aligned = false;
    } else if (segment.toLowerCase() !== routeSegment.toLowerCase()) return null;
  }
  return { aligned };
}

/** The ROUTE_GATE_PATHS entries that judge every request this route answers, as `kind path`. */
function gateEntriesFor(route: CoreRoute): string[] {
  if (route.mount !== "api") return [];
  return (ROUTE_GATE_PATHS as [GateKind, string][])
    .filter(([kind, gatePath]) => gateMatch(gatePath, route.path)?.aligned === true && judgesMethod(kind, route.method))
    .map(([kind, gatePath]) => `${kind} ${gatePath}`);
}

/**
 * The findings left open for a ruling (task 3c of the core 2026.1117.0 bump stopped at more than
 * about twenty-five; its report gives what each returns and what would close it). This list may
 * only shrink: a new finding fails the test, and each one closed comes off it, until it is empty.
 */
const OPEN_FINDINGS = [
  // agents.js: task sessions and runtime state of any agent, and runtime requests of any run
  "GET /agents/:id/runtime-state",
  "POST /agents/:id/runtime-state/reset-session",
  "GET /agents/:id/task-sessions",
  "POST /heartbeat-runs/:runId/runtime-requests/:requestId/resolve",
  // approvals.js: acting on an approval by id
  "POST /approvals/:id/approve",
  "GET /approvals/:id/comments",
  "POST /approvals/:id/comments",
  "POST /approvals/:id/reject",
  "POST /approvals/:id/request-revision",
  "POST /approvals/:id/resubmit",
  // costs.js: accounting
  "GET /companies/:companyId/accounting/events/:eventId/adjustments",
  "POST /companies/:companyId/accounting/events/:eventId/adjustments",
  "GET /companies/:companyId/accounting/health",
  "GET /companies/:companyId/accounting/inspect",
  "GET /companies/:companyId/accounting/invoices",
  "POST /companies/:companyId/accounting/invoices",
  "GET /companies/:companyId/accounting/invoices/:invoiceId",
  "POST /companies/:companyId/accounting/repair",
  "POST /companies/:companyId/accounting/retry",
  // email.js: sending from any task
  "POST /companies/:companyId/email/send",
  // routines.js
  "GET /companies/:companyId/routines",
  "POST /companies/:companyId/routines",
  "DELETE /routine-triggers/:id",
  "PATCH /routine-triggers/:id",
  "POST /routine-triggers/:id/rotate-secret",
  "GET /routines/:id",
  "PATCH /routines/:id",
  "GET /routines/:id/description/annotations",
  "POST /routines/:id/description/annotations",
  "GET /routines/:id/description/annotations/:threadId",
  "PATCH /routines/:id/description/annotations/:threadId",
  "POST /routines/:id/description/annotations/:threadId/comments",
  "GET /routines/:id/revisions",
  "POST /routines/:id/revisions/:revisionId/restore",
  "POST /routines/:id/run",
  "GET /routines/:id/runs",
  "POST /routines/:id/triggers",
  // secrets.js: agents' secret proposals
  "GET /companies/:companyId/secret-proposals",
  "POST /companies/:companyId/secret-proposals/:id/approve",
  "POST /companies/:companyId/secret-proposals/:id/reject",
  // company-skills.js: any project's workspace files
  "POST /companies/:companyId/skills/browse-project",
  "POST /companies/:companyId/skills/scan-projects",
  // status-cards.js (experimental)
  "GET /companies/:companyId/status-cards",
  "POST /companies/:companyId/status-cards",
  "DELETE /status-cards/:id",
  "GET /status-cards/:id",
  "PATCH /status-cards/:id",
  "PUT /status-cards/:id/query",
  "POST /status-cards/:id/recompile",
  "POST /status-cards/:id/refresh",
  "PUT /status-cards/:id/summary",
  "GET /status-cards/:id/summary-revisions",
  "GET /status-cards/:id/updates",
  // summary-slots.js (experimental)
  "GET /companies/:companyId/summary-slots/:scopeKind/:slotKey",
  "PUT /companies/:companyId/summary-slots/:scopeKind/:slotKey",
  "POST /companies/:companyId/summary-slots/:scopeKind/:slotKey/generate",
  "GET /companies/:companyId/summary-slots/:scopeKind/:slotKey/revisions",
  // user-profiles.js: another member's recent tasks and activity
  "GET /companies/:companyId/users/:userSlug/profile",
  // plugins.js: what a plugin's own routes answer
  "POST /plugins/:pluginId/actions/:key",
  "USE /plugins/:pluginId/api",
  "POST /plugins/:pluginId/bridge/action",
  "POST /plugins/:pluginId/bridge/data",
  "GET /plugins/:pluginId/bridge/stream/:channel",
  "POST /plugins/:pluginId/data/:key",
  "POST /plugins/tools/execute",
  // tool-gateway.js: a tool session for any run
  "POST /tool-gateway/sessions",
];

/** A pathless `use` is listed at its router's mount path, so several files can serve `USE /`: the file is part of the key. */
const key = (r: CoreRoute) => `${r.mount} ${r.method} ${r.path} (${r.file})`;
const squash = (text: string) => text.replace(/\s+/g, " ");

/**
 * The inventory and its classes for the core the build pins (CORE_VERSION in
 * docker/core-patches/patches.mjs). A missing fixture means the pin moved: docs/upgrading.md
 * ("Upgrading the core") says how to make the new ones.
 */
async function pinned(): Promise<{ version: string; routes: CoreRoute[]; classes: RouteClasses }> {
  const patches = await readFile(new URL("../../../docker/core-patches/patches.mjs", import.meta.url), "utf8");
  const version = /^export const CORE_VERSION = "([^"]+)";$/m.exec(patches)?.[1];
  if (version === undefined) throw new Error("no CORE_VERSION in docker/core-patches/patches.mjs");
  const load = async (name: string) => {
    try {
      return JSON.parse(await readFile(new URL(`./fixtures/${name}-${version}.json`, import.meta.url), "utf8"));
    } catch (err) {
      throw new Error(`tests/fixtures/${name}-${version}.json is missing or unreadable: the core pin moved to ${version}; make the route inventory and classify it (docs/upgrading.md, "Upgrading the core"). ${String(err)}`);
    }
  };
  return { version, routes: await load("core-routes"), classes: await load("core-route-classes") };
}

describe("gateMatch", () => {
  it("matches a prefix on whole segments, a parameter taking one segment", () => {
    expect(gateMatch("/issues/:ref", "/issues/:id")).toEqual({ aligned: true });
    expect(gateMatch("/issues/:ref", "/issues/:id/comments/:commentId")).toEqual({ aligned: true });
    expect(gateMatch("/companies/:c/issues/:ref", "/companies/:companyId/issues/:issueId/attachments")).toEqual({ aligned: true });
    expect(gateMatch("/issues/:ref", "/issues")).toBeNull();
    expect(gateMatch("/issues/:ref", "/issuesx/:id")).toBeNull();
    expect(gateMatch("/issues/:ref", "/companies/:companyId/issues/:id")).toBeNull();
  });

  it("ignores case, as Express does", () => {
    expect(gateMatch("/Issues/:ref", "/issues/:id")).toEqual({ aligned: true });
  });

  it("is not aligned when a gate parameter falls on a literal segment of the route", () => {
    expect(gateMatch("/issues/:ref", "/issues/labels")).toEqual({ aligned: false });
    expect(gateMatch("/companies/:c/decisions", "/companies/stats/decisions")).toEqual({ aligned: false });
  });

  it("does not cover a route whose parameter the gate spells as a literal", () => {
    expect(gateMatch("/companies/:c/export", "/companies/:companyId/:thing")).toBeNull();
  });
});

describe("judgesMethod", () => {
  it("judges reads only for the read kinds, writes only for company_write, every method otherwise", () => {
    expect(judgesMethod("company", "GET")).toBe(true);
    expect(judgesMethod("company", "head")).toBe(true);
    expect(judgesMethod("company", "POST")).toBe(false);
    expect(judgesMethod("company", "USE")).toBe(false);
    expect(judgesMethod("company_write", "PATCH")).toBe(true);
    expect(judgesMethod("company_write", "GET")).toBe(false);
    expect(judgesMethod("issue", "DELETE")).toBe(true);
    expect(judgesMethod("issue", "USE")).toBe(true);
    expect(judgesMethod("issue", "ALL")).toBe(true);
  });
});

describe("core route classes", () => {
  it("are for the pinned core", async () => {
    const { version, classes } = await pinned();
    expect(classes.coreVersion, `core-route-classes-${version}.json says it is for ${classes.coreVersion}`).toBe(version);
  });

  it("give every route of the inventory exactly one class, and name no route the inventory lacks", async () => {
    const { routes, classes } = await pinned();
    const inventory = new Map(routes.map((r) => [key(r), r]));
    expect(inventory.size, "the inventory lists a route twice").toBe(routes.length);
    const seen = new Map<string, number>();
    for (const r of classes.routes) seen.set(key(r), (seen.get(key(r)) ?? 0) + 1);
    expect([...seen].filter(([, n]) => n > 1).map(([k]) => k), "classified more than once").toEqual([]);
    expect(routes.filter((r) => !seen.has(key(r))).map(key), "routes without a class").toEqual([]);
    expect(classes.routes.filter((r) => !inventory.has(key(r))).map(key), "classes for routes the core does not serve").toEqual([]);
  });

  it("have a known class, a checked value and evidence, and a pattern names a rule of the file", async () => {
    const { classes } = await pinned();
    const bad = classes.routes.filter(
      (r) => !CLASSES.includes(r.class) || !["read", "pattern"].includes(r.checked) || r.evidence.trim() === "" || (r.checked === "pattern" && (r.rule === undefined || !(r.rule in classes.rules))),
    );
    expect(bad.map(key)).toEqual([]);
    const used = new Set(classes.routes.map((r) => r.rule));
    expect(Object.keys(classes.rules).filter((rule) => !used.has(rule)), "rules no route uses").toEqual([]);
  });

  it("are gate exactly where a ROUTE_GATE_PATHS entry whose kind judges the method covers the route, and name those entries", async () => {
    const { classes } = await pinned();
    const wrong = classes.routes.flatMap((r) => {
      const entries = gateEntriesFor(r);
      if (entries.length === 0) return r.class === "gate" ? [`${key(r)}: gate, but no ROUTE_GATE_PATHS entry judges it`] : [];
      if (r.class !== "gate") return [`${key(r)}: ${r.class}, but ${entries.join("; ")} judges it`];
      return r.evidence === entries.join("; ") ? [] : [`${key(r)}: evidence should be ${entries.join("; ")}`];
    });
    expect(wrong).toEqual([]);
  });

  it("quote, for each residual, a sentence SECURITY.md has", async () => {
    const { classes } = await pinned();
    const security = squash(await readFile(new URL("../../../SECURITY.md", import.meta.url), "utf8"));
    const missing = classes.routes.filter((r) => r.class === "residual" && (r.security === undefined || r.security.trim() === "" || !security.includes(squash(r.security))));
    expect(missing.map((r) => `${key(r)}: ${JSON.stringify(r.security)}`)).toEqual([]);
  });

  it("leave no finding beyond the ones awaiting a ruling", async () => {
    const { classes } = await pinned();
    const findings = classes.routes.filter((r) => r.class === "finding").map((r) => `${r.method} ${r.path}`).sort();
    expect(findings).toEqual([...OPEN_FINDINGS].sort());
  });
});
