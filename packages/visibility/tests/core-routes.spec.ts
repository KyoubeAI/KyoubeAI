import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain .mjs module without types
import { ROUTE_GATE_PATHS } from "../../../docker/core-patches/patches.mjs";
import { COVERED_ACTIONS } from "../src/decide.js";
import { judgesMethod, refOf, type GateKind } from "../src/route-gate.js";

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
 * - plugin: a plugin's own route; the core hands it to the plugin's worker and judges nothing in what
 *   comes back, so what reaches a person is the plugin's (SECURITY.md, Visibility, "Plugin routes",
 *   which the quoted sentence comes from, audits KyoubeAI's plugins);
 * - finding: reaches hidden work and is not handled yet.
 * `checked` is "read" when that route's handler was read, "pattern" when a rule of the file's
 * `rules` covers it (a whole file or family whose first handlers were read and found uniform).
 */

type Mount = "api" | "api-before-gate" | "app" | "upgrade";
/** `line` only on a USE without a path of its own: the line of its call tells it from another in the file. */
interface CoreRoute { method: string; path: string; file: string; mount: Mount; line?: number }
const CLASSES = ["decision", "gate", "filter", "none", "not-a-person", "own", "residual", "plugin", "finding"] as const;
type RouteClass = (typeof CLASSES)[number];
/**
 * `query`: for a route that answers only requests with a query of its own shape (the headless API's
 * task list, which passes every other request on to the core's own list), a query it answers; the gate
 * kinds that judge by the query read it (readsRef).
 */
interface ClassifiedRoute extends CoreRoute { class: RouteClass; checked: "read" | "pattern"; evidence: string; rule?: string; security?: string; query?: Record<string, string> }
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

/**
 * Whether the gate reads, on a request of this method under this gate path to this route, the ref its
 * kind judges (route-gate.ts `refOf`): the request gets the path's parameters, the rest of the route's
 * path under the gate's (Express `req.path` in a `use`, "/" for the gate path itself), and a body
 * naming a source, as a POST to a decision queue's items does. Where the gate reads none it passes the
 * request on unjudged, so the entry covers the route without judging it.
 */
export function readsRef(kind: GateKind, gatePath: string, method: string, routePath: string = gatePath, query: Record<string, string> = {}): boolean {
  const params = Object.fromEntries(gatePath.split("/").filter((segment) => segment.startsWith(":")).map((segment) => [segment.slice(1), "x"]));
  const under = "/" + routePath.split("/").filter(Boolean).slice(gatePath.split("/").filter(Boolean).length).join("/");
  return refOf(kind, { method, params, path: under, query, body: { sourceId: "x" } } as never) !== null;
}

/** The ROUTE_GATE_PATHS entries that judge every request this route answers (with its `query`, where it names one), as `kind path`. */
function gateEntriesFor(route: CoreRoute & { query?: Record<string, string> }): string[] {
  if (route.mount !== "api") return [];
  return (ROUTE_GATE_PATHS as [GateKind, string][])
    .filter(([kind, gatePath]) => gateMatch(gatePath, route.path)?.aligned === true && judgesMethod(kind, route.method) && readsRef(kind, gatePath, route.method, route.path, route.query))
    .map(([kind, gatePath]) => `${kind} ${gatePath}`);
}

/**
 * The findings a ruling leaves open: none. The last, a member's profile (routes/user-profiles.js),
 * is refused to a restricted person since task 3e of the core 2026.1117.0 bump. The test pins the
 * list empty, so a new finding fails it until the route is handled.
 */
const OPEN_FINDINGS: string[] = [];

/** A pathless `use` is listed at its router's mount path, so several files, and several lines of one, can serve `USE /`: the file and that line are part of the key. */
const key = (r: CoreRoute) => `${r.mount} ${r.method} ${r.path} (${r.file}${r.line === undefined ? "" : `:${r.line}`})`;
const squash = (text: string) => text.replace(/\s+/g, " ");

/** SECURITY.md's Visibility section, from its heading to the next top-level section, whitespace squashed. */
async function visibilitySection(): Promise<string> {
  const text = await readFile(new URL("../../../SECURITY.md", import.meta.url), "utf8");
  const start = text.indexOf("\n### Visibility\n");
  const end = text.indexOf("\n## ", start + 1);
  if (start < 0 || end < 0) throw new Error("SECURITY.md has no Visibility section followed by another section");
  return squash(text.slice(start, end));
}

