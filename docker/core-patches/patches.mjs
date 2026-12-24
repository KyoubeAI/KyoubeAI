/**
 * Every fix KyoubeAI applies to the upstream core at image build time.
 *
 * This list is meant to be empty. An entry exists only while an upstream bug
 * is fixed here first and the same fix is on its way upstream (`upstream`
 * names the issue or pull request); it is deleted the moment a core bump
 * carries the upstream fix. `apply.mjs` enforces the exit: each pattern must
 * match exactly `expect` times across the files it names, so a core release
 * that no longer has the bug — or that changed the code's shape — fails the
 * build with the patch's id, which is the cue to remove (or redo) it.
 *
 * One kind of entry is permanent: a `standing` entry (KyoubeAI licensing, user groups, agent questions, work-object visibility, the MCP connector, the New task dialog's files message, who may delete a company, who may run an agent's tools, who may create an agent's API key and new agents' default to the CLI adapters)
 * carries `standing: "<what it is for>"` in place of `upstream` and is never
 * deleted. When a core release moves the code it anchors on, the build fails
 * the same way, and the fix is to redo the entry for that core.
 *
 * One exception keeps the weekly build against the core's pre-releases
 * useful: a patch may declare `upstreamFix`, a pattern for the upstream fix
 * itself in the compiled code. When the patch's own pattern matches nothing
 * and `upstreamFix` matches exactly once, the core already carries the fix:
 * the patch is skipped, and the build log says "<id>: already fixed upstream".
 * Any other count still fails the build. The entry is still deleted at the
 * first stable core that carries the fix.
 *
 * Patterns are written against the compiled, minified bundle the image ships
 * (`ui/dist`), so they anchor on string literals and code shape, never on
 * minifier-chosen identifier names. The server's `server/dist` is compiled but
 * not minified; its patterns anchor on the statements themselves.
 * See CONTRIBUTING.md, "Never patch the core".
 */

/**
 * The core release these patches are written and tested against: always the
 * `ARG KYOUBE_CORE_VERSION` default in docker/Dockerfile (scripts/bump-core.sh
 * moves both, scripts/check-pins.sh fails if they differ). apply.mjs compares
 * it with the core a build actually uses, so a patch that fails on a different
 * core says that first.
 */
export const CORE_VERSION = "2026.1207.0";

/**
 * The label of the control the `onboarding-skip-harness-*` patches add to the
 * Connect step, under its error or its subscription sign-in. Exported for the tests.
 */
export const SKIP_HARNESS_LABEL = "Skip for now and connect the harness later from the Terminal page";

import { MESSAGES as ASK_MESSAGES } from "./ask-level.mjs";
import { renderTerminalScreen } from "./setup-token-screen.mjs";
import { AGENT_SETUP_KEYS, OPERATOR_KEYS } from "./operator-setup.mjs";

/**
 * What the `visibility-create-*` entries add after a create route's own assignment check: when the
 * core skips that check (a person names no assignee), ask the core's decision for `tasks:assign` on
 * the new task's place anyway, and refuse only a visibility denial. The decision reaches KyoubeAI
 * through `visibility-board-decide`, so this imports nothing; every other denial is ignored, so an
 * open company creates exactly as the core does. `prelude` declares the scope where the route has
 * none of its own. Exported for the tests.
 */
export function visibilityCreateCheck(companyId, scope, prelude = "") {
  return (
    ' /* kyoube-visibility (docs/groups.md) */ else if (req.actor.type === "board") { ' + prelude +
    `const kyoubeDecision = await access.decide({ actor: req.actor, action: "tasks:assign", resource: { type: "issue", companyId: ${companyId}, issueId: null, projectId: ${scope}.projectId, parentIssueId: ${scope}.parentIssueId, assigneeAgentId: null, assigneeUserId: null }, scope: ${scope} }); ` +
    'if (!kyoubeDecision.allowed && (kyoubeDecision.reason === "deny_kyoube_visibility" || kyoubeDecision.reason === "deny_kyoube_visibility_unavailable")) ' +
    "throw forbidden(kyoubeDecision.explanation, authorizationDeniedDetails(kyoubeDecision)); }"
  );
}

/**
 * Where `visibility-route-gate` mounts the gate, each a prefix of the core's routes (2026.1117.0)
 * addressed by one task or project: `/issues/:id/…` and `/projects/:id/…` in every route file, the
 * attachment upload under a company, the email thread of a task (which checks only agents), and the
 * project membership a person sets for themselves. Then the reads that check only membership and
 * show hidden tasks' content, whose reads the gate judges, so the core's writes under them keep its
 * own checks: GET /companies/:id/artifacts (routes/companies.js:331), GET
 * /companies/:id/tools/action-requests (routes/tool-access.js:1367), refused to a restricted person;
 * GET /tool-connections/:id/activity (:2074), refused in the connection's company; GET
 * /companies/:id/tools/runs/:runId/decisions (:2327), refused when a task the run worked for is
 * hidden from the person; and every GET under /cases/:id (routes/cases.js and routes/case-handoffs.js:
 * the case, its events, documents, revisions, annotations and handoffs), refused in the case's
 * company; and every request under /chat-endpoints/:id (routes/chat-channels.js :121-:560), whose
 * reads (the endpoint, its GitHub configuration, reviews, personal connections and repositories, test
 * status, resources, principals, conversations, activity and publication status) check only
 * connections:read, a grant every member holds, and carry tasks' identifiers, titles and the agent's
 * review records, and whose writes include POST …/conversations/:id/publications (:544), which with a
 * commentId answers any comment's body and posts it to the external chat, checking only membership:
 * `chat_endpoint` judges every method its routes answer, refused in the endpoint's company; and GET
 * /companies/:id/agents/:agentId/grok-binding (routes/grok-bot.js:52, new in 2026.1117.0), which checks
 * only membership and shows the Grok agent's current task's identifier and title, refused to a
 * restricted person (its writes, pairing, the routine, verify, retry, stop, recover and removal, keep
 * the core's own checks). One entry judges writes instead (`company_write`): PUT and DELETE
 * /companies/:id/observability and POST …/observability/test (routes/agent-observability.js:26-35,
 * new in 2026.1117.0), the company-wide OTLP export of every agent run with its prompt, response and
 * tool-content capture flags, which operators may change by default (canManageAiConnections:
 * connections:configure, tools:manage_connections), refused to a restricted person; the GET there
 * returns the configuration only and stays open. And GET /companies/:id/attention/history
 * (routes/attention.js:37, services/decision-history.js), the Inbox's searchable history of resolved
 * decisions and interactions with their tasks' identifiers, titles and projects, which checks only
 * membership and filters with the core's own private-task SQL: its search, outcome, agent, project
 * and date filters and its keyset pages run in SQL over every task, so it is refused to a restricted
 * person rather than filtered (the other Inbox routes are filtered, `visibility-attention-filter`).
 * GET /companies/:id/decisions and /decisions/stats (routes/decisions.js:142 and :163, mounted at
 * app.js:663), which check only board and membership and answer every decision in the company with
 * its body, options (each effect's target task), target snapshots, origin task and executions, or
 * counts over all of them, filtered and paged in SQL: refused to a restricted person, who reaches
 * their decisions through the Inbox (the agent-only POST there keeps the core's checks). And every
 * request under /decisions/:id (`decision`: GET, and POST /decide, /dismiss and /cancel,
 * routes/decisions.js:179-213, which find the decision by membership alone), judged on reads and POST
 * by the decision's origin task and every target task, as the Inbox filter judges a decision, and
 * answered the core's own "Decision not found" when any of them is hidden from the person. And the
 * company export (`company_write`, judging writes): POST /companies/:id/export, /exports and
 * /exports/preview (routes/companies.js:429, :979 and :971), which answer the whole company's bundle,
 * every task with its comments and documents included, to any member but a viewer
 * (assertSameCompanyCeoAgentOrBoard checks only membership for a person): refused to a restricted
 * person. GET …/export/fidelity (:437) answers company-wide counts only and stays open; no route
 * downloads a finished export, the bundle being the POST's answer. The company import into the path's
 * company (`company_write`): POST /companies/:id/imports/preview and /imports/apply (routes/companies.js
 * :987 and :1003, membership for a person), refused to a restricted person; the import that names its
 * company only in its body (/companies/import…, a zip's meta included) is checked in its handler
 * (`visibility-import-check`). GET /companies/:id/decision-training and …/export.jsonl
 * (routes/decision-training.js:113 and :134, every example's full snapshot of its task, filtered by the
 * core's SQL only) and GET /companies/:id/feedback-traces (routes/companies.js:404, every trace, no read
 * filter), refused to a restricted person (`company`; the training create and preview ask the decision
 * about their task). Every request under /feedback-traces/:id (`feedback_trace`: the trace and its
 * bundle, routes/issues.js:14153 and :14170, membership only), judged by the trace's task. GET
 * /issues/:id/decision-receipts (`issue_company`, routes/issues.js:13095: the resolved decisions of
 * the person's own conversation, selected by the core's SQL only, with titles, chosen options and
 * origin tasks), refused to a restricted person in the task's company. And the decision triage,
 * retention and queue-item routes (`decision_source`, routes/decision-queues.js: GET and PUT
 * …/decision-triage/:kind/:id, PATCH …/decision-retention/:kind/:id with POST …/archive and …/revive,
 * DELETE …/decision-queues/:key/items/:kind/:id, and POST …/decision-queues/:key/items with the source
 * in its body), where the core checks only a decision's origin task: for a decision, judged as
 * `decision` judges it, answered the core's own "Attention source not found".
 * The row kinds (packages/visibility ROW_COMPANY: one read of the named row's company by the table's
 * primary key, company scope asked there, the methods its routes answer judged, 403): every request under
 * /approvals/:id (`approval`, routes/approvals.js: the reads, which the core already refuses as company
 * scope, :138, and approve, reject, request-revision, resubmit and the comments, which find the approval
 * with membership alone, :130, :413, :443-470, and answer it with its payload), refused to a restricted
 * person with the core's own "Approvals are outside this actor's authorization boundary"; every request
 * under /routines/:id and /routine-triggers/:id (`routine`, `routine_trigger`, routes/routines.js:184-584:
 * a routine's detail, revisions, description annotations, runs, run, triggers and a trigger's changes,
 * each found with membership alone, :104-117 and getAccessibleResource), with the company's routine list and its create
 * (`company`, `company_write` at /companies/:companyId/routines), refused "Routines are outside this
 * actor's authorization boundary". The public trigger fire (/routine-triggers/public/:publicId/fire)
 * is a webhook without a board actor, and "public" names no row; every request under /status-cards/:id
 * (`status_card`, routes/status-cards.js:174-298: a card with its summary of matching tasks, its updates,
 * revisions and dry run, and its changes, each found with membership alone through
 * getAccessibleResource), with the company's status cards and their create (`company`,
 * `company_write` at /companies/:companyId/status-cards), refused "Status cards are outside this
 * actor's authorization boundary". The core's status cards are experimental, off by default. Under
 * /companies/:companyId/summary-slots (`company`, `company_write`, routes/summary-slots.js:57-132): a
 * project's or a workspace's generated summary and its revisions, by scope id with membership alone,
 * and writing or generating one (experimental, off by default). An agent's task sessions and runtime
 * state, and resetting its session (`agent_runtime` at /agents/:id/task-sessions and
 * /agents/:id/runtime-state, routes/agents.js:3611-3634: every task's session key of the agent, and its
 * runtime state, refused "Agent runtime state is outside this actor's authorization boundary"); the
 * rest of /agents/:id is not gated. Resolving a run's runtime request (`run_request` at
 * /heartbeat-runs/:runId/runtime-requests, routes/agents.js:6160, which finds the run with membership
 * alone): writes only, judged by the run's tasks as `tool_run` judges a run's tool decisions, answered
 * the core's own "Heartbeat run not found". Sending email from a task (`company_write` at
 * /companies/:companyId/email/send, routes/email.js:172: queues an email from the task the body names,
 * with that task's attachments, out of the instance, checking only membership). Browsing or scanning
 * project workspaces for skills (`company_write` at /companies/:companyId/skills/browse-project and
 * /skills/scan-projects, routes/company-skills.js:1519-1525: any project's workspace files, hidden
 * projects' included, for whoever may import skills). Agents' secret proposals (`company`,
 * `company_write` at /companies/:companyId/secret-proposals, routes/secrets.js:199-260: each with its
 * justification, origin task and run, membership only, and approving or rejecting one). Accounting
 * (`company`, `company_write` at /companies/:companyId/accounting, routes/costs.js:380-415: integrity,
 * invoices and cost adjustments with run, agent and cost-event ids, for any member, where the Costs
 * pages ask company scope, and their repairs, retries, imports and adjustments). A skill's test runs
 * (`company` at /companies/:companyId/skills/:skillId/test-runs and `company_write` at
 * …/test-runs/:runId, routes/company-skills.js:633-653, 761, 804): the list (each run's input and output
 * snapshots and harness task description) and one run (its private harness task's documents,
 * attachments and work products), membership only, and cancelling or deleting a run, which cancel or
 * hide that task: as a `use` prefix the list's read covers every run's page, and the run's entry its
 * writes, so a restricted person is refused every request under a run alike, hidden, visible or
 * missing; starting a run (POST …/test-runs) keeps the core's checks. A secret's usage
 * (`secret_usage` at /secrets/:id/usage, reads only, routes/secrets.js:870-879: every binding of the
 * secret with its target's label, a project's name, a routine's title or an agent's name, for any
 * member), refused by the secret's company. Previewing or installing a catalogue team
 * (`company_write` at /companies/:companyId/teams/catalog, routes/teams-catalog.js:74-93: the import
 * preview reads every project of the company, hidden ones included, and names the one whose slug a
 * bundled team's project collides with, its id and name, services/company-portability.js:4456-4493);
 * the catalogue and the installed list stay open. A member's profile (`company` at
 * /companies/:companyId/users/:userSlug/profile, routes/user-profiles.js:248-290: the 8 tasks the
 * member was last involved in, with identifier, title and status, their 12 latest activity entries
 * with details, and costs by agent over those tasks, filtered only to leave out deleted and harness
 * tasks, for any member), refused to a restricted person, their own profile included; the entry
 * covers no other route under /users (the inbox agent policy routes end otherwise). One environment
 * lease (`environment_lease`, row task, at /environment-leases/:id, routes/environments.js:924-932, the
 * only route under it) and an environment's leases (`environment_lease_list` at /environments/:id/leases,
 * :912-922, reads; nothing else of /environments/:id is under it): each lease's metadata carries its
 * run's workspace realization (environment-run-orchestrator.js:471-477: the project, its workspace path,
 * repository URL and ref, a branch named from the task's identifier and title, the provision command),
 * for any member of any company (assertBoardOrgAccess). A read of one lease (the core serves no other
 * method there) is judged by its task, or by company scope in its company when it has none, answered
 * the core's own "Environment lease not found"; the
 * list mixes companies (environments belong to the instance) and is refused to a person restricted in
 * any company of theirs. Running a built-in agent's routine, or turning its schedule on or off
 * (`company_write` at /companies/:companyId/built-in-agents/:key/routines, routes/built-in-agents.js:194,
 * :217, :240, for anyone holding tasks:assign, experimental and off by default): a run creates a task
 * with no project, created by and the responsibility of whoever ran it (services/routines.js
 * dispatchRoutineRun), on which the Reflection coach reviews every agent's recent work and the
 * Summarizer summarizes every project; the built-in agents' list, status, reconcile, provision and
 * reset are not under the path. New in 2026.1207.0, each found with membership and the core's own
 * private-task SQL or check alone, refused to a restricted person rather than filtered: the headless
 * API's event stream and its long poll (`company` at /companies/:companyId/events,
 * routes/headless-queues-events.js: GET /events/stream and /events/wait, filtered only by the core's
 * private-task check of each board event); its channels (`company`, `company_write` at
 * /companies/:companyId/channels, routes/headless-channels-schemas.js: the channels with their task
 * counts, members and threads of tasks, and creating or changing a channel, which dispatches its pool,
 * its members, and posting a task into it, whose idempotent replay answers an earlier post's task);
 * scheduled messages (`company`, `company_write` at /companies/:companyId/schedules: each with its
 * message and target, and scheduling or cancelling one); claiming a queue's next ready task
 * (`company_write` at /companies/:companyId/tasks/claim, chosen by the core's SQL alone); creating
 * tasks in a batch (`company_write` at /companies/:companyId/issues/batch, whose needs resolve other
 * tasks without a read check and whose idempotent replay answers a stored response); the Inbox's run
 * history (`company` at /companies/:companyId/attention/run-history, routes/attention.js:70-91: failed
 * and waiting runs with their tasks' titles and identifiers); and the assigned-work invariant
 * (`company` at /companies/:companyId/assigned-work-invariant, routes/agents.js:6222-6228: counts and a
 * sample of tasks' identifiers and statuses). And the company's task list where the headless API
 * answers it (`headless_issue_list` at /companies/:companyId/issues, routes/headless-channels-schemas.js:
 * 899-906, mounted before routes/issues.js): reads with a headless-shaped query at the list itself, by
 * anyone but an MCP OAuth client, list tasks by the core's SQL alone and are refused; every other
 * request goes on to routes/issues.js, which asks the decision about each task. While the module
 * cannot be loaded its fallback refuses every request under that path, as every task route's is.
 * Mounted first, before the task entry, the headless API's task actions (`headless_issue_action` at
 * /issues/:id/claim, /assign, /handoff, /cancel, /reopen, /dependencies, /ask, /confirm, /approve,
 * /reject and /kv-labels, routes/headless-queues-events.js:190-286 and routes/headless-channels-
 * schemas.js:255-265), which answer a ref they cannot resolve with their own `Issue '<ref>' not found`
 * where the task entry answers a hidden task `Issue not found`, and a dependency in a private channel
 * with the channel's path: a person restricted in the task's company is refused every one with one 403,
 * whether the ref names a task they may see, a hidden one, another company's or none (route-gate.ts).
 * Also before the task entry, core 2026.1207.0's MCP app views of a task (`mcp_app_task` at
 * /issues/:id/mcp-app-views and /issues/:id/tool-call-progress, routes/mcp-apps.js:25-51, and
 * `mcp_app_tool_call` at …/mcp-app-views/:viewId/tool-calls, routes/tool-access.js:2209): each asks the
 * decision about the task, but answers a task it does not find `Task not found` (or, for a tool call
 * whose task or view ref is no UUID, `View not found`) where the task entry answers a hidden one `Issue
 * not found`; judged as the task entry judges, answered as the core answers a missing task of the same
 * shape. And the Responsibilities under a task (`responsibility_issue` at /issues/:id/automation-
 * conversation, /automation-proposals, /bar-proposals and /dashboard-changes), refused with one 403 as
 * the headless actions are: while the core's enableResponsibilities flag is off they answer every ref
 * "Responsibilities are not enabled" before any lookup. At the end, the rest of core 2026.1207.0's
 * Responsibilities, refused to a restricted person whatever the flag says, since their overviews,
 * summaries, runs and metrics read the tasks filed under a responsibility with the core's private-task
 * SQL alone: the company's (`company`, `company_write` at /companies/:companyId/responsibilities,
 * /responsibility-areas and /responsibility-dashboard, and `company` at …/responsibility-links: the list,
 * automation, status reports, summary, areas, dashboard, its versions and conversation, a link lookup,
 * and creating a responsibility or an area), one responsibility (`responsibility` at
 * /responsibilities/:id, every method: its detail, delegation, filing and unfiling of tasks, links,
 * metrics, runs, status report and summary), one area (`responsibility_area`, PATCH and DELETE) and one
 * dashboard version (`responsibility_dashboard_version`, its restore), each by its row's company.
 * Each kind judges only the methods the core's routes under its paths
 * answer (route-gate.ts JUDGED_METHODS, measured from the route inventory), never OPTIONS or a method
 * no route is registered for, which the core answers alike for every id. Core
 * 2026.1117.0 has no routes/pipelines.js, so the pipeline reads gated until 1.18.3
 * (/companies/:id/pipelines-attention and /case-events, a pipeline case under /cases/:id and
 * /pipelines/:id/cases) are served by nothing and their entries are gone. Exported for the tests.
 */
