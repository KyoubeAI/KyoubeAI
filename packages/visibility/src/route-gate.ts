// The gate the core mounts in front of every board route addressed by a task or a project
// (`visibility-route-gate`, in server/dist/app.js). Many of those routes check only company
// membership, and a task can be addressed by its sequential identifier (`PAP-17`), so without the
// gate a restricted person could read, change or delete a hidden task or project by naming it. For a
// person, the gate looks the task or project up, asks the core's own decision whether they may read
// it, and answers the core's own not-found for a visibility denial. The same gate stands in front of
// company-wide reads that check only membership and show hidden tasks' content (the company kinds
// below); there it asks the decision for company scope and answers the core's own 403 for a
// company-wide page. In front of a run's tool decisions it asks about each task the run worked for,
// as for a task, and answers the core's own not-found for a run. A lookup or decision that throws is
// answered 503 wherever need-to-know may be on, since the gate cannot tell whether the person may
// see it; where it can tell need-to-know is off, the request goes on as before. Everything else
// (agents, an unknown ref, any other denial, a write under a read's path) goes on to the core's
// route unchanged. Bundled into decide.mjs, so no dependencies.

import { CLOSED, HIDDEN } from "./decide.js";
import { toCanonicalUuid } from "./ids.js";

export { toCanonicalUuid };

/**
 * The paths that name a company-wide read rather than one task or project, by what names the company:
 * the path itself (`company`: GET /companies/:id/artifacts, /tools/action-requests,
 * /pipelines-attention and /case-events), a tool
 * connection (GET /tool-connections/:id/activity), a case (every GET under /cases/:id, routes/cases.js),
 * a pipeline case (every GET under /cases/:id, routes/pipelines.js) or a pipeline (GET
 * /pipelines/:id/cases).
 */
export type CompanyWideKind = "company" | "tool_connection" | "case" | "pipeline_case" | "pipeline";

/** `tool_run`: GET /companies/:companyId/tools/runs/:runId/decisions, judged by the run's tasks. */
export type GateKind = "issue" | "project" | "tool_run" | CompanyWideKind;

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
   * Every task a run worked for, if the run is in the company (both ids canonical): the task it is
   * bound to and every task its tool calls were made for. Without it the lookup fails.
   */
  runTasks?(runId: string, companyId: string): Promise<string[]>;
  /** The company of every case a ref names: by id, or by identifier in any company. Without it the lookup fails. */
  caseCompanies?(ref: string): Promise<string[]>;
  // Pipelines are gone from core 2026.1117.0; these two lookups go with them.
  /** The company of the pipeline case an id names, or null. Without it the lookup fails. */
  pipelineCaseCompany?(id: string): Promise<string | null>;
  /** The company of the pipeline an id names, or null. Without it the lookup fails. */
  pipelineCompany?(id: string): Promise<string | null>;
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
  actor?: { type?: string } | null;
  method?: string;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
}

export interface GateResponse {
  status(code: number): { json(body: unknown): unknown };
}

export type GateNext = () => unknown;

/**
 * The core's own answers for a task or project the actor may not reach (routes/authz.js
 * getAccessibleResource), and for a run its decisions route does not find in the company
 * (services/tool-access.js getRunDecisionLookup, `notFound("Run not found")`), so a refused run reads
 * as one that does not exist.
 */
export const GATE_NOT_FOUND: Record<Exclude<GateKind, CompanyWideKind>, { error: string }> = {
  issue: { error: "Issue not found" },
  project: { error: "Project not found" },
  tool_run: { error: "Run not found" },
};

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
  // Pipelines are gone from core 2026.1117.0; these two go with them.
  pipeline_case: { error: "Pipeline case is outside this actor's authorization boundary" },
  pipeline: { error: "Pipeline cases are outside this actor's authorization boundary" },
};