/** A whole word of the evidence, so `issue:read` does not stand for `issue:read_all`. */
const names = (evidence: string, action: string) => new RegExp(`(?<![\\w:])${action}(?![\\w:])`).test(evidence);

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

/** The methods a core route can answer and the gate may judge; HEAD runs a GET route's handler. */
const STANDARD = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
/** Methods no route of the core is registered for: Express answers OPTIONS itself, from the paths alone. */
const UNROUTED = ["OPTIONS", "PROPFIND", "TRACE", "SEARCH"];

describe("judgesMethod", () => {
  it("judges reads only for the read kinds and writes only for company_write, and never a method no core route is registered for", () => {
    expect(judgesMethod("company", "GET")).toBe(true);
    expect(judgesMethod("company", "head")).toBe(true);
    expect(judgesMethod("company", "POST")).toBe(false);
    expect(judgesMethod("company", "USE")).toBe(false);
    expect(judgesMethod("company_write", "PATCH")).toBe(true);
    expect(judgesMethod("company_write", "GET")).toBe(false);
    expect(judgesMethod("issue", "DELETE")).toBe(true);
    for (const kind of new Set((ROUTE_GATE_PATHS as Array<[GateKind, string]>).map(([kind]) => kind))) {
      for (const method of UNROUTED) expect(judgesMethod(kind, method), `${kind} ${method}`).toBe(false);
    }
  });

  it("counts a USE or ALL route as judged only for a kind that judges every method a route can answer", () => {
    for (const kind of new Set((ROUTE_GATE_PATHS as Array<[GateKind, string]>).map(([kind]) => kind))) {
      const every = STANDARD.every((method) => judgesMethod(kind, method));
      expect([judgesMethod(kind, "USE"), judgesMethod(kind, "ALL")], kind).toEqual([every, every]);
    }
    expect(judgesMethod("issue", "USE")).toBe(true);
    expect(judgesMethod("decision", "USE")).toBe(false);
  });

  it("judges, for each kind that reads a row, only methods the core's routes under its paths answer, and for the kinds that judge their whole family exactly those (HEAD with GET)", async () => {
    // A request under an entry's path can reach a route whose path extends it, where a route parameter
    // may take an entry literal's value. A method no such route answers gets the core's API route not
    // found whatever the row; judging it would answer a hidden row the gate's 404 instead.
    const inventory = JSON.parse(await readFile(new URL("./fixtures/core-routes-2026.1207.0.json", import.meta.url), "utf8")) as CoreRoute[];
    const reaches = (entry: string, route: string) => {
      const g = entry.split("/").filter(Boolean), r = route.split("/").filter(Boolean);
      return r.length >= g.length && g.every((part, i) => part.startsWith(":") || r[i]!.startsWith(":") || part.toLowerCase() === r[i]!.toLowerCase());
    };
    // A `use` that answers a row it does not find, or may not show, itself, on every method, before any
    // route: routes/mcp-apps.js readableTask (:25-49, core 2026.1207.0) answers `Task not found` for a
    // ref that is no UUID, a missing task and one the decision refuses, whatever the method. Under it
    // every method is served, and a kind there must judge every one, or the issue gate behind it would.
    const ANSWERING_USES = new Set(["api USE /issues/:issueId/mcp-app-views (routes/mcp-apps.js)", "api USE /issues/:issueId/tool-call-progress (routes/mcp-apps.js)"]);
    expect(inventory.filter((route) => ANSWERING_USES.has(key(route))).length, "every answering use is in the inventory").toBe(ANSWERING_USES.size);
    const served = new Map<GateKind, Set<string>>();
    for (const [kind, entry] of ROUTE_GATE_PATHS as Array<[GateKind, string]>) {
      const methods = served.get(kind) ?? new Set<string>();
      for (const route of inventory) {
        if (route.mount !== "api" || !reaches(entry, route.path)) continue;
        if (ANSWERING_USES.has(key(route))) for (const method of STANDARD) methods.add(method);
        if (route.method === "USE" || route.method === "ALL") continue;
        methods.add(route.method);
        if (route.method === "GET") methods.add("HEAD");
      }
      served.set(kind, methods);
    }
    const judged = (kind: GateKind) => STANDARD.filter((method) => judgesMethod(kind, method));
    // No row read here: the path's company, or the person's companies, so every row answers alike.
    const noRow = new Set(["company", "company_write", "environment_lease_list", "headless_issue_list"]);
    // Reads only by design: their writes keep the core's own checks (a case's own case access, a trust
    // rule made from an action request).
    const readsOnly = new Set(["case", "tool_connection", "tool_run", "issue_company"]);
    for (const [kind, methods] of served) {
      if (noRow.has(kind)) continue;
      expect(judged(kind).filter((method) => !methods.has(method)), `${kind} judges a method none of its routes answers`).toEqual([]);
      if (!readsOnly.has(kind)) expect(judged(kind), kind).toEqual(STANDARD.filter((method) => methods.has(method)));
    }
  });
});

