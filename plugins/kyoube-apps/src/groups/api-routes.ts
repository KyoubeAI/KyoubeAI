import type { PluginApiRequestInput, PluginApiResponse, PluginApiRouteDeclaration } from "@paperclipai/plugin-sdk";
import { z } from "zod";
import { route } from "../api-routes.js";
import { DataError } from "../data/errors.js";
import { isManagerRole } from "./levels.js";
import type { GroupService } from "./service.js";

/**
 * `kyoube agent-rules --watch` reads agent access and reports each sync (docs/groups.md). Declared
 * `auth: "board"`, which the host grants every signed-in person, so the handler also requires the
 * kyoube CLI's rules token in the body (ruling R18) or a company owner or admin, read fresh from the
 * core (ruling R13). Both are POST, so the token never sits in a URL.
 */
export const GROUP_API_ROUTES: PluginApiRouteDeclaration[] = [
  route("groups.agent_access", "POST", "/groups/agent-access", "board"),
  route("groups.sync_report", "POST", "/groups/sync-report", "board"),
];

export interface GroupRouteHosts {
  /** The people whose group memberships are kept: every member not archived (see keptMemberIds). */
  listUserIds(companyId: string): Promise<Set<string>>;
  /** The agents whose group memberships are kept, or null when the listing may be incomplete (see liveAgentIds). */
  listAgentIds(companyId: string): Promise<Set<string> | null>;
  /** The caller's company role, read fresh from the core (never the 30 s cache). */
  resolveRoleFresh(companyId: string, userId: string): Promise<string | null>;
  /** Whether the body's `rulesToken` is the kyoube CLI's token (src/groups/rules-token.ts). */
  rulesTokenMatches(presented: unknown): Promise<boolean>;
}

export const FORBIDDEN_MESSAGE = "forbidden: the kyoube CLI's rules token or a company owner or admin is required";
const FORBIDDEN = { error: FORBIDDEN_MESSAGE, code: "forbidden" } as const;

interface MembersListing {
  list(input: { companyId: string; includeArchived?: boolean }): Promise<Array<{ principalType: string; principalId: string; status: string }>>;
}

/**
 * The people whose group memberships survive a prune (ruling R14): every user member who is not
 * archived. Pending and suspended members keep their groups, so a lowered data level is still in
 * force when they are active again; archived members and people gone from the company are pruned.
 */
export async function keptMemberIds(members: MembersListing, companyId: string): Promise<Set<string>> {
  const rows = await members.list({ companyId, includeArchived: true });
  return new Set(rows.filter((m) => m.principalType === "user" && m.status !== "archived").map((m) => m.principalId));
}

interface AgentsListing {
  list(input: { companyId: string; limit?: number; offset?: number }): Promise<Array<{ id: string; status: string }>>;
}

/**
 * The agents whose group memberships survive a prune: every agent not terminated, or null when the
 * listing may be incomplete, and then no agent is pruned. An agent missing here would leave every
 * group, and an agent in no group is open to everyone.
 *
 * The core (2026.1023.0 and 2026.1117.0) answers `agents.list` without a limit with every agent of
 * the company, from one query; it has no default page size and no maximum. The listing is believed
 * only when nothing lies past its end, so a core that began to cut it at a page size makes the prune
 * wait instead of opening agents. It is not read in offset pages: the core's query has no order, and
 * an agent updated between two pages (any run does that) can move from one to the other unseen.
 */
export async function liveAgentIds(agents: AgentsListing, companyId: string): Promise<Set<string> | null> {
  const rows = await agents.list({ companyId });
  const beyond = await agents.list({ companyId, offset: rows.length, limit: 1 });
  if (beyond.length > 0) return null;
  return new Set(rows.filter((agent) => agent.status !== "terminated").map((agent) => agent.id));
}

const report = z.object({ syncedAt: z.iso.datetime(), error: z.string().max(2000).nullable() });

export async function handleGroupsApiRequest(
  service: Pick<GroupService, "agentAccess" | "recordSync">,
  input: PluginApiRequestInput,
  hosts: GroupRouteHosts,
  log?: (message: string, meta?: Record<string, unknown>) => void,
): Promise<PluginApiResponse | null> {
  if (!input.routeKey.startsWith("groups.")) return null;
  // Declared `auth: "board"`, which the host enforces; checked again so a mis-declared route could
  // never let an agent read who may assign which agent.
  if (input.actor.actorType === "agent") return { status: 403, body: { error: "forbidden: board access required", code: "forbidden" } };
  try {
    // "board" admits every signed-in person. Only the kyoube CLI, by its rules token (ruling R18), or
    // an owner or admin, by a fresh role read (ruling R13), may read the membership map or record a
    // sync; checked before any work.
    if (!(await hosts.rulesTokenMatches((input.body as { rulesToken?: unknown } | null | undefined)?.rulesToken))) {
      const userId = input.actor.userId ?? input.actor.actorId;
      if (input.actor.actorType !== "user" || !userId || !isManagerRole(await hosts.resolveRoleFresh(input.companyId, userId))) {
        return { status: 403, body: { ...FORBIDDEN } };
      }
    }
    if (input.routeKey === "groups.agent_access") {
      const [userIds, agentIds] = await Promise.all([hosts.listUserIds(input.companyId), hosts.listAgentIds(input.companyId)]);
      if (agentIds === null) log?.("groups: the agent listing may be incomplete, so no agent was pruned", { companyId: input.companyId });
      return { status: 200, body: { agents: await service.agentAccess(input.companyId, { userIds, agentIds }) } };
    }
    if (input.routeKey === "groups.sync_report") {
      const parsed = report.safeParse(input.body ?? {});
      if (!parsed.success) return { status: 400, body: { error: "invalid sync report", code: "invalid" } };
      await service.recordSync(input.companyId, parsed.data);
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: `unknown route ${input.routeKey}`, code: "not_found" } };
  } catch (error) {
    if (error instanceof DataError) return { status: error.code === "invalid" ? 400 : 500, body: { error: error.message, code: error.code } };
    log?.("groups api request failed", { routeKey: input.routeKey, companyId: input.companyId, error: String(error) });
    return { status: 500, body: { error: "error: internal error", code: "error" } };
  }
}