export const ROUTE_GATE_PATHS = [
  ["headless_issue_action", "/issues/:kyoubeRef/claim"],
  ["headless_issue_action", "/issues/:kyoubeRef/assign"],
  ["headless_issue_action", "/issues/:kyoubeRef/handoff"],
  ["headless_issue_action", "/issues/:kyoubeRef/cancel"],
  ["headless_issue_action", "/issues/:kyoubeRef/reopen"],
  ["headless_issue_action", "/issues/:kyoubeRef/dependencies"],
  ["headless_issue_action", "/issues/:kyoubeRef/ask"],
  ["headless_issue_action", "/issues/:kyoubeRef/confirm"],
  ["headless_issue_action", "/issues/:kyoubeRef/approve"],
  ["headless_issue_action", "/issues/:kyoubeRef/reject"],
  ["headless_issue_action", "/issues/:kyoubeRef/kv-labels"],
  ["mcp_app_tool_call", "/issues/:kyoubeRef/mcp-app-views/:kyoubeViewRef/tool-calls"],
  ["mcp_app_task", "/issues/:kyoubeRef/mcp-app-views"],
  ["mcp_app_task", "/issues/:kyoubeRef/tool-call-progress"],
  ["responsibility_issue", "/issues/:kyoubeRef/automation-conversation"],
  ["responsibility_issue", "/issues/:kyoubeRef/automation-proposals"],
  ["responsibility_issue", "/issues/:kyoubeRef/bar-proposals"],
  ["responsibility_issue", "/issues/:kyoubeRef/dashboard-changes"],
  ["issue", "/issues/:kyoubeRef"],
  ["issue", "/companies/:kyoubeCompanyId/issues/:kyoubeRef"],
  ["issue", "/companies/:kyoubeCompanyId/email/tasks/:kyoubeRef"],
  ["project", "/projects/:kyoubeRef"],
  ["project", "/companies/:kyoubeCompanyId/resource-memberships/me/projects/:kyoubeRef"],
  ["company", "/companies/:kyoubeCompanyId/artifacts"],
  ["company", "/companies/:kyoubeCompanyId/tools/action-requests"],
  ["tool_connection", "/tool-connections/:kyoubeRef/activity"],
  ["tool_run", "/companies/:kyoubeCompanyId/tools/runs/:kyoubeRef/decisions"],
  ["case", "/cases/:kyoubeRef"],
  ["chat_endpoint", "/chat-endpoints/:kyoubeRef"],
  ["company", "/companies/:kyoubeCompanyId/agents/:kyoubeAgentRef/grok-binding"],
  ["company_write", "/companies/:kyoubeCompanyId/observability"],
  ["company", "/companies/:kyoubeCompanyId/attention/history"],
  ["company", "/companies/:kyoubeCompanyId/decisions"],
  ["decision", "/decisions/:kyoubeRef"],
  ["company_write", "/companies/:kyoubeCompanyId/export"],
  ["company_write", "/companies/:kyoubeCompanyId/exports"],
  ["company_write", "/companies/:kyoubeCompanyId/imports"],
  ["company", "/companies/:kyoubeCompanyId/decision-training"],
  ["company", "/companies/:kyoubeCompanyId/feedback-traces"],
  ["feedback_trace", "/feedback-traces/:kyoubeRef"],
  ["issue_company", "/issues/:kyoubeRef/decision-receipts"],
  ["decision_source", "/companies/:kyoubeCompanyId/decision-triage/:kyoubeSourceKind/:kyoubeRef"],
  ["decision_source", "/companies/:kyoubeCompanyId/decision-retention/:kyoubeSourceKind/:kyoubeRef"],
  ["decision_source", "/companies/:kyoubeCompanyId/decision-queues/:kyoubeQueueKey/items/:kyoubeSourceKind/:kyoubeRef"],
  ["decision_source", "/companies/:kyoubeCompanyId/decision-queues/:kyoubeQueueKey/items"],
  ["approval", "/approvals/:kyoubeRef"],
  ["company", "/companies/:kyoubeCompanyId/routines"],
  ["company_write", "/companies/:kyoubeCompanyId/routines"],
  ["routine", "/routines/:kyoubeRef"],
  ["routine_trigger", "/routine-triggers/:kyoubeRef"],
  ["company", "/companies/:kyoubeCompanyId/status-cards"],
  ["company_write", "/companies/:kyoubeCompanyId/status-cards"],
  ["status_card", "/status-cards/:kyoubeRef"],
  ["company", "/companies/:kyoubeCompanyId/summary-slots"],
  ["company_write", "/companies/:kyoubeCompanyId/summary-slots"],
  ["agent_runtime", "/agents/:kyoubeRef/task-sessions"],
  ["agent_runtime", "/agents/:kyoubeRef/runtime-state"],
  ["run_request", "/heartbeat-runs/:kyoubeRef/runtime-requests"],
  ["company_write", "/companies/:kyoubeCompanyId/email/send"],
  ["company_write", "/companies/:kyoubeCompanyId/skills/browse-project"],
  ["company_write", "/companies/:kyoubeCompanyId/skills/scan-projects"],
  ["company", "/companies/:kyoubeCompanyId/secret-proposals"],
  ["company_write", "/companies/:kyoubeCompanyId/secret-proposals"],
  ["company", "/companies/:kyoubeCompanyId/accounting"],
  ["company_write", "/companies/:kyoubeCompanyId/accounting"],
  ["company", "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs"],
  ["company_write", "/companies/:kyoubeCompanyId/skills/:kyoubeSkillRef/test-runs/:kyoubeRunRef"],
  ["secret_usage", "/secrets/:kyoubeRef/usage"],
  ["company_write", "/companies/:kyoubeCompanyId/teams/catalog"],
  ["company", "/companies/:kyoubeCompanyId/users/:kyoubeUserSlug/profile"],
  ["environment_lease", "/environment-leases/:kyoubeRef"],
  ["environment_lease_list", "/environments/:kyoubeRef/leases"],
  ["company_write", "/companies/:kyoubeCompanyId/built-in-agents/:kyoubeKey/routines"],
  ["company", "/companies/:kyoubeCompanyId/events"],
  ["company", "/companies/:kyoubeCompanyId/channels"],
  ["company_write", "/companies/:kyoubeCompanyId/channels"],
  ["company", "/companies/:kyoubeCompanyId/schedules"],
  ["company_write", "/companies/:kyoubeCompanyId/schedules"],
  ["company_write", "/companies/:kyoubeCompanyId/tasks/claim"],
  ["company_write", "/companies/:kyoubeCompanyId/issues/batch"],
  ["headless_issue_list", "/companies/:kyoubeCompanyId/issues"],
  ["company", "/companies/:kyoubeCompanyId/attention/run-history"],
  ["company", "/companies/:kyoubeCompanyId/assigned-work-invariant"],
  ["company", "/companies/:kyoubeCompanyId/responsibilities"],
  ["company_write", "/companies/:kyoubeCompanyId/responsibilities"],
  ["company", "/companies/:kyoubeCompanyId/responsibility-areas"],
  ["company_write", "/companies/:kyoubeCompanyId/responsibility-areas"],
  ["company", "/companies/:kyoubeCompanyId/responsibility-dashboard"],
  ["company_write", "/companies/:kyoubeCompanyId/responsibility-dashboard"],
  ["company", "/companies/:kyoubeCompanyId/responsibility-links"],
  ["responsibility", "/responsibilities/:kyoubeRef"],
  ["responsibility_area", "/responsibility-areas/:kyoubeRef"],
  ["responsibility_dashboard_version", "/responsibility-dashboard-versions/:kyoubeRef"],
];

/**
 * What `visibility-route-gate` answers a person on a gated path while the visibility module cannot
 * be loaded, by kind: the gate's own answers (packages/visibility/src/route-gate.ts), 404 with
 * GATE_NOT_FOUND for a task, a project, a run, a decision, an Inbox source or a feedback trace and 403
 * with GATE_REFUSED for a company-wide read.
 * Exported for the tests.
 */
export const ROUTE_GATE_FALLBACK = {
  issue: { status: 404, error: "Issue not found" },
  project: { status: 404, error: "Project not found" },
  company: { status: 403, error: "Company scope is outside this actor's authorization boundary" },
  tool_connection: { status: 403, error: "Tool connection activity is outside this actor's authorization boundary" },
  tool_run: { status: 404, error: "Run not found" },
  case: { status: 403, error: "Case is outside this actor's authorization boundary" },
  chat_endpoint: { status: 403, error: "Chat endpoint is outside this actor's authorization boundary" },
  company_write: { status: 403, error: "Company-wide settings are outside this actor's authorization boundary" },
  decision: { status: 404, error: "Decision not found" },
  decision_source: { status: 404, error: "Attention source not found" },
  feedback_trace: { status: 404, error: "Feedback trace not found" },
  issue_company: { status: 403, error: "Company scope is outside this actor's authorization boundary" },
  approval: { status: 403, error: "Approvals are outside this actor's authorization boundary" },
  routine: { status: 403, error: "Routines are outside this actor's authorization boundary" },
  routine_trigger: { status: 403, error: "Routines are outside this actor's authorization boundary" },
  status_card: { status: 403, error: "Status cards are outside this actor's authorization boundary" },
  agent_runtime: { status: 403, error: "Agent runtime state is outside this actor's authorization boundary" },
  run_request: { status: 404, error: "Heartbeat run not found" },
  secret_usage: { status: 403, error: "Secret usage is outside this actor's authorization boundary" },
  environment_lease: { status: 404, error: "Environment lease not found" },
  environment_lease_list: { status: 403, error: "Environment leases are outside this actor's authorization boundary" },
  headless_issue_action: { status: 403, error: "Headless task actions are outside this actor's authorization boundary" },
  headless_issue_list: { status: 403, error: "Company scope is outside this actor's authorization boundary" },
  mcp_app_task: { status: 404, error: "Task not found" },
  mcp_app_tool_call: { status: 404, error: "Task not found" },
  responsibility_issue: { status: 403, error: "Responsibilities are outside this actor's authorization boundary" },
  responsibility: { status: 403, error: "Responsibilities are outside this actor's authorization boundary" },
  responsibility_area: { status: 403, error: "Responsibilities are outside this actor's authorization boundary" },
  responsibility_dashboard_version: { status: 403, error: "Responsibilities are outside this actor's authorization boundary" },
};

/**
 * The kinds the core's Inbox counts (services/attention.js:27-39 in 2026.1207.0), which
 * `visibility-attention-filter` answers with, each at zero, while the visibility module cannot be
 * loaded; packages/visibility's ATTENTION_SOURCE_KINDS, which the tests keep equal. Exported for the
 * tests.
 */
export const ATTENTION_FALLBACK_KINDS = [
  "approval", "decision", "issue_thread_interaction", "join_request", "recovery_action", "productivity_review",
  "blocker_attention", "review", "failed_run", "budget_alert", "agent_error_alert",
];

/**
 * The views the core's Inbox counts (`viewCounts`, services/attention.js:2284 in 2026.1207.0; For you
 * is the badge), which `visibility-attention-filter` answers with, each at zero, while the visibility
 * module cannot be loaded; packages/visibility's ATTENTION_VIEWS, which the tests keep equal. Exported
 * for the tests.
 */
export const ATTENTION_FALLBACK_VIEWS = ["mine", "unassigned", "company", "archived", "all"];

/**
 * The limit `visibility-search-filter` reads a restricted person's search candidates with, from the
 * core's first match, in one search. The search service does not validate (the route does), and in
 * 2026.1117.0, as in 2026.1023.0 (services/company-search.js), it reads each kind of match to
 * min(251, offset + limit + 1) rows in that kind's own order (COMPANY_SEARCH_BRANCH_FETCH_LIMIT, :12
 * and :471-475; tasks :583, agents :829, projects :845), artifacts to 100 at most
 * (COMPANY_ARTIFACTS_MAX_LIMIT, packages/shared/dist/validators/artifact.js:3; :938), merges them
 * (:1021) and keeps [offset, offset + limit) (:1047). At offset 0 a limit of 3 x 251 + 100 reads every kind to its cap
 * and cuts nothing after the merge, so the set is the same whatever page the person asked for; a
 * visible match beyond its kind's cap is not found (SECURITY.md and docs/groups.md say so). Exported
 * for the tests.
 */
export const VISIBILITY_SEARCH_CANDIDATES = 853;

/**
 * The core's public MCP tools (2026.1207.0, 38: the 37 of 2026.1023.0 and 2026.1117.0 and
 * list_people, new in 2026.1207.0), without the `paperclip_` prefix: every `name: "paperclip_…"` in
 * server/dist/services/public-mcp/{capabilities,expanded-capabilities,file-transfers}.js except the
 * Dot runner's `dot_*`, which stay as they are.
 * `mcp-tool-names` serves them as `kyoubeai_<name>`; docs/mcp.md lists them (tests/mcp-endpoint.spec.mjs
 * and the smoke compare). Exported for the tests.
 */
export const MCP_PUBLIC_TOOL_NAMES = [
  "add_comment", "block_task", "call_api", "connection", "create_project", "create_skill", "create_task", "finish_task",
  "get_agent", "get_download_url", "get_project", "get_skill", "get_upload_url", "list_agent_instruction_revisions",
  "list_agents", "list_deliverables", "list_document_revisions", "list_people", "list_project_repositories", "list_projects",
  "list_skills", "pending_approvals", "read_agent_instructions", "read_document", "read_skill_file", "read_task",
  "register_deliverable", "search_api", "search_tasks", "set_project_repositories", "update_agent",
  "update_agent_instructions", "update_deliverable", "update_project", "update_skill", "update_task", "write_document",
  "write_skill_file",
];

/**
 * The bridge wiring's shared pieces. The patched core imports the bridge (mcp-bridge.mjs, shipped
 * beside this file) at runtime; MCP_REMOVED_TOOLS is its REMOVED_TOOLS as code, which the tests
 * keep equal. Each mcp-bridge-* replacement carries MCP_MARKER, which the Dockerfile counts.
 */
const MCP_MARKER = "/* kyoube-mcp (docs/mcp.md) */";
const MCP_BRIDGE_MODULE = "/opt/kyoube/core-patches/mcp-bridge.mjs";
const MCP_REMOVED_TOOLS = '["kyoubeai_search_api", "kyoubeai_call_api"]';
// A module's top-of-file run of import and export lines, matched whole: the lookahead refuses both a
// shorter run (the next line is another import) and a run the loader already follows.
const mcpTopImports = () => /^((?:(?:import|export) [^\n]*\n)+)(?!(?:import|export) |\/\* kyoube-mcp)/g;

/** The setup page's Claude (web, Desktop, mobile) steps that `mcp-setup-claude-web` adds. */
const MCP_CLAUDE_WEB_STEP_TEXTS = [
  "Open this link to add KyoubeAI as a custom connector in Claude, then choose Connect and approve the connection in KyoubeAI. On Team and Enterprise plans an Owner adds custom connectors for the organization. The instance must be reachable over public HTTPS.",
  "In a conversation, turn on the KyoubeAI connector from the tools menu. Verify the account and organization with kyoubeai_connection before doing work.",
];

