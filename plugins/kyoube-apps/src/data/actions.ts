import type { PluginContext } from "@paperclipai/plugin-sdk";
import { str, type Params, type RegisterAction } from "../action-runtime.js";
import { guardFrom } from "../decisions/guardrail.js";
import type { SkillInstaller } from "../skills/install.js";
import { parseLevel, type DataActor } from "./permissions.js";
import type { DataService } from "./service.js";

export interface DataActionDeps {
  dataService: DataService;
  skills: SkillInstaller;
}

/** The Data pages' reads and actions, and the Data-access page's. */
export function registerDataActions(ctx: PluginContext, action: RegisterAction, deps: DataActionDeps): void {
  const { dataService, skills } = deps;

  // ---- UI reads (company scope is host-authorised; reads need only member access) ----
  // Ruling P2-R10, as corrected by P2-R29: `params.userId` here is
  // client-supplied, not host-authenticated. Upstream's `bridge/data` route
  // passes `body.params` straight through and merges only `companyId` into
  // it (verified against 2026.831.1 `server/src/routes/plugins.ts`; the SDK's
  // `handleGetData` merges only `companyId` and `renderEnvironment`) — unlike
  // the action path, which derives a trusted actor from the signed-in user.
  // Reads are safe regardless: the host's `assertCompanyAccess` gates company
  // membership before a read reaches this worker, and every read bridge needs
  // no more than `read`, which every member holds. The level this actor
  // resolves to is therefore advisory — `data.access` reports what the named
  // user may do, it does not authorise the caller — so never expose anything
  // above `read` through a data read. Every mutation and schema change takes
  // its actor from the host-authenticated action context (`actorFromAction`).
  const readActor = (params: Params): DataActor => ({ kind: "user", id: typeof params.userId === "string" ? params.userId : null, runId: null });
  ctx.data.register("data.tables", async (params) => dataService.listTables(str(params, "companyId"), readActor(params)));
  ctx.data.register("data.table", async (params) => dataService.describeTable(str(params, "companyId"), readActor(params), str(params, "table")));
  ctx.data.register("data.rows", async (params) => dataService.query(str(params, "companyId"), readActor(params), str(params, "table"), {
    where: params.where, orderBy: params.orderBy as never, limit: params.limit as number | undefined, offset: params.offset as number | undefined,
  }));
  ctx.data.register("data.count", async (params) => ({ count: await dataService.count(str(params, "companyId"), readActor(params), str(params, "table"), params.where) }));
  ctx.data.register("data.ai_cells", async (params) => dataService.aiCells(str(params, "companyId"), readActor(params), str(params, "table"),
    Array.isArray(params.rowIds) ? params.rowIds.filter((id): id is string => typeof id === "string") : []));
  ctx.data.register("data.access", async (params) => {
    const companyId = str(params, "companyId");
    const access = await dataService.myAccess(companyId, readActor(params));
    // The sidebar asks this for every company a person opens, and the host
    // scopes the read to that company — the first such visit is also the
    // first chance to put the Kyoube skills into a company that predates the
    // worker (see `SkillInstaller.ensureOnce`). Awaited, not fired and forgotten: the
    // host only lets the reconcile through while this invocation is open.
    await skills.ensureOnce(companyId);
    return access;
  });

  // ---- UI actions ----
  action("data.create_table", (c, a, p) => dataService.createTable(c, a, { name: str(p, "name"), displayName: p.displayName as string | undefined, description: p.description as string | undefined, fields: Array.isArray(p.fields) ? p.fields : [] }));
  action("data.add_field", (c, a, p) => dataService.addField(c, a, str(p, "table"), p.field));
  action("data.update_field", (c, a, p) => dataService.updateField(c, a, str(p, "table"), str(p, "field"), { displayName: p.displayName as string | undefined, description: p.description as string | null | undefined, required: p.required as boolean | undefined, choices: p.choices as string[] | undefined, decision: p.decision }));
  action("data.remove_field", (c, a, p) => dataService.removeField(c, a, str(p, "table"), str(p, "field"), guardFrom(p)));
  action("data.drop_table", (c, a, p) => dataService.dropTable(c, a, str(p, "table"), guardFrom(p)));
  action("data.rename_table", (c, a, p) => dataService.renameTable(c, a, str(p, "table"), str(p, "newName"), guardFrom(p)));
  action("data.refill_ai_column", (c, a, p) => dataService.refillAiColumn(c, a, str(p, "table"), str(p, "field")));
  action("data.insert", (c, a, p) => dataService.insert(c, a, str(p, "table"), Array.isArray(p.rows) ? p.rows : []));
  action("data.update", (c, a, p) => dataService.update(c, a, str(p, "table"), { ids: p.ids as string[] | undefined, where: p.where }, (p.patch ?? {}) as Record<string, unknown>, undefined, guardFrom(p)));
  action("data.delete", (c, a, p) => dataService.delete(c, a, str(p, "table"), { ids: p.ids as string[] | undefined, where: p.where }, undefined, guardFrom(p)));
  action("data.sql_select", (c, a, p) => dataService.sqlSelect(c, a, str(p, "sql"), Array.isArray(p.params) ? p.params : [], { caller: "host" }));
  action("data.grants", async (c, a) => {
    const [settings, grants, agents] = await Promise.all([dataService.getSettings(c, a), dataService.listAgentGrants(c, a), ctx.agents.list({ companyId: c })]);
    return { settings, grants, agents: agents.map((agent) => ({ id: agent.id, name: agent.name, status: agent.status })) };
  });
  action("data.set_agent_grant", (c, a, p) => dataService.setAgentGrant(c, a, str(p, "agentId"), parseLevel(p.level)));
  action("data.set_settings", (c, a, p) => dataService.setSettings(c, a, { defaultAgentLevel: p.defaultAgentLevel === undefined ? undefined : parseLevel(p.defaultAgentLevel), hardDelete: p.hardDelete as boolean | undefined }));
  // The Data-access page's button: the admin gate, the company's schema, then the skills.
  action("data.setup_company", async (c, a) => {
    await dataService.getSettings(c, a); // admin gate
    await dataService.scope(c);
    const result = await skills.install(c);
    skills.installed.add(c);
    return result;
  });
}
