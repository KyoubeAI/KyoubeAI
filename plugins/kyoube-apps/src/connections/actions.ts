import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { RoleResolver } from "@kyoube/plugin-kit/worker";
import { str, type RegisterAction } from "../action-runtime.js";
import { declaredConnections } from "../apps/actions.js";
import type { AppService } from "../apps/service.js";
import { DataError } from "../data/errors.js";
import { levelAllows, type DataActor } from "../data/permissions.js";
import type { DataService } from "../data/service.js";
import { isManagerRole } from "../groups/levels.js";
import type { ConnectionService } from "./service.js";

export interface ConnectionActionDeps {
  appService: AppService;
  dataService: DataService;
  roles: RoleResolver;
  requireConnections: () => ConnectionService;
}

/**
 * The connections admin section's actions, and its app tasks overview: owners and admins, by
 * role, fresh.
 */
export function registerConnectionActions(ctx: PluginContext, action: RegisterAction, deps: ConnectionActionDeps): void {
  const { appService, dataService, roles, requireConnections } = deps;
  const assertConnectionsAdmin = async (c: string, a: DataActor) => {
    if (a.kind !== "user" || !a.id || !isManagerRole(await roles.resolveFresh(c, a.id))) throw new DataError("forbidden", "only company owners and admins manage connections");
  };
  action("connections.status", async (c, a) => {
    await assertConnectionsAdmin(c, a);
    // The apps lookup needs read access to company data; without it the section still shows connections and grants.
    const [status, declared] = await Promise.all([requireConnections().status(c), declaredConnections(appService, c, a).catch(() => [])]);
    const configured = new Set(status.connections.map((row) => row.name));
    const usedBy = (name: string) => declared.filter((row) => row.connections.some((entry) => entry.name === name)).map((row) => ({ slug: row.slug, name: row.name, access: row.connections.find((entry) => entry.name === name)!.access }));
    const missing = [...new Set(declared.flatMap((row) => row.connections.map((entry) => entry.name)))].filter((name) => !configured.has(name)).sort().map((name) => ({ name, apps: usedBy(name) }));
    return { connections: status.connections.map((row) => ({ ...row, apps: usedBy(row.name) })), problems: status.problems, missing };
  });
  // Which apps hand work to which agents: the current version's templates, each with the agent id that
  // version stored at publish (never re-resolved from the name) and whether that agent can take the work.
  action("tasks.overview", async (c, a) => {
    await assertConnectionsAdmin(c, a);
    const rows = await Promise.all((await appService.currentManifests(c, a)).map(async ({ app, version }) => {
      try {
        const templates = Object.entries(version.manifest.tasks ?? {});
        if (templates.length === 0) return null;
        const stored = version.taskAgents ?? {};
        // Each template answers on its own: one that can't be checked never drops the rest of the app.
        const out = await Promise.all(templates.map(async ([key, template]) => {
          const agentId = stored[key] ?? null;
          const agent = agentId ? await ctx.agents.get(agentId, c).catch(() => null) : null;
          const usable = agent !== null && agent.status !== "terminated" && agent.status !== "pending_approval";
          let status: "ready" | "agent_cannot_write" | "agent_missing" = usable ? "ready" : "agent_missing";
          if (usable && template.writes.length > 0) {
            // An agent whose access can't be read can't be confirmed to write.
            const canWrite = await dataService.levelFor(c, { kind: "agent", id: agentId! }).then((level) => levelAllows(level, "write"), () => false);
            if (!canWrite) status = "agent_cannot_write";
          }
          return { key, agentId, agentName: agent?.name ?? null, table: template.table, writes: template.writes, status };
        }));
        return { slug: app.slug, name: app.name, templates: out };
      } catch {
        return null;
      }
    }));
    return rows.filter((row) => row !== null);
  });
  action("connections.grants", async (c, a) => {
    await assertConnectionsAdmin(c, a);
    const [grants, agents] = await Promise.all([requireConnections().listGrants(c, a), ctx.agents.list({ companyId: c })]);
    return { grants, agents: agents.filter((agent) => agent.status !== "terminated").map((agent) => ({ id: agent.id, name: agent.name })) };
  });
  action("connections.set_grant", (c, a, p) => requireConnections().setGrant(c, a, str(p, "agentId"), str(p, "connection"), p.access as never));
}
