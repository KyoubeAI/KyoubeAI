// The gate the core mounts in front of every board route addressed by a task or a project
// (`visibility-route-gate`, in server/dist/app.js). Many of those routes check only company
// membership, and a task can be addressed by its sequential identifier (`PAP-17`), so without the
// gate a restricted person could read, change or delete a hidden task or project by naming it. For a
// person, the gate looks the task or project up, asks the core's own decision whether they may read
// it, and answers the core's own not-found for a visibility denial. The same gate stands in front of
// company-wide reads that check only membership and show hidden tasks' content (the company kinds
// below); there it asks the decision for company scope and answers the core's own 403 for a
// company-wide page. In front of a run's tool decisions it asks about each task the run worked for,
// as for a task, and answers the core's own not-found for a run; in front of one agent decision, about
// its origin task and every task it acts on, on reads and POST (the methods served there), answering the core's not-found for it. A lookup or decision that throws is
// answered 503 wherever need-to-know may be on, since the gate cannot tell whether the person may
// see it; where it can tell need-to-know is off, the request goes on as before. Everything else
// (agents, an unknown ref, any other denial, a write under a read's path) goes on to the core's
// route unchanged. Bundled into decide.mjs, so no dependencies.

import { ATTENTION_ARCHIVE_RULE_KEY } from "./attention.js";
import { CLOSED, HIDDEN } from "./decide.js";
import { toCanonicalUuid } from "./ids.js";

export { toCanonicalUuid };

/**
 * The paths that name a company-wide read rather than one task or project, by what names the company:
 * the path itself (`company`: GET /companies/:id/artifacts and /tools/action-requests), a tool
 * connection (GET /tool-connections/:id/activity), a case (every GET under /cases/:id,
 * routes/cases.js and routes/case-handoffs.js) or a chat endpoint (every request under
 * /chat-endpoints/:id, routes/chat-channels.js, whose reads check only connections:read, a grant every
 * member holds, and whose writes include publishing a task's comment to the external chat, which
 * answers the comment's body and checks only membership: judged on every method its routes answer). One kind judges
 * writes instead: `company_write`, a company-wide action named by the path that a restricted person
 * may not take (PUT and DELETE /companies/:id/observability and POST …/observability/test,
 * routes/agent-observability.js, new in 2026.1117.0: the company's OTLP export of every agent run,
 * prompts, responses and tool content included; and POST /companies/:id/export, /exports and
 * /exports/preview, routes/companies.js, the company export, which answers every task in its bundle
 * to any member but a viewer; and POST /companies/:id/imports/preview and /imports/apply, the
 * company import into the path's company). One kind reads the company from the task the path names:
 * `issue_company`, a company-wide read under one task's path (GET /issues/:id/decision-receipts,
 * routes/issues.js:13095, the resolved decisions of the person's own conversation, judged by the
 * core's SQL only, with their titles, chosen options and origin tasks). Core 2026.1117.0 has no
 * pipeline routes, so the pipeline case and pipeline kinds of 1.18.3 are gone. One kind judges by the
 * query: `headless_issue_list`, the company's task list where core 2026.1207.0's headless API answers it
 * (GET /companies/:id/issues with a headless-shaped query, routes/headless-channels-schemas.js:899-906,
 * mounted before routes/issues.js), which lists tasks with the core's own task SQL alone; every other
 * request for the list goes on to routes/issues.js, which asks the decision about each task. And
 * core 2026.1207.0's Responsibilities under one task's path (`responsibility_issue`): see GateKind.
 */
export type CompanyWideKind = "company" | "tool_connection" | "case" | "chat_endpoint" | "company_write" | "issue_company" | "environment_lease_list" | "headless_issue_list" | "headless_issue_action" | "responsibility_issue" | RowCompanyKind;

/**
 * The kinds that refuse a restricted person every request under a path that names one row, by the
 * row's company: one generic lookup (`rowCompanies`) reads the company of the row the path's id
 * names, in the table ROW_COMPANY gives for the kind, and the gate asks company scope there. Each is
 * judged on the methods its routes answer (JUDGED_METHODS: `secret_usage` reads only), and answered
 * 403 with its GATE_REFUSED answer.
 */
export type RowCompanyKind = "approval" | "routine" | "routine_trigger" | "status_card" | "agent_runtime" | "secret_usage" | "responsibility" | "responsibility_area" | "responsibility_dashboard_version";

/**
 * Where `rowCompanies` reads each row kind's company: the core's table (its key in the
 * @paperclipai/db exports the patch hands over), the column the path's id is compared with (the
 * table's primary key, so one indexed read) and the company column. Each checked in core 2026.1117.0's
 * packages/db/src/schema:
 * - `approval`: approvals.id (uuid, primary key) and approvals.company_id (approvals.ts:9-10), as the
 *   core reads one (routes/approvals.js requireApprovalAccess: svc.getById).
 * - `routine`: routines.id (uuid, primary key) and routines.company_id (routines.ts:26-27), as the core
 *   reads one (services/routines.js getRoutineById, :527).
 * - `routine_trigger`: routine_triggers.id (uuid, primary key) and routine_triggers.company_id
 *   (routines.ts:109-110), as the core reads one (services/routines.js getTriggerById, :596).
 * - `status_card`: status_cards.id (uuid, primary key) and status_cards.company_id
 *   (status_cards.ts:30-31), as the core reads one (services/status-cards.js getById, :200).
 * - `agent_runtime`: agents.id (uuid, primary key) and agents.company_id (agents.ts:20-21), as the core
 *   reads one (services/agents.js getById). Only for an agent's task sessions and runtime state; the
 *   ref is read as the core reads an agent ref (asksFor).
 * - `secret_usage`: company_secrets.id (uuid, primary key) and company_secrets.company_id
 *   (company_secrets.ts:13-14), as the core reads one (services/secrets.js getById, :605). Only for a
 *   secret's usage (routes/secrets.js:870-879), which labels every binding with its target's name.
 * - `responsibility`, `responsibility_area`, `responsibility_dashboard_version` (core 2026.1207.0's
 *   Responsibilities): responsibilities.id and .company_id (responsibilities.ts:59-63),
 *   responsibility_areas.id and .company_id (:23-27) and responsibility_dashboard_versions.id and
 *   .company_id (responsibility_dashboard_versions.ts:15-19), each id a uuid primary key and each company
 *   NOT NULL, as the core reads one (services/responsibilities.js getById, :873; services/
 *   responsibility-areas.js getById, :48; services/responsibility-dashboard-versions.js getById, :515).
 *   Every request under /responsibilities/:id, PATCH and DELETE /responsibility-areas/:id and POST
 *   /responsibility-dashboard-versions/:id/restore, answered "Responsibilities are outside this actor's
 *   authorization boundary".
 */