describe("readsRef", () => {
  it("is true where the gate path names the kind's ref, and for a POST naming an Inbox source in its body", () => {
    expect(readsRef("issue", "/issues/:kyoubeRef", "GET")).toBe(true);
    expect(readsRef("company", "/companies/:kyoubeCompanyId/routines", "GET")).toBe(true);
    expect(readsRef("company_write", "/companies/:kyoubeCompanyId/teams/catalog", "POST")).toBe(true);
    expect(readsRef("decision_source", "/companies/:kyoubeCompanyId/decision-queues/:kyoubeQueueKey/items/:kyoubeSourceKind/:kyoubeRef", "DELETE")).toBe(true);
    expect(readsRef("decision_source", "/companies/:kyoubeCompanyId/decision-queues/:kyoubeQueueKey/items", "POST")).toBe(true);
  });

  it("is false where the gate reads no ref and passes the request on: a queue's list of items, and a POST under the queue's items other than to the items themselves", () => {
    const items = "/companies/:kyoubeCompanyId/decision-queues/:kyoubeQueueKey/items";
    expect(readsRef("decision_source", items, "GET")).toBe(false);
    expect(readsRef("issue", "/issues", "GET")).toBe(false);
    expect(readsRef("decision_source", items, "POST", "/companies/:companyId/decision-queues/:key/items/x")).toBe(false);
    expect(readsRef("decision_source", items, "POST", "/companies/:companyId/decision-queues/:key/items/:sourceKind/:sourceId")).toBe(false);
    expect(readsRef("decision_source", items, "POST", "/companies/:companyId/decision-queues/:key/items")).toBe(true);
  });

  it("reads, for the headless task list, the company only where the query is one the headless API answers, at the list itself", () => {
    const list = "/companies/:kyoubeCompanyId/issues";
    expect(readsRef("headless_issue_list", list, "GET")).toBe(false);
    expect(readsRef("headless_issue_list", list, "GET", list, { q: "plan" })).toBe(false);
    expect(readsRef("headless_issue_list", list, "GET", list, { headless: "1" })).toBe(true);
    expect(readsRef("headless_issue_list", list, "GET", "/companies/:companyId/issues/chat-bootstrap", { headless: "1" })).toBe(false);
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

  it("are gate exactly where a ROUTE_GATE_PATHS entry whose kind judges the method, and whose path names the ref the kind reads, covers the route, and name those entries", async () => {
    const { classes } = await pinned();
    const wrong = classes.routes.flatMap((r) => {
      const entries = gateEntriesFor(r);
      if (entries.length === 0) return r.class === "gate" ? [`${key(r)}: gate, but no ROUTE_GATE_PATHS entry judges it`] : [];
      if (r.class !== "gate") return [`${key(r)}: ${r.class}, but ${entries.join("; ")} judges it`];
      return r.evidence === entries.join("; ") ? [] : [`${key(r)}: evidence should be ${entries.join("; ")}`];
    });
    expect(wrong).toEqual([]);
  });

  it("quote, for each residual and plugin route, at least a full clause (40 characters) of SECURITY.md's Visibility section", async () => {
    const { classes } = await pinned();
    const section = await visibilitySection();
    const missing = classes.routes.filter((r) => (r.class === "residual" || r.class === "plugin") && (r.security === undefined || squash(r.security).trim().length < 40 || !section.includes(squash(r.security).trim())));
    expect(missing.map((r) => `${key(r)}: ${JSON.stringify(r.security)}`)).toEqual([]);
  });

  it("name, for each decision route, an action the decision covers (COVERED_ACTIONS)", async () => {
    const { classes } = await pinned();
    const unnamed = classes.routes.filter((r) => r.class === "decision" && !COVERED_ACTIONS.some((action) => names(r.evidence, action)));
    expect(unnamed.map((r) => `${key(r)}: ${r.evidence}`)).toEqual([]);
  });

  it("leave no finding", async () => {
    const { classes } = await pinned();
    const findings = classes.routes.filter((r) => r.class === "finding").map((r) => `${r.method} ${r.path}`).sort();
    expect(OPEN_FINDINGS).toEqual([]);
    expect(findings).toEqual([]);
  });
});