/** The methods that read. HEAD runs a GET route's handler too. */
const READS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/**
 * The methods the gate judges, by kind; a kind not listed (a task, a project) is judged on every
 * method. Under the other kinds' paths only the reads are judged, and the core's writes there go on
 * to its own checks: a trust rule made from a tool action request (POST …/action-requests/:id/trust-rule,
 * operators), the writes to a case or a pipeline case (claims, transitions, documents and the rest;
 * linking a task to a pipeline case or unlinking it, which the core checks with issue:mutate on the
 * task), and taking a case into a pipeline (POST /pipelines/:id/cases). Linking a task to a case
 * (POST /cases/:id/links, routes/cases.js) checks only case access and that the task is in the
 * company, and answers the link row alone: a residual in SECURITY.md.
 */
const JUDGED_METHODS: Partial<Record<GateKind, ReadonlySet<string>>> = {
  company: READS,
  tool_connection: READS,
  tool_run: READS,
  case: READS,
  pipeline_case: READS,
  pipeline: READS,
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
      return (await deps.findIssues(ref)).map(issueDecision);
    case "project":
      return (await deps.findProjects(ref, text(req.params?.kyoubeCompanyId) ?? text(req.query?.companyId))).map((project) => ({
        action: "project:read",
        resource: { type: "project", companyId: project.companyId, projectId: project.id },
      }));
    case "company": {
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
    case "case":
      return (await required(deps.caseCompanies, "case lookup")(ref)).map(companyScope);
    // Pipelines are gone from core 2026.1117.0; these two cases go with them.
    case "pipeline_case":
    case "pipeline": {
      const lookup = kind === "pipeline_case" ? required(deps.pipelineCaseCompany, "pipeline case lookup") : required(deps.pipelineCompany, "pipeline lookup");
      const companyId = await lookup(ref);
      return companyId === null ? [] : [companyScope(companyId)];
    }
    default:
      throw new Error(`the route gate has no kind ${String(kind)}`);
  }
}

/** What the core's decision says of every row the ref names, for this board actor. */
async function judge(deps: RouteGateDeps, kind: GateKind, req: GateRequest): Promise<Outcome> {
  const ref = text(kind === "company" ? req.params?.kyoubeCompanyId : req.params?.kyoubeRef);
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

/** Whether the gate judges this request's method for the kind. A request without one is read as the core reads it (routes/authz.js:83), as a GET. */
function judged(kind: GateKind, req: GateRequest): boolean {
  const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";
  return JUDGED_METHODS[kind]?.has(method) ?? true;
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
      else res.status(404).json(GATE_NOT_FOUND[kind as keyof typeof GATE_NOT_FOUND] ?? GATE_NOT_FOUND.issue);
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
  tables: { issues: any; projects: any; toolConnections?: any; heartbeatRuns?: any; toolInvocations?: any; cases?: any; pipelineCases?: any; pipelines?: any };
  ops: { eq: any; and?: any };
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
  tables: { issues, projects, toolConnections, heartbeatRuns, toolInvocations, cases, pipelineCases, pipelines },
  ops: { eq, and },
  resolveProjectReference,
}: CoreLookupInput): Required<Pick<RouteGateDeps, "findIssues" | "findProjects" | "toolConnectionCompanies" | "runTasks" | "caseCompanies" | "pipelineCaseCompany" | "pipelineCompany">> {
  /** The company of the row whose uuid primary key is `ref` in any spelling; null, with no query, for a ref that is no UUID. */
  const companyById = async (table: any, ref: string): Promise<string | null> => {
    const id = toCanonicalUuid(ref);
    if (id === null) return null;
    const rows: Array<{ companyId: string }> = await db.select({ companyId: table.companyId }).from(table).where(eq(table.id, id));
    return rows[0]?.companyId ?? null;
  };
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
      if (run === undefined || String(run.companyId).toLowerCase() !== companyId) return [];
      const made: Array<{ issueId: string | null }> = await db.selectDistinct({ issueId: calls.issueId }).from(calls).where(both(eq(calls.companyId, companyId), eq(calls.runId, runId)));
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
    // Pipelines are gone from core 2026.1117.0; these two lookups go with them.
    pipelineCaseCompany: async (ref) => companyById(required(pipelineCases, "pipeline cases table"), ref),
    pipelineCompany: async (ref) => companyById(required(pipelines, "pipelines table"), ref),
  };
}