export const ROW_COMPANY: Record<RowCompanyKind, { table: string; idColumn: string; companyColumn: string }> = {
  approval: { table: "approvals", idColumn: "id", companyColumn: "companyId" },
  routine: { table: "routines", idColumn: "id", companyColumn: "companyId" },
  routine_trigger: { table: "routineTriggers", idColumn: "id", companyColumn: "companyId" },
  status_card: { table: "statusCards", idColumn: "id", companyColumn: "companyId" },
  agent_runtime: { table: "agents", idColumn: "id", companyColumn: "companyId" },
  secret_usage: { table: "companySecrets", idColumn: "id", companyColumn: "companyId" },
  responsibility: { table: "responsibilities", idColumn: "id", companyColumn: "companyId" },
  responsibility_area: { table: "responsibilityAreas", idColumn: "id", companyColumn: "companyId" },
  responsibility_dashboard_version: { table: "responsibilityDashboardVersions", idColumn: "id", companyColumn: "companyId" },
};

const ROW_COMPANY_KINDS: ReadonlySet<string> = new Set(Object.keys(ROW_COMPANY));

/**
 * The kinds that judge a row by the task it was made for, as a feedback trace is judged: one generic
 * lookup (`rowTask`) reads the row's company and task by the path's id, in the table ROW_TASK gives,
 * and the gate decides the task as the issue kind does (company scope when the task is gone), on the
 * methods JUDGED_METHODS gives, answering a refusal with the route's own not-found (GATE_NOT_FOUND).
 * A skill's test runs were one until 1.18.3's review: a restricted person is now refused every request
 * under a run as company-wide (`company` reads, `company_write` writes), so nothing was left to judge
 * per run.
 */
export type RowTaskKind = "environment_lease";

/**
 * Where `rowTask` reads each kind's row, by its primary key, as core 2026.1117.0's
 * packages/db/src/schema has it:
 * - `environment_lease`: environment_leases.id (uuid, primary key), .company_id (NOT NULL) and .issue_id,
 *   the task the lease was acquired for (nullable, set null when the task goes; environment_leases.ts:
 *   12-23), as the core reads one (services/environments.js getLeaseById, :714, by id in any company).
 */
export const ROW_TASK: Record<RowTaskKind, { table: string; idColumn: string; companyColumn: string; issueColumn: string }> = {
  environment_lease: { table: "environmentLeases", idColumn: "id", companyColumn: "companyId", issueColumn: "issueId" },
};

/**
 * `tool_run`: GET /companies/:companyId/tools/runs/:runId/decisions, judged by the run's tasks.
 * `decision`: every request under /decisions/:id (routes/decisions.js: GET, and POST /decide, /dismiss
 * and /cancel), judged by the decision's tasks, its origin and every target, on reads and POST (JUDGED_METHODS); an
 * agent's proposal to archive aging Inbox items (rule key attention.bulk_archive) by company scope.
 * `decision_source`: the decision triage, retention and queue-item routes (routes/decision-queues.js),
 * which name an Inbox source by kind and id, in the path or, to add one to a queue, in the body; for
 * a source of kind `decision`, judged as `decision` judges it, on every method its routes answer. The core checks only
 * the decision's origin task there (services/decision-queues.js canReadDecisionSource).
 * `feedback_trace`: every request under /feedback-traces/:id (routes/issues.js:14153 and :14170, the
 * trace and its bundle, membership only), judged by the trace's task.
 * `environment_lease_list`: GET /environments/:id/leases (routes/environments.js:912-922), every lease of
 * an environment with its metadata, which carries a run's workspace realization (the project, its
 * repository and path, a branch named from the task's identifier and title, the provision command),
 * for any member of any company. Environments belong to the instance (packages/db/src/schema/
 * environments.ts has no company), so one list mixes companies' leases and no one company judges it:
 * refused to a person the decision restricts in any company of theirs (the actor's `companyIds`, which
 * the core's auth middleware loads with the person's active memberships, middleware/auth.js:214), with
 * no read of its own.
 * `headless_issue_action`: core 2026.1207.0's headless task actions under /issues/:id (routes/
 * headless-queues-events.js:190-286: claim renew, release, complete and fail, assign, handoff, cancel,
 * reopen, dependencies read and changed, ask, confirm, approve, reject; routes/headless-channels-
 * schemas.js:255-265: kv-labels). None falls through to routes/issues.js, and each answers a ref it
 * cannot resolve with its own `Issue '<ref>' not found` (services/headless-common.js:623-625), as the
 * queue's actions answer a task of a company the person is not in (headless-queues-events.js:83-88),
 * where the issue gate answers a hidden task with `Issue not found`; adding a dependency answers a task
 * in a private channel with the channel's path (services/headless-task-dependencies.js:219-240). So a
 * person the decision restricts is refused them with one 403 whatever the ref names: company scope is
 * asked in the companies of the tasks the ref names when every one is the person's, and in every
 * company of theirs otherwise (an unknown ref, a task of a company not theirs), as
 * environment_lease_list asks. A person restricted
 * nowhere among those keeps the core's route, and the issue gate, mounted after, still judges the task.
 * `responsibility_issue`: core 2026.1207.0's Responsibilities under one task (/issues/:id/automation-
 * conversation, /automation-proposals, /bar-proposals and /dashboard-changes; routes/responsibility-
 * automation.js:113-282, responsibility-bars.js:148-238, responsibility-dashboard.js:180-238). Each asks
 * the decision about the task, but only after the feature's flag: while enableResponsibilities is off the
 * core answers every ref "Responsibilities are not enabled", where the issue gate answered a hidden task
 * "Issue not found". So a person restricted in the task's company is refused them with one 403 whatever
 * the ref names, asked as headless_issue_action asks; with the rest of the feature (the company's routes,
 * and the row kinds `responsibility`, `responsibility_area` and `responsibility_dashboard_version`), whose
 * overviews, summaries, runs and metrics read the tasks filed under a responsibility with the core's own
 * private-task SQL alone (services/authorization.js:473-485 issueReadSqlCondition), never the decision.
 * `mcp_app_task`: core 2026.1207.0's MCP app views of a task and its tool calls' progress (every request
 * under /issues/:id/mcp-app-views and /issues/:id/tool-call-progress, routes/mcp-apps.js:50-51), which
 * routes/mcp-apps.js readableTask (:25-49) answers `404 Task not found`, on every method, for a ref that is
 * no UUID, a task it does not find and one the decision refuses. Judged as the issue kind judges a task,
 * answered `Task not found`, so a hidden task reads as a missing one where the issue gate would answer
 * `Issue not found`. `mcp_app_tool_call`: a view's tool call (POST /issues/:id/mcp-app-views/:viewId/
 * tool-calls, routes/tool-access.js:2209-2228, mounted before routes/mcp-apps.js), which answers `View not
 * found` where its task or view ref fails its UUID test (:209, :2213-2216) and `Task not found` for a task
 * it does not find: judged as a task, answered as the core would answer a missing one of the same shape.
 */
export type GateKind = "issue" | "project" | "tool_run" | "run_request" | "decision" | "decision_source" | "feedback_trace" | "mcp_app_task" | "mcp_app_tool_call" | RowTaskKind | CompanyWideKind;

/** The columns the core's own issue:read decision is built from (routes/issues.js decideIssueAccess). */
export interface GateIssue {
  id: string;
  companyId: string;
  projectId: string | null;
  parentId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  status?: string | null;
}

export interface GateProject {
  id: string;
  companyId: string;
}

