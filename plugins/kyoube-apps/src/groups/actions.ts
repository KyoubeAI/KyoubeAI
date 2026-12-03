import type { PluginContext } from "@paperclipai/plugin-sdk";
import { str, type RegisterAction } from "../action-runtime.js";
import type { AppService } from "../apps/service.js";
import type { DataService } from "../data/service.js";
import { levelSource } from "./levels.js";
import type { GroupService } from "./service.js";

export interface GroupActionDeps {
  groupService: GroupService;
  dataService: DataService;
  appService: AppService;
}

/** The Groups settings page's actions (docs/groups.md), and the Data access page's people table. */
export function registerGroupActions(ctx: PluginContext, action: RegisterAction, deps: GroupActionDeps): void {
  const { groupService, dataService, appService } = deps;
  action("groups.list", (c, a) => groupService.list(c, a));
  action("groups.save", (c, a, p) => groupService.save(c, a, p.group));
  action("groups.delete", (c, a, p) => groupService.remove(c, a, str(p, "id")));
  action("groups.set_visibility", (c, a, p) => groupService.setVisibilityMode(c, a, p.mode));
  // What the pickers offer: company members, agents, live apps and projects. Same gate as the list.
  // Member rows carry ids and roles only (no name or email), so the pickers show ids.
  action("groups.options", async (c, a) => {
    await groupService.assertManager(c, a);
    const [members, agents, appList, projects] = await Promise.all([
      ctx.access.members.list({ companyId: c }), ctx.agents.list({ companyId: c }), appService.list(c, a), ctx.projects.list({ companyId: c }),
    ]);
    return {
      members: members.filter((m) => m.principalType === "user" && m.status === "active").map((m) => ({ id: m.principalId, role: m.membershipRole })),
      agents: agents.filter((agent) => agent.status !== "terminated").map((agent) => ({ id: agent.id, name: agent.name })),
      apps: appList.filter((app) => app.status !== "archived").map((app) => ({ id: app.id, name: app.name, icon: app.icon })),
      projects: projects.filter((project) => project.archivedAt == null).map((project) => ({ id: project.id, name: project.name })),
    };
  });
  // The Data access page's people table: each active member's effective level and where it comes from.
  // The levels take their group levels from the groups loaded here, the ones each source names,
  // rather than reading each person's groups again.
  action("groups.people_levels", async (c, a) => {
    await dataService.assertAdmin(c, a);
    const members = (await ctx.access.members.list({ companyId: c })).filter((m) => m.principalType === "user" && m.status === "active");
    const all = await groupService.list(c, a);
    const levels = await dataService.peopleLevels(c, members.map((m) => m.principalId), all.groups);
    return members.map((m) => {
      const levelled = all.groups.filter((g) => g.dataLevel && g.members.includes(m.principalId)).map((g) => g.name);
      return { userId: m.principalId, role: m.membershipRole, level: levels.get(m.principalId)!, source: levelSource(m.membershipRole, levelled) };
    });
  });
}
