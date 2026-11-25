// The need-to-know decision: who is restricted, and which work objects a restricted person
// may see. Pure functions over the compiled policy. No dependencies on purpose: this file is
// bundled into the core's dependency-free decision module.

import type { CompanyPolicy } from "./policy.js";

/** What the loader knows about a company: open, need-to-know with its policy, or unreadable. */
export type PolicyState = { state: "open" } | { state: "need_to_know"; policy: CompanyPolicy } | { state: "closed"; reason: string };

export interface Person {
  userId: string;
  /** The person's membership role in the company, if they have one. */
  role: string | null;
  instanceAdmin?: boolean;
}

/** Roles that always see everything in their company. */
export const MANAGER_ROLES: ReadonlySet<string> = new Set(["owner", "admin"]);

export function isManager(role: string | null): boolean {
  return role !== null && MANAGER_ROLES.has(role.toLowerCase());
}

/**
 * False when the person sees everything (open company, manager, instance admin, sees-all group),
 * true when need-to-know applies, "closed" when the policy could not be read and the person is
 * not a manager (managers and instance admins are never locked out by a broken policy).
 */
export function isRestricted(state: PolicyState, person: Person): false | true | "closed" {
  if (state.state === "open") return false;
  if (person.instanceAdmin === true || isManager(person.role)) return false;
  if (state.state === "closed") return "closed";
  return !state.policy.seesAll.includes(person.userId);
}

/** One work object, with the columns that say who is involved in it. */
export interface TaskFacts {
  id: string;
  projectId: string | null;
  parentId: string | null;
  createdByUserId: string | null;
  assigneeUserId: string | null;
  responsibleUserId: string | null;
  conversationUserId: string | null;
}

/** How many parents above a task count towards its visibility. */
export const MAX_ANCESTORS = 20;

/**
 * A person without a user id (null, undefined, empty) matches nothing. The type says `string`, but the
 * core's plain-JS patch calls this bundle, and a null id would otherwise equal every null column.
 */
function hasUserId(person: Person): boolean {
  return typeof person.userId === "string" && person.userId !== "";
}

/** True iff a group the person is in includes the project. */
export function projectVisible(policy: CompanyPolicy, person: Person, projectId: string | null): boolean {
  if (!hasUserId(person) || projectId === null || !Object.hasOwn(policy.projects, projectId)) return false;
  return policy.projects[projectId]?.includes(person.userId) ?? false;
}

/** True when the person made, holds, answers for or talks in the task, or can see its project. */
export function involved(policy: CompanyPolicy, person: Person, facts: TaskFacts): boolean {
  if (!hasUserId(person)) return false;
  return (
    facts.createdByUserId === person.userId ||
    facts.assigneeUserId === person.userId ||
    facts.responsibleUserId === person.userId ||
    facts.conversationUserId === person.userId ||
    projectVisible(policy, person, facts.projectId)
  );
}

/**
 * `chain[0]` is the task, then its parent, its grandparent and so on. Visible when the person is
 * involved in the task or in any of its first MAX_ANCESTORS ancestors. A repeated id is a cycle
 * and ends the walk.
 */
export function taskVisible(policy: CompanyPolicy, person: Person, chain: TaskFacts[]): boolean {
  const seen = new Set<string>();
  for (const facts of chain.slice(0, MAX_ANCESTORS + 1)) {
    if (seen.has(facts.id)) return false;
    seen.add(facts.id);
    if (involved(policy, person, facts)) return true;
  }
  return false;
}

/**
 * The authorization actions need-to-know applies to. Every other action passes through. The two
 * audits are company-wide pages that show hidden tasks' content, so a restricted person is refused
 * them as company scope is: `audit:view_agent_actions` (operators have it by default) alone opens
 * GET /companies/:id/audit/agent-actions and its CSV (routes/activity.js:111, asked through
 * access.canUser), which list agent actions with the task's identifier and title and a comment
 * excerpt; `tools:view_audit` (operators too) opens GET /tool-gateway/audit (routes/tool-gateway.js:685,
 * assertBoardPermission and so access.canUser), with every tool call's argument and result summaries.
 * The copy in docker/core-patches/patches.mjs (visibility-board-decide) must match.
 */
export const COVERED_ACTIONS = ["issue:read", "issue:comment", "issue:mutate", "project:read", "company_scope:read", "tasks:assign", "audit:view_agent_actions", "tools:view_audit"] as const;

/**
 * The pinned core's other actions (its services/authorization.js), each left to the core's own rules
 * on purpose, for the reason beside it. tests/decide.spec.ts fails on an action of the pinned core
 * that is in none of COVERED_ACTIONS, this list and UNCLASSIFIED.
 */