export type GateDecision = { allowed: boolean; reason?: string | null } | null | undefined;

/** A decision as the gate judges it: the tasks it comes from and acts on, and its rule key. */
export interface GateDecisionRow {
  companyId: string;
  originIssueId: string | null;
  targets: Array<{ issueId: string; companyId: string }>;
  ruleKey?: string | null;
}

/** A feedback trace as the gate judges it: its company and the task it was given on. */
export interface GateFeedbackTrace {
  companyId: string;
  issueId: string | null;
}

export interface RouteGateDeps {
  /** The core's authorization decision (`authorizationService(db).decide`). */
  decide(input: { actor: unknown; action: string; resource: Record<string, unknown>; scope?: Record<string, unknown> }): Promise<GateDecision>;
  /** Every task a ref names: by id, or by identifier in any company. */
  findIssues(ref: string): Promise<GateIssue[]>;
  /** Every project a ref names: by id, or by shortname in the company the request names. */
  findProjects(ref: string, companyId: string | null): Promise<GateProject[]>;
  /** The company of every tool connection a ref names: by id, or by uid in any company. Without it the lookup fails. */
  toolConnectionCompanies?(ref: string): Promise<string[]>;
  /**
   * Every task a run worked for, if the run is in the company (both ids canonical), or in any company
   * when `companyId` is null: the task it is bound to and every task its tool calls were made for.
   * Without it the lookup fails.
   */
  runTasks?(runId: string, companyId: string | null): Promise<string[]>;
  /** The company of every case a ref names: by id, or by identifier in any company. Without it the lookup fails. */
  caseCompanies?(ref: string): Promise<string[]>;
  /** The company of the chat endpoint a ref names, by id. Without it the lookup fails. */
  chatEndpointCompanies?(ref: string): Promise<string[]>;
  /**
   * The decision a canonical id names, if any: its company, its origin task and every
   * decision_target_issues row (each with its company). Without it the lookup fails.
   */
  findDecision?(decisionId: string): Promise<GateDecisionRow | null>;
  /** The feedback trace a canonical id names, if any (feedback_exports by id). Without it the lookup fails. */
  findFeedbackTrace?(traceId: string): Promise<GateFeedbackTrace | null>;
  /** The company of the row a canonical id names in the kind's table (ROW_COMPANY), if any. Without it the lookup fails. */
  rowCompanies?(kind: RowCompanyKind, id: string): Promise<string[]>;
  /** The company and task of the row a canonical id names in the kind's table (ROW_TASK), if any. Without it the lookup fails. */
  rowTask?(kind: RowTaskKind, id: string): Promise<{ companyId: string; issueId: string | null } | null>;
  /**
   * Asked only after a failed lookup or decision: false when need-to-know is off for the company
   * (null: for every company on the instance), so the request may go on. Without it, or when it
   * throws, the answer is that need-to-know may be on.
   */
  needToKnow?(companyId: string | null): Promise<boolean>;
  /** Told about a failed lookup, decision or policy check. */
  report?(error: unknown): void;
}

export interface GateRequest {
  /**
   * `companyIds`: the person's companies, as the core's auth middleware sets them (environment_lease_list).
   * `source`: how the person signed in; the headless API leaves an MCP OAuth client's list to the core's
   * own (headless_issue_list).
   */
  actor?: { type?: string; companyIds?: unknown; source?: unknown } | null;
  method?: string;
  /**
   * The path under the entry's mount path, as Express sets `req.path` in a `use`: "/" at the mount path
   * itself (a trailing slash included). Read only for a decision queue's items, whose POST takes its
   * source in the body, and for the headless task list, which is the mount path itself; a request
   * without one is read as one at the mount path.
   */
  path?: string;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  /** The JSON body, which the core parses before its API router (app.js jsonBodyParser). */
  body?: unknown;
}

export interface GateResponse {
  status(code: number): { json(body: unknown): unknown };
}

export type GateNext = () => unknown;

/**
 * The core's own answers for a task or project the actor may not reach (routes/authz.js
 * getAccessibleResource), and for a run its decisions route does not find in the company
 * (services/tool-access.js getRunDecisionLookup, `notFound("Run not found")`), so a refused run reads
 * as one that does not exist, for a decision (routes/decisions.js getAccessibleResource,
 * "Decision not found"), for an Inbox source the person may not read (services/decision-queues.js
 * requireSourceRead, "Attention source not found") and for a feedback trace (routes/issues.js:14164).
 */
export const GATE_NOT_FOUND: Record<Exclude<GateKind, CompanyWideKind>, { error: string }> = {
  issue: { error: "Issue not found" },
  project: { error: "Project not found" },
  tool_run: { error: "Run not found" },
  // The core's own answer for a run it does not find there (routes/agents.js:6164).
  run_request: { error: "Heartbeat run not found" },
  // The core's own answer for an environment lease it does not find (routes/environments.js:928).
  environment_lease: { error: "Environment lease not found" },
  decision: { error: "Decision not found" },
  decision_source: { error: "Attention source not found" },
  feedback_trace: { error: "Feedback trace not found" },
  // routes/mcp-apps.js readableTask (:28, :36, :43) and routes/tool-access.js (:2218): the core's own answer for a task it does not find.
  mcp_app_task: { error: "Task not found" },
  mcp_app_tool_call: { error: "Task not found" },
};

/** routes/tool-access.js:2213-2216: a view's tool call whose task or view ref fails the core's UUID test. */
const MCP_APP_VIEW_NOT_FOUND = { error: "View not found" } as const;

/**
 * The answers, with 403, for a company-wide read refused to a person: the core's own answer for a
 * company-wide page whose company scope it denies (`{ error: "… is outside this actor's authorization
 * boundary" }`, as routes/activity.js:151, costs.js:147 and companies.js:347 answer), worded for each
 * kind. docker/core-patches/patches.mjs carries a copy for when this module cannot be loaded.
 */
export const GATE_REFUSED: Record<CompanyWideKind, { error: string }> = {
  company: { error: "Company scope is outside this actor's authorization boundary" },
  tool_connection: { error: "Tool connection activity is outside this actor's authorization boundary" },
  case: { error: "Case is outside this actor's authorization boundary" },
  chat_endpoint: { error: "Chat endpoint is outside this actor's authorization boundary" },
  company_write: { error: "Company-wide settings are outside this actor's authorization boundary" },
  issue_company: { error: "Company scope is outside this actor's authorization boundary" },
  // The core's own answer for approvals outside company scope (routes/approvals.js:146).
  approval: { error: "Approvals are outside this actor's authorization boundary" },
  // The core has no answer of its own for these; worded as its company-scope answers are.
  routine: { error: "Routines are outside this actor's authorization boundary" },
  routine_trigger: { error: "Routines are outside this actor's authorization boundary" },
  status_card: { error: "Status cards are outside this actor's authorization boundary" },
  agent_runtime: { error: "Agent runtime state is outside this actor's authorization boundary" },
  secret_usage: { error: "Secret usage is outside this actor's authorization boundary" },
  environment_lease_list: { error: "Environment leases are outside this actor's authorization boundary" },
  // One answer for every headless task action, whatever task the ref names or whether it names one.
  headless_issue_action: { error: "Headless task actions are outside this actor's authorization boundary" },
  // The answer for the company's task list refused as a company-wide page (as `company` answers).
  headless_issue_list: { error: "Company scope is outside this actor's authorization boundary" },
  // One answer for the whole of the Responsibilities, whatever row or task the path names; the core has
  // none of its own and is worded as its company-scope answers are.
  responsibility_issue: { error: "Responsibilities are outside this actor's authorization boundary" },
  responsibility: { error: "Responsibilities are outside this actor's authorization boundary" },
  responsibility_area: { error: "Responsibilities are outside this actor's authorization boundary" },
  responsibility_dashboard_version: { error: "Responsibilities are outside this actor's authorization boundary" },
};

