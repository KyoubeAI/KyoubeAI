import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { ATTENTION_FALLBACK_KINDS, ATTENTION_FALLBACK_VIEWS, PATCHES, ROUTE_GATE_PATHS } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");
const VISIBILITY_MODULE = "/opt/kyoube/visibility/decide.mjs";

// server/dist/routes/attention.js of core 2026.1207.0, the whole file, verbatim
// (docker run ghcr.io/paperclipai/paperclip:2026.1207.0 cat /app/server/dist/routes/attention.js;
// sha256 3a525086caacda012b2a77532b142a5932253a7111e58ef7ee4d86a35666c3e0).
const ATTENTION_ROUTES = await readFile(path.join(HERE, "fixtures", "visibility-attention-routes-2026.1207.0.js"), "utf8");

const entry = PATCHES.find((patch) => patch.id === "visibility-attention-filter");
/** A card's source id: the route takes only a UUID (routes/attention.js:46). */
const CARD = "5555aaaa-5555-4555-8555-55555555aaaa";
const ROUTES = { list: "/companies/:companyId/attention", summary: "/companies/:companyId/attention/summary", taskIndex: "/companies/:companyId/attention/tasks", history: "/companies/:companyId/attention/history" };

/** The core's own answers, one per service method, each a fresh object so a pass-through is seen by identity. */
const coreAnswers = () => ({
  list: { companyId: "c1", totalCount: 7, deskBadgeCount: 3, viewCounts: { mine: 3 }, countsBySourceKind: { review: 7 }, nextCursor: "core-cursor", items: [{ id: "review:review:h1" }] },
  summary: { companyId: "c1", totalCount: 7, deskBadgeCount: 3 },
  taskIndex: { companyId: "c1", totalCount: 7, taskIds: ["h1"] },
  history: { items: [{ id: "decision:x" }], nextCursor: null },
  // services/attention-receipts.js list: what the route adds to For you (routes/attention.js:163-166).
  receipts: [{ id: "act-h1", sourceKind: "issue_thread_interaction", issue: { id: "h1", title: "Hidden task" } }],
  // The card actions (routes/attention.js:172-343).
  claim: { sourceKind: "issue_thread_interaction", sourceId: CARD, issueId: "t1", claimedByUserId: "u1", alreadyClaimed: false, previousAddresseeAgentId: null },
  transfer: { sourceKind: "issue_thread_interaction", sourceId: CARD, issueId: "t1", transferredToUserId: "u2", previousAddresseeUserId: null, alreadyTransferred: false, previousAddresseeAgentId: null },
  withdrawTarget: { sourceKind: "issue_thread_interaction", issueId: "t1", issue: { id: "t1" } },
  hideForUser: { issueId: "core-lead", itemKey: "attention:k", fingerprint: "f", until: null },
  alreadyClosedError: null,
});
/** What the stand-in module answers with by default: the route, and For you's receipts as the module would give them. */
const MODULE_RECEIPTS = [{ id: "act-v1", sourceKind: "issue_thread_interaction", issue: { id: "v1", title: "Visible task" } }];

/**
 * Loads routes/attention.js of 2026.1207.0 patched with `visibility-attention-filter`, every import
 * but zod pointed at a stand-in: the attention, receipts and decision-history services record each
 * call in `db.calls` and answer with `db.answers`; the authorization service records each decision in
 * `db.decisions` and answers company_scope:read with `scope` and issue:read with allowed; the
 * visibility module (none with `moduleMissing`) records what filterAttention is given, makes both of
 * its reads through fetchFeed, reads the receipts for For you, asks the decision once and the lookups
 * once each, and answers with `filtered(input)`.
 */
