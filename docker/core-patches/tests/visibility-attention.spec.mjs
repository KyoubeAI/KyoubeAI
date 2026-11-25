import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { ATTENTION_FALLBACK_KINDS, PATCHES, ROUTE_GATE_PATHS } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");
const VISIBILITY_MODULE = "/opt/kyoube/visibility/decide.mjs";

// server/dist/routes/attention.js of core 2026.1117.0, the whole file, verbatim
// (docker run ghcr.io/paperclipai/paperclip:2026.1117.0 cat /app/server/dist/routes/attention.js).
const ATTENTION_ROUTES_2026_1117_0 = await readFile(path.join(HERE, "fixtures", "visibility-attention-routes-2026.1117.0.js"), "utf8");

const entry = PATCHES.find((patch) => patch.id === "visibility-attention-filter");
const ROUTES = { list: "/companies/:companyId/attention", summary: "/companies/:companyId/attention/summary", taskIndex: "/companies/:companyId/attention/tasks", history: "/companies/:companyId/attention/history" };

/** The core's own answers, one per service method, each a fresh object so a pass-through is seen by identity. */
const coreAnswers = () => ({
  list: { companyId: "c1", totalCount: 7, countsBySourceKind: { review: 7 }, nextCursor: "core-cursor", items: [{ id: "review:review:h1" }] },
  summary: { companyId: "c1", totalCount: 7, deskBadgeCount: 3 },
  taskIndex: { companyId: "c1", totalCount: 7, taskIds: ["h1"] },
  history: { items: [{ id: "decision:x" }], nextCursor: null },
});

/**
 * Loads routes/attention.js of 2026.1117.0 patched with `visibility-attention-filter`, every import
 * pointed at a stand-in: the attention and decision-history services record each call in `db.calls`
 * and answer with `db.answers`; the authorization service records each decision in `db.decisions`
 * and answers company_scope:read with `scope` and issue:read with allowed; the visibility module
 * (none with `moduleMissing`) records what filterAttention is given, reads the feed through
 * fetchFeed, asks the decision once and answers with `filtered(input)`.
 */