/** The methods that read. HEAD runs a GET route's handler too. */
const READS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
/** The methods that change something; OPTIONS (CORS preflight) does neither. */
const WRITES: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Every method a core route can answer: the reads and the writes. */
const STANDARD: ReadonlySet<string> = new Set([...READS, ...WRITES]);
/** A method set from the methods a family's routes answer; a GET brings HEAD with it. */
const only = (...methods: string[]): ReadonlySet<string> => new Set(methods.flatMap((method) => (method === "GET" ? ["GET", "HEAD"] : [method])));

/**
 * The methods the gate judges, by kind. Never a method no core route is registered for: Express
 * answers OPTIONS itself from the paths the request matches, the same for every id, and anything else
 * gets the core's "API route not found"; judging such a method would answer a hidden row the gate's
 * 404 and a missing or visible one the core's, telling a held id from a missing one. So each kind that
 * reads a row judges only the methods its paths' routes answer in core 2026.1117.0, measured from the
 * route inventory (tests/core-routes.spec.ts holds every kind to it, and to the whole family where the
 * kind judges one): a task and a project, a chat endpoint, an Inbox source and a status card every
 * method a route answers; a decision and an approval reads and POST; a routine reads, POST, PUT, PATCH
 * and DELETE (2026.1207.0 adds PUT and DELETE of a reaction on a description annotation's comment,
 * routes/routines.js:411-412); a routine trigger POST, PATCH and DELETE (no read is served there); an agent's runtime reads and
 * POST; a run's runtime requests POST (routes/agents.js:6160, resolving one); a feedback trace, a
 * secret's usage, one environment lease and an environment's lease list reads (each family serves
 * only GET). A core bump that adds a method to a family leaves it unjudged and its new route
 * unclassed, so the inventory's test fails until it is read. Under the other kinds' paths only the
 * reads are judged by design, and the core's writes there go on to its own checks: a trust rule made
 * from a tool action request (POST …/action-requests/:id/trust-rule, operators), and the writes to a
 * case (its fields, documents, annotations, attachments, links and handoffs), which core 2026.1117.0
 * checks with its own case access (routes/cases.js assertCaseAccess, services/case-access.js: the
 * decision about every task and project the case retains as a source, or company scope for a case
 * with none) and, for an agent, its write rule. Linking a task to a case (POST /cases/:id/links) is
 * checked against the task too: from 2026.1117.0 the core asks issue:read on it through the decision
 * (routes/cases.js:1179), so need-to-know applies. A chat endpoint is judged on every method its
 * routes answer: POST …/conversations/:id/publications with a commentId (routes/chat-channels.js:
 * 544-558, publications/requests.js:47-94) answers any comment's body and posts it to the external
 * chat, checking only membership in the endpoint's company, and a restricted person loses every read
 * there already. The company kinds read no row (the path's company, or the person's companies), so a
 * method they judge answers every row alike; the headless task list judges reads, the one method the
 * headless API answers it on. The headless task actions judge GET, POST and PATCH, the methods their
 * routes answer (GET only for a task's dependencies, PATCH only for its kv-labels), so one of them asked
 * with another method of theirs gets the same refusal, never a task's answer. Core 2026.1207.0: an MCP
 * app's views and progress every method, since readableTask, a `use` in front of their routes, answers
 * each (tests/core-routes.spec.ts counts it as serving every method), and a view's tool call POST alone;
 * the Responsibilities under a task GET and POST, one responsibility every method, an area PATCH and
 * DELETE, and a dashboard version POST (its restore).
 */
const JUDGED_METHODS: Record<GateKind, ReadonlySet<string>> = {
  issue: STANDARD,
  project: STANDARD,
  company: READS,
  tool_connection: READS,
  tool_run: READS,
  run_request: only("POST"),
  case: READS,
  chat_endpoint: STANDARD,
  company_write: WRITES,
  decision: only("GET", "POST"),
  decision_source: STANDARD,
  feedback_trace: only("GET"),
  issue_company: READS,
  approval: only("GET", "POST"),
  routine: only("GET", "POST", "PUT", "PATCH", "DELETE"),
  routine_trigger: only("POST", "PATCH", "DELETE"),
  status_card: STANDARD,
  agent_runtime: only("GET", "POST"),
  secret_usage: READS,
  environment_lease: READS,
  environment_lease_list: READS,
  headless_issue_list: READS,
  headless_issue_action: only("GET", "POST", "PATCH"),
  mcp_app_task: STANDARD,
  mcp_app_tool_call: only("POST"),
  responsibility_issue: only("GET", "POST"),
  responsibility: STANDARD,
  responsibility_area: only("PATCH", "DELETE"),
  responsibility_dashboard_version: only("POST"),
};

/**
 * The core's own test of a UUID (shared/agent-url-key.ts isUuidLike, services/tool-access.js
 * getConnectionRow): hyphenated, either case, versions 1 to 5. A tool connection ref that passes it
 * is read by id, any other as a uid.
 */
const CORE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The answer, with 503, when the gate could not check a task, a project, a run or a company-wide read where need-to-know may be on. */
export const GATE_UNAVAILABLE = { error: "KyoubeAI could not check work visibility just now, so this is refused. Try again in a moment." } as const;

/** What the gate does with a request: pass it on, refuse it (404 or 403, by kind), or answer 503. */
type Outcome = "next" | "hidden" | "unavailable";

const VISIBILITY_REASONS = new Set<string>([HIDDEN.reason, CLOSED.reason]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function issueDecision(issue: GateIssue) {
  return {
    action: "issue:read",
    resource: {
      type: "issue",
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId ?? null,
      parentIssueId: issue.parentId ?? null,
      assigneeAgentId: issue.assigneeAgentId ?? null,
      assigneeUserId: issue.assigneeUserId ?? null,
      status: issue.status ?? null,
    },
    scope: {
      issueId: issue.id,
      projectId: issue.projectId ?? null,
      parentIssueId: issue.parentId ?? null,
      assigneeAgentId: issue.assigneeAgentId ?? null,
      assigneeUserId: issue.assigneeUserId ?? null,
    },
  };
}

function report(deps: RouteGateDeps, error: unknown): void {
  try {
    deps.report?.(error);
  } catch {
    // A failing logger changes nothing.
  }
}

/** After a failure: 503 unless the policy says need-to-know is off where the failure was. */
async function failed(deps: RouteGateDeps, companyId: string | null, error: unknown): Promise<Outcome> {
  report(deps, error);
  try {
    return deps.needToKnow !== undefined && (await deps.needToKnow(companyId)) === false ? "next" : "unavailable";
  } catch (policyError) {
    report(deps, policyError);
    return "unavailable";
  }
}

/** One question for the core's decision. */
type Ask = { action: string; resource: Record<string, unknown> & { companyId: string }; scope?: Record<string, unknown> };

/** Company scope, asked as the core asks it for a company-wide page (routes/activity.js:144-148). */
function companyScope(companyId: string): Ask {
  return { action: "company_scope:read", resource: { type: "company", companyId } };
}

/** What the core handed over, or a failure (answered 503 where need-to-know may be on). */
function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`the route gate has no ${what}`);
  return value;
}