async function load({ scope, moduleMissing = false, filtered } = {}) {
  const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const file = (name) => path.join(HERE, `.attention-${name}-under-test-${stamp}.mjs`);
  const stubs = {
    express:
      "export function Router() { const routes = new Map(); return { routes, get(at, ...handlers) { routes.set(at, handlers.at(-1)); }, post(at, ...handlers) { routes.set(`POST ${at}`, handlers.at(-1)); } }; }\n",
    "../services/attention-provider-limits.js": "export async function attentionRunHistory() { return []; }\n",
    // The core's own, routes/attention.js:4 imports these four from it.
    "@paperclipai/shared":
      'export const ATTENTION_SOURCE_KINDS = ["approval", "decision", "issue_thread_interaction"];\nexport const DECISION_HISTORY_SCOPES = ["mine", "all"];\n' +
      "export const attentionCloseSchema = {};\nexport const attentionTransferSchema = {};\n",
    "../services/attention.js":
      "export function attentionService(db) { const call = (method) => async (companyId, options) => { db.calls.push([method, companyId, options]); return db.answers[method]; };\n" +
      '  return { list: call("list"), summary: call("summary"), taskIndex: call("taskIndex"), taskQuestions: call("taskQuestions"), claim: call("claim"), hideForUser: call("hideForUser"), transfer: call("transfer"), withdrawTarget: call("withdrawTarget"), alreadyClosedError: call("alreadyClosedError") }; }\n',
    "../services/company-search-rate-limit.js": "export function createCompanySearchRateLimiter() { return { consume: () => ({ allowed: true, limit: 1, remaining: 1 }) }; }\n",
    "../services/attention-receipts.js":
      'export function attentionReceiptService(db) { return { list: async (companyId, options) => { db.calls.push(["receipts", companyId, options]); return db.answers.receipts; } }; }\n' +
      "export async function attentionHandledFor() { return null; }\nexport function attentionHandledDetails() { return {}; }\n",
    "../services/decision-history.js": 'export function decisionHistoryService(db) { return { list: async (companyId, options) => { db.calls.push(["history", companyId, options]); return db.answers.history; } }; }\n',
    "../services/decisions.js": "export function decisionService() { return {}; }\n",
    "../services/decision-wakeup.js": "export function createDecisionWakeOriginAgent() { return () => {}; }\n",
    "../services/heartbeat.js": "export function heartbeatService() { return { wakeup: () => {} }; }\n",
    "../services/activity-log.js": "export async function logActivity() {}\n",
    "../middleware/validate.js": "export function validate() { return (req, res, next) => next(); }\n",
    "../errors.js": "export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }\nexport const badRequest = (message) => new HttpError(400, message);\n",
    "./authz.js": "export function assertBoard() {}\nexport function assertCompanyAccess() {}\nexport function getActorInfo() { return {}; }\n",
    "./approvals.js": "export async function cancelApprovalAndNotify() {}\n",
    "./issues.js": "export async function withdrawIssueThreadInteractionAndNotify() {}\n",
    // The core's tables and drizzle's operators, which the patch imports itself for the decision lookups.
    "@paperclipai/db":
      'export const issues = { name: "issues" };\nexport const projects = { name: "projects" };\nexport const decisions = { name: "decisions" };\nexport const decisionTargetIssues = { name: "decision_target_issues" };\nexport const issueThreadInteractions = { name: "issue_thread_interactions" };\n',
    "drizzle-orm": "export const eq = () => \"eq\";\nexport const and = () => \"and\";\nexport const inArray = () => \"inArray\";\n",
    "../services/authorization.js":
      "export function authorizationService(db) { return { decide: async (input) => { db.decisions.push(input); return db.decide(input); } }; }\nexport async function issueReadSqlCondition() { return null; }\n",
    [VISIBILITY_MODULE]: moduleMissing ? null :
      "export const given = [];\nexport const lookups = [];\nexport const cards = [];\n" +
      "export function coreLookups(input) { return {\n" +
      "  interactionTask: async (id) => { lookups.push({ input, interaction: id }); return { companyId: \"c1\", issueId: \"t3\" }; },\n" +
      "  decisionTargets: async (ids) => { lookups.push({ input, ids }); return [{ decisionId: ids[0], issueId: \"t2\", companyId: \"c1\" }]; },\n" +
      "  findDecision: async (id) => { lookups.push({ input, id }); return { companyId: \"c1\", originIssueId: \"t1\", ruleKey: null, targets: [] }; } }; }\n" +
      "const EVERY_CARD = { view: \"all\", includeDismissed: true, activitySince: undefined, activityUntil: undefined, queue: undefined, sort: undefined };\n" +
      "export async function filterAttention(input) { given.push(input); const feed = await input.fetchFeed({ ...EVERY_CARD, archived: false }); const counted = await input.fetchFeed({ ...EVERY_CARD, archived: true });\n" +
      "  const receipts = input.options.view === \"mine\" ? await input.fetchReceipts() : undefined;\n" +
      "  const decision = await input.decide(\"issue:read\", { type: \"issue\", companyId: input.companyId, issueId: \"t1\" });\n" +
      "  const targets = await input.decisionTargets([\"d1\"]);\n" +
      "  const found = await input.findDecision(\"d2\");\n" +
      "  return globalThis.__kyoubeAttentionAnswer({ ...input, feed, counted, receipts, decision, targets, found }); }\n" +
      // The card actions: records what it is given, makes one read and one of each lookup, and answers with __kyoubeCardAnswer.
      "export async function attentionCard(input) { cards.push(input); const feed = await input.fetchFeed({ archived: false });\n" +
      "  const decision = await input.decide(\"issue:read\", { type: \"issue\", companyId: input.companyId, issueId: \"t1\" });\n" +
      "  const interaction = await input.findInteraction(\"q1\");\n  const found = await input.findDecision(\"d2\");\n" +
      "  return (globalThis.__kyoubeCardAnswer ?? (() => ({ answer: \"core\" })))({ ...input, feed, decision, interaction, found }); }\n",
  };
  const files = Object.fromEntries(Object.keys(stubs).map((specifier, index) => [specifier, file(`import${index}`)]));
  let patched = applyToText(ATTENTION_ROUTES, entry).text.replace(/\n\/\/# sourceMappingURL=.*\n?$/, "\n");
  for (const specifier of Object.keys(stubs)) {
    patched = patched.replaceAll(`from ${JSON.stringify(specifier)}`, `from ${JSON.stringify(pathToFileURL(files[specifier]).href)}`).replaceAll(`import(${JSON.stringify(specifier)})`, `import(${JSON.stringify(pathToFileURL(files[specifier]).href)})`);
  }
  for (const [specifier, text] of Object.entries(stubs)) if (text !== null) await writeFile(files[specifier], text);
  const routesFile = file("routes");
  await writeFile(routesFile, patched);
  const cleanup = async () => { for (const at of [routesFile, ...Object.values(files)]) await rm(at, { force: true }); };
  try {
    globalThis.__kyoubeAttentionAnswer = filtered ?? (({ route, options }) => ({ answer: { filtered: route, ...(options.view === "mine" ? { receipts: MODULE_RECEIPTS } : {}) } }));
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
    /** Runs the POST handler for a card action, as Express would, resolving to the response or the error it threw. */
    const post = async (action, body = {}, { sourceKind = "issue_thread_interaction", sourceId = CARD } = {}) => {
      const res = { statusCode: 200, body: undefined, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
      try {
        await router.routes.get(`POST /companies/:companyId/attention/:sourceKind/:sourceId/${action}`)({ params: { companyId: "c1", sourceKind, sourceId }, query: {}, body, actor }, res);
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
    const cards = async () => (await stub())?.cards ?? null;
    return { db, actor, request, post, given, lookups, cards, schema, orm, cleanup };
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
  delete globalThis.__kyoubeCardAnswer;
  delete globalThis.__kyoubeVisibilityLastLog;
  delete globalThis.__kyoubeVisibilityAttentionLastLog;
});

/** What routes/attention.js (2026.1207.0) hands svc.list for a query (:131-160), with the query's own strings. */
const listOptions = (actor, query = {}) => ({
  userId: "u1", includeDismissed: query.includeDismissed === "true", actor, archived: query.archived === "true", view: query.view, all: query.all === "true",
  allowUnscopedAll: query.all === "true", activitySince: query.activitySince, activityUntil: query.activityUntil, queue: query.queue, cursor: query.cursor,
  sort: query.sort, limit: query.limit === undefined ? undefined : Number(query.limit),
});
/** The module's reads (packages/visibility/src/attention.ts EVERY_CARD), each with `archived: false` and `archived: true`. */
const EVERY_CARD = { view: "all", includeDismissed: true, activitySince: undefined, activityUntil: undefined, queue: undefined, sort: undefined };
/** The response as Express sends it (res.json serialises the body). */
const sent = (res) => JSON.parse(JSON.stringify(res.body));

describe("visibility-attention-filter", () => {
  it("anchors once on the routes' attention service, is standing, loads the module, and a second apply matches nothing", () => {
    expect(entry.standing).toContain("work-object visibility");
    expect(entry.upstream).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/routes/attention.js"]);
    expect(countMatches(ATTENTION_ROUTES, entry.pattern)).toBe(1);
    const { text, count } = applyToText(ATTENTION_ROUTES, entry);
    expect(count).toBe(1);
    expect(text.split("kyoube-visibility").length - 1).toBe(1);
    expect(text).toContain("/* kyoube-visibility (docs/groups.md) */");
    expect(text).toContain(JSON.stringify(VISIBILITY_MODULE));
    expect(countMatches(text, entry.pattern)).toBe(0);
    // Only the service the three routes share is wrapped; the history route keeps its own service.
    expect(text).toContain("res.json(await decisionHistoryService(db).list(companyId, {\n            ...filters,");
    // For you's receipts are added by the route after the service answers, from the receipts service
    // the patch reads them from too (routes/attention.js:7 and :163-166).
    expect(ATTENTION_ROUTES).toContain('import { attentionHandledDetails, attentionHandledFor, attentionReceiptService, } from "../services/attention-receipts.js";');
    expect(ATTENTION_ROUTES).toContain('        if (view === "mine") {\n            feed.receipts = await attentionReceiptService(db).list(companyId, { userId: req.actor.userId, actor: req.actor });\n        }\n        res.json(feed);');
  });

  it("still parses", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-attention-"));
    try {
      const at = path.join(dir, "attention.mjs");
      await writeFile(at, applyToText(ATTENTION_ROUTES, entry).text);
      await promisify(execFile)(process.execPath, ["--check", at]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves everyone the decision does not refuse company scope for need-to-know on the core's own code: one service call, its answer and receipts passed through", async () => {
    for (const scope of [{ allowed: true, reason: "allow_company_member" }, { allowed: false, reason: "deny_company_boundary" }, { allowed: false, reason: "deny_missing_grant" }]) {
      const made = await start({ scope });
      const listQuery = { includeDismissed: "true", queue: "q", cursor: "abc", sort: "decide", limit: "5", view: "unassigned" };
      const expected = {
        list: ["list", "c1", listOptions(made.actor, listQuery)],
        summary: ["summary", "c1", { userId: "u1", actor: made.actor }],
        taskIndex: ["taskIndex", "c1", { userId: "u1", actor: made.actor }],
      };
      for (const route of ["list", "summary", "taskIndex"]) {
        made.db.calls.length = 0;
        made.db.decisions.length = 0;
        const { res, error } = await made.request(ROUTES[route], route === "list" ? listQuery : {});
        expect(error, `${scope.reason} ${route}`).toBeUndefined();
        expect(made.db.calls).toEqual([expected[route]]);
        expect(res.body).toBe(made.db.answers[route]);
        expect(made.db.decisions).toEqual([{ actor: made.actor, action: "company_scope:read", resource: { type: "company", companyId: "c1" } }]);
      }
      // For you: the core's answer with the core's receipts, as the route adds them.
      made.db.calls.length = 0;
      const { res } = await made.request(ROUTES.list, { view: "mine" });
      expect(made.db.calls).toEqual([["list", "c1", listOptions(made.actor, { view: "mine" })], ["receipts", "c1", { userId: "u1", actor: made.actor }]]);
      expect(res.body).toBe(made.db.answers.list);
      expect(sent(res).receipts).toEqual(made.db.answers.receipts);
      expect(await made.given()).toEqual([]);
    }
  });

  it("hands a restricted person's request to the module with the core's whole feed for them, both reads through fetchFeed, and answers with what it returns", async () => {
    for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
      const made = await start({ scope: { allowed: false, reason } });
      for (const route of ["list", "summary", "taskIndex"]) {
        made.db.calls.length = 0;
        made.db.decisions.length = 0;
        const query = route === "list" ? { queue: "q", cursor: "abc", sort: "decide", limit: "5", activitySince: "2026-11-01T00:00:00Z", view: "company" } : {};
        const { res, error } = await made.request(ROUTES[route], query);
        expect(error, `${reason} ${route}`).toBeUndefined();
        expect(res.body).toEqual({ filtered: route });
        const routeOptions = route === "list" ? listOptions(made.actor, query) : { userId: "u1", actor: made.actor };
        const given = (await made.given()).at(-1);
        expect([given.route, given.companyId, given.options]).toEqual([route, "c1", routeOptions]);
        // Every item, no page, and for the summary and the task index the summary-only read the core's
        // own summary makes; each of the module's reads lays its options over those.
        const read = { ...routeOptions, all: true, allowUnscopedAll: true, cursor: undefined, limit: undefined, ...(route === "list" ? {} : { summaryOnly: true }) };
        expect(made.db.calls).toEqual([["list", "c1", { ...read, ...EVERY_CARD, archived: false }], ["list", "c1", { ...read, ...EVERY_CARD, archived: true }]]);
        // The module's questions go to the core's decision as the person.
        expect(made.db.decisions).toEqual([
          { actor: made.actor, action: "company_scope:read", resource: { type: "company", companyId: "c1" } },
          { actor: made.actor, action: "issue:read", resource: { type: "issue", companyId: "c1", issueId: "t1" } },
        ]);
      }
    }
  });

  it("hands the module the decision lookups over the routes' database, the core's tables and drizzle's operators", async () => {
    const made = await start({ scope: { allowed: false, reason: "deny_kyoube_visibility" }, filtered: ({ targets, found }) => ({ answer: { targets, found } }) });
    const { res } = await made.request(ROUTES.list);
    expect(res.body).toEqual({ targets: [{ decisionId: "d1", issueId: "t2", companyId: "c1" }], found: { companyId: "c1", originIssueId: "t1", ruleKey: null, targets: [] } });
    const [first, second] = await made.lookups();
    expect([first.ids, second.id]).toEqual([["d1"], "d2"]);
    const schema = await made.schema();
    const orm = await made.orm();
    for (const { input } of [first, second]) {
      expect(input.db).toBe(made.db);
      expect(input.tables).toEqual({ issues: schema.issues, projects: schema.projects, decisions: schema.decisions, decisionTargetIssues: schema.decisionTargetIssues, issueThreadInteractions: schema.issueThreadInteractions });
      expect(input.tables.decisions).toBe(schema.decisions);
      expect(input.tables.decisionTargetIssues).toBe(schema.decisionTargetIssues);
      expect(input.ops).toEqual({ eq: orm.eq, and: orm.and, inArray: orm.inArray });
    }
  });

  it("sends a restricted person For you with the receipts the module gives, read from the core's receipts service, never the ones the route adds", async () => {
    const made = await start({ scope: { allowed: false, reason: "deny_kyoube_visibility" }, filtered: ({ route, receipts }) => ({ answer: { filtered: route, receipts: receipts.slice(0, 0).concat(MODULE_RECEIPTS) } }) });
    const { res, error } = await made.request(ROUTES.list, { view: "mine" });
    expect(error).toBeUndefined();
    const read = { ...listOptions(made.actor, { view: "mine" }), all: true, allowUnscopedAll: true, cursor: undefined, limit: undefined };
    // The module's receipts read, then the route's own, which the answer keeps out.
    expect(made.db.calls).toEqual([["list", "c1", { ...read, ...EVERY_CARD, archived: false }], ["list", "c1", { ...read, ...EVERY_CARD, archived: true }], ["receipts", "c1", { userId: "u1", actor: made.actor }], ["receipts", "c1", { userId: "u1", actor: made.actor }]]);
    expect(sent(res)).toEqual({ filtered: "list", receipts: MODULE_RECEIPTS });
    expect(res.body.receipts).toEqual(MODULE_RECEIPTS);
    // An answer without receipts sends none: For you then has an empty list, never the core's.
    globalThis.__kyoubeAttentionAnswer = ({ route }) => ({ answer: { filtered: route } });
    expect(sent((await made.request(ROUTES.list, { view: "mine" })).res)).toEqual({ filtered: "list", receipts: [] });
    // Other views get none, as the route gives none.
    for (const view of ["all", "unassigned", undefined]) {
      expect(sent((await made.request(ROUTES.list, view ? { view } : {})).res), String(view)).toEqual({ filtered: "list" });
    }
  });

  it("answers the module's 400 as the core's own bad request", async () => {
    const made = await start({ scope: { allowed: false, reason: "deny_kyoube_visibility" }, filtered: () => ({ badRequest: "Attention cursor no longer matches the filtered feed" }) });
    const { error } = await made.request(ROUTES.list, { cursor: "abc" });
    expect(error).toMatchObject({ status: 400, message: "Attention cursor no longer matches the filtered feed" });
  });

  it("answers a restricted person an empty Inbox in the core's shape, and reads nothing, while the module cannot be loaded; everyone else keeps the core's", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const made = await start({ scope: { allowed: false, reason: "deny_kyoube_visibility_unavailable" }, moduleMissing: true });
      const kinds = Object.fromEntries(ATTENTION_FALLBACK_KINDS.map((kind) => [kind, 0]));
      const views = Object.fromEntries(ATTENTION_FALLBACK_VIEWS.map((view) => [view, 0]));
      for (const [route, query] of [["list", {}], ["list", { view: "mine" }], ["summary", {}], ["taskIndex", {}]]) {
        made.db.calls.length = 0;
        const { res, error: thrown } = await made.request(ROUTES[route], query);
        expect(thrown).toBeUndefined();
        const { generatedAt, ...rest } = sent(res);
        expect(Number.isFinite(Date.parse(generatedAt))).toBe(true);
        const counts = { companyId: "c1", totalCount: 0, deskBadgeCount: 0, viewCounts: views };
        const expected = route === "list"
          ? { ...counts, nextCursor: null, countsBySourceKind: kinds, items: [], ...(query.view === "mine" ? { receipts: [] } : {}) }
          : route === "taskIndex" ? { ...counts, countsBySourceKind: kinds, taskIds: [] } : { ...counts, countsBySourceKind: kinds };
        expect(rest, `${route} ${JSON.stringify(query)}`).toEqual(expected);
        // The core's own key order (services/attention.js:2311 and :2380-2392).
        expect(Object.keys(sent(res))).toEqual(["companyId", "generatedAt", ...Object.keys(expected).slice(1)]);
        // Nothing read but the receipts the route itself reads for For you, which are not sent.
        expect(made.db.calls).toEqual(query.view === "mine" ? [["receipts", "c1", { userId: "u1", actor: made.actor }]] : []);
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

  it("answers with the kinds and views the core counts while the module cannot be loaded", () => {
    expect(ATTENTION_FALLBACK_KINDS).toEqual(["approval", "decision", "issue_thread_interaction", "join_request", "recovery_action", "productivity_review", "blocker_attention", "review", "failed_run", "budget_alert", "agent_error_alert"]);
    expect(ATTENTION_FALLBACK_VIEWS).toEqual(["mine", "unassigned", "company", "archived", "all"]);
    expect(ATTENTION_ROUTES).toContain("const svc = attentionService(db);");
  });

  // The card actions (routes/attention.js:172-343): claim, close (withdraw, archive, snooze) and transfer.
  // Each service method looks the card up with the core's own task SQL; the patch wraps them as it wraps
  // the reads, so a restricted person's action goes through the module's attentionCard first.
  const CARD_ACTIONS = [
    ["claim", {}, "claim"],
    ["transfer", { userId: "u2" }, "transfer"],
    ["close", { mode: "withdraw" }, "withdrawTarget"],
    ["close", { mode: "archive", fingerprint: "seen" }, "hideForUser"],
    ["close", { mode: "snooze", until: "2026-12-20T00:00:00.000Z" }, "hideForUser"],
  ];
  const DENIED = { allowed: false, reason: "deny_kyoube_visibility" };

  it("leaves everyone the decision does not refuse company scope for need-to-know on the core's own card actions, unasked", async () => {
    for (const scope of [{ allowed: true, reason: "allow_company_member" }, { allowed: false, reason: "deny_company_boundary" }]) {
      const made = await start({ scope });
      for (const [action, body, method] of CARD_ACTIONS) {
        made.db.calls.length = 0;
        made.db.decisions.length = 0;
        const { error } = await made.post(action, body);
        expect(error, `${scope.reason} ${action} ${method}`).toBeUndefined();
        expect(made.db.calls.map(([called]) => called)).toEqual([method]);
        expect(made.db.decisions).toEqual([{ actor: made.actor, action: "company_scope:read", resource: { type: "company", companyId: "c1" } }]);
      }
      expect(await made.cards()).toEqual([]);
    }
  });

  it("answers a restricted person's card action on a card they may not see with the core's own 404 for no card, and runs nothing of the core's", async () => {
    for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
      const made = await start({ scope: { allowed: false, reason } });
      globalThis.__kyoubeCardAnswer = () => ({ answer: "missing" });
      for (const [action, body, method] of CARD_ACTIONS) {
        made.db.calls.length = 0;
        const { error, res } = await made.post(action, body);
        expect(error, `${reason} ${action} ${method}`).toMatchObject({ status: 404, message: "Card not found" });
        expect(res.body).toBeUndefined();
        // Only the module's own read of the person's feed: no core action, nothing written.
        expect(made.db.calls.map(([called]) => called)).toEqual(["list"]);
        const given = (await made.cards()).at(-1);
        expect([given.method, given.companyId, given.input.sourceKind, given.input.sourceId, given.input.actor]).toEqual([method, "c1", "issue_thread_interaction", CARD, made.actor]);
      }
    }
  });

  it("runs the core's action for a card the module lets through, with the input it gives, naming the task it names", async () => {
    const made = await start({ scope: DENIED });
    globalThis.__kyoubeCardAnswer = ({ method, input }) => (method === "hideForUser" ? { answer: "core", input: { ...input, fingerprint: "visible-lead" }, issueId: "v2" } : { answer: "core" });
    for (const [action, body, method] of CARD_ACTIONS) {
      made.db.calls.length = 0;
      const { res, error } = await made.post(action, body);
      expect(error, `${action} ${method}`).toBeUndefined();
      const [, [called, companyId, input]] = made.db.calls;
      expect([called, companyId], `${action} ${method}`).toEqual([method, "c1"]);
      expect(input.sourceId).toBe(CARD);
      if (method === "hideForUser") {
        expect(input.fingerprint).toBe("visible-lead");
        // The answer, and the activity entry the route writes, name the module's task, not the core's lead.
        expect(res.body.issueId).toBe("v2");
      }
    }
  });

  it("gives the core's 409 for a source someone else closed where the module says so, and the core's 404 where the core finds it open", async () => {
    const made = await start({ scope: DENIED });
    globalThis.__kyoubeCardAnswer = () => ({ answer: "closed" });
    const conflict = Object.assign(new Error("Already answered"), { status: 409 });
    made.db.answers.alreadyClosedError = conflict;
    const closed = await made.post("close", { mode: "archive" });
    expect(closed.error).toBe(conflict);
    expect(made.db.calls.map(([called]) => called)).toEqual(["list", "alreadyClosedError"]);
    expect(made.db.calls[1][2]).toEqual({ sourceKind: "issue_thread_interaction", sourceId: CARD, actor: made.actor });
    made.db.answers.alreadyClosedError = null;
    expect((await made.post("close", { mode: "archive" })).error).toMatchObject({ status: 404, message: "Card not found" });
  });

  it("hands the module the core's feed for the person and the lookups over the routes' database, an Inbox question's included", async () => {
    const made = await start({ scope: DENIED });
    await made.post("close", { mode: "archive" });
    const [given] = await made.cards();
    expect(made.db.calls[0]).toEqual(["list", "c1", { userId: "u1", actor: made.actor, all: true, allowUnscopedAll: true, archived: false }]);
    expect(made.db.decisions.at(-1)).toEqual({ actor: made.actor, action: "issue:read", resource: { type: "issue", companyId: "c1", issueId: "t1" } });
    expect(given.input).toMatchObject({ sourceKind: "issue_thread_interaction", sourceId: CARD, userId: "u1", mode: "archive" });
    const schema = await made.schema();
    const found = await made.lookups();
    expect(found.map((each) => each.interaction ?? each.id)).toEqual(["q1", "d2"]);
    for (const { input } of found) {
      expect(input.db).toBe(made.db);
      expect(input.tables.issueThreadInteractions).toBe(schema.issueThreadInteractions);
    }
  });

  it("answers a restricted person's card action with no card, and runs nothing, while the module cannot be loaded; everyone else keeps the core's", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const made = await start({ scope: DENIED, moduleMissing: true });
      for (const [action, body, method] of CARD_ACTIONS) {
        made.db.calls.length = 0;
        const { error: thrown } = await made.post(action, body);
        expect(thrown, `${action} ${method}`).toMatchObject({ status: 404, message: "Card not found" });
        expect(made.db.calls).toEqual([]);
      }
      expect(error).toHaveBeenCalledWith("[kyoube] visibility module unavailable", expect.anything());
      const open = await start({ scope: { allowed: true }, moduleMissing: true });
      expect((await open.post("claim")).error).toBeUndefined();
      expect(open.db.calls.map(([called]) => called)).toEqual(["claim"]);
    } finally {
      error.mockRestore();
    }
  });

  it("leaves the run history route to the route gate, which refuses it to a restricted person", () => {
    expect(ROUTE_GATE_PATHS).toContainEqual(["company", "/companies/:kyoubeCompanyId/attention/run-history"]);
  });

  it("is checked by the Dockerfile: one marker in routes/attention.js, which still parses, and a module with the filter", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain("test \"$(grep -c 'kyoube-visibility' /app/server/dist/routes/attention.js)\" -eq 1");
    expect(dockerfile).toContain("node --check dist/routes/attention.js");
    expect(dockerfile).toContain('for (const k of ["decideBoard", "liveEventFilter", "filterSearchResults", "filterAttention", "attentionCard", "routeGate", "coreLookups"])');
  });
});
