import { CoreApiError } from "../src/core-api.js";
import {
  KYOUBE_TOOLS_GALLERY_KEY,
  type KeptToolsCompanies,
  type KeptToolsStore,
  type KyoubeToolsApi,
  type ToolConnectionRow,
  type ToolsAccess,
} from "../src/plugin-tools.js";

/** The tools kyoube.apps' connector offers in these tests; each connection gets its own catalog ids for them. */
export const TOOL_NAMES = ["data_list_tables", "data_query", "data_insert", "data_delete"];

interface Connection {
  id: string;
  companyId: string;
  galleryKey: string;
  status: string;
  enabled: boolean;
  installs: Array<{ targetType: string; targetId: string }>;
  catalog: Array<{ id: string; toolName: string; status: string }>;
  /** Catalog entry ids the connection's `app:<id>` profile includes; null before it is finished. */
  profile: string[] | null;
  askFirst: string[];
}

/**
 * Core 2026.1207.0's tool access as the Kyoube tools see it, for one plugin connector:
 * - a connect makes a draft with its own catalog (new ids, the same tool names) and answers 404
 *   while kyoube.apps is not ready;
 * - a finish writes the connection's profile (the tools it turns on), its ask-first policies
 *   and its installs (who it is for), and makes it active and enabled;
 * - uninstalling kyoube.apps archives every connection of it in every company
 *   (plugin-lifecycle.js unload → retirePluginAppConnections), and while it is not ready the
 *   list leaves its connections out (they count in `hiddenCount`);
 * - with `revive`, a connect brings back the company's most recently archived connection of the
 *   app as a draft, same id, as 1207's connectGalleryApp does (services/tool-access.js:1384-1420,
 *   :1503-1515); without it, a connect makes a new one;
 * - a finish for named agents refuses 422 when any of them is not an agent of the company, as
 *   1207's assertAgentsInCompany does. Purging an agent leaves its installs behind
 *   (tool_connection_installs.target_id has no foreign key), so `seed` may name one that is gone.
 */
export class FakeToolCore implements KyoubeToolsApi {
  connections: Connection[] = [];
  pluginReady = true;
  revive = false;
  calls: string[] = [];
  /** Calls to refuse once each, e.g. "finish c1" or "connect c1"; "list c1" refuses until removed. */
  failOnce = new Set<string>();
  failAlways = new Set<string>();
  /** The agents of each company; purging one is taking it out of here. */
  agents: Record<string, string[]> = { c1: ["a1", "a2"], c2: ["a1", "a2"] };
  /** Where the list and the finish look the agents up; a test can point it elsewhere. */
  agentsOf: (companyId: string) => string[] = (companyId) => this.agents[companyId] ?? [];
  private next = 1;

  private refuse(call: string, route: string): void {
    if (this.failAlways.has(call) || this.failOnce.delete(call)) throw new CoreApiError(500, { error: "boom" }, "boom", route);
  }

  private find(connectionId: string): Connection {
    const connection = this.connections.find((row) => row.id === connectionId);
    if (!connection) throw new CoreApiError(404, { error: "Tool connection not found" }, "Tool connection not found", `GET /api/tool-connections/${connectionId}`);
    return connection;
  }

  /** A connection set up the way a person or the core's legacy-access job leaves it. */
  seed(companyId: string, options: { status?: string; enabled?: boolean; tools?: string[]; askFirst?: string[]; access?: ToolsAccess } = {}): string {
    const id = `k${this.next++}`;
    const catalog = TOOL_NAMES.map((toolName) => ({ id: `${id}-${toolName}`, toolName, status: "active" }));
    const tools = options.tools ?? TOOL_NAMES;
    const access = options.access ?? "all_agents";
    this.connections.push({
      id,
      companyId,
      galleryKey: KYOUBE_TOOLS_GALLERY_KEY,
      status: options.status ?? "active",
      enabled: options.enabled ?? true,
      // A draft has no installs yet: the finish writes them.
      installs: options.status === "draft" ? [] : access === "all_agents" ? [{ targetType: "company", targetId: companyId }] : access.agentIds.map((agentId) => ({ targetType: "agent", targetId: agentId })),
      catalog,
      profile: options.status === "draft" ? null : tools.map((name) => `${id}-${name}`),
      askFirst: (options.askFirst ?? []).map((name) => `${id}-${name}`),
    });
    return id;
  }

  /** `DELETE /api/plugins/:id` on kyoube.apps (soft): every connection of it archived, the plugin gone. */
  uninstallKyoubeApps(): void {
    // The core's removal revokes what a connection gives: its installs and its profile go.
    for (const connection of this.connections) Object.assign(connection, { status: "archived", installs: [], profile: null });
    this.pluginReady = false;
  }

  /** What a company holds of the Kyoube tools now, by tool name, for comparing before and after. */
  live(companyId: string) {
    return this.connections
      .filter((row) => row.companyId === companyId && row.status !== "archived")
      .map((row) => {
        const name = (entryId: string) => row.catalog.find((entry) => entry.id === entryId)?.toolName;
        return {
          status: row.status,
          enabled: row.enabled,
          installs: row.installs,
          tools: (row.profile ?? []).map(name).sort(),
          askFirst: row.askFirst.map(name).sort(),
        };
      });
  }