/** The core's questions about every row the ref names; none when it names nothing. A lookup may throw. */
async function asksFor(deps: RouteGateDeps, kind: GateKind, ref: string, req: GateRequest): Promise<Ask[]> {
  switch (kind) {
    case "issue":
    case "mcp_app_task":
    case "mcp_app_tool_call":
      return (await deps.findIssues(ref)).map(issueDecision);
    case "project":
      return (await deps.findProjects(ref, text(req.params?.kyoubeCompanyId) ?? text(req.query?.companyId))).map((project) => ({
        action: "project:read",
        resource: { type: "project", companyId: project.companyId, projectId: project.id },
      }));
    case "company":
    case "company_write":
    case "headless_issue_list": {
      // The company is the path's; a ref that is not a UUID names none the core can serve.
      const companyId = toCanonicalUuid(ref);
      return companyId === null ? [] : [companyScope(companyId)];
    }
    case "tool_connection":
      return (await required(deps.toolConnectionCompanies, "tool connection lookup")(ref)).map(companyScope);
    case "tool_run": {
      // The run's tasks, each decided as the issue kind decides it; a run of no task passes. Ids that
      // are not UUIDs name no run the core can find.
      const companyId = toCanonicalUuid(text(req.params?.kyoubeCompanyId) ?? "");
      const runId = toCanonicalUuid(ref);
      if (companyId === null || runId === null) return [];
      const asks: Ask[] = [];
      for (const issueId of await required(deps.runTasks, "run task lookup")(runId, companyId)) {
        for (const found of await deps.findIssues(issueId)) asks.push(issueDecision(found));
      }
      return asks;
    }
    case "run_request": {
      // The run's tasks, each decided as the issue kind decides it; a run of no task passes. The core
      // takes the run id only as a UUID by isUuidLike with no surrounding space (routes/agents.js
      // readHeartbeatRunId, :6107) and answers 400 otherwise; the path names no company, so the run
      // is read in its own.
      const raw = req.params?.kyoubeRef;
      if (typeof raw !== "string" || raw !== raw.trim() || !CORE_UUID_RE.test(raw)) return [];
      const asks: Ask[] = [];
      for (const issueId of await required(deps.runTasks, "run task lookup")(raw.toLowerCase(), null)) {
        for (const found of await deps.findIssues(issueId)) asks.push(issueDecision(found));
      }
      return asks;
    }
    case "case":
      return (await required(deps.caseCompanies, "case lookup")(ref)).map(companyScope);
    case "chat_endpoint":
      return (await required(deps.chatEndpointCompanies, "chat endpoint lookup")(ref)).map(companyScope);
    case "decision":
      return decisionAsks(deps, ref, null);
    case "decision_source": {
      // Only a source of kind `decision` (the core's exact enum value, packages/shared
      // ATTENTION_SOURCE_KINDS), named in the path or, for POST …/decision-queues/:key/items, in the
      // body. The core reads it in the path's company only, so one of another company passes on.
      const fromPath = text(req.params?.kyoubeRef) !== null;
      const body = (req.body !== null && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const sourceKind = fromPath ? req.params?.kyoubeSourceKind : body.sourceKind; // refOf read the body only for a POST
      const companyId = toCanonicalUuid(text(req.params?.kyoubeCompanyId) ?? "");
      if (sourceKind !== "decision" || companyId === null) return [];
      return decisionAsks(deps, ref, companyId);
    }
    case "feedback_trace": {
      // The task the trace was given on (feedback_exports.issue_id, NOT NULL), decided as the issue
      // kind decides it; a trace whose task is gone or of another company is judged by company scope.
      const traceId = toCanonicalUuid(ref);
      if (traceId === null) return [];
      const found = await required(deps.findFeedbackTrace, "feedback trace lookup")(traceId);
      if (found === null) return [];
      return tasksOrCompanyScope(deps, found.companyId, [found.issueId]);
    }
    case "environment_lease": {
      // Reads only (JUDGED_METHODS). The lease's task, decided as the issue kind decides it; a lease of no
      // task, or whose task is gone, by company scope in the lease's company. The path names no company and the core reads the lease
      // in any (getLeaseById), so the gate does too; an unknown one goes on to the core's own 404, the
      // same answer as a refusal.
      const id = toCanonicalUuid(ref);
      if (id === null) return [];
      const found = await required(deps.rowTask, "row task lookup")("environment_lease", id);
      return found === null ? [] : tasksOrCompanyScope(deps, found.companyId, [found.issueId]);
    }
    case "environment_lease_list":
      // Company scope in every company of the person's, whatever environment the path names, so every
      // environment answers a restricted person alike. A person of no company (the local board, or an
      // instance admin who belongs to none) is asked nothing; an instance admin with memberships is asked
      // once per company of theirs, and the decision allows them, being restricted nowhere.
      return [...personCompanies(req)].map(companyScope);
    case "headless_issue_action":
    case "responsibility_issue": {
      // Company scope in the companies of the tasks the ref names when every one is the person's, so a
      // person keeps the actions in a company where they are restricted nowhere; otherwise (no task, or
      // one of a company not theirs, which the core answers as no task) in every company of theirs, as
      // environment_lease_list asks. A person restricted in the task's company is refused alike whether
      // the ref names a task they may see, a hidden one, another company's or none.
      const theirs = personCompanies(req);
      const named = new Set((await deps.findIssues(ref)).map((task) => toCanonicalUuid(String(task.companyId)) ?? String(task.companyId).toLowerCase()));
      return [...(named.size > 0 && [...named].every((companyId) => theirs.has(companyId)) ? named : theirs)].map(companyScope);
    }
    case "issue_company": {
      // The company of every task the ref names, each asked company scope; an unknown ref passes on.
      const companies = new Set((await deps.findIssues(ref)).map((task) => String(task.companyId).toLowerCase()));
      return [...companies].map(companyScope);
    }
    case "agent_runtime": {
      // The ref as routes/agents.js normalizeAgentReference reads it (:1626): trimmed, an id when it
      // passes the core's isUuidLike; otherwise a shortname, which the core resolves only in the
      // company the `companyId` query names, trimmed (resolveCompanyIdForAgentReference, :1612), so
      // company scope is asked there. Without that query the core answers a person 422.
      if (CORE_UUID_RE.test(ref)) return (await required(deps.rowCompanies, "row lookup")("agent_runtime", ref.toLowerCase())).map(companyScope);
      const companyId = toCanonicalUuid(text(req.query?.companyId) ?? "");
      return companyId === null ? [] : [companyScope(companyId)];
    }
    default:
      if (ROW_COMPANY_KINDS.has(kind)) {
        // The row's company, asked company scope; an id that is no UUID names no row the core can
        // read, and an unknown one goes on to the core's own 404.
        const id = toCanonicalUuid(ref);
        return id === null ? [] : (await required(deps.rowCompanies, "row lookup")(kind as RowCompanyKind, id)).map(companyScope);
      }
      throw new Error(`the route gate has no kind ${String(kind)}`);
  }
}

/**
 * The questions for a list of tasks of one company, each decided as the issue kind decides it; when
 * there is none, or one is gone or of another company, company scope in that company instead, which
 * refuses a restricted person and passes everyone else.
 */
async function tasksOrCompanyScope(deps: RouteGateDeps, companyId: string, issueIds: Array<string | null | undefined>): Promise<Ask[]> {
  const company = String(companyId).toLowerCase();
  const ids = [...new Set(issueIds.filter((id): id is string => typeof id === "string" && id !== ""))];
  if (ids.length === 0) return [companyScope(companyId)];
  const asks: Ask[] = [];
  for (const issueId of ids) {
    const tasks = await deps.findIssues(issueId);
    if (tasks.length === 0 || tasks.some((task) => String(task.companyId).toLowerCase() !== company)) return [companyScope(companyId)];
    asks.push(...tasks.map(issueDecision));
  }
  return asks;
}

/**
 * A decision's questions: its origin task and every task its options act on (the Inbox filter judges
 * a decision the same way). A decision the gate cannot judge by its tasks (none, one gone, or a row
 * or task of another company) is judged by company scope in its company, and so is an agent's
 * proposal to archive aging Inbox items, which names them only in its snapshots and body, hidden
 * tasks' items included (attention.ts ATTENTION_ARCHIVE_RULE_KEY). An id that is no UUID names no
 * decision the core can find; an unknown one, or with `inCompany` one of another company, goes on to
 * the core's own 404.
 */
async function decisionAsks(deps: RouteGateDeps, ref: string, inCompany: string | null): Promise<Ask[]> {
  const decisionId = toCanonicalUuid(ref);
  if (decisionId === null) return [];
  const found = await required(deps.findDecision, "decision lookup")(decisionId);
  if (found === null || (inCompany !== null && String(found.companyId).toLowerCase() !== inCompany)) return [];
  if (found.ruleKey === ATTENTION_ARCHIVE_RULE_KEY) return [companyScope(found.companyId)];
  const company = String(found.companyId).toLowerCase();
  if (found.targets.some((target) => String(target.companyId).toLowerCase() !== company)) return [companyScope(found.companyId)];
  return tasksOrCompanyScope(deps, found.companyId, [found.originIssueId, ...found.targets.map((target) => target.issueId)]);
}

/** The person's companies as the core's auth middleware sets them (middleware/auth.js:214), each id in its canonical spelling. */
function personCompanies(req: GateRequest): Set<string> {
  const companyIds = Array.isArray(req.actor?.companyIds) ? req.actor.companyIds : [];
  return new Set(companyIds.map((companyId) => (typeof companyId === "string" ? toCanonicalUuid(companyId) : null)).filter((companyId): companyId is string => companyId !== null));
}

/** A query value as the core's toStringArray reads it (routes/headless-channels-schemas.js:18-26): every string, split on commas, trimmed, none empty. */
function stringList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).filter((each): each is string => typeof each === "string").flatMap((each) => each.split(",")).map((each) => each.trim()).filter((each) => each !== "");
}

