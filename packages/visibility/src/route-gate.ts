// The gate the core mounts in front of every board route addressed by a task or a project
// (`visibility-route-gate`, in server/dist/app.js). Many of those routes check only company
// membership, and a task can be addressed by its sequential identifier (`PAP-17`), so without the
// gate a restricted person could read, change or delete a hidden task or project by naming it. For a
// person, the gate looks the task or project up, asks the core's own decision whether they may read
// it, and answers the core's own not-found for a visibility denial. A lookup or decision that throws
// is answered 503 wherever need-to-know may be on, since the gate cannot tell whether the task is
// hidden; where it can tell need-to-know is off, the request goes on as before. Everything else
// (agents, an unknown ref, any other denial) goes on to the core's route unchanged. Bundled into
// decide.mjs, so no dependencies.

import { CLOSED, HIDDEN } from "./decide.js";

export type GateKind = "issue" | "project";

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
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
}

export interface GateResponse {
  status(code: number): { json(body: unknown): unknown };
}

export type GateNext = () => unknown;

/** The core's own answers for a task or project the actor may not reach (routes/authz.js getAccessibleResource). */
export const GATE_NOT_FOUND: Record<GateKind, { error: string }> = {
  issue: { error: "Issue not found" },
  project: { error: "Project not found" },
};

/** The answer, with 503, when the gate could not check a task or project where need-to-know may be on. */
export const GATE_UNAVAILABLE = { error: "KyoubeAI could not check work visibility just now, so this is refused. Try again in a moment." } as const;

/** What the gate does with a request: pass it on, answer not found, or answer 503. */
type Outcome = "next" | "hidden" | "unavailable";

const VISIBILITY_REASONS = new Set<string>([HIDDEN.reason, CLOSED.reason]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX32_RE = /^[0-9a-f]{32}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/**
 * The canonical spelling (lower case, 8-4-4-4-12) of a ref that is a UUID however it is written:
 * upper case, in braces, with its hyphens elsewhere or none. Postgres reads every one of those as
 * the same UUID, so a core route that hands the ref to the database finds that row. Null for
 * anything else, a task identifier such as `PAP-17` included.
 */
export function toCanonicalUuid(ref: string): string | null {
  if (typeof ref !== "string") return null;
  const hex = ref.replace(/[{}-]/g, "");
  if (!HEX32_RE.test(hex)) return null;
  const lower = hex.toLowerCase();
  return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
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

/** What the core's decision says of every row the ref names, for this board actor. */
async function judge(deps: RouteGateDeps, kind: GateKind, req: GateRequest): Promise<Outcome> {
  const ref = text(req.params?.kyoubeRef);
  if (ref === null) return "next";
  let asks: Array<{ action: string; resource: Record<string, unknown> & { companyId: string }; scope?: Record<string, unknown> }>;
  try {
    asks =
      kind === "issue"
        ? (await deps.findIssues(ref)).map(issueDecision)
        : (await deps.findProjects(ref, text(req.params?.kyoubeCompanyId) ?? text(req.query?.companyId))).map((project) => ({
            action: "project:read",
            resource: { type: "project", companyId: project.companyId, projectId: project.id },
          }));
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
 * The gate: `gate(kind, req, res, next)` answers 404 for a board actor's visibility denial, 503 when
 * it could not check where need-to-know may be on, and calls `next()` in every other case. It never
 * rejects, and calls `next` at most once.
 */
export function routeGate(deps: RouteGateDeps): (kind: GateKind, req: GateRequest, res: GateResponse, next: GateNext) => Promise<void> {
  return async (kind, req, res, next) => {
    let outcome: Outcome = "next";
    try {
      if (req?.actor?.type === "board") outcome = await judge(deps, kind, req);
    } catch (error) {
      // judge catches its own failures; this is only for one it did not foresee.
      report(deps, error);
      outcome = "unavailable";
    }
    if (outcome === "hidden") {
      res.status(404).json(GATE_NOT_FOUND[kind] ?? GATE_NOT_FOUND.issue);
      return;
    }
    if (outcome === "unavailable") {
      res.status(503).json(GATE_UNAVAILABLE);
      return;
    }
    next();
  };
}

/** What the core hands over: drizzle, its two tables, `eq`, and its project shortname resolver. */
export interface CoreLookupInput {
  db: any;
  tables: { issues: any; projects: any };
  ops: { eq: any };
  /** projectService(db).resolveByReference; without it a project shortname finds nothing. */
  resolveProjectReference?: (companyId: string, reference: string) => Promise<{ project: { id: string; companyId: string } | null; ambiguous?: boolean } | null>;
}

/**
 * The two lookups over the core's database, as the core's own routes resolve a ref. A ref is looked
 * up in every way the core may read it: by id when it is a UUID in any spelling (the core passes a
 * ref it cannot resolve on to its handlers, and Postgres reads any spelling), and, as before, by
 * identifier or shortname when it is not a UUID in the canonical form.
 */
export function coreLookups({ db, tables: { issues, projects }, ops: { eq }, resolveProjectReference }: CoreLookupInput): Pick<RouteGateDeps, "findIssues" | "findProjects"> {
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
  };
}