export const PATCHES = [
  {
    id: "pi-transcript-non-assistant-messages",
    title: "pi adapter: do not render tool results and the wake prompt as agent text",
    upstream: "https://github.com/paperclipai/paperclip (packages/adapters/pi-local/src/ui/parse-stdout.ts, message_end handler; PR pending)",
    // pi emits `message_end` for every message it appends to its session —
    // the user turn (the "Resume Delta" wake prompt) and each `toolResult`
    // (raw command output) as well as the assistant's own text — and the
    // parser turned all of them into `assistant` transcript entries, so the
    // task chat showed the prompt and every tool output as agent bubbles in
    // the body font (tool output twice: it is also threaded onto its tool
    // card). Only an assistant message may become agent text.
    // Since core 2026.916 the pi transcript parser is code-split into a chunk
    // whose name the bundler picks (AiConnectionCredentialStep-*.js in
    // 2026.916.1), so the patch looks in every chunk; `expect` still pins it
    // to exactly one match.
    files: ["ui/dist/assets/*.js"],
    pattern: /if\((\w+)==="message_end"\)\{const (\w+)=(\w+)\((\w+)\.message\);if\(\2\)\{/g,
    replacement: 'if($1==="message_end"){const $2=$3($4.message);if($2&&$2.role!=="assistant")return[];if($2){',
    expect: 1,
  },
  // ── pi: each message once ───────────────────────────────────────────────
  // pi streams a message as deltas and then sends the whole of it again in
  // text_end/thinking_end, message_end, turn_end and (for the last one)
  // agent_end. Only the deltas merge, so the task chat showed every reply and
  // every thinking block four or five times in a row. Same change as upstream
  // PR #14320: show the deltas, drop the repeats, and use message_end only for
  // a message that did not stream. Three entries, one fix. The streamed flag
  // lives on the parser's own pending-tool-call Map (upstream adds a module
  // variable, which a pattern cannot declare); message_start clears it.
  {
    id: "pi-transcript-once-agent-end",
    title: "pi adapter: agent_end no longer repeats the last message",
    upstream: "https://github.com/paperclipai/paperclip/pull/14320",
    files: ["ui/dist/assets/*.js"],
    pattern: /if\(([\w$]+)\?\.role==="assistant"\)\{const ([\w$]+)=\1\.content,\{text:([\w$]+),thinking:([\w$]+)\}=[\w$]+\(\2\);\4&&([\w$]+)\.push\(\{kind:"thinking",ts:([\w$]+),text:\4\}\),\3&&\5\.push\(\{kind:"assistant",ts:\6,text:\3\}\);/g,
    replacement: 'if($1?.role==="assistant"){',
    expect: 1,
  },
  {
    id: "pi-transcript-once-turn-end",
    title: "pi adapter: turn_end no longer repeats the turn's message",
    upstream: "https://github.com/paperclipai/paperclip/pull/14320",
    files: ["ui/dist/assets/*.js"],
    pattern: /(if\(([\w$]+)==="turn_end"\)\{const ([\w$]+)=[\w$]+\([\w$]+\.message\),[\w$]+=[\w$]+\.toolResults,([\w$]+)=\[\];)if\(\3\)\{const ([\w$]+)=\3\.content,\{text:([\w$]+),thinking:([\w$]+)\}=[\w$]+\(\5\);\7&&\4\.push\(\{kind:"thinking",ts:([\w$]+),text:\7\}\),\6&&\4\.push\(\{kind:"assistant",ts:\8,text:\6\}\)\}/g,
    replacement: "$1",
    expect: 1,
  },
  {
    // Takes the Map's name from the `<map>.delete(id)` that ends turn_end's
    // tool-result loop. message_end matches with or without the role guard
    // pi-transcript-non-assistant-messages adds (a --dry-run sees the core as
    // shipped), and keeps whichever it found.
    id: "pi-transcript-once-stream",
    title: "pi adapter: a streamed message is not repeated by text_end, thinking_end or message_end",
    upstream: "https://github.com/paperclipai/paperclip/pull/14320",
    files: ["ui/dist/assets/*.js"],
    pattern: new RegExp(
      String.raw`(([\w$]+)\.delete\([\w$]+\)\}return [\w$]+\})if\(([\w$]+)==="message_start"\)return\[\];` +
      String.raw`if\(\3==="message_update"\)\{const ([\w$]+)=([\w$]+)\(([\w$]+)\.assistantMessageEvent\);if\(\4\)\{const ([\w$]+)=([\w$]+)\(\4\.type\);` +
      String.raw`if\(\7==="thinking_delta"\)\{const ([\w$]+)=\8\(\4\.delta\);if\(\9\)return\[(\{kind:"thinking",ts:([\w$]+),text:\9,delta:!0\})\]\}` +
      String.raw`if\(\7==="text_delta"\)\{const ([\w$]+)=\8\(\4\.delta\);if\(\12\)return\[(\{kind:"assistant",ts:\11,text:\12,delta:!0\})\]\}` +
      String.raw`if\(\7==="thinking_end"\)\{const ([\w$]+)=\8\(\4\.content\);if\(\14\)return\[\{kind:"thinking",ts:\11,text:\14\}\]\}` +
      String.raw`if\(\7==="text_end"\)\{const ([\w$]+)=\8\(\4\.content\);if\(\15\)return\[\{kind:"assistant",ts:\11,text:\15\}\]\}\}return\[\]\}` +
      String.raw`if\(\3==="message_end"\)\{const ([\w$]+)=\5\(\6\.message\);((?:if\(\16&&\16\.role!=="assistant"\)return\[\];)?)if\(\16\)\{`,
      "g",
    ),
    replacement:
      '$1if($3==="message_start")return $2.kyoubeStreamed=!1,[];' +
      'if($3==="message_update"){const $4=$5($6.assistantMessageEvent);if($4){const $7=$8($4.type);' +
      'if($7==="thinking_delta"){const $9=$8($4.delta);if($9)return $2.kyoubeStreamed=!0,[$10]}' +
      'if($7==="text_delta"){const $12=$8($4.delta);if($12)return $2.kyoubeStreamed=!0,[$13]}}return[]}' +
      'if($3==="message_end"){const $16=$5($6.message);$17if($16&&!$2.kyoubeStreamed){',
    expect: 1,
  },
  // ── Hermes: readable task chat ──────────────────────────────────────────
  // The agent form shows "Quiet output" on by default, but the runner treated
  // an unset `quiet` as off, so every Hermes agent ran in Hermes' terminal
  // mode: it echoes the whole prompt (`Query: <AGENTS.md + wake>`), wraps at
  // 80 columns and draws boxes, all of which reached the task chat. Same
  // change as upstream PR #12016 (issue #11976): unset means quiet. The
  // replacement is written differently from upstream's `!== false`, so
  // `upstreamFix` recognises only upstream's own code.
  {
    id: "hermes-quiet-default",
    title: "Hermes adapter: an unset Quiet output runs Hermes quietly, as the form shows",
    upstream: "https://github.com/paperclipai/paperclip/pull/12016",
    files: ["packages/adapters/hermes/src/server/execute.ts"],
    pattern: /const useQuiet = cfgBoolean\(config\.quiet\) === true; \/\/ default false/g,
    replacement: "const useQuiet = cfgBoolean(config.quiet) ?? true; // KyoubeAI core patch hermes-quiet-default",
    expect: 1,
    upstreamFix: /const useQuiet = cfgBoolean\(config\.quiet\) !== false;/g,
  },
  // Claude subscription sign-in (Connections → Claude subscription), upstream issue #17868. The
  // server runs `claude setup-token` in a PTY and reads its screen twice: for the sign-in link,
  // then, after the person pastes the code, for the token. With Claude Code 2.1.306 (the one core
  // 2026.1023.0's image shipped) both reads failed: the link never appeared ("Preparing browser
  // sign-in…" for ever) and, once it did, the pasted code ended in "Sign-in ended before the
  // account was connected". The core fixes the first read since 2026.1117.0 (upstream PR #15550
  // skips Claude's "Hold Shift…" copy hint, which KyoubeAI patched as `setup-token-copy-hint`
  // until then). The `setup-token-*` entries below fix the second, each upstream's own change:
  //
  // `setup-token-rendered-screen` and the four `-runner-*` entries: Claude redraws its
  // success screen by difference, so the raw stream never holds the token's anchor lines whole.
  // The runner now also keeps the whole sign-in stream (bounded like its own buffers, dropped once
  // the token binds) and, when the raw parse finds no token, parses the screen that stream draws
  // (setup-token-screen.mjs). Upstream PR #17276 (open).
  {
    id: "setup-token-rendered-screen",
    title: "Claude sign-in: the core can read the token from Claude's redrawn success screen",
    upstream: "https://github.com/paperclipai/paperclip/pull/17276",
    files: ["packages/adapters/claude-local/src/server/setup-token-parse.ts"],
    // Only in a file that has no renderTerminalScreen yet (ours or upstream's).
    pattern: /(?<!export function renderTerminalScreen\([\s\S]*)(\nexport function parseSetupTokenCredential\(text: string\): string \| null \{\n)(?![\s\S]*export function renderTerminalScreen\()/g,
    replacement: `\n// KyoubeAI core patch setup-token-rendered-screen (docker/core-patches/setup-token-screen.mjs)\nexport ${renderTerminalScreen.toString()}\n$1`,
    expect: 1,
    upstreamFix: /\nexport function renderTerminalScreen\(text: string\): string \{\n/g,
  },
  {
    id: "setup-token-rendered-runner-import",
    title: "Claude sign-in: the runner imports the screen renderer",
    upstream: "https://github.com/paperclipai/paperclip/pull/17276",
    files: ["packages/adapters/claude-local/src/server/setup-token-runner.ts"],
    // The parse module's import list, from parseSetupTokenPrompt to its closing line, with any plain
    // names between (2026.1207.0 adds hasSetupTokenOAuthError and hasSetupTokenPromptLine there).
    // Not where the list already names renderTerminalScreen (upstream's import).
    pattern: /(\n( *)parseSetupTokenPrompt,\n)((?: *(?!renderTerminalScreen,)[\w$]+,\n)* *type SetupTokenPrompt,\n\} from "\.\/setup-token-parse\.js";)/g,
    replacement: "$1$2renderTerminalScreen, // KyoubeAI core patch setup-token-rendered-runner-import\n$3",
    expect: 1,
    upstreamFix: /\n *renderTerminalScreen,\n *type SetupTokenPrompt,\n\} from "\.\/setup-token-parse\.js";/g,
  },
  {
    id: "setup-token-rendered-runner-capture",
    title: "Claude sign-in: the runner parses the drawn screen when the raw stream holds no token",
    upstream: "https://github.com/paperclipai/paperclip/pull/17276",
    files: ["packages/adapters/claude-local/src/server/setup-token-runner.ts"],
    pattern:
      /(\n( *)const token = )parseSetupTokenCredential\(tokenBuffer\);(\n *if \(!token\) return;\n *tokenBytes = Buffer\.from\(token, "utf8"\);\n *tokenBuffer = "";\n)/g,
    replacement:
      "$1parseSetupTokenCredential(tokenBuffer) ?? parseSetupTokenCredential(renderTerminalScreen(kyoubeTranscript)); // KyoubeAI core patch setup-token-rendered-runner-capture$3" +
      '$2kyoubeTranscript = "";\n',
    expect: 1,
    upstreamFix: /parseSetupTokenCredential\(renderTerminalScreen\(transcript\)\)/g,
  },
  {
    id: "setup-token-rendered-runner-transcript",
    title: "Claude sign-in: the runner keeps the whole sign-in stream until the token binds",
    upstream: "https://github.com/paperclipai/paperclip/pull/17276",
    files: ["packages/adapters/claude-local/src/server/setup-token-runner.ts"],
    // Not again after itself, nor where upstream's onData already keeps its transcript.
    pattern: /(\n( *)const onData = \(chunk: string\): void => \{\n)(?! *(?:\/\/ KyoubeAI core patch setup-token-rendered-runner-transcript|if \(onCredential && !tokenBytes\) \{\n *transcript \+= chunk;))/g,
    replacement:
      "$1$2  // KyoubeAI core patch setup-token-rendered-runner-transcript: the whole stream, for the drawn screen.\n" +
      "$2  if (onCredential && !tokenBytes) {\n" +
      "$2    kyoubeTranscript += chunk;\n" +
      "$2    if (kyoubeTranscript.length > CLAUDE_SETUP_TOKEN_MAX_BUFFER_CHARS) kyoubeTranscript = kyoubeTranscript.slice(kyoubeTranscript.length - CLAUDE_SETUP_TOKEN_MAX_BUFFER_CHARS);\n" +
      "$2  }\n",
    expect: 1,
    upstreamFix: /\n *transcript \+= chunk;\n/g,
  },
  {
    id: "setup-token-rendered-runner-declare",
    title: "Claude sign-in: the runner declares the stream it keeps for the drawn screen",
    upstream: "https://github.com/paperclipai/paperclip/pull/17276",
    files: ["packages/adapters/claude-local/src/server/setup-token-runner.ts"],
    // Not again after itself, nor next to upstream's own `transcript`.
    pattern: /(\n( *)let tokenBuffer = "";\n)(?! *let (?:kyoubeTranscript|transcript) = "";)/g,
    replacement: '$1$2let kyoubeTranscript = ""; // KyoubeAI core patch setup-token-rendered-runner-declare\n',
    expect: 1,
    upstreamFix: /\n *let tokenBuffer = "";\n *let transcript = "";\n/g,
  },
  // `setup-token-pty-window`: the PTY bridge gave Claude a 0×0 terminal, so Ink wrapped the link
  // and the token at 80 columns and left cells of the link next to the token. A 50×1000 window,
  // set in the child before it runs the CLI, keeps both on one line. Upstream PR #17276 (open).
  {
    id: "setup-token-pty-window",
    title: "Claude and Codex sign-in: the sign-in terminal has a real window size",
    upstream: "https://github.com/paperclipai/paperclip/pull/17276",
    files: ["server/dist/services/local-ai-browser-login.js"],
    pattern: /\nimport errno, os, pty, select, signal, sys\npid, master = pty\.fork\(\)\nif pid == 0:\n( *)(os\.execvpe\(sys\.argv\[1\], sys\.argv\[1:\], os\.environ\))/g,
    replacement:
      "\nimport errno, fcntl, os, pty, select, signal, struct, sys, termios\npid, master = pty.fork()\nif pid == 0:\n" +
      '$1fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 1000, 0, 0))  # KyoubeAI core patch setup-token-pty-window\n$1$2',
    expect: 1,
    upstreamFix: /\n *fcntl\.ioctl\(0, termios\.TIOCSWINSZ, struct\.pack\("HHHH", \d+, \d+, 0, 0\)\)\n/g,
  },
  // An agent calls KyoubeAI's data, app and file tools through the core's MCP gateway. For a tool that
  // answered no structured data, which is every plugin tool (the registry wraps its answer in an
  // envelope without a `data` of its own), the gateway sent `structuredContent: null`. MCP allows an
  // object there or no field at all, and Claude Code checks it (2.1.354 does): it reports the call as
  // failed after the tool has run, so an agent may repeat a change that was already saved. The field is
  // now sent only when there is an object. Upstream issue #15253, PR #23577 (open).
  {
    id: "mcp-tool-result-structured-content",
    title: "Agents' tools: a tool that answers no structured data no longer reports a failed call",
    upstream: "https://github.com/paperclipai/paperclip/pull/23577",
    files: ["server/dist/routes/tool-gateway.js"],
    pattern: /\n( *)structuredContent: resultRecord\?\.data \?\? null,\n/g,
    replacement:
      '\n$1...(resultRecord?.data && typeof resultRecord.data === "object" && !Array.isArray(resultRecord.data) ? { structuredContent: resultRecord.data } : {}),\n',
    expect: 1,
    upstreamFix: /\n *\.\.\.\(structuredContent \? \{ structuredContent \} : \{\}\),\n/g,
  },
  // While the server loads, the core runs `getconf GNU_LIBC_VERSION` once to learn whether its native
  // runner supports the machine. getconf answers in milliseconds, but the core gave it one second and the
  // process is busy loading modules: when that takes longer, the timer runs out before the answer is read,
  // the answer is lost without an error, and until the next restart Claude, Codex and Cursor Cloud agents are
  // not offered the runner and a choice of it is refused. Ten seconds, as upstream has it: issue #24640,
  // PR #22176 (open). The comment tells this entry's output from upstream's own line.
  {
    id: "runner-start-probe-waits",
    title: "Native runner: a slow start no longer hides it from Claude, Codex and Cursor Cloud agents",
    upstream: "https://github.com/paperclipai/paperclip/pull/22176",
    files: ["server/dist/lib/agent-runner-platform.js"],
    pattern: /encoding: "utf8", timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 1_024,/g,
    replacement: 'encoding: "utf8", timeout: 10_000 /* KyoubeAI: was 1_000 */, killSignal: "SIGKILL", maxBuffer: 1_024,',
    expect: 1,
    upstreamFix: /encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 1_024,/g,
  },
  // The Hermes transcript parser made every stdout line its own agent
  // message, so a reply's paragraphs, list items and table rows became
  // separate bubbles (a wrapped line starting "6." even became a numbered
  // list). A text line is now a delta, which the transcript merges with the
  // text line before it: a list item, table row or line starting in lower case
  // (a wrapped continuation) joins with a line break, anything else starts a
  // new paragraph. The transcript drops blank lines before the parser sees
  // them, so the paragraph rule stands in for them. Tool cards, thinking and
  // errors still end the message.
  {
    id: "hermes-transcript-one-message",
    title: "Hermes adapter: a reply's lines form one message in the task chat",
    upstream: "https://github.com/paperclipai/paperclip (packages/adapters/hermes/src/ui/parse-stdout.ts, parseHermesStdoutLine, regular assistant output; issue pending)",
    files: ["ui/dist/assets/*.js"],
    pattern: /([\w$]+)\.startsWith\("Traceback"\)\?\[\{kind:"stderr",ts:([\w$]+),text:\1\}\]:\[\{kind:"assistant",ts:\2,text:\1\}\]/g,
    replacement: '$1.startsWith("Traceback")?[{kind:"stderr",ts:$2,text:$1}]:[{kind:"assistant",ts:$2,text:(/^(?:[-*+] |\\d+[.)] |\\||[a-z])/.test($1)?"\\n":"\\n\\n")+$1,delta:!0}]',
    expect: 1,
  },
  // ── onboarding: "Skip for now" on the Connect step ──────────────────────
  // The first-run agent wizard's Connect step ("Connect a model") hires no
  // agent until the chosen harness passes two checks: the subscription
  // sign-in through the server, where the server offers it, and the
  // environment test. On a fresh KyoubeAI install nothing is signed in yet.
  // The core (2026.1117.0, unchanged for Claude and Codex in 2026.1207.0)
  // offers that sign-in to an `authenticated` instance only when it is not
  // exposed publicly (server/dist/services/local-ai-login-policy.js); without
  // it the environment test ends in "No working authentication was found", and
  // with it a failed sign-in stops the step as well. An API key still works;
  // for a subscription the wizard has no way forward, and the Terminal page,
  // where `claude login` works, is outside it. Core 2026.1207.0's "Start
  // chatting" (step 3) and "Start right away" (step 4, only before Connect
  // runs) hire a Paperclip cloud-trial agent instead, and only in the
  // `free_inference_1` onboarding variant, which a self-hosted instance never
  // gets (server/dist/services/cloud-posthog-config.js resolveOnboardingVariant
  // falls back to "baseline"; enableCloudTrialInference defaults to false).
  //
  // Since 2026.1207.0, choosing a Claude or Codex subscription starts that
  // sign-in at once: the step shows the sign-in card (its own Sign in, code box
  // and "Start sign-in again", or after a failure "Sign-in ended before the
  // account was connected … Retry sign in") above a passive "Next", disabled,
  // and sets no error, so a skip shown only under an error never appeared.
  //
  // Five patches, one feature. The footer gets a "Skip for now" button while
  // the Connect step (the wizard's internal step 4) shows an error, or while
  // a subscription sign-in drives the step (the footer is passive); it calls
  // the step's primary action with `true`, which goes straight to the hire
  // handler with `true`, ahead of whatever the step is doing (a retry, a
  // restart, a code to submit, the sign-in link), which then skips the two
  // checks that need a signed-in harness (the local sign-in and the
  // environment test). Both handlers are plain function declarations, so
  // `arguments[0]` reads that flag without the pattern reaching a parameter
  // list, and every existing call passes nothing (or a click event), so only
  // the new button skips. The agent is created with the chosen harness and
  // no credential; signing in from the Terminal page afterwards is enough.
  // Since 2026.1117.0 the wizard is a chunk of its own
  // (ui/dist/assets/OnboardingWizard-*.js); each of the five matches there
  // once, which is each `expect: 1`.
  {
    id: "onboarding-skip-harness-primary",
    title: "onboarding: the Connect step's primary action accepts a skip flag",
    upstream: "https://github.com/paperclipai/paperclip (ui/src/components/OnboardingWizard.tsx, handleConnectStepPrimary; feature request pending)",
    // Anchors on the action's whole shape in 2026.1207.0: a pending retry;
    // then, unless the subscription sign-in is not ready yet, a restart into
    // "loading" (reported as "retried"), a code to submit while "ready" or
    // "waiting", the sign-in link while "ready", the sign-in guide's own
    // action ("retry" / "open_sign_in"), and otherwise, unless "connecting" or
    // a browser sign-in is under way, the hire handler ($7), after the step's
    // analytics. The body is re-emitted verbatim ($2) after the skip, so the
    // skip goes to the hire ahead of all of it, the not-ready guard included
    // (that is when a person needs it), and records no analytics.
    files: ["ui/dist/assets/*.js"],
    pattern: /function ([\w$]+)\(\)\{(if\([\w$]+\)\{[^{}]*?return\}if\(![\w$]+\)\{if\(([\w$]+)\)\{[\w$]+\(\{stage:"retried",[^{}]*\}\),[^{}]*?\("loading"\),\3\(\);return\}if\(\(([\w$]+)==="ready"\|\|\4==="waiting"\)&&([\w$]+)\)\{\5\(\);return\}if\(\4==="ready"&&[\w$]+\)\{[\w$]+\(\);return\}if\([\w$]+\.runPrimary\(\)\)\{const ([\w$]+)=[\w$]+\?\.kind==="retry"\?"retried":[\w$]+\?\.kind==="open_sign_in"\?"auth_link_opened":null;\6&&[\w$]+\(\{stage:\6,[^{}]*\}\);return\}\4!=="connecting"&&\([\w$]+\|\|\([\w$]+==="api"&&[\w$]+\(\{[^{}]*\}\),[\w$]+\(null\),([\w$]+)\(\)\)\)\})\}/g,
    replacement: "function $1(){if(arguments[0]===!0){$7(!0);return}$2}",
    expect: 1,
  },
  {
    id: "onboarding-skip-harness-login",
    title: "onboarding: a skipped hire does not start the subscription sign-in",
    upstream: "https://github.com/paperclipai/paperclip (ui/src/components/OnboardingWizard.tsx, handleGiveHeartbeat, localLogin.connect(); feature request pending)",
    // Anchors on the sign-in's condition (not an API key, no stored login)
    // and on the subscription it binds once connected; only the condition
    // changes. A skipped hire binds no subscription, so the subscription
    // selection that follows in the handler has nothing to select.
    files: ["ui/dist/assets/*.js"],
    pattern: /if\(([\w$]+)!=="api"&&([\w$]+)&&([\w$]+)&&!([\w$]+)\(\)&&!([\w$]+)&&!([\w$]+)\.storedLogin\.data\)\{(const ([\w$]+)=await [\w$]+\.connect\(\);if\(![\w$]+\(\)\)return;[\w$]+\.current=\{companyId:[\w$]+,binding:\{provider:\3,method:"subscription",mode:"responsible_user"\},grantId:\8\.grantId\}\})/g,
    replacement: 'if(arguments[0]!==!0&&$1!=="api"&&$2&&$3&&!$4()&&!$5&&!$6.storedLogin.data){$7',
    expect: 1,
  },
  {
    id: "onboarding-skip-harness-gate",
    title: "onboarding: a skipped hire does not run the environment test",
    upstream: "https://github.com/paperclipai/paperclip (ui/src/components/OnboardingWizard.tsx, handleGiveHeartbeat, blocksAgentCreate gate; feature request pending)",
    // Anchors on the gate's shape (a reused or fresh test result, no result
    // or a superseded attempt returns, a blocking result sets the error) and
    // on upstream's two messages; only the condition changes. The handler
    // starts only once the harness's default runner is known, so a skipped
    // test still hires with that runner.
    files: ["ui/dist/assets/*.js"],
    pattern: /if\(([\w$]+)\)\{(const ([\w$]+)=\([^;]*?\)\?\?await [\w$]+\([^;]*?\);if\(!\3\|\|![\w$]+\(\)\)return;if\([\w$]+\(\3\)\)\{[^;]*;[\w$]+\([^;]*?\3\.status==="fail"\?[^;]*?"The environment test failed\. Fix the reported checks before you hire this agent\.":"No working authentication was found\. Fix the reported checks before you hire this agent\."\)\);return\}\})/g,
    replacement: "if($1&&arguments[0]!==!0){$2",
    expect: 1,
  },
  {
    id: "onboarding-skip-harness-signin",
    title: "onboarding: the Connect step's footer marks the state where a subscription sign-in drives the step",
    upstream: "https://github.com/paperclipai/paperclip (ui/src/components/OnboardingWizard.tsx, resolveOnboardingConnectCta, passiveSubscriptionFooter; feature request pending)",
    // Anchors on the footer function's first branches in 2026.1207.0 (its
    // argument, "Retry sign-in", "Connecting…" and the passive "Next") and
    // adds one property to the passive branch's result: the footer the
    // person sees is unchanged, and onboarding-skip-harness-button reads the
    // mark. The footer is passive whenever the subscription method is on,
    // the tile list included, so the mark is true only in the phases where a
    // chosen tile's sign-in exists: prepared (loading), shown with its Sign
    // in, code box or Retry sign in (ready), or waiting. On the tile list,
    // while a tile collapses or the step goes back to the tiles, nobody has
    // chosen a harness to skip. The branches before it (a setup error, a
    // sign-in to retry, connecting) leave it unmarked, so the skip is not
    // offered while the footer has an action of its own or a hire is under way.
    files: ["ui/dist/assets/*.js"],
    pattern: /(:([\w$]+)\.retryLogin\?\{label:"Retry sign-in",icon:"arrow",disabled:!1\}:\2\.localLoginAction\?\.kind==="connecting"\|\|\2\.connectPhase==="connecting"\?\{label:"Connecting…",icon:"spinner",disabled:!0\}:\2\.passiveSubscriptionFooter\?\{label:"Next",icon:"arrow",disabled:!0)\}/g,
    replacement: '$1,kyoubeSkipHarness:$2.connectPhase==="loading"||$2.connectPhase==="ready"||$2.connectPhase==="waiting"}',
    expect: 1,
  },
  {
    id: "onboarding-skip-harness-button",
    title: "onboarding: offer \"Skip for now\" under an error or a subscription sign-in on the Connect step",
    upstream: "https://github.com/paperclipai/paperclip (ui/src/components/OnboardingWizard.tsx, error block and FooterNav; feature request pending)",
    // Anchors on the error line and on the footer's own literals and shape in
    // 2026.1207.0 ("Continue", "Get started", "Creating...", "Connecting",
    // "Launching...", the step numbers, the compact Connect step, and the
    // "connect_model" analytics its button reports), and captures the step
    // ($5), the Connect step's footer state ($7, whose label the footer shows
    // and which onboarding-skip-harness-signin marks while a subscription
    // sign-in drives the step), the busy flag ($8, from the Connect button's
    // own disabled condition) and the Connect step's primary action ($9, which
    // that button calls with nothing) from the footer's props. The control is
    // drawn under the error, or above the passive footer when there is none.
    // The footer call is re-emitted verbatim ($3). The UI is built with
    // esbuild keepNames, which wraps the onPrimary arrow as
    // `<name>(()=>{…},"onPrimary")`; the pattern accepts it with or without.
    files: ["ui/dist/assets/*.js"],
    pattern: /([\w$]+)&&\(0,([\w$]+)\.jsx\)\("div",\{className:"mt-3",children:\(0,\2\.jsx\)\("p",\{className:"text-xs text-destructive",children:\1\}\)\}\),(\(([\w$]+)\|\|([\w$]+)===1\)&&\(0,\2\.jsx\)\(([\w$]+),\{compact:\5===4&&[^;]*?,onBack:[^;]*?,primaryLabel:\5===1\?"Continue":\5===5\?"Get started":\5===4\?([\w$]+)\.label:[^;]*?,loadingLabel:\5===1\?"Creating\.\.\.":[^;]*?\5===4\?"Connecting":"Launching\.\.\.",loading:\5===4\?!1:[^;]*?,primaryDisabled:[^;]*?:\5===4\?[\w$]+\.disabled\|\|([\w$]+):[^;]*?,onPrimary:(?:[\w$]+\()?\(\)=>\{\5===1\?[^;]*?:\5===3\?[^;]*?:\5===4\?\([\w$]+\(\{step:"connect_model",[^{}]*\}\),([\w$]+)\(\)\):[\w$]+\(\)\}(?:,"onPrimary"\))?\}\))/g,
    replacement:
      '$1&&(0,$2.jsx)("div",{className:"mt-3",children:(0,$2.jsx)("p",{className:"text-xs text-destructive",children:$1})}),' +
      `$5===4&&($1||$7.kyoubeSkipHarness)&&(0,$2.jsx)("div",{className:"mt-2",children:(0,$2.jsx)("button",{type:"button",className:"text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors",disabled:$8,onClick:()=>$9(!0),children:${JSON.stringify(SKIP_HARNESS_LABEL)}})}),` +
      "$3",
    expect: 1,
  },
  // ── Task files: the New task dialog's files are the first message (standing: never deleted) ──
  // The New task dialog (sidebar New Task, an agent's Assign Task) creates the
  // task, then its helper `addStagedFilesToIssue` uploads each staged file:
  // `.md`, `.markdown` and `.txt` files become task documents, everything else
  // a task attachment bound to no message. This entry then posts those
  // attachments as the task's first message, bound to them by id, the way a
  // message with files is sent: they show as file chips in the conversation
  // people open, and the assignee's run gets them with that message. Studio's
  // Assign task form (plugins/kyoube-studio, attachTaskFiles) posts its files
  // the same way, so both ways of creating a task behave alike. Core
  // 2026.1117.0 lists a person's uploads in the task's Artifacts tab as well
  // (selectArtifactAttachments), message-bound or not, so the files show there
  // too. On 2026-11-24 the owner chose the first message over the Artifacts tab
  // alone (KyoubeAI 1.18.2), so this is KyoubeAI's own behaviour, not a fix
  // waiting for upstream: when a core release moves the helper, redo the entry.
  //
  // The message is sent after every upload and only when at least one
  // attachment uploaded. A failed upload is left out of it and reported as the
  // core reports it; when the message itself fails, its files are reported the
  // same way. Like every other write in the helper, it is preceded by the
  // dialog's owner check (`assertCurrentOwner`), so a changed owner sends
  // nothing. A create retried with the same idempotency key skips the files
  // the core's upload receipts say are already uploaded, so it never posts the
  // message twice; files an aborted attempt had uploaded are therefore not in
  // the retry's message (they are in the Artifacts tab).
  //
  // The pattern anchors on the helper's option names (`companyId`, `issueId`,
  // `stagedFiles`), its document branch (`kind==="document"`,
  // `.upsertDocument(`, `format:"markdown"`), the attachment upload, the catch
  // that records a failed file and the final `return` of the failures; every
  // minified name is a capture. The loop's head (the upload receipts) is
  // crossed by a brace-balanced span, so the match never leaves the loop. The
  // helper is in the main bundle (ui/dist/assets/index-*.js) once, called only
  // by the dialog's create mutation: `expect: 1`. The tests run on a verbatim
  // slice of that bundle (tests/task-files.spec.mjs), which cannot show the
  // match is unique in the whole bundle: `expect` proves that at image build,
  // and the probe against the pristine core before a bump is merged.
  {
    id: "new-task-files-message",
    title: "New task: files added in the dialog are posted as the task's first message",
    standing: "KyoubeAI task files: files added in the New task dialog are the task's first message",
    files: ["ui/dist/assets/*.js"],
    pattern: /(async function [\w$]+\(([\w$]+)\)\{const\{companyId:([\w$]+),issueId:([\w$]+),stagedFiles:([\w$]+)(?:,[\w$]+:[\w$]+)*\}=\2,(?:[^;{}]*,)?([\w$]+)=\[\])(;for\(const ([\w$]+) of \5\)\{(?:[^{}]|\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\})*?try\{if\(\8\.kind==="document"\)\{[^{}]*\.upsertDocument\(\4,[^{}]*\{[^{}]*format:"markdown"[^{}]*\}\)\}else )await ([\w$]+)\.uploadAttachment\(\3,\4,\8\.file\)(;[^{}]*\}catch\{\2\.assertCurrentOwner\?\.\(\),\6\.push\(\8\.file\.name\)\}\})return \6\}/g,
    replacement: String.raw`$1,kyoubeTaskFiles=[]$7kyoubeTaskFiles.push({name:$8.file.name,attachment:await $9.uploadAttachment($3,$4,$8.file)})$10/* kyoube-task-files */if(kyoubeTaskFiles.length>0)try{$2.assertCurrentOwner?.(),await $9.addComment($4,kyoubeTaskFiles.map(kyoubeFile=>"["+kyoubeFile.name.replace(/[[\]]/g,"\\$&")+"]("+kyoubeFile.attachment.contentPath+")").join("\n"),void 0,void 0,kyoubeTaskFiles.map(kyoubeFile=>kyoubeFile.attachment.id))}catch{$2.assertCurrentOwner?.();for(const kyoubeFile of kyoubeTaskFiles)$6.push(kyoubeFile.name)}return $6}`,
    expect: 1,
  },
  // ── Licensing: KyoubeAI's user limit (standing: never deleted) ───────────
  // The first standing behaviour patch (CONTRIBUTING.md, "Never patch the core";
  // docs/licensing.md). Every account is created through Better Auth's
  // createUser, so one `user.create.before` hook covers open sign-up, the
  // first-run claim and invited people. The hook only calls KyoubeAI code:
  // packages/license, built to /opt/kyoube/license/enforce.mjs, whose checkSeat
  // never throws. Its answer becomes a Better Auth APIError, which sign-up
  // passes through unchanged: 400 SEAT_LIMIT_REACHED, never a 403, which sign-up
  // swaps for a generic duplicate-account reply. A module that can't load
  // refuses the sign-up (500 LICENSE_CHECK_FAILED): fail closed.
  // scripts/smoke.sh proves the limit end to end on every PR, after every core
  // bump, and weekly against the core's :beta. When either entry stops matching,
  // redo it for the new core.
  //
  // Since 2026.1207.0 the core's authConfig has a databaseHooks block of its own
  // (account.create.before, which fills in the legacy account issuer), right
  // before emailAndPassword. The hook goes inside that block, ahead of the core's
  // account hook, so the object keeps one databaseHooks key: a second key would
  // replace the first, ours the core's or the core's ours. The image build and
  // kyoube doctor both refuse a module with a second one. The pattern spans the
  // core's whole block up to emailAndPassword, so any change to it (a user hook
  // of the core's own, say) stops the match and the build.
  {
    id: "license-seat-limit-import",
    title: "licensing: the auth module imports Better Auth's APIError for the user-limit hook",
    standing: "KyoubeAI licensing: the user limit",
    files: ["server/dist/auth/better-auth.js"],
    pattern: /^import \{ betterAuth \} from "better-auth";$(?!\nimport \{ APIError as KyoubeLicenseAPIError \})/gm,
    replacement: 'import { betterAuth } from "better-auth";\nimport { APIError as KyoubeLicenseAPIError } from "better-auth/api";',
    expect: 1,
  },
  {
    id: "license-seat-limit-hook",
    title: "licensing: refuse a new account when the instance is at its user limit",
    standing: "KyoubeAI licensing: the user limit",
    files: ["server/dist/auth/better-auth.js"],
    pattern: /(\n( *)databaseHooks: \{\n)( *)(account: \{\n *create: \{\n *before: async \(account\) => \(\{\n *data: \{ \.\.\.account, issuer: legacyAccountIssuerForCreate\(account\) \},\n *\}\),\n *\},\n *\},\n\2\},\n\2emailAndPassword: \{\s*enabled: true,\s*requireEmailVerification: false,\s*disableSignUp: config\.authDisableSignUp,\s*\},)/g,
    replacement:
      "$1$3user: { create: { before: async () => { /* kyoube-license-seat-limit (docs/licensing.md) */ " +
      'const kyoubeSeat = await import("/opt/kyoube/license/enforce.mjs").then(' +
      "(module) => module.checkSeat({ countUsers: async () => Number(await db.$count(authUsers)) }), " +
      '(error) => { console.error("[kyoube] licence check unavailable", error); ' +
      'return { ok: false, status: "INTERNAL_SERVER_ERROR", code: "LICENSE_CHECK_FAILED", message: "KyoubeAI could not check its user limit, so no account was created. An instance admin can run kyoube doctor to see why." }; }); ' +
      "if (!kyoubeSeat.ok) throw new KyoubeLicenseAPIError(kyoubeSeat.status, { code: kyoubeSeat.code, message: kyoubeSeat.message }); " +
      "} } },\n$3$4",
    expect: 1,
  },
  // ── User groups: chat honours assignment rules (standing: never deleted) ──
  // The core's Agent Chat route opens a conversation issue assigned to the agent
  // without the assignment check every other assigning route runs, and messages
  // in that conversation are checked only against its owner. User groups
  // (docs/groups.md) restrict who may give work to a group's agents by marking
  // them protected, so both paths ask the core's own assertCanAssignTasks — but
  // only for a protected agent, so chat with any other agent is unchanged.
  // When either anchor stops matching, redo the entry for the new core.
  {
    id: "groups-chat-open-assign-check",
    title: "user groups: opening a chat with a protected agent needs the right to assign it",
    standing: "KyoubeAI user groups: agent chat honours assignment rules",
    files: ["server/dist/routes/issues.js"],
    // `const agent = resolved.agent;` occurs once in issues.js (2026.1005.0 and 2026.1012.0), in this route.
    pattern: /(\n( *)const agent = resolved\.agent;)(?!\n *\/\* kyoube-groups-chat)/g,
    replacement:
      '$1\n$2/* kyoube-groups-chat (docs/groups.md) */ if (agent.permissions?.authorizationPolicy?.assignmentPolicy?.mode === "protected") await assertCanAssignTasks(req, companyId, { assigneeAgentId: agent.id });',
    expect: 1,
  },
  {
    id: "groups-chat-message-assign-check",
    title: "user groups: a message in a protected agent's chat needs the right to assign it",
    standing: "KyoubeAI user groups: agent chat honours assignment rules",
    files: ["server/dist/routes/issues.js"],
    pattern: /(\n( *)throw forbidden\("Only the conversation owner can send messages or start a new session"\);)(?!\n *\/\* kyoube-groups-chat)/g,
    replacement:
      '$1\n$2/* kyoube-groups-chat (docs/groups.md) */ { const kyoubeChatAgent = await agentsSvc.getById(issue.conversationAgentId); if (kyoubeChatAgent?.permissions?.authorizationPolicy?.assignmentPolicy?.mode === "protected") await assertCanAssignTasks(req, issue.companyId, { assigneeAgentId: issue.conversationAgentId }); }',
    expect: 1,
  },
  // ── Agent questions: who an agent may ask (standing: never deleted) ──
  // docs/agent-rules.md, "Agent questions". The core lets an agent address an
  // ask_user_questions card to any agent in its company, and the working rules'
  // people-only cap makes every such card unanswerable by agents. This entry
  // calls KyoubeAI code (ask-level.mjs, shipped as
  // /opt/kyoube/core-patches/ask-level.mjs) for that one case, after the core
  // applies the company cap and before it builds the card: the module refuses
  // the card (422 with a code) or makes it answerable by the addressed agent.
  // A missing patch therefore leaves every card people-only. A module that
  // can't load refuses the question (fail closed). With KYOUBE_AGENT_RULES=off
  // the module is never loaded. When the anchor stops matching, redo the entry
  // for the new core.
  {
    id: "agent-questions-ask-level",
    title: "agent questions: an agent may ask only the agents its ask level allows",
    standing: "KyoubeAI agent working rules: agent questions",
    files: ["server/dist/services/issue-thread-interactions.js"],
    // `const normalizedData = {` followed by `...data,` and `resolverPolicy: policy.requestedResolverPolicy,`
    // occurs once in issue-thread-interactions.js (2026.1012.0), in create(), right after
    // `const policy = resolveInteractionPolicy({...});`. Once patched, `});` is no longer followed by
    // `const normalizedData`, so a second apply matches nothing.
    pattern: /(\n( *)\}\);)(\n *const normalizedData = \{\n *\.\.\.data,\n *resolverPolicy: policy\.requestedResolverPolicy,)/g,
    replacement:
      "$1\n$2/* kyoube-ask-level (docs/agent-rules.md) */ " +
      'if (actor?.agentId && data.kind === "ask_user_questions" && data.addresseeAgentId && String(process.env.KYOUBE_AGENT_RULES ?? "on").trim().toLowerCase() !== "off") ' +
      'await import("/opt/kyoube/core-patches/ask-level.mjs").then(' +
      "(kyoubeAskLevel) => kyoubeAskLevel.applyAskLevel({ db, tables: { agents, issueThreadInteractions }, ops: { and, eq, isNotNull }, issue, actor, data, policy, unprocessable }), " +
      '(error) => { console.error("[kyoube] ask-level check unavailable", error); ' +
      `throw unprocessable(${JSON.stringify(ASK_MESSAGES.checkFailed)}, { code: "kyoube_ask_check_failed" }); });` +
      "$3",
    expect: 1,
  },
  // ── Company deletion: company administrators only (standing: never deleted) ──
  // SECURITY.md, "Who can delete a company". The core's DELETE /api/companies/:companyId
  // (routes/companies.js:1183-1193 in 2026.1117.0, :1174-1184 in 2026.1023.0) checks only
  // assertCompanyAccess and assertBoard, so any member but a viewer, an operator included, can delete
  // a whole company: svc.remove (services/company-deletion.js) terminates its agents and deletes every
  // row the core holds for it, with no way back but a database restore (the Apps data in the kyoube
  // database stays, orphaned). This entry makes the route ask what the core asks before it lets a
  // person administer a company's members and policies: an instance admin who is a member of the
  // company (assertCompanyAccess, which runs first, refuses one who is not), the local board, or the
  // `users:manage_permissions` grant through the core's own decision
  // (access.canUser), which by default only owners hold (services/company-member-roles.js). It is the
  // check of the skill policy and the Inbox agent policy (routes/company-skill-policy.js:39-56,
  // routes/inbox-agent-policy.js:16-34) and the grant member and role changes ask
  // (routes/access.js:2329-2346, :3469-3608). It runs after the core's own checks, so a viewer and an
  // agent are refused as before, and it calls no KyoubeAI code: it holds without the licence or the
  // visibility module. The core's PAPERCLIP_ENABLE_COMPANY_DELETION switch is not enforced here (the
  // core reports it in /api/health only). When the anchor stops matching, redo the entry.
  {
    id: "company-delete-owner-only",
    title: "company deletion: only a company administrator (users:manage_permissions) or an instance admin who is a member may delete a company",
    standing: "KyoubeAI role boundaries: only company administrators delete a company",
    files: ["server/dist/routes/companies.js"],
    // The handler's own statements, from the route to the service call, occur once in companies.js
    // (2026.1117.0 and 2026.1023.0). The check goes between assertBoard and svc.remove; once patched, the
    // marker follows assertBoard, so a second apply matches nothing.
    pattern: /(\n( *)router\.delete\("\/:companyId", async \(req, res\) => \{\n *const companyId = req\.params\.companyId;\n *assertCompanyAccess\(req, companyId\);\n( *)assertBoard\(req\);\n)(?! *\/\* kyoube-company-delete)( *const company = await svc\.remove\(companyId\);)/g,
    replacement:
      "$1$3/* kyoube-company-delete (SECURITY.md) */ " +
      'if (!(req.actor.source === "local_implicit" || req.actor.isInstanceAdmin || await access.canUser(companyId, req.actor.userId, "users:manage_permissions"))) ' +
      'throw forbidden("Company deletion requires company administration authority", { code: "company_delete_admin_required", remediation: "Ask a company owner or an instance admin to delete the company." });\n' +
      "$4",
    expect: 1,
  },
  // ── Plugin tools: only an agent's own run executes one (standing: never deleted) ──
  // SECURITY.md, "Who can run an agent's tools". The core's POST /api/plugins/tools/execute
  // (routes/plugins.js:753-844 in 2026.1117.0) admits a person (assertBoardOrAgent) and takes the
  // agent, run and company the tool runs for from the request body. For a person it checks only that
  // they may act in that company and that the agent and run belong to it
  // (validateToolRunContextScope, :559-590), then hands the plugin that run context, so the plugin
  // sees the named agent's call: the Apps tools write Data tables with that agent's data access and
  // call that agent's connections. Groups, which decide who may give an agent work, are never asked.
  // An agent's own call takes the core's tool gateway in the same route (:794-823), which refuses a
  // run context naming another company or agent, and another run when the agent's key carries one
  // (services/tool-gateway.js:8355-8365). The core's UI never calls the route. This entry refuses
  // every person on it, the local board and instance admins included, before anything is read;
  // agents are unchanged. It calls no KyoubeAI code and holds without the licence. When the anchor
  // stops matching, redo the entry.
  {
    id: "tool-execute-agents-only",
    title: "plugin tools: only an agent's own run may execute a plugin tool; a person is refused",
    standing: "KyoubeAI role boundaries: a person never runs a tool as an agent",
    files: ["server/dist/routes/plugins.js"],
    // The route's opening and its first check occur once in plugins.js (2026.1117.0). The refusal
    // follows assertBoardOrAgent; once patched, the marker follows it, so a second apply matches nothing.
    pattern: /(\n( *)router\.post\("\/plugins\/tools\/execute", async \(req, res\) => \{\n( *)assertBoardOrAgent\(req\);\n)(?! *\/\* kyoube-tool-execute)/g,
    replacement:
      "$1$3/* kyoube-tool-execute (SECURITY.md) */ " +
      'if (req.actor.type !== "agent") { res.status(403).json({ error: "Plugin tools run only inside an agent\'s run", code: "plugin_tool_agent_only" }); return; }\n',
    expect: 1,
  },
  // The second door to the same tools. The core's POST /api/tool-gateway/sessions
  // (routes/tool-gateway.js:444-478 in 2026.1117.0) opens a tool gateway session for an agent's run;
  // for a person it takes the company, agent and run from the request body and checks only company
  // access, and createSession (services/tool-gateway.js:6728) checks only that the agent and run
  // belong to the company and the run is running (resolveRunContext, :1102-1123). The session's token
  // then calls, through POST /api/tool-gateway/tools/call, every tool the agent may use, as that agent:
  // plugin tools with the agent's run context (:8123-8129), connected MCP servers, and the GitHub and
  // Slack tools. The core documents board callers on it (doc/MCP-ACCESS-GOVERNANCE.md, "Gateway
  // sessions"), but its UI never calls it and nothing in KyoubeAI does. This entry refuses every
  // person on it before anything is read; an agent's own session, which the core builds from its key,
  // is unchanged. It calls no KyoubeAI code and holds without the licence. When the anchor stops
  // matching, redo the entry.
  {
    id: "tool-session-agents-only",
    title: "tool gateway: only an agent's own run may open a tool session; a person is refused",
    standing: "KyoubeAI role boundaries: a person never runs a tool as an agent",
    files: ["server/dist/routes/tool-gateway.js"],
    // The route's opening, its try and its first check occur once in tool-gateway.js (2026.1117.0). The
    // refusal follows assertBoardOrAgent; once patched, the marker follows it, so a second apply matches nothing.
    pattern: /(\n( *)router\.post\("\/tool-gateway\/sessions", async \(req, res\) => \{\n( *)try \{\n( *)assertBoardOrAgent\(req\);\n)(?! *\/\* kyoube-tool-session)/g,
    replacement:
      "$1$4/* kyoube-tool-session (SECURITY.md) */ " +
      'if (req.actor.type !== "agent") { res.status(403).json({ error: "Tool gateway sessions open only for an agent\'s own run", code: "tool_session_agent_only" }); return; }\n',
    expect: 1,
  },
  // ── Agent API keys: only a company owner or admin creates one (standing: never deleted) ──
  // SECURITY.md, "Who can run an agent's tools". The core's POST /api/agents/:id/keys
  // (routes/agents.js:5268-5295 in 2026.1207.0) creates an API key for the agent and answers its
  // token to any person who may manage the company's agents: getAccessibleAgent (:1330-1338) asks
  // agents:create (assertBoardCanManageAgentsForCompany, :1111), which owners, admins and, by default,
  // operators hold. Since 2026.1207.0 the route first refuses a scoped or profile-locked board key
  // (assertBoardKeyCanManageAgentKeys, :5250-5256), which leaves everyone else as before. The key
  // authenticates as the agent (middleware/auth.js:486, source agent_key), so
  // whoever holds it acts as that agent wherever an agent may: its tools, its Data access and its
  // connections, past the two tool routes above, and past groups, which decide only who may give an
  // agent work. This entry lets a person create one only as an owner or admin of the agent's company
  // (the role of their active membership, which the core loads with every session and board key,
  // middleware/auth.js:259-270 and :308, and asks itself to tell a viewer apart, routes/authz.js:236),
  // as an instance admin, or as the local board. It asks the role rather than a grant: of an admin's
  // default grants only joins:approve is not an operator's too, and it governs join requests, while
  // users:manage_permissions is the owner's alone (services/company-member-roles.js). Listing and
  // revoking keys are unchanged. It calls no KyoubeAI code and holds without the licence. When the anchor stops
  // matching, redo the entry.
  {
    id: "agent-key-admins-only",
    title: "agent API keys: only an owner or admin of the agent's company, or an instance admin, may create one",
    standing: "KyoubeAI role boundaries: a person never runs a tool as an agent",
    files: ["server/dist/routes/agents.js"],
    // The route's opening and its statements up to the agent's lookup occur once in agents.js
    // (2026.1207.0, :5268-5275; since 2026.1207.0 the core's own assertBoardKeyCanManageAgentKeys, which
    // refuses a scoped or profile-locked board key, follows assertBoard). The check follows the lookup, so
    // the core's own 404 and 403s come first; once patched, the marker follows it, so a second apply
    // matches nothing.
    pattern: /(\n( *)router\.post\("\/agents\/:id\/keys", validate\(createAgentKeySchema\), async \(req, res\) => \{\n *assertBoard\(req\);\n *assertBoardKeyCanManageAgentKeys\(req\);\n *const id = req\.params\.id;\n *const agent = await getAccessibleAgent\(req, res, id\);\n *if \(!agent\) \{\n *return;\n( *)\}\n)(?! *\/\* kyoube-agent-key)/g,
    replacement:
      "$1$3/* kyoube-agent-key (SECURITY.md) */ " +
      'if (!(req.actor.source === "local_implicit" || req.actor.isInstanceAdmin || (req.actor.memberships ?? []).some((m) => m.companyId === agent.companyId && m.status === "active" && (m.membershipRole === "owner" || m.membershipRole === "admin")))) ' +
      'throw forbidden("Creating an agent\'s API key requires an owner or admin of its company", { code: "agent_key_admin_required", remediation: "Ask an owner or admin of the company, or an instance admin, to create the key." });\n',
    expect: 1,
  },
  // Core 2026.1207.0 makes an agent's API key for a person in two more places, each asking only the
  // grant agents:create of the company (which an owner can give back to an operator) and, for an agent
  // that exists, agent_config:update: the headless API's connect (POST
  // /api/companies/:companyId/agents/connect, services/headless-identity.js connectAgent, :215-363), which
  // finds or creates the agent by name and answers the new key's token; and the approval of a CLI
  // sign-in that asked for an agent key (POST /api/cli-auth/challenges/:id/approve, services/board-auth.js
  // approveCliAuthChallenge, :384-480), whose CLI then holds the token. The same check follows the
  // core's own agents:create refusal in each, so a person without the grant gets the core's 403 as
  // before, and an operator holding it this entry's: by the role of the person's active membership in
  // the key's company (connect's req.actor; the approval's authActor, which carries the memberships
  // resolveBoardAccess loads, :70-102), or as an instance admin or the local board. Both run inside
  // the core's transaction, before the agent is created or the key inserted. It calls no KyoubeAI code
  // and holds without the licence. When the anchor stops matching, redo the entry.
  {
    id: "agent-key-connect-admins-only",
    title: "agent API keys made by connecting an agent or approving a CLI sign-in: only an owner or admin of the company, or an instance admin, may make one",
    standing: "KyoubeAI role boundaries: a person never runs a tool as an agent",
    files: ["server/dist/services/headless-identity.js", "server/dist/services/board-auth.js"],
    // The agents:create decision about the company and its refusal occur once in each file
    // (2026.1207.0: headless-identity.js:264-271, `req.actor` and the route's `companyId`;
    // board-auth.js:431-438, `authActor` and `targetCompanyId`). `forbidden` is imported by both. Once
    // patched, the marker follows the refusal, so a second apply matches nothing.
    pattern: /(\n( *)const createDecision = await authz\.decide\(\{\n *actor: (req\.actor|authActor),\n *action: "agents:create",\n *resource: \{ type: "company", (?:companyId: )?(\w+) \},\n *\}\);\n *if \(!createDecision\.allowed\) \{\n *throw forbidden\(createDecision\.explanation \?\? "Missing permission: agents:create", \{ code: "forbidden", reason: createDecision\.reason \}\);\n *\}\n)(?! *\/\* kyoube-agent-key-connect)/g,
    replacement:
      "$1$2/* kyoube-agent-key-connect (SECURITY.md) */ " +
      'if (!($3.source === "local_implicit" || $3.isInstanceAdmin || ($3.memberships ?? []).some((m) => m.companyId === $4 && m.status === "active" && (m.membershipRole === "owner" || m.membershipRole === "admin")))) ' +
      'throw forbidden("Creating an agent\'s API key requires an owner or admin of its company", { code: "agent_key_admin_required", remediation: "Ask an owner or admin of the company, or an instance admin, to create the key." });\n',
    expect: 2,
  },
  // ── Operators do not set up agents (standing: never deleted) ──
  // docs/groups.md, SECURITY.md. The core's Operator role holds eight permissions that set an agent
  // up: agents:create, agents:configure, skills:create, environments:manage, tools:admin,
  // tools:manage_connections, tools:manage_profiles and tools:manage_runtime. Setting up an agent
  // sets the command it runs, which runs as the server's user, so on KyoubeAI only owners and
  // admins do it; an operator keeps users:invite, tasks:assign, tools:use, tools:view_audit,
  // audit:view_agent_actions and commentary:view. The entries of this section carry that boundary
  // into each place the core hands the eight out or lets a person use them, and one,
  // operator-setup-cleanup, leaves existing operators only the six, once. They hold without the
  // licence, and only operator-setup-cleanup calls KyoubeAI code (operator-setup.mjs). Markers:
  // kyoube-operator-setup:<part>.
  //
  // The core gives each role its default grants in grantsForHumanRole
  // (services/company-member-roles.js:14-67 in 2026.1117.0), at every start (the compatibility
  // backfill), on every invite and on every role change. This entry removes the eight from the
  // operator's list; owners, admins and viewers are unchanged. When the anchor stops matching, redo
  // the entry.
  {
    id: "operator-defaults-no-agent-setup",
    title: "operator role: the default grants leave out the eight agent-setup permissions",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/services/company-member-roles.js"],
    // The operator case lists fourteen grants, one per line, and no other role's list has this
    // order; once patched the case holds the marker and six lines, so a second apply matches nothing.
    pattern: new RegExp(
      '( *)case "operator":\n( *)return \\[\n( *)' +
        [
          "agents:create", "agents:configure", "skills:create", "environments:manage", "users:invite", "tasks:assign",
          "tools:manage_connections", "tools:manage_profiles", "tools:manage_runtime", "tools:use", "tools:admin",
          "tools:view_audit", "audit:view_agent_actions", "commentary:view",
        ].map((key) => `\\{ permissionKey: "${key}", scope: null \\},\n`).join("\\3") +
        "\\2\\];",
      "g",
    ),
    replacement:
      '$1case "operator":\n$2/* kyoube-operator-setup:defaults (docs/groups.md) */\n$2return [\n' +
      OPERATOR_KEYS.map((key) => `$3{ permissionKey: ${JSON.stringify(key)}, scope: null },\n`).join("") +
      "$2];",
    expect: 1,
  },
  // An invitation stores the grants its sender's page offered (services/invite-grants.js:44-51,
  // humanJoinGrantsFromDefaults), and accepting it gives the new member exactly those, not the role's
  // current defaults, unless the stored list is empty. An invitation sent before the update carries
  // the operator's fourteen. This entry drops the eight from the list for any role but owner, admin
  // and viewer (member, null and unknown roles are operators, as normalizeHumanRole has them); an
  // invitation left with no grants gets the role's defaults, as the core does for an empty one.
  // When the anchor stops matching, redo the entry.
  {
    id: "operator-invite-no-agent-setup",
    title: "invitations: an operator who joins gets no agent-setup permissions, whatever the invitation lists",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/services/invite-grants.js"],
    // humanJoinGrantsFromDefaults' first statement occurs once in invite-grants.js; once patched it
    // continues with `.filter`, so a second apply matches nothing.
    pattern: /( *)(const grants = grantsFromDefaults\(defaultsPayload, "human"\));/g,
    replacement:
      "$1/* kyoube-operator-setup:invite (docs/groups.md) */\n" +
      `$1$2.filter((grant) => ["owner", "admin", "viewer"].includes(membershipRole) || !${JSON.stringify(AGENT_SETUP_KEYS)}.includes(grant.permissionKey));`,
    expect: 1,
  },
  // A role change on the members page (services/access.js:784-842, updateMember) writes the new role
  // and nothing else: the member keeps the grants the old role gave (and an operator the core made an
  // admin has none of the admin's until the next start, when backfillPrincipalAccessCompatibility
  // fills in the missing defaults). This entry, before the update, takes a member's grants the
  // operator role lacks away when the role becomes operator (member, null and unknown roles are
  // operators, as normalizeHumanRole has them, so those are no change), and gives an admin or an
  // owner that role's defaults at once, as the core's own helper does at start. The role is
  // normalised inline: access.js does not import normalizeHumanRole. Agents' memberships and
  // status-only changes are left alone. When the anchor stops matching, redo the entry.
  {
    id: "operator-role-change-grants",
    title: "members: a role change to operator removes what operators lack; to admin or owner it gives that role's permissions at once",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/services/access.js"],
    // updateMember's sweep call, its closing brace and `return tx` occur once in access.js. Once
    // patched, the marker sits between the brace and `return tx`, so a second apply matches nothing.
    pattern: /(await sweepMemberConnectionAccess\(tx, companyId, existing\.principalId, now\);\n( *)\}\n)( *)(return tx\n)/g,
    replacement:
      "$1$3/* kyoube-operator-setup:role (docs/groups.md) */\n" +
      "$3if (existing.principalType === \"user\" && data.membershipRole !== undefined) {\n" +
      "$3    const roleOf = (role) => [\"owner\", \"admin\", \"operator\", \"viewer\"].includes(role) ? role : \"operator\";\n" +
      "$3    const fromRole = roleOf(existing.membershipRole);\n" +
      "$3    const toRole = roleOf(nextMembershipRole);\n" +
      "$3    if (fromRole !== toRole && toRole === \"operator\") {\n" +
      "$3        await tx.delete(principalPermissionGrants).where(and(eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalType, \"user\"), eq(principalPermissionGrants.principalId, existing.principalId), notInArray(principalPermissionGrants.permissionKey, " +
      `${JSON.stringify(OPERATOR_KEYS)})));\n` +
      "$3    }\n" +
      "$3    else if (fromRole !== toRole && (toRole === \"admin\" || toRole === \"owner\")) {\n" +
      "$3        await ensureHumanRoleDefaultGrants(tx, { companyId, principalId: existing.principalId, membershipRole: toRole, grantedByUserId: null });\n" +
      "$3    }\n" +
      "$3}\n" +
      "$3$4",
    expect: 1,
  },
  // Deciding an agent's hire. The core's approval routes (routes/approvals.js:254 and :361 in
  // 2026.1117.0) let any board user who can read the approval approve or reject it, and approving a
  // hire_agent approval creates the agent (approvalService.approve, applying the stored payload) with
  // the command it runs. A company's hire request is made by an agent, so an operator who could
  // decide it would set an agent up without agents:create. This entry makes both handlers ask the
  // core's own decision for agents:create in the approval's company, the check
  // assertBoardCanManageAgentsForCompany makes (routes/agents.js:1059-1077), right after the core's
  // 404 for an approval the person cannot read; it lets owners, admins, instance admins and the local
  // board through as the core decides, and an operator only where an owner gave them the grant. Other
  // approval types are unchanged. routes/approvals.js does not import `forbidden`, so the refusal
  // takes it from the core's errors module. When the anchor stops matching, redo the entry.
  {
    id: "hire-decision-agent-setup",
    title: "approvals: deciding an agent's hire requires permission to create agents",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/routes/approvals.js"],
    // The approve and reject handlers' heads are the same four statements and the core's 404 block;
    // once patched the marker follows the block, so a second apply matches nothing.
    pattern: /( *)(router\.post\("\/approvals\/:id\/(?:approve|reject)", validate\(resolveApprovalSchema\), async \(req, res\) => \{\n *assertBoard\(req\);\n *const id = req\.params\.id;\n *if \(!\(await requireApprovalAccess\(req, id\)\)\) \{\n *res\.status\(404\)\.json\(\{ error: "Approval not found" \}\);\n *return;\n( *)\}\n)(?! *\/\* kyoube-operator-setup:hire)/g,
    replacement:
      "$1$2$3/* kyoube-operator-setup:hire (docs/groups.md) */\n" +
      "$3const hireApproval = await svc.getById(id);\n" +
      '$3if (hireApproval?.type === "hire_agent" && !(await access.decide({ actor: req.actor, action: "agents:create", resource: { type: "company", companyId: hireApproval.companyId } })).allowed) {\n' +
      '$3    const { forbidden: hireForbidden } = await import("../errors.js");\n' +
      '$3    throw hireForbidden("Deciding an agent\'s hire requires permission to create agents", { code: "hire_decision_agent_setup_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$3}\n",
    expect: 2,
  },
  // Approving an agent's join request. The core's POST /companies/:companyId/join-requests/:requestId/approve
  // (routes/access.js:3274-3337) asks joins:approve, which an operator whose admin role was taken
  // away may still hold, and for an agent's request creates the agent through requestHire and gives
  // it the invitation's grants. This entry asks the core's decision for agents:create in that
  // company before anything is created, as the hire decision does; a person's request is unchanged.
  // When the anchor stops matching, redo the entry.
  {
    id: "agent-join-approval-agent-setup",
    title: "join requests: approving an agent's request requires permission to create agents",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/routes/access.js"],
    // The agent branch's opening occurs once in access.js; once patched the marker sits between
    // `else {` and the core's first statement, so a second apply matches nothing.
    pattern: /(\n( *)else \{\n)( *)(assertLegacyAgentInviteAdapterType\(existing\.adapterType\);\n)/g,
    replacement:
      "$1$3/* kyoube-operator-setup:join (docs/groups.md) */\n" +
      '$3if (!(await access.decide({ actor: req.actor, action: "agents:create", resource: { type: "company", companyId } })).allowed)\n' +
      '$3    throw forbidden("Approving an agent\'s join request requires permission to create agents", { code: "agent_join_agent_setup_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$3$4",
    expect: 1,
  },
  // The grants of an agent that joins through an invitation. Creating an agent invitation needs only
  // users:invite (routes/access.js:2376-2391 in 2026.1117.0; agent invitations skip the role check), and
  // the invitation stores any grants its sender names (defaultsPayload.agent.grants). At approval
  // (:3336-3337) the core gives the new agent all of them, plus the core's new-agent defaults
  // (agentJoinGrantsFromDefaults, services/invite-grants.js:34-44), so an operator could name
  // users:manage_permissions and, once an owner or admin approves the join, use the agent's key to make
  // any member an owner. This entry, after that statement, keeps the core's list when the invitation's
  // sender (invitedByUserId) is no person (an agent or the system), the local board ("local-board"), an
  // instance admin, or an active owner or admin of the company at approval; otherwise it keeps of the
  // named grants only those the sender holds in the company then (access.hasPermission: an active
  // member's own grant) and rebuilds the list with the core's helper, so the new-agent defaults are the
  // ones every new agent gets. Dropping is silent: the join still succeeds. A person's join request is
  // unchanged. When the anchor stops matching, redo the entry.
  {
    id: "agent-join-grants-within-inviter",
    title: "join requests: an agent joining through an invitation gets only the grants its sender could give",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/routes/access.js"],
    // The agent's grant list at join approval occurs once in access.js; once patched the marker follows it,
    // so a second apply matches nothing.
    pattern: /(\n( *)const grants = agentJoinGrantsFromDefaults\(invite\.defaultsPayload, created\.id\);\n)(?! *\/\* kyoube-operator-setup:agent-join-grants)/g,
    replacement:
      "$1$2/* kyoube-operator-setup:agent-join-grants (docs/groups.md) */\n" +
      "$2const kyoubeInviter = invite.invitedByUserId ?? null;\n" +
      '$2if (kyoubeInviter !== null && kyoubeInviter !== "local-board") {\n' +
      '$2    const kyoubeInviterMember = await access.getMembership(companyId, "user", kyoubeInviter);\n' +
      '$2    if (!(kyoubeInviterMember?.status === "active" && (kyoubeInviterMember.membershipRole === "owner" || kyoubeInviterMember.membershipRole === "admin")) && !(await access.isInstanceAdmin(kyoubeInviter))) {\n' +
      "$2        const kyoubeGivable = [];\n" +
      "$2        for (const kyoubeGrant of Array.isArray(invite.defaultsPayload?.agent?.grants) ? invite.defaultsPayload.agent.grants : []) {\n" +
      '$2            if (typeof kyoubeGrant?.permissionKey === "string" && await access.hasPermission(companyId, "user", kyoubeInviter, kyoubeGrant.permissionKey))\n' +
      "$2                kyoubeGivable.push(kyoubeGrant);\n" +
      "$2        }\n" +
      "$2        grants.splice(0, grants.length, ...agentJoinGrantsFromDefaults({ agent: { grants: kyoubeGivable } }, created.id));\n" +
      "$2    }\n" +
      "$2}\n",
    expect: 1,
  },
  // The plugin host's approvals.decide (services/plugin-host-services.js:2600-2620) lets a plugin
  // decide an approval for a person it names, after checking only that the person is an active
  // member of the company, so a plugin acting for an operator could approve a hire. This entry asks
  // the core's decision for agents:create for that person (access.canUser: the board decision, which
  // lets instance admins through) before it decides a hire_agent approval. Other types are
  // unchanged. The file throws plain errors for this API. When the anchor stops matching, redo the entry.
  {
    id: "plugin-hire-decision-agent-setup",
    title: "plugin host: deciding an agent's hire for a person requires their permission to create agents",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/services/plugin-host-services.js"],
    // The member check followed by the decision statement occurs once; once patched the marker
    // sits between them, so a second apply matches nothing.
    pattern: /( *)(await requireActiveHumanMember\(companyId, params\.actorUserId\);\n)( *const \{ approval, applied \} = params\.action === "approve"\n)/g,
    replacement:
      "$1$2$1/* kyoube-operator-setup:plugin-hire (docs/groups.md) */\n" +
      '$1if (existing.type === "hire_agent" && !(await access.canUser(companyId, params.actorUserId, "agents:create"))) {\n' +
      "$1    throw new Error(\"Deciding an agent's hire requires permission to create agents\");\n" +
      "$1}\n" +
      "$3",
    expect: 1,
  },
  // Company import. Both imports of a bundle into a company, the direct one (POST /companies/import,
  // routes/companies.js:588) and the chunked transfer's apply (:906), end in executeImportRequest
  // (:505), which calls portability.importBundle for a person with only pauseAutomations (:513-515).
  // Into an existing company the core checks only membership there (assertImportTargetAccess, :269-275)
  // and the visibility of the company, so an operator can import a bundle that creates agents, with
  // their adapter command, or replaces existing ones ("replace"), which sets agents up without
  // agents:create or agents:configure. The agents' own import route (:1014-1024) already passes
  // assertCanCreateAgents for an agent. This entry gives a person's import two options, both asking the
  // core's decision in the target company: assertCanCreateAgents asks agents:create and
  // assertCanUpdateAgents (import-agent-update-hook) asks agents:configure, and each refuses with 403.
  // importBundle calls them only when the plan has an agent entry of that action, so imports of
  // projects and tasks are unchanged. The same import also writes the bundle's company skills
  // (creating, renaming or, with collisionStrategy "replace", replacing them) without asking
  // skills:create, so the entry passes a third option, assertCanChangeSkills, which
  // import-skill-changes-need-skills-create has importBundle call before an import that writes one:
  // the rule of skill-changes-need-skills-create (the local board and instance admins by name,
  // anyone else by the grant in the target company), with its message and code. A new company
  // (instance admins only, no existing agents) and an agent caller get no hook here. `access` and
  // `forbidden` are in scope in the file. When the anchor stops matching, redo the entry.
  {
    id: "import-agent-setup",
    title: "company import: a person's import creates agents only with permission to create them, replaces them only with permission to configure them, and writes company skills only with permission to create skills",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/routes/companies.js"],
    // The importBundle call with `importBody` occurs once (the agents' route passes `body`); once patched
    // the marker follows the pauseAutomations line, so a second apply matches nothing.
    pattern: /(\n( *)const result = await portability\.importBundle\(importBody, boardUserId, \{\n( *)pauseAutomations: importBody\.pauseAutomations === true,\n)(?! *\/\* kyoube-operator-setup:import)/g,
    replacement:
      "$1$3/* kyoube-operator-setup:import (docs/groups.md) */\n" +
      '$3...(req.actor.type === "board" && importBody.target.mode !== "new_company" ? {\n' +
      "$3    assertCanCreateAgents: async () => {\n" +
      '$3        if (!(await access.decide({ actor: req.actor, action: "agents:create", resource: { type: "company", companyId: importBody.target.companyId } })).allowed)\n' +
      '$3            throw forbidden("Importing agents requires permission to create agents", { code: "import_agent_create_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$3    },\n" +
      "$3    assertCanUpdateAgents: async () => {\n" +
      '$3        if (!(await access.decide({ actor: req.actor, action: "agents:configure", resource: { type: "company", companyId: importBody.target.companyId } })).allowed)\n' +
      '$3            throw forbidden("Replacing agents by import requires permission to configure agents", { code: "import_agent_configure_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$3    },\n" +
      "$3    assertCanChangeSkills: async () => {\n" +
      '$3        if (!(req.actor.source === "local_implicit" || req.actor.isInstanceAdmin || await access.hasPermission(importBody.target.companyId, "user", req.actor.userId, "skills:create")))\n' +
      '$3            throw forbidden("Changing company skills requires permission to create skills", { code: "skill_change_skills_create_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$3    },\n" +
      "$3} : {}),\n",
    expect: 1,
  },
  // The service half of import-agent-setup. importBundle (services/company-portability.js:4594-4607)
  // builds the plan and, when the caller passed assertCanCreateAgents and the plan creates an agent,
  // awaits it before the agent_safe refusal of updates. The core has no counterpart for updates, so
  // this entry calls assertCanUpdateAgents the same way, right after the create hook, when an agent
  // plan entry is an update. No hook passed, no change. When the anchor stops matching, redo the entry.
  {
    id: "import-agent-update-hook",
    title: "company import: the service asks assertCanUpdateAgents when the plan replaces an agent",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/services/company-portability.js"],
    // The create hook's call occurs once; once patched the marker follows it, so a second apply matches nothing.
    pattern: /(\n( *)if \(options\?\.assertCanCreateAgents && plan\.preview\.plan\.agentPlans\.some\(\(entry\) => entry\.action === "create"\)\) \{\n *await options\.assertCanCreateAgents\(\);\n *\}\n)(?! *\/\* kyoube-operator-setup:import-update)/g,
    replacement:
      "$1$2/* kyoube-operator-setup:import-update (docs/groups.md) */\n" +
      '$2if (options?.assertCanUpdateAgents && plan.preview.plan.agentPlans.some((entry) => entry.action === "update")) {\n' +
      "$2    await options.assertCanUpdateAgents();\n" +
      "$2}\n",
    expect: 1,
  },
  // The core's safe import route (POST /:companyId/imports/apply, routes/companies.js:1003-1049 in
  // 2026.1117.0) is open to every person with company access but viewers (assertSameCompanyCeoAgentOrBoard
  // returns for any board actor), and a person's import there neither checks the target the way the full
  // route does (assertImportTargetAccess: a new company needs an instance admin) nor passes
  // assertCanCreateAgents, so an operator creates agents through it, or imports into a new company and owns it.
  // This entry, for a person only (an agent keeps its own hook and message), runs the core's own target rule
  // before importBundle and passes the same agents:create hook, with the same message and code, as
  // import-agent-setup. Replace is refused on this route, so there is no update plan to hook. The route's
  // import still creates the bundle's company skills (renamed where one exists), so the entry also passes
  // import-agent-setup's skills hook, asking skills:create in the route's company. `access`,
  // `forbidden` and assertImportTargetAccess are in scope in the file. The call takes the target through a
  // local so visibility-import-check's anchor (`assertImportTargetAccess(req, body.target);`) does not match it. When the anchor stops matching, redo
  // the entry.
  {
    id: "safe-import-agent-setup",
    title: "company import: a person's safe import needs an instance admin for a new company, permission to create agents for new agents and permission to create skills for company skills",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/routes/companies.js"],
    // The replace refusal of the safe route and the importBundle call with `body` and mode agent_safe occur
    // once; the insertions sit in front of the next statement and after the mode line, so a second apply
    // matches nothing.
    pattern: /(\n( *)if \(body\.collisionStrategy === "replace"\) \{\n *throw forbidden\("Safe import route does not allow replace collision strategy"\);\n *\}\n)(?! *\/\* kyoube-operator-setup:safe-import)( *const actor = getActorInfo\(req\);\n *const result = await portability\.importBundle\(body, req\.actor\.type === "board" \? req\.actor\.userId : null, \{\n( *)mode: "agent_safe",\n)/g,
    replacement:
      "$1$2/* kyoube-operator-setup:safe-import (docs/groups.md) */\n" +
      '$2if (req.actor.type === "board") {\n' +
      "$2    const kyoubeSafeTarget = body.target;\n" +
      "$2    assertImportTargetAccess(req, kyoubeSafeTarget);\n" +
      "$2}\n" +
      "$3" +
      '$4...(req.actor.type === "board" ? { assertCanCreateAgents: async () => {\n' +
      '$4        if (!(await access.decide({ actor: req.actor, action: "agents:create", resource: { type: "company", companyId } })).allowed)\n' +
      '$4            throw forbidden("Importing agents requires permission to create agents", { code: "import_agent_create_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$4    }, assertCanChangeSkills: async () => {\n" +
      '$4        if (!(req.actor.source === "local_implicit" || req.actor.isInstanceAdmin || await access.hasPermission(companyId, "user", req.actor.userId, "skills:create")))\n' +
      '$4            throw forbidden("Changing company skills requires permission to create skills", { code: "skill_change_skills_create_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$4    } } : {}),\n",
    expect: 1,
  },
  // Company skills. Every change to a company's skills goes through assertCanMutateCompanySkills
  // (routes/company-skills.js:155-195 in 2026.1117.0): the core's platform decision (skill_config:update;
  // a missing grant is not a refusal there), then the company's skill policy. A skill is what an agent
  // runs, so changing one sets an agent up. The core asks skills:create for none of it. This entry asks
  // it, after the platform decision and before the policy, for a person (a board actor who is neither
  // the local board nor an instance admin) and every action the core passes except skills.test:
  // skills.create, .edit, .import, .install, .remove, .reset and .update. Owners and admins hold
  // skills:create; an operator does not (operator-defaults-no-agent-setup). hasPermission answers a
  // boolean from the grant alone, so the instance admin and the local board pass here by name. Agents
  // keep the core's path. When the anchor stops matching, redo the entry.
  {
    id: "skill-changes-need-skills-create",
    title: "company skills: a person changes them only with permission to create skills",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/routes/company-skills.js"],
    // The resolvedResource line occurs once (2026.1117.0), after the platform decision's refusal. The
    // insertion sits between the two, so a second apply matches nothing.
    pattern: /(\n( *)\}\n)( *const resolvedResource = typeof resource === "function" \? await resource\(\) : await resource;\n)/g,
    replacement:
      "$1$2/* kyoube-operator-setup:skills (docs/groups.md) */\n" +
      '$2if (req.actor.type === "board" && req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin && action !== "skills.test" && !(await accessService(database).hasPermission(companyId, "user", req.actor.userId, "skills:create")))\n' +
      '$2    throw forbidden("Changing company skills requires permission to create skills", { code: "skill_change_skills_create_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$3",
    expect: 1,
  },
  // A connected app's skills. Core 2026.1202.0 added skills that connected apps publish over MCP
  // (routes/mcp-skills.js): a person approves or declines each one, and an approved skill goes into the
  // run of every agent that uses that connection (services/mcp-skill-runtime.js,
  // applyMcpConnectionSkills), with the tools its frontmatter asks for pre-approved when the person
  // approved them too. Both routes ask assertCanReview (routes/mcp-skills.js:32-49 in 2026.1207.0): the
  // core's platform decision for skill_config:update, which for a person is skills:create or
  // skills:suggest-changes but lets a missing grant through (deny_no_grant, deny_missing_consent,
  // deny_missing_grant), then the company's skill policy for skills.install, which by default allows
  // everything and is asked for every person as role "board". So an operator could approve one. This
  // entry asks skills:create there, after the platform decision and before the policy, for a person who
  // is neither the local board nor an instance admin, with the check and the refusal of
  // skill-changes-need-skills-create. Owners and admins hold skills:create; an operator does not
  // (operator-defaults-no-agent-setup). Agents never reach it (assertBoard). When the anchor stops
  // matching, redo the entry.
  {
    id: "mcp-skill-review-needs-skills-create",
    title: "connected apps' skills: a person approves or declines one only with permission to create skills",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/routes/mcp-skills.js"],
    // The platform decision's refusal followed by the policy call occurs once (assertCanReview). The
    // insertion sits between the two, so a second apply matches nothing.
    pattern: /(\n *throw forbidden\(platform\.explanation, \{ code: "skill_actor_restricted" \}\);\n( *)\}\n)(\2const decision = await companySkillPolicyService\(db\)\.evaluate\(\{\n)/g,
    replacement:
      "$1$2/* kyoube-operator-setup:mcp-skills (docs/groups.md) */\n" +
      '$2if (req.actor.type === "board" && req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin && !(await accessService(db).hasPermission(companyId, "user", req.actor.userId, "skills:create")))\n' +
      '$2    throw forbidden("Changing company skills requires permission to create skills", { code: "skill_change_skills_create_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$3",
    expect: 1,
  },
  // Company skills through import. importBundle (services/company-portability.js:4867-4871 in
  // 2026.1117.0) writes a bundle's company skills, whenever the plan includes skills or agents,
  // through companySkills.importPackageFiles(pickTextFiles(plan.source.files)) with no grant check:
  // every text file named SKILL.md (any case, any folder, its path normalised) becomes a skill that is
  // created, renamed beside an existing one, or (a full import with collisionStrategy "replace")
  // replaces it, so a person's import changes what agents run without skills:create. This entry calls
  // the caller's assertCanChangeSkills (passed for a person by import-agent-setup and
  // safe-import-agent-setup) when the import would write one, before anything is written: right after
  // the agent hooks, before the core's agent_safe refusal. It asks under the condition the core's own
  // search uses (the plan's include and a SKILL.md among the text files, with the core's
  // normalizePortablePath and pickTextFiles), so a bundle with no skill file asks nothing. It asks
  // too when every skill in the bundle matches an existing one and the strategy is "skip" (the core
  // then keeps them and writes none): telling that apart needs the skills service's private key and
  // slug rules. No hook passed, no change. When the anchor stops matching, redo the entry.
  {
    id: "import-skill-changes-need-skills-create",
    title: "company import: the service asks assertCanChangeSkills before an import that writes company skills",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/services/company-portability.js"],
    // The closing brace before the agent_safe refusal (the create hook's, or import-agent-update-hook's once
    // that has run) occurs once; once patched the hook's call sits between them, so a second apply matches
    // nothing.
    pattern: /(\n( *)\}\n)(\2if \(mode === "agent_safe"\n)/g,
    replacement:
      "$1$2/* kyoube-operator-setup:import-skills (docs/groups.md) */\n" +
      '$2if (options?.assertCanChangeSkills && (plan.include.skills || plan.include.agents) && Object.keys(pickTextFiles(plan.source.files)).some((filePath) => path.posix.basename(normalizePortablePath(filePath)).toLowerCase() === "skill.md"))\n' +
      "$2    await options.assertCanChangeSkills();\n" +
      "$3",
    expect: 1,
  },
  // The onboarding seed: Cloud (or an operator's own call) posts a seed that creates the company's
  // first agent or renames it (routes/onboarding-seed.js:33, services/onboarding-seed.js:136-165).
  // The route asks only for access to the company, so an operator could set up an agent through it.
  // This entry makes a person's seed that names an agent (a name that is not blank) need the
  // core's board decision for creating agents in the company: the local board and instance admins
  // pass, an owner or admin passes, an operator without the grant is refused before the service runs.
  // A seed without an agent name is unchanged, and agents keep the core's path. The route has neither
  // the access service nor `forbidden` in scope, so the statement imports both when it needs them.
  // When the anchor stops matching, redo the entry.
  {
    id: "onboarding-seed-agent-setup",
    title: "onboarding seed: a person's seed creates or renames an agent only with permission to create agents",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/routes/onboarding-seed.js"],
    // The company access check occurs once in the route (2026.1117.0); the marker follows it once patched.
    pattern: /(\n( *)assertCompanyAccess\(req, companyId\);\n)(?! *\/\* kyoube-operator-setup:onboarding)/g,
    replacement:
      "$1$2/* kyoube-operator-setup:onboarding (docs/groups.md) */\n" +
      '$2if (req.actor.type === "board" && typeof req.body?.agent?.name === "string" && req.body.agent.name.trim() !== "" && !(await (await import("../services/index.js")).accessService(db).decide({ actor: req.actor, action: "agents:create", resource: { type: "company", companyId } })).allowed) {\n' +
      '$2    const { forbidden: seedForbidden } = await import("../errors.js");\n' +
      '$2    throw seedForbidden("The onboarding seed\'s agent requires permission to create agents", { code: "onboarding_agent_create_required", remediation: "Ask an owner or admin of the company." });\n' +
      "$2}\n",
    expect: 1,
  },
  // The defaults entry above stops the core handing the eight to operators, but the start-up backfill
  // (services/principal-access-compatibility.js:54-106 in 2026.1117.0, backfillPrincipalAccessCompatibility,
  // called once per start from index.js:608) only inserts, so people who were operators before the
  // update keep what they hold: the eight, and for an owner or admin the core made an operator (a role
  // change kept every grant) joins:approve and users:manage_permissions too. This entry makes the
  // backfill's first statement a call to KyoubeAI code (operator-setup.mjs, shipped as
  // /opt/kyoube/core-patches/operator-setup.mjs): removeOperatorAgentSetupOnce deletes every
  // permission outside the operator role's six from every operator (any role but owner, admin or
  // viewer, in any status), the rule of a role change to operator, once per database, in one
  // transaction with a record that it ran (table kyoube_once, name operator-agent-setup-1.21), and
  // logs one line with the counts; later starts find the record and change nothing. It is given the
  // core's db and drizzle's `sql`, imported where it is used because the file imports no `sql`. A
  // failure, or a module that does not load, is thrown: startServer's catch (index.js:1888) logs
  // "Paperclip server failed to start" and exits with code 1, so the core never starts with operators
  // still holding what the operator role lacks. When the anchor stops matching, redo the entry.
  {
    id: "operator-setup-cleanup",
    title: "start-up: people who were operators before the update keep only the operator role's six permissions, once",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/services/principal-access-compatibility.js"],
    // The backfill's signature followed by `const now = new Date();` occurs once (2026.1117.0). Once
    // patched, the marker line sits between the two, so a second apply matches nothing.
    pattern: /(export async function backfillPrincipalAccessCompatibility\(db\) \{\n)( *)(const now = new Date\(\);\n)/g,
    replacement:
      "$1$2/* kyoube-operator-setup:cleanup (docs/groups.md) */ " +
      'await import("/opt/kyoube/core-patches/operator-setup.mjs").then(async (kyoubeOperatorSetup) => kyoubeOperatorSetup.removeOperatorAgentSetupOnce({ db, sql: (await import("drizzle-orm")).sql }));\n' +
      "$2$3",
    expect: 1,
  },
  // Inviting agents. The core's two invitation routes create a company invitation for a person or an
  // agent in createCompanyInviteForCompany (routes/access.js:2369-2420 in 2026.1117.0), called by
  // POST /companies/:companyId/invites (:2566, after users:invite) and by
  // POST /companies/:companyId/openclaw/invite-prompt (:2607, with allowedJoinTypes "agent", after
  // assertCanGenerateOpenClawInvitePrompt, which asks a person only users:invite). An invitation whose
  // allowedJoinTypes is "agent" or "both" (the request schema's default) lets an agent join, and whoever
  // files the agent's join request claims its API key once an owner or admin approves it, so an operator
  // (users:invite) could invite an agent, file its request themselves and act as that agent. This entry,
  // first in the function, asks a person (a board actor) creating an invitation that is not "human" the
  // core's decision for agents:create in the company, and refuses with 403 when it is not allowed: the
  // local board, instance admins, owners and admins pass as the core decides, an operator only where an
  // owner gave them the grant. It refuses rather than narrowing "both" to "human". An invitation of people
  // ("human", which the core's invite page sends for people) and an agent's invitation are unchanged, as
  // is the plugin host's invites.create. `access` and `forbidden` are in scope in the file. When the
  // anchor stops matching, redo the entry.
  {
    id: "agent-invite-needs-agents-create",
    title: "invitations: a person's invitation that lets an agent join requires permission to create agents",
    standing: "KyoubeAI role boundaries: operators don't set up agents",
    files: ["server/dist/routes/access.js"],
    // createCompanyInviteForCompany's opening and first statement occur once in access.js; once patched the
    // marker sits between them, so a second apply matches nothing.
    pattern: /(\n( *)async function createCompanyInviteForCompany\(input\) \{\n)(?! *\/\* kyoube-operator-setup:agent-invite)( *)(const normalizedAgentMessage = )/g,
    replacement:
      "$1$3/* kyoube-operator-setup:agent-invite (docs/groups.md) */\n" +
      '$3if (input.allowedJoinTypes !== "human" && input.req.actor.type === "board" && !(await access.decide({ actor: input.req.actor, action: "agents:create", resource: { type: "company", companyId: input.companyId } })).allowed)\n' +
      '$3    throw forbidden("Inviting agents requires permission to create agents", { code: "agent_invite_agent_create_required", remediation: "Invite people with allowedJoinTypes \\"human\\", and ask an owner or admin of the company to invite agents." });\n' +
      "$3$4",
    expect: 1,
  },
  // ── Feedback sharing: votes stay on the instance (standing: never deleted) ──
  // SECURITY.md, "Feedback votes stay on the instance". People can vote Helpful / Needs work on
  // what an agent wrote. In the core, once the instance's sharing preference is "allowed" (the first
  // person to answer the vote dialog sets it for everyone, with no admin check), each vote is queued
  // (services/feedback.js:1583, saveIssueVote) and the delivery worker uploads it
  // (flushPendingFeedbackTraces, :1521) to https://telemetry.paperclip.ing/feedback-traces
  // (services/feedback-share-client.js:3): the task title, the agent's name and role, the voted text,
  // and the source run's record, log and harness session transcript. DO_NOT_TRACK does not stop it.
  // On a KyoubeAI instance a vote is saved locally and nothing is uploaded. Three entries, one marker:
  //   - `feedback-share-off-vote`: the vote's one sharing decision is no, whatever the request or
  //     the stored preference say, so nothing is queued, no consent is recorded and the worker is
  //     not woken (a first answer stores "not_allowed");
  //   - `feedback-share-off-upload`: the upload client's factory, called once by index.js, builds
  //     none, whatever PAPERCLIP_FEEDBACK_EXPORT_BACKEND_URL says. Without a client the core's own
  //     path marks a trace still pending from an earlier version failed ("Feedback export backend is
  //     not configured") without sending it, keeps the row and never retries it;
  //   - `feedback-share-off-ui`: the three vote button components treat the preference as
  //     "not_allowed", so the dialog asking to share with "KyoubeAI Labs" never opens (Board chat
  //     passes them "prompt" whatever the setting) and no vote asks to share.
  // The image also sets PAPERCLIP_SETTING_DEFAULTS and PAPERCLIP_HIDDEN_SETTINGS (docker/Dockerfile)
  // so the settings page neither offers the choice nor says votes are shared. When an anchor stops
  // matching, redo the entry.
  {
    id: "feedback-share-off-vote",
    title: "feedback votes: a vote is never shared, whatever the request or the stored preference say",
    standing: "KyoubeAI privacy: feedback votes stay on the instance",
    files: ["server/dist/services/feedback.js"],
    // saveIssueVote's two statements occur once in feedback.js (2026.1117.0). Once patched, the
    // request's answer is no longer read, so a second apply matches nothing.
    pattern: /(\n *const normalizedReason = normalizeReason\(input\.vote, input\.reason\);\n)( *)const sharedWithLabs = input\.allowSharing === true;/g,
    replacement: "$1$2/* kyoube-feedback-share (SECURITY.md) */ const sharedWithLabs = false;",
    expect: 1,
  },
  {
    id: "feedback-share-off-upload",
    title: "feedback votes: the upload client is never built, whatever the export URL",
    standing: "KyoubeAI privacy: feedback votes stay on the instance",
    files: ["server/dist/services/feedback-share-client.js"],
    // The factory's head occurs once (2026.1117.0); the marker follows it once patched.
    pattern: /(\nexport function createFeedbackTraceShareClientFromConfig\(config\) \{\n)(?!\s*\/\* kyoube-feedback-share)(( *)const baseUrl = config\.feedbackExportBackendUrl\?\.trim\(\) \|\| DEFAULT_FEEDBACK_EXPORT_BACKEND_URL;)/g,
    replacement: "$1$3/* kyoube-feedback-share (SECURITY.md) */ return null;\n$2",
    expect: 1,
  },
  {
    id: "feedback-share-off-ui",
    title: "feedback votes: the vote buttons never ask to share and never send allowSharing",
    standing: "KyoubeAI privacy: feedback votes stay on the instance",
    files: ["ui/dist/assets/*.js"],
    // The three components' signatures (IssueChatFeedbackButtons$1, IssueChatFeedbackButtons,
    // OutputFeedbackButtons), each in the issue page's chunk once (2026.1117.0): activeVote, an
    // optional disabled flag, then sharingPreference defaulting to "prompt". Every minified name is a
    // capture; the marker opens each body once patched, so a second apply matches nothing.
    pattern: /(function [\w$]+\(\{activeVote:[\w$]+,(?:disabled:[\w$]+=!1,)?sharingPreference:([\w$]+)="prompt"(?:,[\w$]+:[\w$]+(?:=(?:null|!1))?)*\}\)\{)(?!\/\* kyoube-feedback-share)/g,
    replacement: '$1/* kyoube-feedback-share (SECURITY.md) */$2="not_allowed";',
    expect: 3,
  },
  // ── Work-object visibility: need-to-know companies (standing: never deleted) ──
  // docs/groups.md, "Visibility". The core shows every task and project in a
  // company to every member. Ten entries. Five call KyoubeAI code
  // (packages/visibility, shipped as /opt/kyoube/visibility/decide.mjs): in the
  // board branch of the core's authorization decision, in its live-events
  // socket, in its company search (`visibility-search-filter`), in its Inbox
  // (`visibility-attention-filter`) and in front of its API routes
  // (`visibility-route-gate`), so in a need-to-know company a restricted
  // operator or viewer sees only the work they are involved in or whose project
  // is on their list. `visibility-search-scope` imports nothing: it lets the
  // company search run for a person the decision refuses company scope to on
  // visibility grounds, so the filter can cut the answer down. Four make the
  // core ask its (patched) decision where it asks none: the three
  // `visibility-create-*` entries when a person creates a task without naming an
  // assignee, so a restricted person cannot file work under a hidden task or
  // into a project not on their list, and `visibility-import-check` when a
  // person imports into an existing company. `visibility-route-gate` puts the
  // same decision in front of every board route addressed by a task or project
  // id or identifier, many of which check only company membership. The module's
  // functions never reject. A module that can't load refuses every covered
  // action to operators and viewers (owners and admins keep the core's own
  // rules), strips every live event, finds nothing in search and answers 404 on
  // the task and project routes to every person: fail closed. When an anchor
  // stops matching, redo the entry for the new core.
  {
    id: "visibility-board-decide",
    title: "work-object visibility: a board decision on a covered action asks KyoubeAI first",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/services/authorization.js"],
    // `explanation: "Board user id is required.",` occurs once in authorization.js (2026.1117.0): the
    // unauthenticated deny in decideBase's board branch, after the local-board, instance-admin,
    // owner-stop confirmation and cloud-tenant rules, directly followed by the board
    // connection-management rule (`if (isConnectionManagementAction(input.action) &&
    // input.resource.type === "connection_management") {`, new in 2026.1117.0; it answers only the
    // `connections:*` actions, of which connections:audit is covered) and then the task assignment rule. The check
    // goes between the deny and the connection-management rule, so it still runs before every board
    // rule that follows the deny. Once patched, the marker sits between the two, so a second apply
    // matches nothing.
    pattern: /(\n( *)explanation: "Board user id is required\.",\n *\}\);\n( *)\}\n)(?! *\/\* kyoube-visibility)( *if \(isConnectionManagementAction\(input\.action\) && input\.resource\.type === "connection_management"\) \{)/g,
    replacement:
      "$1$3/* kyoube-visibility (docs/groups.md) */ { " +
      'const kyoubeVisibility = await import("/opt/kyoube/visibility/decide.mjs").then(' +
      "(m) => m.decideBoard({ actor: input.actor, action: input.action, resource: input.resource, companyId, helpers: { getActiveMembership, db, tables: { issues }, ops: { and, eq, inArray, sql } } }), " +
      // Every decision lands here while the module is missing, so the log line is kept to once a minute.
      'async (error) => { const kyoubeNow = Date.now(); if (!(kyoubeNow - (globalThis.__kyoubeVisibilityLastLog ?? -Infinity) < 60000)) { globalThis.__kyoubeVisibilityLastLog = kyoubeNow; console.error("[kyoube] visibility module unavailable", error); } ' +
      'if (!companyId || !["issue:read", "issue:comment", "issue:mutate", "project:read", "company_scope:read", "tasks:assign", "audit:view_agent_actions", "tools:view_audit", "connections:audit", "commentary:view"].includes(input.action)) return null; ' +
      'const kyoubeMembership = await getActiveMembership(companyId, "user", input.actor.userId); const kyoubeRole = String(kyoubeMembership?.membershipRole ?? "").toLowerCase(); ' +
      'return kyoubeRole === "owner" || kyoubeRole === "admin" ? null : { reason: "deny_kyoube_visibility_unavailable", explanation: "KyoubeAI could not check work visibility, so this is refused. An instance admin can run kyoube doctor to see why." }; }); ' +
      "if (kyoubeVisibility) return deny({ action: input.action, reason: kyoubeVisibility.reason, explanation: kyoubeVisibility.explanation }); }\n$4",
    expect: 1,
  },
  {
    id: "visibility-live-events",
    title: "work-object visibility: a restricted person's live events carry no titles or details",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/realtime/live-events-ws.js"],
    // `const visible = await visibleEvent(event, reads);` occurs once in live-events-ws.js
    // (2026.1207.0, :335), as the first statement of the `authorize` step of the socket's delivery
    // queue (`const delivery = createLiveEventDelivery({ socket, authorize: async (event, reads) => {`,
    // realtime/live-event-delivery.js): the core's own privacy check (visibleEvent) has already
    // dropped events for tasks, projects, runs and cases the person may not read, and trims what it
    // sends. `reads` (new in 2026.1207.0) is the queue's cache of the reads one batch of events
    // shares (sharedDeliveryRead); it goes to the core's check as it came. The core still passes
    // plugin events whole and run status events with their payload, so a restricted person's events
    // go on through our filter as well, before the core's run-event redaction, its `decorate` step
    // (which adds only `toastEligible`) and the send. The filter is set up once per socket, just
    // before the queue is made. A filter failure lands in the queue's own catch, which logs it
    // through `onError` and sends nothing. Once patched, `const visible =` takes the filtered event,
    // so a second apply matches nothing.
    pattern: /\n( *)(const delivery = createLiveEventDelivery\(\{ socket, authorize: async \(event, reads\) => \{\n)( *)const visible = await visibleEvent\(event, reads\);/g,
    replacement:
      "\n$1/* kyoube-visibility (docs/groups.md) */ " +
      'const kyoubeFilter = context.actorType === "board" ? import("/opt/kyoube/visibility/decide.mjs").then(' +
      "(m) => m.liveEventFilter({ companyId: context.companyId, userId: context.actorId, lookupPerson: async () => { " +
      'const [kyoubeRoleRow, kyoubeMembership] = await Promise.all([db.select({ id: instanceUserRoles.id }).from(instanceUserRoles).where(and(eq(instanceUserRoles.userId, context.actorId), eq(instanceUserRoles.role, "instance_admin"))).then((rows) => rows[0] ?? null), ' +
      'db.select({ role: companyMemberships.membershipRole }).from(companyMemberships).where(and(eq(companyMemberships.companyId, context.companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, context.actorId), eq(companyMemberships.status, "active"))).then((rows) => rows[0] ?? null)]); ' +
      "return { instanceAdmin: Boolean(kyoubeRoleRow), role: kyoubeMembership?.role ?? null }; } }), " +
      '(error) => { console.error("[kyoube] visibility module unavailable", error); return async (event) => ({ type: event.type, companyId: event.companyId, createdAt: event.createdAt, payload: {} }); }) : null;' +
      "\n$1$2$3const kyoubeVisible = await visibleEvent(event, reads);" +
      "\n$3const visible = kyoubeVisible && kyoubeFilter ? await (await kyoubeFilter)(kyoubeVisible) : kyoubeVisible;",
    expect: 1,
  },
  {
    id: "visibility-search-scope",
    title: "work-object visibility: company search lets a visibility denial through to the filter",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/routes/issues.js"],
    // The company-scope refusal `if (!companyScopeDecision.allowed) {` with the 403 "Company search is
    // outside this actor's authorization boundary" occurs twice in routes/issues.js (2026.1117.0): in
    // the search/extract route and in the company search route. The lookahead takes the search
    // route's alone, by the `companySearchQuerySchema` parse that follows it (extract parses with
    // `companySearchExtractQuerySchema`). The condition joins the `if` itself, so a visibility
    // denial never sends the 403 and every other denial still does. Once patched, the `if` follows
    // the marker, so a second apply matches nothing.
    pattern: /(\n( *))if \(!companyScopeDecision\.allowed\)(?= \{\n *res\.status\(403\)\.json\(\{\n *error: "Company search is outside this actor's authorization boundary",\n *\}\);\n *return;\n *\}\n *const parsedQuery = companySearchQuerySchema\.safeParse\(req\.query\);)/g,
    replacement: '$1/* kyoube-visibility (docs/groups.md) */ if (!companyScopeDecision.allowed && companyScopeDecision.reason !== "deny_kyoube_visibility")',
    expect: 1,
  },
  {
    id: "visibility-search-filter",
    title: "work-object visibility: company search answers a restricted person with what they may see",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/routes/issues.js"],
    // `const result = await getSearchService().search(companyId, query, { issueReadCondition, projectReadCondition })`
    // followed by `res.json(result);` occurs once in routes/issues.js (2026.1117.0), at the end of
    // the company search route (search/extract calls `.extract(...)`). The core's own read
    // conditions already leave out private tasks and projects; ours goes further for need-to-know. A
    // denied company scope reaches it only for a visibility denial (visibility-search-scope), and only
    // then does the patch take over: it skips the core's search for the page asked and hands the
    // filter `fetchCandidates`, one search for the same request from the core's first match at
    // VISIBILITY_SEARCH_CANDIDATES with the same read conditions, and `query`, the request it answers.
    // Everyone else gets the core's search and answer as before. `getSearchService`, `query`, `db`,
    // `req`, `access`, `companyScopeDecision` and the two read-condition helpers are in scope there.
    // The service itself does not validate, so the patch's limit stands. Once patched, `const result
    // =` is followed by the condition, so a second apply matches nothing.
    pattern: /(\n( *))(const result = )(await getSearchService\(\)\.search\(companyId, query, (\{\n *issueReadCondition: await issueReadSqlCondition\(db, req\.actor\),\n *projectReadCondition: await projectReadSqlCondition\(db, req\.actor\),\n *\})\);\n *)res\.json\(result\);/g,
    replacement:
      '$1/* kyoube-visibility (docs/groups.md) */ const kyoubeSearchFiltered = companyScopeDecision.reason === "deny_kyoube_visibility";' +
      "$1$3kyoubeSearchFiltered ? null : $4res.json(" +
      'kyoubeSearchFiltered ? await import("/opt/kyoube/visibility/decide.mjs").then(' +
      "(m) => m.filterSearchResults({ companyId, request: query, " +
      `fetchCandidates: async () => getSearchService().search(companyId, { ...query, offset: 0, limit: ${VISIBILITY_SEARCH_CANDIDATES} }, $5), ` +
      "decide: (action, resource) => access.decide({ actor: req.actor, action, resource }) }), " +
      // Without the module nothing is found, and only the request is echoed, its query normalized as
      // the core does (services/task-search.js:11); no search is made.
      '(error) => { console.error("[kyoube] visibility module unavailable", error); return { query: query.q, normalizedQuery: String(query.q ?? "").slice(0, 200).trim().replace(/\\s+/g, " ").toLowerCase(), scope: query.scope, sort: query.sort, limit: query.limit, offset: query.offset, results: [], ' +
      "countsByType: { issue: 0, comment: 0, document: 0, artifact: 0, agent: 0, project: 0 }, filterOptionCounts: { status: {}, displayStatus: {}, priority: {}, assigneeAgentId: {}, assigneeUserId: {}, projectId: {}, labelId: {}, updatedWithin: {} }, zeroResults: null, hasMore: false }; }) : result);",
    expect: 1,
  },
  {
    id: "visibility-create-check",
    title: "work-object visibility: a person's unassigned task is checked against where it goes",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/routes/issues.js"],
    // `await assertCanAssignTasks(req, companyId, createAssignmentScope);` inside the
    // `if (req.actor.type === "agent" || rawCreateBody.assigneeAgentId || rawCreateBody.assigneeUserId)`
    // block occurs once in routes/issues.js (2026.1117.0), in POST /companies/:companyId/issues.
    // `access`, `forbidden`, `authorizationDeniedDetails`, `companyId` and `createAssignmentScope`
    // are in scope there; from 2026.1117.0 the scope's parent is the one the core places the task
    // under (parentPlacement.effectiveParentId), which for a person is the one asked for. Once patched, the block's `}` is followed by the marker, so a second apply
    // matches nothing.
    pattern: /(\n( *)if \(req\.actor\.type === "agent" \|\|\n *rawCreateBody\.assigneeAgentId \|\|\n *rawCreateBody\.assigneeUserId\) \{\n *await assertCanAssignTasks\(req, companyId, createAssignmentScope\);\n *\})(?! \/\* kyoube-visibility)/g,
    replacement: "$1" + visibilityCreateCheck("companyId", "createAssignmentScope"),
    expect: 1,
  },
  {
    id: "visibility-create-child-check",
    title: "work-object visibility: a person's unassigned subtask is checked against its parent",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/routes/issues.js"],
    // The same block with `sanitizedBody` and `childAssignmentScope` occurs once in
    // routes/issues.js (2026.1117.0), in POST /issues/:id/children, whose parent lookup checks only
    // the company. `access`, `forbidden`, `authorizationDeniedDetails`, `parent` and
    // `childAssignmentScope` are in scope there.
    pattern: /(\n( *)if \(req\.actor\.type === "agent" \|\|\n *sanitizedBody\.assigneeAgentId \|\|\n *sanitizedBody\.assigneeUserId\) \{\n *await assertCanAssignTasks\(req, parent\.companyId, childAssignmentScope\);\n *\})(?! \/\* kyoube-visibility)/g,
    replacement: "$1" + visibilityCreateCheck("parent.companyId", "childAssignmentScope"),
    expect: 1,
  },
  {
    id: "visibility-create-plan-check",
    title: "work-object visibility: a person's unassigned plan subtasks are checked against where they go",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/routes/issues.js"],
    // `if (childBody.assigneeAgentId || childBody.assigneeUserId) {` with its inline assignment
    // scope occurs once in routes/issues.js (2026.1012.0 through 2026.1117.0), in POST
    // /issues/:id/accepted-plan-decompositions, once per requested child. The route has no scope
    // variable, so the check builds the same one; `access`, `forbidden`,
    // `authorizationDeniedDetails`, `sourceIssue` and `childBody` are in scope there.
    pattern: /(\n( *)if \(childBody\.assigneeAgentId \|\| childBody\.assigneeUserId\) \{\n *await assertCanAssignTasks\(req, sourceIssue\.companyId, \{\n *projectId: childBody\.projectId \?\? sourceIssue\.projectId \?\? null,\n *parentIssueId: sourceIssue\.id,\n *assigneeAgentId: childBody\.assigneeAgentId \?\? null,\n *assigneeUserId: childBody\.assigneeUserId \?\? null,\n *\}\);\n *\})(?! \/\* kyoube-visibility)/g,
    replacement:
      "$1" +
      visibilityCreateCheck("sourceIssue.companyId", "kyoubeScope",
        "const kyoubeScope = { projectId: childBody.projectId ?? sourceIssue.projectId ?? null, parentIssueId: sourceIssue.id, assigneeAgentId: null, assigneeUserId: null }; "),
    expect: 1,
  },
  {
    id: "visibility-route-gate",
    title: "work-object visibility: a person's request addressed by a hidden task or project answers not found",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/app.js"],
    // `api.use(boardMutationGuard());` occurs once in app.js (2026.1117.0): in createApp, after the API
    // router is made and before any of its routes is mounted, so a middleware mounted right after it
    // runs before every task and project route (by id or, for a task, by identifier such as PAP-17;
    // many of them check only company membership), the company-wide reads and a run's tool decisions
    // in ROUTE_GATE_PATHS. `db` is createApp's parameter and `api` the router; app.js imports none of
    // the authorization service, the project service, the tables, `eq` or `and`, so the replacement
    // imports them itself, relative to app.js (@paperclipai/db exports issues, projects,
    // toolConnections, heartbeatRuns, toolInvocations, cases, chatEndpoints, decisions,
    // decisionTargetIssues and feedbackExports: packages/db/src/schema/issues.ts, projects.ts,
    // tool_access.ts, heartbeat_runs.ts, cases.ts, chat_channels.ts, decisions.ts and
    // feedback_exports.ts in 2026.1117.0; and the row kinds' tables, ROW_COMPANY in
    // packages/visibility: approvals, routines, routineTriggers, statusCards and agents, approvals.ts,
    // routines.ts, status_cards.ts, agents.ts and company_secrets.ts, and from 2026.1207.0
    // responsibilities, responsibilityAreas and responsibilityDashboardVersions, responsibilities.ts and
    // responsibility_dashboard_versions.ts; and ROW_TASK's, environmentLeases, environment_leases.ts). Only a
    // board actor is gated; agents keep the core's own checks (SECURITY.md, Groups, "Visibility",
    // says what that leaves). The gate (packages/visibility, route-gate.ts) answers a visibility
    // denial with 404 for a task, a project or a run and 403 for a company-wide read, and 503 when
    // its lookup or the decision throws where need-to-know may be on, and passes every other case on;
    // if the module cannot be loaded, every person gets those 404s and 403s on these paths, whatever
    // the method (ROUTE_GATE_FALLBACK), and the failure is logged at most once a minute. Once patched,
    // the marker follows the anchor, so a second apply matches nothing.
    pattern: /(\n( *)api\.use\(boardMutationGuard\(\)\);\n)(?! *\/\* kyoube-visibility)/g,
    replacement:
      "$1$2/* kyoube-visibility (docs/groups.md) */ { let kyoubeGate = null; " +
      `const kyoubeFallback = ${JSON.stringify(ROUTE_GATE_FALLBACK).replaceAll(",", ", ")}; ` +
      'const kyoubeLoadGate = () => (kyoubeGate ??= Promise.all([import("/opt/kyoube/visibility/decide.mjs"), import("./services/authorization.js"), import("./services/projects.js"), import("@paperclipai/db"), import("drizzle-orm")]).then(' +
      "([m, kyoubeAuthz, kyoubeProjects, kyoubeSchema, kyoubeOrm]) => m.routeGate({ decide: kyoubeAuthz.authorizationService(db).decide, ...m.coreLookups({ db, tables: { issues: kyoubeSchema.issues, projects: kyoubeSchema.projects, toolConnections: kyoubeSchema.toolConnections, heartbeatRuns: kyoubeSchema.heartbeatRuns, toolInvocations: kyoubeSchema.toolInvocations, cases: kyoubeSchema.cases, chatEndpoints: kyoubeSchema.chatEndpoints, decisions: kyoubeSchema.decisions, decisionTargetIssues: kyoubeSchema.decisionTargetIssues, feedbackExports: kyoubeSchema.feedbackExports, approvals: kyoubeSchema.approvals, routines: kyoubeSchema.routines, routineTriggers: kyoubeSchema.routineTriggers, statusCards: kyoubeSchema.statusCards, agents: kyoubeSchema.agents, companySecrets: kyoubeSchema.companySecrets, environmentLeases: kyoubeSchema.environmentLeases, responsibilities: kyoubeSchema.responsibilities, responsibilityAreas: kyoubeSchema.responsibilityAreas, responsibilityDashboardVersions: kyoubeSchema.responsibilityDashboardVersions }, ops: { eq: kyoubeOrm.eq, and: kyoubeOrm.and }, resolveProjectReference: kyoubeProjects.projectService(db).resolveByReference }) })).catch(" +
      '(error) => { kyoubeGate = null; const kyoubeNow = Date.now(); if (!(kyoubeNow - (globalThis.__kyoubeVisibilityGateLastLog ?? -Infinity) < 60000)) { globalThis.__kyoubeVisibilityGateLastLog = kyoubeNow; console.error("[kyoube] visibility module unavailable", error); } return null; })); ' +
      `for (const [kyoubeKind, kyoubePath] of ${JSON.stringify(ROUTE_GATE_PATHS).replaceAll(",", ", ")}) ` +
      'api.use(kyoubePath, (req, res, next) => req.actor?.type !== "board" ? next() : kyoubeLoadGate().then((kyoubeRouteGate) => kyoubeRouteGate ? kyoubeRouteGate(kyoubeKind, req, res, next) : ' +
      "void res.status(kyoubeFallback[kyoubeKind].status).json({ error: kyoubeFallback[kyoubeKind].error }))); }\n",
    expect: 1,
  },
  {
    id: "visibility-attention-filter",
    title: "work-object visibility: a restricted person's Inbox holds only the items whose tasks they may see, and acts only on those",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/routes/attention.js"],
    // `const svc = attentionService(db);` occurs once in routes/attention.js (2026.1207.0), at the top
    // of attentionRoutes: the service behind GET /companies/:id/attention (svc.list), /attention/summary
    // (svc.summary, the Inbox badge) and /attention/tasks (svc.taskIndex). Each of them checks only
    // board and membership and hands the service the person as `actor`; the service keeps an item
    // whose task the core's own private-task SQL lets the person read, which need-to-know does not
    // reach. The patch wraps those three methods for these routes alone: each asks the core's
    // decision company_scope:read for the person, and only for a visibility denial (a restricted
    // person in a need-to-know company, or a policy that cannot be read) hands the request to the
    // module's filterAttention with `fetchFeed`, the core's own list for the same person and filters
    // with every item in one read (all, no cursor or limit; summary-only for the summary and the task
    // index, as the core's own summary reads it), the options the module passes laid over those (it
    // reads every card the person has, in two reads); `fetchReceipts`, the core's receipts for the
    // person (attentionReceiptService, which routes/attention.js imports at :7); the core's decision;
    // and `decisionTargets` and `findDecision`, the module's own lookups of decision_target_issues and
    // decisions over the routes' `db` (routes/attention.js imports neither the tables nor drizzle, so
    // the patch imports @paperclipai/db, which exports decisions and decisionTargetIssues in
    // 2026.1207.0, and drizzle-orm itself), so a decision and a decision's receipt are judged by every
    // task they act on; what it answers is the route's answer, and a `badRequest` it returns is the
    // core's 400. The For you route adds the core's receipts to the answer after the service returns
    // (`feed.receipts = …`, :163-166), so for the For you view the answer's `receipts` is a property
    // whose setter does nothing: the response carries the module's receipts, or none, never the
    // core's. Everyone else gets the core's method and answer as before. The history route uses its
    // own service and is refused to a restricted person by the route gate (ROUTE_GATE_PATHS), as is the
    // run history (:70-91), which reads with the core's task SQL alone. The card actions are wrapped the
    // same way: claim (:172-206), close (:211-290: withdrawTarget, alreadyClosedError after a 409, and
    // hideForUser to archive or snooze) and transfer (:293-343) each look the card up in the person's
    // own feed or by the core's task SQL, so a restricted person could claim, route, withdraw, archive
    // or snooze a card on a hidden task, and tell from the answer that it exists. For a visibility
    // denial the patch first asks the module's attentionCard with the same reads and lookups (and
    // `findInteraction`, coreLookups' interactionTask over issue_thread_interactions, which
    // @paperclipai/db exports in 2026.1207.0): `core` runs the core's method, with the input the module
    // gives and the task it names in the answer (hideForUser: the card that leads its obligation among
    // the cards the person may see, never a hidden lead); `closed` throws the core's own 409 for a
    // source someone else closed (alreadyClosedError), or its 404 if the core finds it open; `missing`
    // answers the core's own 404 for no card (`notFound("Card not found")`, built with `HttpError`, which
    // routes/attention.js imports at :15), whatever the card, so a hidden card reads as one that does
    // not exist. Without the module a restricted person gets an empty Inbox (ATTENTION_FALLBACK_KINDS
    // and ATTENTION_FALLBACK_VIEWS at zero) and no card for any card action, and nothing is read; the
    // failure is logged at most once a minute. `db`, `badRequest`, `HttpError` and
    // `attentionReceiptService` are in scope there. Once patched, `const svc =` is followed by the
    // wrapper, so a second apply matches nothing.
    pattern: /(\n( *))const svc = attentionService\(db\);(?=\n)/g,
    replacement:
      "$1/* kyoube-visibility (docs/groups.md) */ const svc = ((kyoubeCore) => { " +
      `const kyoubeKinds = ${JSON.stringify(ATTENTION_FALLBACK_KINDS).replaceAll(",", ", ")}; ` +
      `const kyoubeViews = ${JSON.stringify(ATTENTION_FALLBACK_VIEWS).replaceAll(",", ", ")}; ` +
      'const kyoubeEmpty = (route, companyId) => { const kyoubeCounts = { companyId, generatedAt: new Date().toISOString(), totalCount: 0, deskBadgeCount: 0, viewCounts: Object.fromEntries(kyoubeViews.map((view) => [view, 0])) }; ' +
      "const kyoubeByKind = Object.fromEntries(kyoubeKinds.map((kind) => [kind, 0])); " +
      'return route === "list" ? { ...kyoubeCounts, nextCursor: null, countsBySourceKind: kyoubeByKind, items: [] } : route === "taskIndex" ? { ...kyoubeCounts, countsBySourceKind: kyoubeByKind, taskIds: [] } : { ...kyoubeCounts, countsBySourceKind: kyoubeByKind }; }; ' +
      'const kyoubeOwnReceipts = (route, options, answer) => { if (route === "list" && options.view === "mine") { const kyoubeReceipts = Array.isArray(answer.receipts) ? answer.receipts : []; ' +
      "Object.defineProperty(answer, \"receipts\", { enumerable: true, configurable: true, get: () => kyoubeReceipts, set: () => {} }); } return answer; }; " +
      "const kyoubeFiltered = (route) => async (companyId, options = {}) => { " +
      'const kyoubeAccess = (await import("../services/authorization.js")).authorizationService(db); ' +
      'const kyoubeScope = await kyoubeAccess.decide({ actor: options.actor, action: "company_scope:read", resource: { type: "company", companyId } }); ' +
      'if (kyoubeScope?.allowed === true || (kyoubeScope?.reason !== "deny_kyoube_visibility" && kyoubeScope?.reason !== "deny_kyoube_visibility_unavailable")) return kyoubeCore[route](companyId, options); ' +
      'const kyoubeOutcome = await Promise.all([import("/opt/kyoube/visibility/decide.mjs"), import("@paperclipai/db"), import("drizzle-orm")]).then(' +
      "([m, kyoubeSchema, kyoubeOrm]) => { const kyoubeLookups = () => m.coreLookups({ db, tables: { issues: kyoubeSchema.issues, projects: kyoubeSchema.projects, decisions: kyoubeSchema.decisions, decisionTargetIssues: kyoubeSchema.decisionTargetIssues, issueThreadInteractions: kyoubeSchema.issueThreadInteractions }, ops: { eq: kyoubeOrm.eq, and: kyoubeOrm.and, inArray: kyoubeOrm.inArray } }); " +
      "return m.filterAttention({ route, companyId, options, " +
      'fetchFeed: (kyoubeExtra = {}) => kyoubeCore.list(companyId, { ...options, all: true, allowUnscopedAll: true, cursor: undefined, limit: undefined, ...(route === "list" ? {} : { summaryOnly: true }), ...kyoubeExtra }), ' +
      "fetchReceipts: () => attentionReceiptService(db).list(companyId, { userId: options.userId, actor: options.actor }), " +
      "decide: (action, resource) => kyoubeAccess.decide({ actor: options.actor, action, resource }), " +
      "decisionTargets: (kyoubeIds) => kyoubeLookups().decisionTargets(kyoubeIds), " +
      "findDecision: (kyoubeId) => kyoubeLookups().findDecision(kyoubeId) }); }, " +
      '(error) => { const kyoubeNow = Date.now(); if (!(kyoubeNow - (globalThis.__kyoubeVisibilityAttentionLastLog ?? -Infinity) < 60000)) { globalThis.__kyoubeVisibilityAttentionLastLog = kyoubeNow; console.error("[kyoube] visibility module unavailable", error); } ' +
      "return { answer: kyoubeEmpty(route, companyId) }; }); " +
      'if (typeof kyoubeOutcome?.badRequest === "string") throw badRequest(kyoubeOutcome.badRequest); ' +
      "return kyoubeOwnReceipts(route, options, kyoubeOutcome?.answer ?? kyoubeEmpty(route, companyId)); }; " +
      "const kyoubeCard = (method) => async (companyId, input = {}) => { " +
      'const kyoubeAccess = (await import("../services/authorization.js")).authorizationService(db); ' +
      'const kyoubeScope = await kyoubeAccess.decide({ actor: input.actor, action: "company_scope:read", resource: { type: "company", companyId } }); ' +
      'if (kyoubeScope?.allowed === true || (kyoubeScope?.reason !== "deny_kyoube_visibility" && kyoubeScope?.reason !== "deny_kyoube_visibility_unavailable")) return kyoubeCore[method](companyId, input); ' +
      'const kyoubeMissing = () => new HttpError(404, "Card not found"); ' +
      'const kyoubeAnswer = await Promise.all([import("/opt/kyoube/visibility/decide.mjs"), import("@paperclipai/db"), import("drizzle-orm")]).then(' +
      "([m, kyoubeSchema, kyoubeOrm]) => { const kyoubeLookups = () => m.coreLookups({ db, tables: { issues: kyoubeSchema.issues, projects: kyoubeSchema.projects, decisions: kyoubeSchema.decisions, decisionTargetIssues: kyoubeSchema.decisionTargetIssues, issueThreadInteractions: kyoubeSchema.issueThreadInteractions }, ops: { eq: kyoubeOrm.eq, and: kyoubeOrm.and, inArray: kyoubeOrm.inArray } }); " +
      "return m.attentionCard({ method, companyId, input, " +
      "fetchFeed: (kyoubeExtra = {}) => kyoubeCore.list(companyId, { userId: input.userId ?? input.actor?.userId, actor: input.actor, all: true, allowUnscopedAll: true, ...kyoubeExtra }), " +
      "decide: (action, resource) => kyoubeAccess.decide({ actor: input.actor, action, resource }), " +
      "decisionTargets: (kyoubeIds) => kyoubeLookups().decisionTargets(kyoubeIds), " +
      "findDecision: (kyoubeId) => kyoubeLookups().findDecision(kyoubeId), " +
      "findInteraction: (kyoubeId) => kyoubeLookups().interactionTask(kyoubeId) }); }, " +
      '(error) => { const kyoubeNow = Date.now(); if (!(kyoubeNow - (globalThis.__kyoubeVisibilityAttentionLastLog ?? -Infinity) < 60000)) { globalThis.__kyoubeVisibilityAttentionLastLog = kyoubeNow; console.error("[kyoube] visibility module unavailable", error); } ' +
      'return { answer: "missing" }; }); ' +
      'if (kyoubeAnswer?.answer === "core") { const kyoubeResult = await kyoubeCore[method](companyId, kyoubeAnswer.input ?? input); return kyoubeAnswer.issueId === undefined ? kyoubeResult : { ...kyoubeResult, issueId: kyoubeAnswer.issueId }; } ' +
      'if (kyoubeAnswer?.answer === "closed") throw (await kyoubeCore.alreadyClosedError(companyId, { sourceKind: input.sourceKind, sourceId: input.sourceId, actor: input.actor })) ?? kyoubeMissing(); ' +
      'if (method === "alreadyClosedError") return kyoubeMissing(); ' +
      "throw kyoubeMissing(); }; " +
      'return { ...kyoubeCore, list: kyoubeFiltered("list"), summary: kyoubeFiltered("summary"), taskIndex: kyoubeFiltered("taskIndex"), ' +
      'claim: kyoubeCard("claim"), transfer: kyoubeCard("transfer"), withdrawTarget: kyoubeCard("withdrawTarget"), alreadyClosedError: kyoubeCard("alreadyClosedError"), hideForUser: kyoubeCard("hideForUser") }; })(attentionService(db));',
    expect: 1,
  },
  {
    id: "visibility-import-check",
    title: "work-object visibility: a restricted person cannot import into their company",
    standing: "KyoubeAI work-object visibility: need-to-know companies",
    files: ["server/dist/routes/companies.js"],
    // `assertImportTargetAccess(req, body.target);` or `(req, importBody.target);` occurs three times in
    // routes/companies.js (2026.1117.0): in POST /companies/import/preview (:479), in
    // executeImportRequest (:511), which POST /companies/import and POST
    // /companies/import/transfers/:id/apply run, synchronously or as an import job, and in POST
    // /companies/import/transfers/:id/preview (:891). For a target company that exists, the core checks
    // only membership there (:269-275), so any member but a viewer could import into it with "replace",
    // overwriting projects, agents and skills, and the preview names the projects it would replace. The
    // target is in the request body, or in a zip upload's meta that only the handler parses, so the route
    // gate cannot see it. After the core's own check, each place asks the core's decision company_scope:read
    // in the target company for a person, and refuses only a visibility denial (a restricted person in a
    // need-to-know company, or a policy that cannot be read), as visibility-create-check does; a new
    // company is the core's (instance admins only). `access`, `forbidden` and `authorizationDeniedDetails`
    // are in scope in each, and each is inside an async function. The import into the path's company
    // (/companies/:id/imports/…) is refused by the route gate. Once patched, each call is followed by the
    // marker, so a second apply matches nothing.
    pattern: /(\n( *))assertImportTargetAccess\(req, (body|importBody)\.target\);(?! \/\* kyoube-visibility)/g,
    replacement:
      "$1assertImportTargetAccess(req, $3.target); /* kyoube-visibility (docs/groups.md) */ " +
      'if (req.actor.type === "board" && $3.target.mode !== "new_company") { ' +
      'const kyoubeDecision = await access.decide({ actor: req.actor, action: "company_scope:read", resource: { type: "company", companyId: $3.target.companyId } }); ' +
      'if (!kyoubeDecision.allowed && (kyoubeDecision.reason === "deny_kyoube_visibility" || kyoubeDecision.reason === "deny_kyoube_visibility_unavailable")) ' +
      "throw forbidden(kyoubeDecision.explanation, authorizationDeniedDetails(kyoubeDecision)); }",
    expect: 3,
  },
  // ── MCP connector (standing: never deleted) ──
  // docs/superpowers/specs/2026-11-12-mcp-connector-design.md, "1. Core patches". The core serves
  // its public MCP endpoint at /mcp/paperclip with `paperclip_*` tool names; KyoubeAI serves it at
  // /mcp/kyoubeai with `kyoubeai_*` names, and its setup page names the server kyoubeai and gains a
  // Claude (web, Desktop, mobile) section with an Add to Claude link. The shared constants and setup
  // copy exist in three places: packages/shared/src/*.ts, which the server loads through tsx
  // (packages/shared exports "./*": "./src/*.ts", so this is the copy behind the endpoint, the OAuth
  // resource and the server's /mcp/setup page); packages/shared/dist/*.js, patched the same so any
  // dist consumer stays consistent; and, for the setup copy, minified in the UI's AssistantConnection
  // chunk (2026.1117.0; the agent-avatar-url chunk in 2026.1023.0). Those entries match every copy.
  // The scope identifiers (`paperclip:*`), the OAuth server and the Dot runner (`/mcp/runner`,
  // `paperclip_dot_*`) stay as they are. tests/mcp-endpoint.spec.mjs runs every entry on
  // 2026.1117.0's own files. When an anchor stops matching, redo the entry for the new core.
  {
    id: "mcp-path-shared",
    title: "MCP connector: the public MCP endpoint is /mcp/kyoubeai",
    standing: "KyoubeAI MCP connector",
    files: ["packages/shared/src/public-mcp.ts", "packages/shared/dist/public-mcp.js"],
    // The OAuth resource (services/public-mcp/oauth.js) and the route's endpoint follow from the
    // constant; since 2026.1117.0 the discovery documents do not (`mcp-path-discovery`).
    pattern: /\bPUBLIC_MCP_PATH = "\/mcp\/paperclip";/g,
    replacement: 'PUBLIC_MCP_PATH = "/mcp/kyoubeai";',
    expect: 2,
  },
  {
    id: "mcp-path-events",
    title: "MCP connector: the cloud event check calls /mcp/kyoubeai",
    standing: "KyoubeAI MCP connector",
    files: ["server/dist/services/public-mcp/events.js"],
    // The hosted subscription check, `validationOrigin + "/mcp/paperclip"` (2026.1117.0; `cloudOrigin +`
    // in 2026.1023.0). Core 2026.1117.0 also writes the path out in its Paperclip Cloud code
    // (cloud-event-authority, device-cutover, device-mint-authority, revocation-index-contract and
    // -sync under services/public-mcp/), which runs only with PAPERCLIP_CLOUD_STACK_ID set and so never
    // in KyoubeAI; those copies are left as they are.
    pattern: /"\/mcp\/paperclip"/g,
    replacement: '"/mcp/kyoubeai"',
    expect: 1,
  },
  {
    id: "mcp-path-discovery",
    title: "MCP connector: the OAuth discovery documents name /mcp/kyoubeai",
    standing: "KyoubeAI MCP connector",
    files: ["server/dist/services/public-mcp/discovery.js"],
    // mcpDiscoveryDocuments (2026.1117.0) writes the personal endpoint out instead of reading
    // PUBLIC_MCP_PATH. It names the resource in /.well-known/oauth-protected-resource and serves that
    // document again at /.well-known/oauth-protected-resource/mcp/…, where the route's 401 sends an
    // assistant (resource_metadata, built from the endpoint the route serves). The Dot runner's
    // /mcp/runner stays.
    pattern: /\bendpoint = dot \? "\/mcp\/runner" : "\/mcp\/paperclip"/g,
    replacement: 'endpoint = dot ? "/mcp/runner" : "/mcp/kyoubeai"',
    expect: 1,
  },
  {
    id: "mcp-tool-names",
    title: "MCP connector: every public tool is named kyoubeai_<name>",
    standing: "KyoubeAI MCP connector",
    files: [
      "server/dist/services/public-mcp/*.js",
      "packages/shared/src/mcp-setup.ts",
      "packages/shared/dist/mcp-setup.js",
      "ui/dist/assets/AssistantConnection-*.js",
    ],
    // Names, and descriptions and messages that mention another tool ("returned by
    // paperclip_search_tasks"). 2026.1207.0: capabilities.js 24 (2026.1117.0's 20, the new
    // paperclip_list_people's name and the two mentions of it in paperclip_create_task, and one more
    // paperclip_list_agents there), expanded-capabilities.js 28, contracts.js 3, file-transfers.js 3,
    // events.js 1, mcp-setup.ts 6, mcp-setup.js 6, AssistantConnection 5 (the setup steps'
    // paperclip_connection); none in the other 35 .js files under public-mcp/ (2026.1207.0 ships no
    // compiled tests there).
    pattern: new RegExp(`\\bpaperclip_(${MCP_PUBLIC_TOOL_NAMES.join("|")})\\b`, "g"),
    replacement: "kyoubeai_$1",
    expect: 76,
  },
  {
    id: "mcp-setup-server-name",
    title: "MCP connector: the setup steps name the server kyoubeai",
    standing: "KyoubeAI MCP connector",
    files: ["packages/shared/src/mcp-setup.ts", "packages/shared/dist/mcp-setup.js", "ui/dist/assets/AssistantConnection-*.js"],
    // Each command or sentence that names the client-side server: `codex mcp add`, `codex mcp
    // login`, `claude mcp add --transport http`, `claude mcp login`, OpenCode's config key and `opencode
    // mcp auth`, "select paperclip," and (readable copy only) "the name paperclip already points".
    // `--scopes paperclip:read,…` and `claude mcp login --help` are left alone. 2026.1117.0: mcp-setup.ts
    // 8, mcp-setup.js 8, AssistantConnection 7.
    pattern: /(codex mcp add |codex mcp login |claude mcp add --transport http |claude mcp login |opencode mcp auth |select |the name |mcp: ?\{ ?)paperclip\b/g,
    replacement: "$1kyoubeai",
    expect: 23,
  },
  {
    id: "mcp-setup-client-names",
    title: "MCP connector: the setup page lists Claude (web, Desktop, mobile) and ChatGPT, and no Headless",
    standing: "KyoubeAI MCP connector",
    files: ["packages/shared/src/mcp-setup.ts", "packages/shared/dist/mcp-setup.js", "ui/dist/assets/AssistantConnection-*.js"],
    // `assistantClientNames`, which orders the setup page's sections (and the UI's tabs). Headless needs
    // upstream's `paperclipai` CLI, which KyoubeAI doesn't ship. The optional spaces fit the readable and
    // the minified copy alike. 2026.1117.0: one in each file.
    pattern: /browser:( ?)"ChatGPT \/ Claude web",( ?)headless:( ?)"Headless",( ?)/g,
    replacement: 'claude_web:$1"Claude (web, Desktop, mobile)",$2browser:$3"ChatGPT",$4',
    expect: 3,
  },
  {
    id: "mcp-setup-claude-web",
    title: "MCP connector: the Claude (web, Desktop, mobile) setup steps, with an Add to Claude link",
    standing: "KyoubeAI MCP connector",
    files: ["packages/shared/src/mcp-setup.ts", "packages/shared/dist/mcp-setup.js", "ui/dist/assets/AssistantConnection-*.js"],
    // Inserted before `mcpSetupSteps`' browser case, whose first `code:` is the server URL variable
    // (`serverUrl` in src and dist, a minifier-chosen name in the UI chunk). The lookbehind is the
    // inserted case's own end, so a second apply matches nothing. 2026.1117.0: one in each file.
    pattern: /(?<!before doing work\." \}\]; )(case ?"browser": ?return ?\[\s*\{ ?text: ?"Open your assistant's Apps \/ Connectors settings[^"]*", ?code: ?([A-Za-z_$][\w$]*) ?\})/g,
    replacement:
      `case "claude_web": return [{ text: ${JSON.stringify(MCP_CLAUDE_WEB_STEP_TEXTS[0])}, ` +
      "code: `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=KyoubeAI&connectorUrl=${encodeURIComponent($2)}` }, " +
      `{ text: ${JSON.stringify(MCP_CLAUDE_WEB_STEP_TEXTS[1])} }]; $1`,
    expect: 3,
  },
  {
    id: "mcp-setup-after-approval",
    title: "MCP connector: after approval, the assistant also summarizes data tables",
    standing: "KyoubeAI MCP connector",
    files: ["packages/shared/src/mcp-setup.ts", "packages/shared/dist/mcp-setup.js"],
    // The setup page's "After approval" section, in mcpSetupMarkdown, src and dist (the UI chunk has no
    // copy, 2026.1117.0).
    pattern: /then summarize agents and open tasks\./g,
    replacement: "then summarize agents, open tasks and data tables.",
    expect: 2,
  },
  {
    id: "mcp-setup-no-headless",
    title: "MCP connector: the Other setup steps no longer point to the removed Headless section",
    standing: "KyoubeAI MCP connector",
    files: ["packages/shared/src/mcp-setup.ts", "packages/shared/dist/mcp-setup.js", "ui/dist/assets/AssistantConnection-*.js"],
    // The default (Other) case of `mcpSetupSteps`, in all three copies (2026.1117.0: one in each file).
    // `mcp-setup-client-names` removes the Headless section this sentence sent people to.
    pattern: /If it cannot receive a browser callback, use the Headless instructions\./g,
    replacement: "If it cannot receive a browser callback, use Claude Code, Codex or OpenCode instead.",
    expect: 3,
  },
  {
    id: "mcp-ui-configure-label",
    title: "MCP connector: a configure connection reads \"Configure agents, projects, skills, tables and apps\"",
    standing: "KyoubeAI MCP connector",
    files: ["ui/dist/assets/AssistantConnection-*.js", "ui/dist/assets/McpConnect-*.js"],
    // Shown for a connection with the configure scope. 2026.1117.0 (both were in the main bundle in
    // 2026.1023.0): the setup page's "Your connected assistants" list, AssistantConnection 1; the
    // connections page (/assistant-connections), McpConnect 1.
    pattern: /Configure agents, projects and skills/g,
    replacement: "Configure agents, projects, skills, tables and apps",
    expect: 2,
  },
  {
    id: "mcp-server-info-name",
    title: "MCP connector: /mcp/kyoubeai announces itself as kyoubeai",
    standing: "KyoubeAI MCP connector",
    files: ["server/dist/routes/public-mcp.js"],
    // The two serverInfo names in publicMcpIngressRoutes (2026.1117.0): the JSON-RPC answers'
    // `io.modelcontextprotocol/serverInfo` _meta and the MCP SDK Server that answers initialize. Lower
    // case, so the rebrand leaves them. The same routes serve the Dot runner's /mcp/runner, where
    // `agentConnection` is true; that one keeps the core's name.
    pattern: /\bname: "paperclip", version: "0\.1\.0" \}/g,
    replacement: 'name: agentConnection ? "paperclip" : "kyoubeai", version: "0.1.0" }',
    expect: 2,
  },
  // The bridge wiring: KyoubeAI's table, app and file tools (kyoubeai_data_* and kyoubeai_apps_*, served
  // by the kyoube.apps plugin, and kyoubeai_files_*, served by kyoube.files) join the core's own on
  // /mcp/kyoubeai and run through the core's executor, so its scope checks, viewer refusal and write
  // receipts apply to them unchanged. The patched files
  // import the bridge, /opt/kyoube/core-patches/mcp-bridge.mjs, at runtime; the Dockerfile checks
  // each file's MCP_MARKER count, that the files parse, and that the bridge loads. These entries
  // anchor on names `mcp-tool-names` has already renamed, so they follow it.
  {
    id: "mcp-bridge-register",
    title: "MCP connector: the core's internal dispatch is handed to the KyoubeAI tool bridge",
    standing: "KyoubeAI MCP connector",
    files: ["server/dist/app.js"],
    // In createApp, where the public MCP endpoint is set up (2026.1117.0, which also hands the dispatch
    // the app's locals so a call that outlives the database pool during shutdown is recognised). The
    // one dispatch the core builds: its executor, events and file transfers on /mcp/kyoubeai and the
    // Dot runner's /mcp/runner all use it. The bridge reads its tool catalogue through it, as the
    // person. A bridge that cannot be loaded is logged and the core carries on with its own tools; the
    // executor and the tool list then fail or fall back alone.
    pattern: /(\n( *)const dispatch = createMcpApiDispatch\(api, app\.locals\);\n)(?! *\/\* kyoube-mcp)/g,
    replacement:
      `$1$2${MCP_MARKER} import("${MCP_BRIDGE_MODULE}").then((kyoubeMcpBridge) => kyoubeMcpBridge.registerDispatch(dispatch), ` +
      '(error) => console.error("[kyoube] MCP bridge unavailable", error));\n',
    expect: 1,
  },
  {
    id: "mcp-bridge-import-capabilities",
    title: "MCP connector: the core's MCP executor can load the KyoubeAI tool bridge",
    standing: "KyoubeAI MCP connector",
    files: ["server/dist/services/public-mcp/capabilities.js"],
    // A loader after the file's imports, which `mcp-bridge-executor-find` calls.
    pattern: mcpTopImports(),
    replacement: `$1${MCP_MARKER} const kyoubeMcp = () => import("${MCP_BRIDGE_MODULE}");\n`,
    expect: 1,
  },
  {
    id: "mcp-bridge-executor-removed",
    title: "MCP connector: the executor refuses the generic search and call API tools",
    standing: "KyoubeAI MCP connector",
    files: ["server/dist/services/public-mcp/capabilities.js"],
    // The executor's call_api unwrapping, in createPublicMcpExecutor (2026.1117.0). The two generic
    // tools reach every operation by name, mixing reads and writes; the connector lists each tool on
    // its own instead, so neither is listed (`mcp-bridge-list`) and both are refused here, before the
    // unwrapping. The unwrapping stays, unreachable, so the code after it is the core's. It anchors on
    // the name `mcp-tool-names` gives the tool, so dry-run on its own against a pristine core it
    // matches nothing; the build applies it after `mcp-tool-names`.
    pattern: /(?<!else )if \(name === "kyoubeai_call_api"\) \{/g,
    replacement:
      `${MCP_MARKER} if (${MCP_REMOVED_TOOLS}.includes(name)) throw new McpCapabilityError("Unknown KyoubeAI operation."); ` +
      'else if (name === "kyoubeai_call_api") {',
    expect: 1,
  },
  {
    id: "mcp-bridge-executor-find",
    title: "MCP connector: the executor runs KyoubeAI's table, app and file tools",
    standing: "KyoubeAI MCP connector",
    files: ["server/dist/services/public-mcp/capabilities.js"],
    // The executor's capability lookup (2026.1117.0). A name the core does not know is looked up in
    // the bridge, only on the /mcp/kyoubeai connection: app.js builds a second executor for the Dot
    // runner's /mcp/runner, whose OAuth resource differs. `principal` (the authenticated connection),
    // `oauth` (the executor's parameter), `z` and McpCapabilityError (the file's imports) are in
    // scope there. The bridge answers undefined for a name that is not a KyoubeAI tool, so the core's
    // "Unknown operation" stands, and throws McpCapabilityError when its catalogue cannot be read.
    pattern: /(?<!\*\/ )const capability = publicMcpCapabilities\.find\(\(c\) => c\.name === name\);/g,
    replacement:
      `${MCP_MARKER} const capability = publicMcpCapabilities.find((c) => c.name === name) ?? ` +
      '(new URL(oauth.config.resource).pathname === "/mcp/kyoubeai" ? await (await kyoubeMcp()).findTool(principal, name, { z, CapabilityError: McpCapabilityError }) : undefined);',
    expect: 1,
  },
  {
    id: "mcp-bridge-import-routes",
    title: "MCP connector: the MCP route can load the KyoubeAI tool bridge",
    standing: "KyoubeAI MCP connector",
    files: ["server/dist/routes/public-mcp.js"],
    // A loader after the file's imports, which `mcp-bridge-list` calls.
    pattern: mcpTopImports(),
    replacement: `$1${MCP_MARKER} const kyoubeMcp = () => import("${MCP_BRIDGE_MODULE}");\n`,
    expect: 1,
  },
  {
    id: "mcp-bridge-list",
    title: "MCP connector: tools/list adds KyoubeAI's table, app and file tools, with titles, and drops the generic API tools",
    standing: "KyoubeAI MCP connector",
    files: ["server/dist/routes/public-mcp.js"],
    // The endpoint's listTools, in publicMcpIngressRoutes (2026.1117.0). The core tools, without the
    // two generic API tools, each with its own title if it has one (none do in 2026.1117.0) or else the
    // bridge's, and an idempotentHint that holds only for reads; then,
    // on the person's connection (not the Dot runner's agent connection), KyoubeAI's tools from the
    // bridge; then the extension's tools as before. A bridge that cannot be loaded is logged and the
    // list is the core's, untitled but for a capability's own title, so tools/list still answers.
    pattern: /const listTools = async \(\) => \(\{\n( *)tools: \[\.\.\.\(agentConnection \? \[\] : publicMcpCapabilities\)\.map\(\(c\) => \(\{\n( *)name: c\.name, description: c\.description, inputSchema: z\.toJSONSchema\(c\.schema\),\n *annotations: \{ readOnlyHint: !c\.write && !c\.configure, destructiveHint: !!c\.destructive, idempotentHint: true, openWorldHint: !!c\.write \|\| !!c\.configure \},\n( *)\}\)\), \.\.\.await extension\?\.listTools\(principal\) \?\? \[\]\],\n( *)\}\);/g,
    replacement:
      `const listTools = async () => { ${MCP_MARKER} const bridge = await kyoubeMcp().catch((error) => { console.error("[kyoube] MCP bridge unavailable", error); return null; }); return {\n` +
      `$1tools: [...(agentConnection ? [] : publicMcpCapabilities).filter((c) => !${MCP_REMOVED_TOOLS}.includes(c.name)).map((c) => ({\n` +
      "$2name: c.name, ...(c.title ? { title: c.title } : bridge ? { title: bridge.titleFor(c.name) } : {}), description: c.description, inputSchema: z.toJSONSchema(c.schema),\n" +
      "$2annotations: { readOnlyHint: !c.write && !c.configure, destructiveHint: !!c.destructive, idempotentHint: !c.write && !c.configure, openWorldHint: !!c.write || !!c.configure },\n" +
      "$3})), ...(!agentConnection && bridge ? await bridge.listTools(principal) : []), ...await extension?.listTools(principal) ?? []],\n" +
      "$4}; };",
    expect: 1,
  },
  // ── Agent runner: new agents use the CLI adapters (standing: never deleted) ──
  // docs/operations.md, "New agents use the CLI adapters". Core 2026.1207.0 puts a new agent on its
  // native runner (paperclip_runner) whenever the runner adapter and the harness are on and the harness
  // has a runner profile for the target's platform: agentRunnerAvailability
  // (services/agent-runner-selection.js:34-64) answers defaultRunner "paperclip" for claude_local and
  // codex_local on Linux glibc x64 and arm64, and pi_local, opencode_local and grok_local on x64. A
  // create that names a harness and no runner ("auto") follows that answer (resolveAgentRunner, :205):
  // the agent routes' create (routes/agents.js:4152), hire (:3891), a held setup's save (:4823) and Test
  // (:2858), an agent's hire (services/agent-hiring.js:30), built-in agents (built-in-agents.js:1478),
  // plugin-managed agents (plugin-managed-agents.js:542) and a company import (company-portability.js:3173);
  // the UI's new-agent form, first-run wizard and agent page read the same answer from
  // GET /api/adapters?companyId= (routes/adapters.js:110, route :172). KyoubeAI keeps the runner on, since
  // upstream's Antigravity and the core's other runner-only harnesses need it, and new agents on their
  // CLI adapters (claude_local, codex_local and the like), which its onboarding, subscription sign-in,
  // Terminal page and working rules are built around. This entry makes the general path's `automatic`
  // false, so its defaultRunner is "legacy" there; supportedRunners stays as the core computes it, so a
  // person or the API may still choose the runner. The other paths are left as they are: Cursor Cloud's
  // already defaults to its CLI adapter wherever that is supported, and runner-task and managed-cloud-image
  // targets keep the core's answer. Explicit choices are unchanged: an agent created as paperclip_runner
  // (upstream's Antigravity among them), runner "paperclip", Muse and Dot invitations, an import whose
  // package names the runner. When the anchor stops matching, redo the entry.
  {
    id: "new-agents-default-to-cli-adapters",
    title: "agent runner: a new agent defaults to its CLI adapter, with the native runner still offered",
    standing: "KyoubeAI agent runner: new agents use the CLI adapters",
    files: ["server/dist/services/agent-runner-selection.js"],
    // The general path's last two lines occur once (agentRunnerAvailability, 2026.1207.0). The insertion
    // follows `const automatic = `, so a second apply matches nothing.
    pattern: /(\n( *)const automatic = )(supported && !\(harness === "claude_local" && target\.driver === "ssh" && target\.platform === "darwin"\);\n\2return \{ supportedRunners: supported \? \["paperclip", "legacy"\] : \["legacy"\], defaultRunner: automatic \? "paperclip" : "legacy" \};\n)/g,
    replacement: "$1/* kyoube-cli-adapter-default (docs/operations.md) */ false && $3",
    expect: 1,
  },
];