  async listConnections(companyId: string): Promise<ToolConnectionRow[]> {
    this.calls.push(`list ${companyId}`);
    this.refuse(`list ${companyId}`, `GET /api/companies/${companyId}/tools/connections`);
    return this.connections
      .filter((row) => row.companyId === companyId && this.pluginReady)
      .map((row) => ({ id: row.id, galleryKey: row.galleryKey, status: row.status, enabled: row.enabled, installs: structuredClone(row.installs) }));
  }

  async connect(companyId: string, galleryKey: string, connectionMethodKey: "default") {
    this.calls.push(`connect ${companyId}`);
    const route = `POST /api/companies/${companyId}/tools/apps/connect`;
    if (!this.pluginReady) throw new CoreApiError(404, { error: "Tool app gallery entry not found" }, "Tool app gallery entry not found", route);
    this.refuse(`connect ${companyId}`, route);
    if (galleryKey !== KYOUBE_TOOLS_GALLERY_KEY || connectionMethodKey !== "default") throw new Error("not the Kyoube tools");
    const archived = this.revive ? this.connections.filter((row) => row.companyId === companyId && row.status === "archived").at(-1) : undefined;
    if (archived) {
      Object.assign(archived, { status: "draft", enabled: true, installs: [], profile: null });
      return { connectionId: archived.id };
    }
    const id = `n${this.next++}`;
    this.connections.push({
      id,
      companyId,
      galleryKey,
      status: "draft",
      enabled: true,
      installs: [],
      catalog: TOOL_NAMES.map((toolName) => ({ id: `${id}-${toolName}`, toolName, status: "active" })),
      profile: null,
      askFirst: [],
    });
    return { connectionId: id };
  }

  async listCatalog(connectionId: string) {
    this.calls.push(`catalog ${connectionId}`);
    this.refuse(`catalog ${connectionId}`, `GET /api/tool-connections/${connectionId}/catalog`);
    return structuredClone(this.find(connectionId).catalog);
  }

  async finish(companyId: string, connectionId: string, body: { enabledCatalogEntryIds: string[]; askFirstCatalogEntryIds: string[]; access: ToolsAccess }) {
    this.calls.push(`finish ${companyId} ${connectionId}`);
    this.refuse(`finish ${companyId}`, `POST /api/companies/${companyId}/tools/apps/${connectionId}/finish`);
    const connection = this.find(connectionId);
    if (connection.status === "archived") throw new CoreApiError(409, { error: "Archived app connections cannot be finished" }, "Archived app connections cannot be finished");
    if (body.access !== "all_agents" && body.access.agentIds.some((agentId) => !this.agentsOf(companyId).includes(agentId))) {
      const message = "All app access agent ids must belong to the same company";
      throw new CoreApiError(422, { error: message }, message, `POST /api/companies/${companyId}/tools/apps/${connectionId}/finish`);
    }
    connection.profile = [...new Set([...body.enabledCatalogEntryIds, ...body.askFirstCatalogEntryIds])];
    connection.askFirst = [...body.askFirstCatalogEntryIds];
    connection.installs = body.access === "all_agents"
      ? [{ targetType: "company", targetId: companyId }]
      : body.access.agentIds.map((agentId) => ({ targetType: "agent", targetId: agentId }));
    connection.status = "active";
    connection.enabled = true;
  }

  async listAgents(companyId: string) {
    this.calls.push(`agents ${companyId}`);
    return this.agentsOf(companyId).map((id) => ({ id }));
  }

  async listEnabledEntries(connectionId: string) {
    this.calls.push(`profile ${connectionId}`);
    const profile = this.find(connectionId).profile;
    return profile === null ? null : profile.map((catalogEntryId) => ({ catalogEntryId, toolName: null }));
  }

  async listAskFirst(companyId: string) {
    this.calls.push(`policies ${companyId}`);
    return this.connections
      .filter((row) => row.companyId === companyId)
      .flatMap((row) => row.askFirst.map((catalogEntryId) => ({ connectionId: row.id, catalogEntryId })));
  }

  async updateConnection(connectionId: string, body: { enabled?: false; status?: "disabled" }) {
    this.calls.push(`patch ${connectionId} ${JSON.stringify(body)}`);
    this.refuse(`patch ${connectionId}`, `PATCH /api/tool-connections/${connectionId}`);
    const connection = this.find(connectionId);
    if (body.enabled !== undefined) connection.enabled = body.enabled;
    if (body.status !== undefined) connection.status = body.status;
  }
}

/** A KeptToolsStore in memory, which the store's own tests check against the file. */
export class MemoryKeptStore implements KeptToolsStore {
  companies: KeptToolsCompanies = {};
  edits = 0;
  failEdit = false;
  async read() {
    return structuredClone(this.companies);
  }
  async edit(change: (companies: KeptToolsCompanies) => void) {
    if (this.failEdit) throw new Error("EACCES: permission denied");
    const companies = structuredClone(this.companies);
    change(companies);
    this.companies = companies;
    this.edits += 1;
  }
}
