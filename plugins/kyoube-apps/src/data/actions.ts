import type { PluginContext } from "@paperclipai/plugin-sdk";
import { str, type Params, type RegisterAction } from "../action-runtime.js";
import { parseBody } from "../api-routes.js";
import { guardFrom } from "../decisions/guardrail.js";
import type { SkillInstaller } from "../skills/install.js";
import { parseLevel, type DataActor } from "./permissions.js";
import type { DataService } from "./service.js";

export interface DataActionDeps {
  dataService: DataService;
  skills: SkillInstaller;
}

/**
 * The Data pages' reads and actions, and the Data-access page's. A read or action that a data
 * route also serves takes its params as that route does: the table (and the field) by name, the
 * rest through the route's body schema, which is its data tool's own (api-routes.ts, `parseBody`),
 * so a param of the wrong type is refused as `invalid` before the service is reached. The host's
 * own keys (`companyId`, `userId`, the page's `q`) are not part of any schema and go no further.
 */
const parsed = <K extends Parameters<typeof parseBody>[0]>(key: K, p: Params) => parseBody(key, p, "params");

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
  ctx.data.register("data.rows", async (p) => {
    const [companyId, table] = [str(p, "companyId"), str(p, "table")];
    const b = parsed("rows.query", p);
    return dataService.query(companyId, readActor(p), table, { where: b.where, orderBy: b.orderBy, limit: b.limit, offset: b.offset, fields: b.fields });
  });
  ctx.data.register("data.count", async (p) => {
    const [companyId, table] = [str(p, "companyId"), str(p, "table")];
    return { count: await dataService.count(companyId, readActor(p), table, parsed("rows.count", p).where) };
  });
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
  action("data.create_table", (c, a, p) => {
    const b = parsed("tables.create", p);
    return dataService.createTable(c, a, { name: b.name, displayName: b.displayName, description: b.description, fields: b.fields });
  });
  action("data.add_field", (c, a, p) => {
    const table = str(p, "table");
    return dataService.addField(c, a, table, parsed("fields.add", p).field);
  });
  action("data.update_field", (c, a, p) => {
    const [table, field] = [str(p, "table"), str(p, "field")];
    const b = parsed("fields.update", p);
    return dataService.updateField(c, a, table, field, { displayName: b.displayName, description: b.description, required: b.required, choices: b.choices, decision: b.decision });
  });
  action("data.remove_field", (c, a, p) => dataService.removeField(c, a, str(p, "table"), str(p, "field"), guardFrom(p)));
  action("data.drop_table", (c, a, p) => dataService.dropTable(c, a, str(p, "table"), guardFrom(p)));
  action("data.rename_table", (c, a, p) => {
    const table = str(p, "table");
    return dataService.renameTable(c, a, table, parsed("tables.rename", p).newName, guardFrom(p));
  });
  action("data.refill_ai_column", (c, a, p) => dataService.refillAiColumn(c, a, str(p, "table"), str(p, "field")));
  action("data.insert", (c, a, p) => {
    const table = str(p, "table");
    return dataService.insert(c, a, table, parsed("rows.insert", p).rows);
  });
  action("data.update", (c, a, p) => {
    const table = str(p, "table");
    const b = parsed("rows.update", p);
    return dataService.update(c, a, table, { ids: b.ids, where: b.where }, b.patch, undefined, guardFrom(p));
  });
  action("data.delete", (c, a, p) => {
    const table = str(p, "table");
    const b = parsed("rows.delete", p);
    return dataService.delete(c, a, table, { ids: b.ids, where: b.where }, undefined, guardFrom(p));
  });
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