async function load({ scope, moduleMissing = false, filtered } = {}) {
  const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const file = (name) => path.join(HERE, `.attention-${name}-under-test-${stamp}.mjs`);
  const stubs = {
    express: 'export function Router() { const routes = new Map(); return { routes, get(at, handler) { routes.set(at, handler); } }; }\n',
    "../services/attention.js":
      "export function attentionService(db) { const call = (method) => async (companyId, options) => { db.calls.push([method, companyId, options]); return db.answers[method]; };\n" +
      '  return { list: call("list"), summary: call("summary"), taskIndex: call("taskIndex"), taskQuestions: call("taskQuestions") }; }\n',
    "../services/decision-history.js": 'export function decisionHistoryService(db) { return { list: async (companyId, options) => { db.calls.push(["history", companyId, options]); return db.answers.history; } }; }\n',
    "../errors.js": "export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }\nexport const badRequest = (message) => new HttpError(400, message);\n",
    "./authz.js": "export function assertBoard() {}\nexport function assertCompanyAccess() {}\n",
    // The core's tables and drizzle's operators, which the patch imports itself for the decision target lookup.
    "@paperclipai/db": 'export const issues = { name: "issues" };\nexport const projects = { name: "projects" };\nexport const decisionTargetIssues = { name: "decision_target_issues" };\n',
    "drizzle-orm": "export const eq = () => \"eq\";\nexport const and = () => \"and\";\nexport const inArray = () => \"inArray\";\n",
    "../services/authorization.js": "export function authorizationService(db) { return { decide: async (input) => { db.decisions.push(input); return db.decide(input); } }; }\n",
    [VISIBILITY_MODULE]: moduleMissing ? null :
      "export const given = [];\nexport const lookups = [];\n" +
      "export function coreLookups(input) { return { decisionTargets: async (ids) => { lookups.push({ input, ids }); return [{ decisionId: ids[0], issueId: \"t2\", companyId: \"c1\" }]; } }; }\n" +
      "export async function filterAttention(input) { given.push(input); const feed = await input.fetchFeed(); const decision = await input.decide(\"issue:read\", { type: \"issue\", companyId: input.companyId, issueId: \"t1\" });\n" +
      "  const targets = await input.decisionTargets([\"d1\"]);\n" +
      "  return globalThis.__kyoubeAttentionAnswer({ ...input, feed, decision, targets }); }\n",
  };
  const files = Object.fromEntries(Object.keys(stubs).map((specifier, index) => [specifier, file(`import${index}`)]));
  let patched = applyToText(ATTENTION_ROUTES_2026_1117_0, entry).text.replace(/\n\/\/# sourceMappingURL=.*\n?$/, "\n");
  for (const specifier of Object.keys(stubs)) {
    patched = patched.replaceAll(`from ${JSON.stringify(specifier)}`, `from ${JSON.stringify(pathToFileURL(files[specifier]).href)}`).replaceAll(`import(${JSON.stringify(specifier)})`, `import(${JSON.stringify(pathToFileURL(files[specifier]).href)})`);
  }
  for (const [specifier, text] of Object.entries(stubs)) if (text !== null) await writeFile(files[specifier], text);
  const routesFile = file("routes");
  await writeFile(routesFile, patched);
  const cleanup = async () => { for (const at of [routesFile, ...Object.values(files)]) await rm(at, { force: true }); };
  try {
    globalThis.__kyoubeAttentionAnswer = filtered ?? (({ route }) => ({ answer: { filtered: route } }));
    const { attentionRoutes } = await import(pathToFileURL(routesFile).href);
    const db = { calls: [], decisions: [], answers: coreAnswers(), decide: ({ action }) => (action === "company_scope:read" ? scope : { allowed: true }) };
    const router = attentionRoutes(db);
    const actor = { type: "board", userId: "u1", source: "session" };
    /** Runs the handler for `at` as Express would, resolving to the response or the error it threw. */
    const request = async (at, query = {}) => {
      const res = { statusCode: 200, body: undefined, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
      try {
        await router.routes.get(at)({ params: { companyId: "c1" }, query, actor }, res);
        return { res };
      } catch (error) {
        return { res, error };
      }
    };
    const stub = async () => (moduleMissing ? null : await import(pathToFileURL(files[VISIBILITY_MODULE]).href));
    const given = async () => (await stub())?.given ?? null;
    const lookups = async () => (await stub())?.lookups ?? null;
    const schema = async () => import(pathToFileURL(files["@paperclipai/db"]).href);
    const orm = async () => import(pathToFileURL(files["drizzle-orm"]).href);
    return { db, actor, request, given, lookups, schema, orm, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

const loaded = [];
const start = async (options) => {
  const made = await load(options);
  loaded.push(made);
  return made;
};
afterEach(async () => {
  for (const made of loaded.splice(0)) await made.cleanup();
  delete globalThis.__kyoubeAttentionAnswer;
  delete globalThis.__kyoubeVisibilityLastLog;
});

describe("visibility-attention-filter", () => {
  it("anchors once on the routes' attention service, is standing, loads the module, and a second apply matches nothing", () => {
    expect(entry.standing).toContain("work-object visibility");
    expect(entry.upstream).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/routes/attention.js"]);
    expect(countMatches(ATTENTION_ROUTES_2026_1117_0, entry.pattern)).toBe(1);
    const { text, count } = applyToText(ATTENTION_ROUTES_2026_1117_0, entry);
    expect(count).toBe(1);
    expect(text.split("kyoube-visibility").length - 1).toBe(1);
    expect(text).toContain("/* kyoube-visibility (docs/groups.md) */");
    expect(text).toContain(JSON.stringify(VISIBILITY_MODULE));
    expect(countMatches(text, entry.pattern)).toBe(0);
    // Only the service the three routes share is wrapped; the history route keeps its own service.
    expect(text).toContain("res.json(await decisionHistoryService(db).list(companyId, { ...query.data, actor: req.actor, userId: req.actor.userId }));");
  });

  it("still parses", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-attention-"));
    try {
      const at = path.join(dir, "attention.mjs");
      await writeFile(at, applyToText(ATTENTION_ROUTES_2026_1117_0, entry).text);
      await promisify(execFile)(process.execPath, ["--check", at]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves everyone the decision does not refuse company scope for need-to-know on the core's own code: one service call, its answer passed through", async () => {
    for (const scope of [{ allowed: true, reason: "allow_company_member" }, { allowed: false, reason: "deny_company_boundary" }, { allowed: false, reason: "deny_missing_grant" }]) {
      const made = await start({ scope });
      const expected = {
        list: ["list", "c1", { userId: "u1", includeDismissed: true, actor: made.actor, archived: false, all: false, allowUnscopedAll: false, activitySince: undefined, activityUntil: undefined, queue: "q", cursor: "abc", sort: "decide", limit: 5 }],
        summary: ["summary", "c1", { userId: "u1", actor: made.actor }],
        taskIndex: ["taskIndex", "c1", { userId: "u1", actor: made.actor }],
      };
      for (const route of ["list", "summary", "taskIndex"]) {
        made.db.calls.length = 0;
        made.db.decisions.length = 0;
        const { res, error } = await made.request(ROUTES[route], route === "list" ? { includeDismissed: "true", queue: "q", cursor: "abc", sort: "decide", limit: "5" } : {});
        expect(error, `${scope.reason} ${route}`).toBeUndefined();
        expect(made.db.calls).toEqual([expected[route]]);
        expect(res.body).toBe(made.db.answers[route]);
        expect(made.db.decisions).toEqual([{ actor: made.actor, action: "company_scope:read", resource: { type: "company", companyId: "c1" } }]);
      }
      expect(await made.given()).toEqual([]);
    }
  });

  it("hands a restricted person's request to the module with the core's whole feed for them, read once, and answers with what it returns", async () => {
    for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
      const made = await start({ scope: { allowed: false, reason } });
      for (const route of ["list", "summary", "taskIndex"]) {
        made.db.calls.length = 0;
        made.db.decisions.length = 0;
        const query = route === "list" ? { queue: "q", cursor: "abc", sort: "decide", limit: "5", activitySince: "2026-11-01T00:00:00Z" } : {};
        const { res, error } = await made.request(ROUTES[route], query);
        expect(error, `${reason} ${route}`).toBeUndefined();
        expect(res.body).toEqual({ filtered: route });
        const routeOptions = route === "list"
          ? { userId: "u1", includeDismissed: false, actor: made.actor, archived: false, all: false, allowUnscopedAll: false, activitySince: "2026-11-01T00:00:00Z", activityUntil: undefined, queue: "q", cursor: "abc", sort: "decide", limit: 5 }
          : { userId: "u1", actor: made.actor };
        const given = (await made.given()).at(-1);
        expect([given.route, given.companyId, given.options]).toEqual([route, "c1", routeOptions]);
        // The one read: every item, no page, and for the summary and the task index the summary-only read the core's own summary makes.
        expect(made.db.calls).toEqual([["list", "c1", { ...routeOptions, all: true, allowUnscopedAll: true, cursor: undefined, limit: undefined, ...(route === "list" ? {} : { summaryOnly: true }) }]]);
        // The module's questions go to the core's decision as the person.
        expect(made.db.decisions).toEqual([
          { actor: made.actor, action: "company_scope:read", resource: { type: "company", companyId: "c1" } },
          { actor: made.actor, action: "issue:read", resource: { type: "issue", companyId: "c1", issueId: "t1" } },
        ]);
      }
    }
  });

  it("hands the module a decision target lookup over the routes' database, the core's tables and drizzle's inArray", async () => {
    const made = await start({ scope: { allowed: false, reason: "deny_kyoube_visibility" }, filtered: ({ targets }) => ({ answer: { targets } }) });
    const { res } = await made.request(ROUTES.list);
    expect(res.body).toEqual({ targets: [{ decisionId: "d1", issueId: "t2", companyId: "c1" }] });
    const [{ input, ids }] = await made.lookups();
    expect(ids).toEqual(["d1"]);
    expect(input.db).toBe(made.db);
    const schema = await made.schema();
    const orm = await made.orm();
    expect(input.tables).toEqual({ issues: schema.issues, projects: schema.projects, decisionTargetIssues: schema.decisionTargetIssues });
    expect(input.tables.decisionTargetIssues).toBe(schema.decisionTargetIssues);
    expect(input.ops).toEqual({ eq: orm.eq, and: orm.and, inArray: orm.inArray });
  });

  it("answers the module's 400 as the core's own bad request", async () => {
    const made = await start({ scope: { allowed: false, reason: "deny_kyoube_visibility" }, filtered: () => ({ badRequest: "Attention cursor no longer matches the filtered feed" }) });
    const { error } = await made.request(ROUTES.list, { cursor: "abc" });
    expect(error).toMatchObject({ status: 400, message: "Attention cursor no longer matches the filtered feed" });
  });

  it("answers a restricted person an empty Inbox, and reads nothing, while the module cannot be loaded; everyone else keeps the core's", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const made = await start({ scope: { allowed: false, reason: "deny_kyoube_visibility_unavailable" }, moduleMissing: true });
      const zero = Object.fromEntries(ATTENTION_FALLBACK_KINDS.map((kind) => [kind, 0]));
      for (const route of ["list", "summary", "taskIndex"]) {
        made.db.calls.length = 0;
        const { res, error: thrown } = await made.request(ROUTES[route]);
        expect(thrown).toBeUndefined();
        const { generatedAt, ...rest } = res.body;
        expect(Number.isFinite(Date.parse(generatedAt))).toBe(true);
        const summary = { companyId: "c1", totalCount: 0, deskBadgeCount: 0, countsBySourceKind: zero };
        expect(rest, route).toEqual(route === "list" ? { ...summary, nextCursor: null, items: [] } : route === "taskIndex" ? { ...summary, taskIds: [] } : summary);
        expect(Object.keys(res.body)[1]).toBe("generatedAt");
        expect(made.db.calls).toEqual([]);
      }
      expect(error).toHaveBeenCalledWith("[kyoube] visibility module unavailable", expect.anything());
      const open = await start({ scope: { allowed: true }, moduleMissing: true });
      const { res } = await open.request(ROUTES.summary);
      expect(res.body).toBe(open.db.answers.summary);
    } finally {
      error.mockRestore();
    }
  });

  it("leaves the history route to the route gate, which refuses it to a restricted person", async () => {
    const made = await start({ scope: { allowed: false, reason: "deny_kyoube_visibility" } });
    const { res } = await made.request(ROUTES.history, { search: "plan" });
    expect(res.body).toBe(made.db.answers.history);
    expect(made.db.decisions).toEqual([]);
    expect(ROUTE_GATE_PATHS).toContainEqual(["company", "/companies/:kyoubeCompanyId/attention/history"]);
  });

  it("answers with the kinds the core counts while the module cannot be loaded", () => {
    expect(ATTENTION_FALLBACK_KINDS).toEqual(["approval", "decision", "issue_thread_interaction", "join_request", "recovery_action", "productivity_review", "blocker_attention", "review", "failed_run", "budget_alert", "agent_error_alert"]);
    expect(ATTENTION_ROUTES_2026_1117_0).toContain("const svc = attentionService(db);");
  });

  it("is checked by the Dockerfile: one marker in routes/attention.js, which still parses, and a module with the filter", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain("test \"$(grep -c 'kyoube-visibility' /app/server/dist/routes/attention.js)\" -eq 1");
    expect(dockerfile).toContain("node --check dist/routes/attention.js");
    expect(dockerfile).toContain('for (const k of ["decideBoard", "liveEventFilter", "filterSearchResults", "filterAttention", "routeGate", "coreLookups"])');
  });
});