/**
 * Whether the headless API answers this request for the company's task list, as it decides
 * (routes/headless-channels-schemas.js:899-906, 2026.1207.0): anyone but an MCP OAuth client, with
 * `headless` 1 or true, any `ready`, `after`, `assignee` or `project`, or a label filter with "=".
 * Every other request goes on to routes/issues.js, which asks the decision about each task.
 */
function headlessList(req: GateRequest): boolean {
  const query = req.query ?? {};
  if (req.actor?.source === "mcp_oauth") return false;
  return query.headless === "1" || query.headless === "true" || query.ready !== undefined || query.after !== undefined || query.assignee !== undefined || query.project !== undefined || stringList(query.label).some((label) => label.includes("="));
}

/**
 * The ref a request names for the kind: the company, or the row in the path (or, for an Inbox source, the body).
 * Null means the gate passes the request on unjudged. Exported for the tests: a route is classed `gate`
 * only where the path its entry mounts names the ref this reads (tests/core-routes.spec.ts).
 */
export function refOf(kind: GateKind, req: GateRequest): string | null {
  if (kind === "company" || kind === "company_write") return text(req.params?.kyoubeCompanyId);
  if (kind === "headless_issue_list") return (req.path ?? "/") === "/" && headlessList(req) ? text(req.params?.kyoubeCompanyId) : null;
  // Only the tool call itself: a request under it is no route of tool-access.js, and goes on to the views' entry.
  if (kind === "mcp_app_tool_call") return (req.path ?? "/") === "/" ? text(req.params?.kyoubeRef) : null;
  const inPath = text(req.params?.kyoubeRef);
  // Only POST …/decision-queues/:key/items itself names its source in the body (routes/decision-queues.js:83).
  // Under it the core serves DELETE …/items/:sourceKind/:sourceId alone, so any other POST there gets the
  // core's "API route not found" whatever the body names: reading the body would answer a hidden decision
  // the gate's 404 instead.
  if (inPath !== null || kind !== "decision_source" || String(req.method ?? "").toUpperCase() !== "POST") return inPath;
  if ((req.path ?? "/") !== "/") return null;
  const body = req.body !== null && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
  return text(body.sourceId);
}

/** What the core's decision says of every row the ref names, for this board actor. */
async function judge(deps: RouteGateDeps, kind: GateKind, req: GateRequest): Promise<Outcome> {
  const ref = refOf(kind, req);
  if (ref === null) return "next";
  let asks: Ask[];
  try {
    asks = await asksFor(deps, kind, ref, req);
  } catch (error) {
    // Which company the ref names is unknown, so only a policy with no need-to-know company passes it.
    return failed(deps, null, error);
  }
  const outcomes = await Promise.all(
    asks.map(async ({ action, resource, scope }): Promise<Outcome> => {
      try {
        const decision = await deps.decide({ actor: req.actor, action, resource, ...(scope ? { scope } : {}) });
        return decision?.allowed !== true && typeof decision?.reason === "string" && VISIBILITY_REASONS.has(decision.reason) ? "hidden" : "next";
      } catch (error) {
        return failed(deps, typeof resource.companyId === "string" ? resource.companyId : null, error);
      }
    }),
  );
  return outcomes.includes("hidden") ? "hidden" : outcomes.includes("unavailable") ? "unavailable" : "next";
}

/**
 * Whether the gate judges a request with this method for the kind. `USE` and `ALL` (a route that may
 * answer any method) count as judged only for a kind that judges every method a route can answer;
 * on a method no route is registered for, a `use` under such a path serves nothing (core 2026.1117.0
 * has one, the browser routes' check, routes/browser-use.js:11-28, which answers its own 404 or passes
 * on). The route inventory's test (tests/core-routes.spec.ts) reads a route's class from it.
 */