export const UNCOVERED_BY_DESIGN = [
  // An agent's name, role and status are visible to every member (SECURITY.md, "Residual: agents are visible").
  "agent:read",
  // Its resource is an agent, which need-to-know does not restrict; a retried run's task is checked with issue:comment.
  "agent:wake",
  // Agent configuration, under the core's own grants; agents are not restricted.
  "agent_config:read",
  // Agent configuration, under the core's own grants; agents are not restricted.
  "agent_config:update",
  // Agent configuration, under the core's own grants; agents are not restricted.
  "agent_instructions:update",
  // A grant key behind agent_config:update and agent_instructions:update, not a work object.
  "agents:configure",
  // Creating and testing agents is company-wide, under the core's own grant; not a work object.
  "agents:create",
  // A grant key behind agent configuration changes, not a work object.
  "agents:suggest-changes",
  // The pinned core never asks it: only its role defaults name it (services/company-member-roles.js).
  "environments:manage",
  // Join requests, their approval and the badge that counts them (routes/access.js, sidebar-badges.js): memberships, not work objects; owner and admin only by default.
  "joins:approve",
  // The pinned core never asks it: only role and new-agent default grants name it (company-member-roles.js, lib/agent-permissions.js).
  "tools:manage_profiles",
  // Invites (routes/access.js): no work content, and an invited role carrying joins:approve or users:manage_permissions needs them, so an operator invites only people need-to-know restricts too.
  "users:invite",
  // Member roles and grants (routes/access.js /members): no work content; deciding who is restricted is this key's job, owner only by default.
  "users:manage_permissions",
  // A company-wide gate; each queue item behind it is checked with issue:read or company_scope:read (canReadDecisionSource).
  "decision_queue:manage",
  // A company-wide gate; each queue item behind it is checked with issue:read or company_scope:read (canReadDecisionSource).
  "decision_queue:read",
  // A company-wide gate; each item it triages is checked with issue:read or company_scope:read (canReadDecisionSource).
  "decision_triage:manage",
  // The core asks it only with an agent as the actor (routes/issues.js resolveInboxArchiveTarget answers a person with their own user id first), and need-to-know judges people.
  "inbox:manage",
  // Company secrets, not a work object.
  "secrets:propose",
  // Company secrets, not a work object.
  "secrets:read",
  // Skill configuration, under the core's own grants; not a work object.
  "skill_config:update",
  // A grant key behind skill_config:update, not a work object.
  "skills:create",
  // A grant key behind skill_config:update, not a work object.
  "skills:suggest-changes",
  // A grant key that narrows tasks:assign (covered); the core never asks it as an action.
  "tasks:assign_scope",
  // The core asks it only with an agent as the actor (routes/issues.js), and need-to-know judges people.
  "tasks:manage_active_checkouts",
] as const;

/**
 * Actions of the pinned core not yet judged either way. The test reports each without failing, so
 * the gap stays visible until it is moved to COVERED_ACTIONS or UNCOVERED_BY_DESIGN.
 *
 * - `runtime:manage` (resource: the company; viewers never have it) starts and stops a workspace's
 *   runtime services and changes an execution workspace. Its routes under /issues/:id and
 *   /projects/:id are behind the route gate, but /execution-workspaces/:id/… are not, and there a
 *   person is checked only for it, company membership and the core's own private-task condition;
 *   so an operator who has the execution workspace id of a hidden task can act on that workspace.
 *   Whether to cover it, gate those routes or list a residual is the owner's call.
 * - `pipelines:write` (resource: the company; operators have it by default) writes pipelines,
 *   stages, cases and their documents (routes/pipelines.js). The pipeline and case reads behind it
 *   check company membership only; every GET under /cases/:caseId, GET /pipelines/:id/cases and GET
 *   /companies/:id/pipelines-attention and /case-events, which show linked tasks' rows, identifiers,
 *   titles, statuses and output previews, are refused to a restricted person by the route gate.
 *   Opening a case's conversation (POST /cases/:caseId/open-conversation, any member but a viewer)
 *   still hands back the linked task it talks in, or a new one with the case's output summaries (a
 *   residual in SECURITY.md; pipelines are gone from core 2026.1117.0).
 * - `tools:admin`, `tools:manage_runtime`, `tools:use` and `tools:manage_connections` (operators
 *   have each by default) run the tool gateway, its runtime slots, connection test calls made as an
 *   agent, and chat and AI connections. Most are asked through the grant check
 *   (decidePrincipalGrant), which the decision's patch does not see; that none of these surfaces a
 *   hidden task's content is not verified.
 */
export const UNCLASSIFIED = [
  "runtime:manage",
  "pipelines:write",
  "tools:admin",
  "tools:manage_runtime",
  "tools:use",
  "tools:manage_connections",
] as const;

export function isCoveredAction(action: string): boolean {
  return (COVERED_ACTIONS as readonly string[]).includes(action);
}

export const MESSAGES = {
  hidden: "This is outside what you can see in this company. Ask an owner or admin to add you to a group that includes it.",
  closed: "KyoubeAI could not read this company's visibility policy, so this is refused. An instance admin can run kyoube doctor to see why.",
} as const;

export type Denial = { reason: "deny_kyoube_visibility" | "deny_kyoube_visibility_unavailable"; explanation: string };

export const HIDDEN: Denial = { reason: "deny_kyoube_visibility", explanation: MESSAGES.hidden };
export const CLOSED: Denial = { reason: "deny_kyoube_visibility_unavailable", explanation: MESSAGES.closed };

/** The members need-to-know (or a closed policy) holds back, in input order. */
export function restrictedPeople(state: PolicyState, members: Array<{ userId: string; role: string | null }>): Array<{ userId: string; role: string | null }> {
  return members.filter((member) => isRestricted(state, member) !== false);
}
