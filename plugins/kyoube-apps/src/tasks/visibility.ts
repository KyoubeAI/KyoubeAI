// Need-to-know for the tasks an app started (SECURITY.md, Visibility, "an app's tasks are filtered
// by the plugin"). The plugin reads tasks through the host as itself, so the core's filtering never
// reaches what it answers: this asks the same question the core and the other plugins ask, through
// the same @kyoube/visibility rule (`isRestricted`, then `taskVisible` over the task and its
// parents, as notify's `canReadTask` does), over the policy files the plugin's own writer writes and
// the core reads.
import { isRestricted, MAX_ANCESTORS, taskVisible, type PolicyReader, type PolicyState, type TaskFacts } from "@kyoube/visibility";
import type { DataActor } from "../data/permissions.js";

/** The columns of an issue the rule judges, as the host returns them (`conversationUserId` is optional in core 2026.1117.0). */
export interface IssueFacts {
  id: string;
  projectId?: string | null;
  parentId?: string | null;
  createdByUserId?: string | null;
  assigneeUserId?: string | null;
  responsibleUserId?: string | null;
  conversationUserId?: string | null;
}

/**
 * What one request's person may read of an app's tasks, decided once per request: every task
 * (need-to-know does not hold them back); none (a caller that is not a person, or a person with no
 * id: no later request answers otherwise); undecided (they are or may be restricted and their
 * company's policy or their role could not be read just now: ask again); or those `readable` says
 * yes to. `readable` takes the task's issue as the host returned it and rejects when a parent
 * cannot be read, so the caller decides what a failure answers.
 */
export type TaskAudience =
  | { sees: "all" }
  | { sees: "none" }
  | { sees: "undecided" }
  | { sees: "involved"; readable(issue: IssueFacts): Promise<boolean> };

export interface TaskVisibilityDeps {
  reader: PolicyReader;
  /** The person's company role, lower-cased (the plugin's RoleResolver), or null without one. */
  resolveUserRole(companyId: string, userId: string): Promise<string | null>;
  /** `ctx.issues.get`, for a task's parents. */
  getIssue(issueId: string, companyId: string): Promise<IssueFacts | null>;
  /** Operator log: ids only. */
  log?(message: string, meta: Record<string, unknown>): void;
}

export interface TaskVisibility {
  /** Never rejects. */
  audience(companyId: string, viewer: DataActor): Promise<TaskAudience>;
}

const ALL: TaskAudience = { sees: "all" };
const NONE: TaskAudience = { sees: "none" };
const UNDECIDED: TaskAudience = { sees: "undecided" };

/** The host's issue as the rule's facts: a column it leaves out counts as empty, as in the core. */
function factsOf(issue: IssueFacts): TaskFacts {
  return {
    id: issue.id,
    projectId: issue.projectId ?? null,
    parentId: issue.parentId ?? null,
    createdByUserId: issue.createdByUserId ?? null,
    assigneeUserId: issue.assigneeUserId ?? null,
    responsibleUserId: issue.responsibleUserId ?? null,
    conversationUserId: issue.conversationUserId ?? null,
  };
}

export function createTaskVisibility(deps: TaskVisibilityDeps): TaskVisibility {
  const log = (message: string, meta: Record<string, unknown>) => {
    try { deps.log?.(message, meta); } catch { /* the operator log is best effort */ }
  };

  return {
    async audience(companyId, viewer) {
      // Need-to-know judges people: an agent reads every task, as before. Any other kind of caller
      // (no handler passes one) sees nothing, so a new caller cannot skip the check by its kind.
      if (viewer.kind === "agent") return ALL;
      if (viewer.kind !== "user") return NONE;
      let state: PolicyState;
      try {
        state = await deps.reader.read(companyId);
      } catch (error) {
        // What the loader itself answers for a policy it cannot read: owners and admins are never
        // locked out, anyone else is undecided. Never open.
        log("visibility policy unreadable; app tasks are held back from restricted people", { companyId, error: String(error) });
        state = { state: "closed", reason: "policy read failed" };
      }
      if (state.state === "open") return ALL;
      const userId = viewer.id;
      if (typeof userId !== "string" || userId === "") return NONE;
      let role: string | null;
      try {
        role = await deps.resolveUserRole(companyId, userId);
      } catch (error) {
        log("company role unreadable; app tasks are held back from this person", { companyId, userId, error: String(error) });
        return UNDECIDED;
      }
      const person = { userId, role };
      const restricted = isRestricted(state, person);
      if (restricted === false) return ALL;
      if (restricted === "closed" || state.state !== "need_to_know") return UNDECIDED;
      const { policy } = state;
      // Each issue is read at most once per request, whether as a task or as a parent.
      const known = new Map<string, Promise<IssueFacts | null>>();
      const issue = (id: string): Promise<IssueFacts | null> => {
        let found = known.get(id);
        if (!found) {
          found = deps.getIssue(id, companyId);
          known.set(id, found);
        }
        return found;
      };
      return {
        sees: "involved",
        async readable(head) {
          if (!known.has(head.id)) known.set(head.id, Promise.resolve(head));
          // The task, then its parents, at most MAX_ANCESTORS of them; a missing parent or a
          // repeated id ends the walk (notify's canReadTask, the core's `visible`). A parent is
          // read only when the person is in nothing below it.
          const chain: TaskFacts[] = [factsOf(head)];
          const seen = new Set<string>([head.id]);
          while (!taskVisible(policy, person, chain)) {
            const parentId = chain[chain.length - 1]!.parentId;
            if (parentId === null || chain.length > MAX_ANCESTORS || seen.has(parentId)) return false;
            const parent = await issue(parentId);
            if (parent === null) return false;
            seen.add(parentId);
            chain.push(factsOf(parent));
          }
          return true;
        },
      };
    },
  };
}