export function judgesMethod(kind: GateKind, method: string): boolean {
  const methods: ReadonlySet<string> | undefined = Object.hasOwn(JUDGED_METHODS, kind) ? JUDGED_METHODS[kind] : undefined;
  if (methods === undefined) return true;
  const upper = method.toUpperCase();
  if (upper === "USE" || upper === "ALL") return [...STANDARD].every((each) => methods.has(each));
  return methods.has(upper);
}

/** Whether the gate judges this request's method for the kind. A request without one is read as the core reads it (routes/authz.js:83), as a GET. */
function judged(kind: GateKind, req: GateRequest): boolean {
  return judgesMethod(kind, typeof req.method === "string" ? req.method : "GET");
}

/**
 * The core's own not-found for a row of the kind it does not find, as this request would get it: a view's
 * tool call answers `View not found` before any lookup where its task or view ref, as Express decodes it,
 * fails the core's UUID test (routes/tool-access.js:209, :2213-2216, the test isUuid makes).
 */
function notFoundFor(kind: GateKind, req: GateRequest): { error: string } {
  if (kind === "mcp_app_tool_call" && !(isUuid(String(req.params?.kyoubeRef ?? "")) && isUuid(String(req.params?.kyoubeViewRef ?? "")))) return MCP_APP_VIEW_NOT_FOUND;
  return Object.hasOwn(GATE_NOT_FOUND, kind) ? GATE_NOT_FOUND[kind as keyof typeof GATE_NOT_FOUND] : GATE_NOT_FOUND.issue;
}

/**
 * The gate: `gate(kind, req, res, next)` answers a board actor's visibility denial with 404 for a
 * task, a project or a run and 403 for a company-wide read, 503 when it could not check where
 * need-to-know may be on, and calls `next()` in every other case. It never rejects, and calls `next`
 * at most once.
 */
export function routeGate(deps: RouteGateDeps): (kind: GateKind, req: GateRequest, res: GateResponse, next: GateNext) => Promise<void> {
  return async (kind, req, res, next) => {
    let outcome: Outcome = "next";
    try {
      if (req?.actor?.type === "board" && judged(kind, req)) outcome = await judge(deps, kind, req);
    } catch (error) {
      // judge catches its own failures; this is only for one it did not foresee.
      report(deps, error);
      outcome = "unavailable";
    }
    if (outcome === "hidden") {
      const refused = Object.hasOwn(GATE_REFUSED, kind) ? GATE_REFUSED[kind as CompanyWideKind] : undefined;
      if (refused !== undefined) res.status(403).json(refused);
      else res.status(404).json(notFoundFor(kind, req));
      return;
    }
    if (outcome === "unavailable") {
      res.status(503).json(GATE_UNAVAILABLE);
      return;
    }
    next();
  };
}

/** What the core hands over: drizzle, its tables, `eq` and `and`, and its project shortname resolver. */
export interface CoreLookupInput {
  db: any;
  /** Without a table (or `and`) a lookup that needs it fails, so the gate answers 503 where need-to-know may be on. */
  tables: { issues: any; projects: any; toolConnections?: any; heartbeatRuns?: any; toolInvocations?: any; cases?: any; chatEndpoints?: any; decisions?: any; decisionTargetIssues?: any; feedbackExports?: any; issueThreadInteractions?: any; [rowTable: string]: any };
  ops: { eq: any; and?: any; inArray?: any };
  /** projectService(db).resolveByReference; without it a project shortname finds nothing. */
  resolveProjectReference?: (companyId: string, reference: string) => Promise<{ project: { id: string; companyId: string } | null; ambiguous?: boolean } | null>;
}

/**
 * The lookups over the core's database, as the core's own routes resolve a ref. A ref is looked up
 * in every way the core may read it: by id when it is a UUID in any spelling (the core passes a ref
 * it cannot resolve on to its handlers, and Postgres reads any spelling), and, as before, by
 * identifier or shortname when it is not a UUID in the canonical form. A ref that is no UUID is never
 * compared with a uuid column, so it cannot make Postgres throw.
 */
export function coreLookups({
  db,
  tables,
  ops: { eq, and, inArray },
  resolveProjectReference,
}: CoreLookupInput): Required<Pick<RouteGateDeps, "findIssues" | "findProjects" | "toolConnectionCompanies" | "runTasks" | "caseCompanies" | "chatEndpointCompanies" | "findDecision" | "findFeedbackTrace" | "rowCompanies" | "rowTask">> & {
  decisionTargets(decisionIds: string[]): Promise<Array<{ decisionId: string; issueId: string; companyId: string }>>;
  interactionTask(interactionId: string): Promise<{ companyId: string; issueId: string } | null>;
} {
  const { issues, projects, toolConnections, heartbeatRuns, toolInvocations, cases, chatEndpoints, decisions, decisionTargetIssues, feedbackExports, issueThreadInteractions } = tables;
  return {
    async findIssues(ref) {
      const select = (where: unknown): Promise<GateIssue[]> =>
        db
          .select({ id: issues.id, companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId, assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId, status: issues.status })
          .from(issues)
          .where(where);
      const id = toCanonicalUuid(ref);
      const found: GateIssue[] = id === null ? [] : await select(eq(issues.id, id));
      // The core reads an identifier (PAP-17) before an id; a canonical UUID is never one.
      return isUuid(ref) ? found : [...found, ...(await select(eq(issues.identifier, ref.toUpperCase())))];
    },
    async findProjects(ref, companyId) {
      const id = toCanonicalUuid(ref);
      const found: GateProject[] = id === null ? [] : await db.select({ id: projects.id, companyId: projects.companyId }).from(projects).where(eq(projects.id, id));
      if (isUuid(ref) || companyId === null || resolveProjectReference === undefined) return found;
      // An ambiguous shortname finds nothing here; the core answers it with its own 409.
      const resolved = await resolveProjectReference(companyId, ref);
      return resolved?.project && !resolved.ambiguous ? [...found, { id: resolved.project.id, companyId: resolved.project.companyId }] : found;
    },
    async toolConnectionCompanies(ref) {
      const table = required(toolConnections, "tool connections table");
      // As the core reads it (services/tool-access.js getConnectionRow, with no company): by id when it
      // passes the core's UUID test, as the connection's uid otherwise. A uid is unique only within a
      // company, so every company found.
      const rows: Array<{ companyId: string }> = await db
        .select({ companyId: table.companyId })
        .from(table)
        .where(CORE_UUID_RE.test(ref) ? eq(table.id, ref.toLowerCase()) : eq(table.uid, ref));
      return [...new Set(rows.map((row) => row.companyId))];
    },
    async runTasks(runId, companyId) {
      const runs = required(heartbeatRuns, "heartbeat runs table");
      const calls = required(toolInvocations, "tool invocations table");
      const both = required(and, "and");
      // The task a run is bound to (heartbeat_runs.issue_id, which the core's own run privacy checks,
      // services/heartbeat-run-privacy.js) and every task its tool calls were made for: a tool session
      // takes its task from the run's context or, when that has none, from the caller
      // (services/tool-gateway.js resolveRunContext), and each call, its action request and its
      // events carry that task. Read through the (company, run) index, each task once.
      const [run]: Array<{ companyId: string; issueId: string | null }> = await db.select({ companyId: runs.companyId, issueId: runs.issueId }).from(runs).where(eq(runs.id, runId));
      if (run === undefined || (companyId !== null && String(run.companyId).toLowerCase() !== companyId)) return [];
      const made: Array<{ issueId: string | null }> = await db.selectDistinct({ issueId: calls.issueId }).from(calls).where(both(eq(calls.companyId, companyId ?? run.companyId), eq(calls.runId, runId)));
      return [...new Set([run.issueId, ...made.map((row) => row.issueId)].filter((id): id is string => typeof id === "string" && id !== ""))];
    },
    async caseCompanies(ref) {
      const table = required(cases, "cases table");
      const select = (where: unknown): Promise<Array<{ companyId: string }>> => db.select({ companyId: table.companyId }).from(table).where(where);
      const id = toCanonicalUuid(ref);
      // The core reads a ref by id or identifier when it is a UUID and by identifier otherwise,
      // trimmed and upper-cased (routes/cases.js loadCaseByIdOrIdentifier); every company found.
      const rows = [...(id === null ? [] : await select(eq(table.id, id))), ...(await select(eq(table.identifier, ref.toUpperCase())))];
      return [...new Set(rows.map((row) => row.companyId))];
    },
    async chatEndpointCompanies(ref) {
      const table = required(chatEndpoints, "chat endpoints table");
      // The core reads the ref as the endpoint's id and nothing else (routes/chat-channels.js
      // endpointId, services/chat-channels.js get: chat_endpoints.id, packages/db/src/schema/
      // chat_channels.ts:38-45), which Postgres reads in any spelling of the UUID; no other ref names one.
      const id = toCanonicalUuid(ref);
      if (id === null) return [];
      const rows: Array<{ companyId: string }> = await db.select({ companyId: table.companyId }).from(table).where(eq(table.id, id));
      return [...new Set(rows.map((row) => row.companyId))];
    },
    async findDecision(decisionId) {
      // As the core reads one (services/decisions.js get: decisions.id, which Postgres reads in any
      // spelling of the UUID), then its targets (decision_target_issues by decision_id, indexed).
      const table = required(decisions, "decisions table");
      const targets = required(decisionTargetIssues, "decision target issues table");
      const id = toCanonicalUuid(decisionId);
      if (id === null) return null;
      const [row]: Array<{ companyId: string; originIssueId: string | null; ruleKey?: string | null }> = await db.select({ companyId: table.companyId, originIssueId: table.originIssueId, ruleKey: table.ruleKey }).from(table).where(eq(table.id, id));
      if (row === undefined) return null;
      const rows: Array<{ issueId: string; companyId: string }> = await db.select({ issueId: targets.issueId, companyId: targets.companyId }).from(targets).where(eq(targets.decisionId, id));
      return { companyId: row.companyId, originIssueId: row.originIssueId, ruleKey: row.ruleKey ?? null, targets: rows };
    },
    async findFeedbackTrace(traceId) {
      // As the core reads one (services/feedback.js getFeedbackTraceById: feedback_exports.id, its
      // primary key, which Postgres reads in any spelling of the UUID; packages/db/src/schema/
      // feedback_exports.ts), with its company and task.
      const table = required(feedbackExports, "feedback exports table");
      const id = toCanonicalUuid(traceId);
      if (id === null) return null;
      const [row]: Array<{ companyId: string; issueId: string | null }> = await db.select({ companyId: table.companyId, issueId: table.issueId }).from(table).where(eq(table.id, id));
      return row === undefined ? null : { companyId: row.companyId, issueId: row.issueId ?? null };
    },
    async rowCompanies(kind, id) {
      // One read by the table's primary key (ROW_COMPANY), which Postgres reads in any spelling of the
      // UUID; only the canonical id of a known kind is ever compared with the uuid column.
      const spec = Object.hasOwn(ROW_COMPANY, kind) ? ROW_COMPANY[kind] : undefined;
      if (spec === undefined) throw new Error(`the route gate has no row kind ${String(kind)}`);
      const table = required(Object.hasOwn(tables, spec.table) ? tables[spec.table] : undefined, `${spec.table} table`);
      const canonical = toCanonicalUuid(id);
      if (canonical === null) return [];
      const rows: Array<{ companyId: string }> = await db.select({ companyId: table[spec.companyColumn] }).from(table).where(eq(table[spec.idColumn], canonical));
      return [...new Set(rows.map((row) => row.companyId))];
    },
    async rowTask(kind, id) {
      // One read by the table's primary key (ROW_TASK), as rowCompanies reads.
      const spec = Object.hasOwn(ROW_TASK, kind) ? ROW_TASK[kind] : undefined;
      if (spec === undefined) throw new Error(`the route gate has no row task kind ${String(kind)}`);
      const table = required(Object.hasOwn(tables, spec.table) ? tables[spec.table] : undefined, `${spec.table} table`);
      const canonical = toCanonicalUuid(id);
      if (canonical === null) return null;
      const [row]: Array<{ companyId: string; issueId: string | null }> = await db.select({ companyId: table[spec.companyColumn], issueId: table[spec.issueColumn] }).from(table).where(eq(table[spec.idColumn], canonical));
      return row === undefined ? null : { companyId: row.companyId, issueId: row.issueId ?? null };
    },
    async decisionTargets(decisionIds) {
      // The tasks each decision's options act on, as the core records them when it creates the
      // decision (services/decisions.js:248; decision_target_issues, packages/db/src/schema/
      // decisions.ts:86-96, indexed by decision_id), with each row's company for the caller to check.
      // Ids that are no UUID name no decision and are never compared with the uuid column.
      const table = required(decisionTargetIssues, "decision target issues table");
      const any = required(inArray, "inArray");
      const ids = [...new Set(decisionIds.map(toCanonicalUuid).filter((value): value is string => value !== null))];
      if (ids.length === 0) return [];
      return db.select({ decisionId: table.decisionId, issueId: table.issueId, companyId: table.companyId }).from(table).where(any(table.decisionId, ids));
    },
    async interactionTask(interactionId) {
      // An Inbox question's company and task, for the Inbox's card actions (attention.ts attentionCardAction):
      // one read by issue_thread_interactions.id, its primary key, which Postgres reads in any spelling
      // of the UUID; .company_id and .issue_id are NOT NULL (packages/db/src/schema/
      // issue_thread_interactions.ts:16-21, 2026.1207.0). An id that is no UUID names none.
      const table = required(issueThreadInteractions, "issue thread interactions table");
      const id = toCanonicalUuid(interactionId);
      if (id === null) return null;
      const [row]: Array<{ companyId: string; issueId: string }> = await db.select({ companyId: table.companyId, issueId: table.issueId }).from(table).where(eq(table.id, id));
      return row === undefined ? null : { companyId: row.companyId, issueId: row.issueId };
    },
  };
}
