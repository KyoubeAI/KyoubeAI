import { describe, expect, it } from "vitest";
import { CoreApiError } from "../src/core-api.js";
import {
  ensureKyoubeTools,
  KEPT_STALE_MS,
  keepKyoubeTools,
  KYOUBE_TOOLS_GALLERY_KEY,
  restoreKyoubeTools,
  settleKept,
  type KeptToolsConnection,
  type KyoubeToolsApi,
} from "../src/plugin-tools.js";
import { FakeToolCore, MemoryKeptStore, TOOL_NAMES } from "./fake-tool-core.js";

type Connection = { id: string; galleryKey: string | null; status: string };
type FinishBody = Parameters<KyoubeToolsApi["finish"]>[2];

/**
 * The core as far as the Kyoube tools step sees it: a company's connections (archived ones
 * included, as core 2026.1207.0's list returns them), the gallery's connect, the new
 * connection's catalog and the finish that installs it.
 */
class FakeTools implements KyoubeToolsApi {
  connections: Record<string, Connection[]> = { c1: [] };
  catalog = [
    { id: "e1", status: "active" },
    { id: "e2", status: "active" },
    { id: "e3", status: "quarantined" },
    { id: "e4", status: "removed" },
  ];
  calls: string[] = [];
  finished: Array<{ companyId: string; connectionId: string; body: FinishBody }> = [];
  /** The status connect answers with while kyoube.apps is not installed or not ready. */
  absentStatus: number | null = null;
  connectError: Error | null = null;
  private next = 1;

  async listConnections(companyId: string) {
    this.calls.push(`list ${companyId}`);
    return structuredClone(this.connections[companyId] ?? []);
  }
  async connect(companyId: string, galleryKey: string, connectionMethodKey: "default") {
    this.calls.push(`connect ${companyId} ${galleryKey} ${connectionMethodKey}`);
    const route = `POST /api/companies/${companyId}/tools/apps/connect`;
    if (this.absentStatus) throw new CoreApiError(this.absentStatus, { error: "Tool app gallery entry not found" }, "Tool app gallery entry not found", route);
    if (this.connectError) throw this.connectError;
    const id = `conn-${this.next++}`;
    (this.connections[companyId] ??= []).push({ id, galleryKey, status: "draft" });
    return { connectionId: id };
  }
  async listCatalog(connectionId: string) {
    this.calls.push(`catalog ${connectionId}`);
    return structuredClone(this.catalog);
  }
  async finish(companyId: string, connectionId: string, body: FinishBody) {
    this.calls.push(`finish ${companyId} ${connectionId}`);
    this.finished.push({ companyId, connectionId, body: structuredClone(body) });
    const connection = this.connections[companyId]?.find((row) => row.id === connectionId);
    if (connection) connection.status = "active";
  }
  async listEnabledEntries(): Promise<null> { throw new Error("not used"); }
  async listAskFirst(): Promise<[]> { throw new Error("not used"); }
  async updateConnection(): Promise<void> { throw new Error("not used"); }
  async listAgents(): Promise<[]> { throw new Error("not used"); }
}

describe("KYOUBE_TOOLS_GALLERY_KEY", () => {
  it("is the core's slug for kyoube.apps' implicit connector (pluginAppSlug(\"kyoube.apps\", \"default\"))", () => {
    const hex = Array.from("kyoube.apps", (character) => character.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    expect(KYOUBE_TOOLS_GALLERY_KEY).toBe(`plugin-${hex}-default`);
    expect(KYOUBE_TOOLS_GALLERY_KEY).toBe("plugin-6b796f7562652e61707073-default");
  });
});

describe("ensureKyoubeTools", () => {
  it("connects a company without the Kyoube tools once, company-wide, with every active tool enabled", async () => {
    const api = new FakeTools();
    // Other apps, and a row the core could not name a source for, are not the Kyoube tools.
    api.connections.c1 = [
      { id: "gh", galleryKey: "github", status: "active" },
      { id: "other-plugin", galleryKey: "plugin-6163-default", status: "archived" },
      { id: "link", galleryKey: null, status: "active" },
    ];
    expect(await ensureKyoubeTools(api, "c1")).toBe("connected");
    expect(api.calls).toEqual([
      "list c1",
      `connect c1 ${KYOUBE_TOOLS_GALLERY_KEY} default`,
      "catalog conn-1",
      "finish c1 conn-1",
    ]);
    expect(api.finished).toEqual([
      { companyId: "c1", connectionId: "conn-1", body: { enabledCatalogEntryIds: ["e1", "e2"], askFirstCatalogEntryIds: [], access: "all_agents" } },
    ]);
  });

  for (const status of ["active", "disabled", "draft"]) {
    it(`leaves a company alone that has a ${status} connection of the Kyoube tools`, async () => {
      // active or disabled: set up, perhaps restricted since; draft: the core's own legacy-access
      // job mid-way, or a person's unfinished setup.
      const api = new FakeTools();
      api.connections.c1 = [{ id: "k1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status }];
      expect(await ensureKyoubeTools(api, "c1")).toBe("present");
      expect(api.calls).toEqual(["list c1"]);
      expect(api.finished).toEqual([]);
    });
  }

  it("leaves a company alone whose only connections of the Kyoube tools are archived (someone removed them), and says so", async () => {
    const api = new FakeTools();
    api.connections.c1 = [
      { id: "gh", galleryKey: "github", status: "active" },
      { id: "k1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "archived" },
      { id: "k0", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "archived" },
    ];
    expect(await ensureKyoubeTools(api, "c1")).toBe("removed");
    expect(api.calls).toEqual(["list c1"]);
    expect(api.finished).toEqual([]);
  });

  it("counts a company with a live connection next to an archived one as present", async () => {
    const api = new FakeTools();
    api.connections.c1 = [
      { id: "k1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "archived" },
      { id: "k2", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "disabled" },
    ];
    expect(await ensureKyoubeTools(api, "c1")).toBe("present");
  });

  for (const status of [404, 422]) {
    it(`answers plugin-absent, without throwing, when connect answers ${status} (kyoube.apps not installed or not ready)`, async () => {
      const api = new FakeTools();
      api.absentStatus = status;
      expect(await ensureKyoubeTools(api, "c1")).toBe("plugin-absent");
      expect(api.calls).toEqual(["list c1", `connect c1 ${KYOUBE_TOOLS_GALLERY_KEY} default`]);
      expect(api.finished).toEqual([]);
    });
  }

  it("makes one connection over two passes in a row on a new company", async () => {
    const api = new FakeTools();
    expect(await ensureKyoubeTools(api, "c1")).toBe("connected");
    expect(await ensureKyoubeTools(api, "c1")).toBe("present");
    expect(api.connections.c1).toEqual([{ id: "conn-1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "active" }]);
    expect(api.calls.filter((call) => call.startsWith("connect"))).toHaveLength(1);
    expect(api.finished).toHaveLength(1);
  });

  it("throws any other refusal of connect, so the pass reports it", async () => {
    const api = new FakeTools();
    api.connectError = new CoreApiError(403, { error: "Only connection managers can create organization connections" }, "Only connection managers can create organization connections", "POST /api/companies/c1/tools/apps/connect");
    await expect(ensureKyoubeTools(api, "c1")).rejects.toMatchObject({ status: 403 });
    expect(api.finished).toEqual([]);
  });

  it("says the connection was made but not finished when the catalog or the finish fails after connect", async () => {
    // The next pass sees that connection (a draft) and leaves it, so the failure must say what is left to do.
    for (const fail of ["listCatalog", "finish"] as const) {
      const api = new FakeTools();
      api[fail] = async () => { throw new CoreApiError(500, { error: "boom" }, "boom", fail === "finish" ? "POST /api/companies/c1/tools/apps/conn-1/finish" : "GET /api/tool-connections/conn-1/catalog"); };
      const error = await ensureKyoubeTools(api, "c1").then(() => null, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/^made the Kyoube tools connection conn-1, but could not finish its setup \((POST|GET) \/api\/\S+ → 500: boom\): an owner or admin finishes it in that company under Plugins, Kyoube Data & Apps; until then its agents have no Kyoube tools$/);
      expect(api.connections.c1).toEqual([{ id: "conn-1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "draft" }]);
    }
  });

  it("throws when the connection list cannot be read, and never connects on a guess", async () => {
    const api = new FakeTools();
    api.listConnections = async () => { throw new Error("the core returned an unreadable connection list"); };
    await expect(ensureKyoubeTools(api, "c1")).rejects.toThrow(/unreadable connection list/);
    expect(api.calls).toEqual([]);
  });
});

const KEPT_AT = new Date("2026-12-12T10:00:00.000Z");
const companies = (...ids: string[]) => async () => ids.map((id) => ({ id, name: `Company ${id}` }));

describe("keepKyoubeTools (before kyoube.apps is re-installed, which archives every connection of it)", () => {
  it("keeps each company's live connection: its status, the tools it turns on and asks first about by name, and who it is for", async () => {
    const core = new FakeToolCore();
    const k1 = core.seed("c1", { askFirst: ["data_delete"] });
    const k2 = core.seed("c2", { enabled: false, tools: ["data_list_tables", "data_query"], access: { agentIds: ["a1", "a2"] } });
    const k3 = core.seed("c3", { status: "disabled", tools: ["data_query"] });
    core.seed("c4", { status: "archived" });
    const k5 = core.seed("c5", { status: "draft" });
    const store = new MemoryKeptStore();
    const lines: string[] = [];
    const kept = await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1", "c2", "c3", "c4", "c5", "c6"), now: KEPT_AT, log: (line) => lines.push(line) });
    expect(kept).toBe(4);
    const keptAt = KEPT_AT.toISOString();
    expect(store.companies).toEqual({
      c1: [{ connectionId: k1, keptAt, status: "active", enabled: true, tools: TOOL_NAMES, askFirst: ["data_delete"], access: "all_agents" }],
      c2: [{ connectionId: k2, keptAt, status: "active", enabled: false, tools: ["data_list_tables", "data_query"], askFirst: [], access: { agentIds: ["a1", "a2"] } }],
      c3: [{ connectionId: k3, keptAt, status: "disabled", enabled: true, tools: ["data_query"], askFirst: [], access: "all_agents" }],
      // An unfinished setup comes back unfinished: nothing to turn on, nobody to give it to.
      c5: [{ connectionId: k5, keptAt, status: "draft", enabled: true, tools: [], askFirst: [], access: { agentIds: [] } }],
    });
    expect(lines).toEqual([]);
  });

  it("keeps only the agents the company still has: a purged agent's install, which the core still lists, is left out", async () => {
    const core = new FakeToolCore();
    // a9 was purged; its install stays behind (tool_connection_installs.target_id has no foreign key).
    const k1 = core.seed("c1", { access: { agentIds: ["a1", "a9"] } });
    const k2 = core.seed("c2", { access: { agentIds: ["a9"] } });
    const store = new MemoryKeptStore();
    await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1", "c2"), now: KEPT_AT, log: () => {} });
    expect(store.companies.c1!.map(({ connectionId, access }) => ({ connectionId, access }))).toEqual([{ connectionId: k1, access: { agentIds: ["a1"] } }]);
    expect(store.companies.c2!.map(({ connectionId, access }) => ({ connectionId, access }))).toEqual([{ connectionId: k2, access: { agentIds: [] } }]);
  });

  it("leaves out other apps' connections", async () => {
    const core = new FakeToolCore();
    core.seed("c1");
    core.connections[0]!.galleryKey = "github";
    const store = new MemoryKeptStore();
    expect(await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1"), now: KEPT_AT, log: () => {} })).toBe(0);
    expect(store.companies).toEqual({});
  });

  it("skips a company it cannot read, names it, and keeps the others", async () => {
    const core = new FakeToolCore();
    core.seed("c1");
    const k2 = core.seed("c2");
    core.failAlways.add("list c1");
    const store = new MemoryKeptStore();
    const lines: string[] = [];
    expect(await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1", "c2"), now: KEPT_AT, log: (line) => lines.push(line) })).toBe(1);
    expect(Object.keys(store.companies)).toEqual(["c2"]);
    expect(store.companies.c2![0]!.connectionId).toBe(k2);
    expect(lines).toEqual([
      'kyoube: could not keep the Kyoube tools connection of "Company c1" before re-installing kyoube.apps (GET /api/companies/c1/tools/connections → 500: boom); the re-install removes it, and an owner or admin connects Kyoube Data & Apps there again',
    ]);
  });

  it("skips a company whose connection the core listed without its enabled flag or its installs", async () => {
    const core = new FakeToolCore();
    core.seed("c1");
    const list = core.listConnections.bind(core);
    core.listConnections = async (companyId) => (await list(companyId)).map(({ installs: _installs, ...row }) => row);
    const store = new MemoryKeptStore();
    const lines: string[] = [];
    expect(await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1"), now: KEPT_AT, log: (line) => lines.push(line) })).toBe(0);
    expect(lines[0]).toMatch(/could not keep the Kyoube tools connection of "Company c1" .*listed the Kyoube tools connection k1 without its enabled flag or its installs/);
  });

  it("adds to what is already kept, never keeps a connection twice, and hands the connection a restore is making back to that restore's entry", async () => {
    const core = new FakeToolCore();
    const k1 = core.seed("c1");
    const n9 = core.seed("c1", { status: "draft" });
    const store = new MemoryKeptStore();
    const earlier: KeptToolsConnection = { connectionId: "k0", keptAt: "2026-12-12T09:59:00.000Z", status: "active", enabled: true, tools: ["data_query"], askFirst: [], access: "all_agents", restoring: { connectionId: n9, finished: false } };
    store.companies = { c1: [earlier], c9: [{ ...earlier, connectionId: "k8", restoring: undefined }] };
    delete store.companies.c9![0]!.restoring;
    await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1"), now: KEPT_AT, log: () => {} });
    await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1"), now: KEPT_AT, log: () => {} });
    // The re-install archives the half-made n9 too: the entry now waits for that, with what it kept.
    const { restoring: _restoring, ...rest } = earlier;
    expect(store.companies.c1).toEqual([{ ...rest, connectionId: n9, keptAt: KEPT_AT.toISOString() }, expect.objectContaining({ connectionId: k1 })]);
    expect(store.companies.c9!.map((kept) => kept.connectionId)).toEqual(["k8"]);
  });

  it("throws, so the re-install does not happen, when the companies cannot be listed or the store cannot be written", async () => {
    const core = new FakeToolCore();
    core.seed("c1");
    await expect(keepKyoubeTools(bind(core), new MemoryKeptStore(), { listCompanies: async () => { throw new Error("ECONNRESET"); }, now: KEPT_AT, log: () => {} })).rejects.toThrow("ECONNRESET");
    const store = new MemoryKeptStore();
    store.failEdit = true;
    await expect(keepKyoubeTools(bind(core), store, { listCompanies: companies("c1"), now: KEPT_AT, log: () => {} })).rejects.toThrow("EACCES");
  });
});

/** The core's methods as a plain object, the way the keep step is handed them. */
function bind(core: FakeToolCore): KyoubeToolsApi {
  return {
    listConnections: (companyId) => core.listConnections(companyId),
    connect: (companyId, galleryKey, method) => core.connect(companyId, galleryKey, method),
    listCatalog: (connectionId) => core.listCatalog(connectionId),
    finish: (companyId, connectionId, body) => core.finish(companyId, connectionId, body),
    listEnabledEntries: (connectionId) => core.listEnabledEntries(connectionId),
    listAskFirst: (companyId) => core.listAskFirst(companyId),
    updateConnection: (connectionId, body) => core.updateConnection(connectionId, body),
    listAgents: (companyId) => core.listAgents(companyId),
  };
}

describe("restoreKyoubeTools (the agent-rules pass, after the re-install)", () => {
  /** c1's connection kept, then kyoube.apps soft-uninstalled and installed again. */
  async function reinstalled(options: Parameters<FakeToolCore["seed"]>[1] = {}) {
    const core = new FakeToolCore();
    core.seed("c1", options);
    const store = new MemoryKeptStore();
    await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1"), now: KEPT_AT, log: () => {} });
    const before = core.live("c1");
    core.uninstallKyoubeApps();
    core.pluginReady = true;
    core.calls = [];
    return { core, kept: store.companies.c1!, before };
  }
  const later = new Date(KEPT_AT.getTime() + 60_000);

  it("connects again and finishes with the same tools, ask-first tools and access, by name on the new catalog", async () => {
    const { core, kept, before } = await reinstalled({ tools: ["data_list_tables", "data_query", "data_delete"], askFirst: ["data_delete"], access: { agentIds: ["a1"] } });
    expect(await restoreKyoubeTools(core, "c1", kept, later)).toEqual({ restored: 1, remaining: [], pluginAbsent: false, error: null });
    expect(core.calls).toEqual(["list c1", "connect c1", "catalog n2", "agents c1", "finish c1 n2"]);
    expect(core.live("c1")).toEqual(before);
    expect(before).toEqual([{ status: "active", enabled: true, installs: [{ targetType: "agent", targetId: "a1" }], tools: ["data_delete", "data_list_tables", "data_query"], askFirst: ["data_delete"] }]);
  });

  it("finishes with the agents the company still has when one was purged before the keep or between the keep and the restore", async () => {
    const agentInstall = (targetId: string) => ({ targetType: "agent", targetId });
    // Purged before the keep: the core still lists its install.
    const early = await reinstalled({ access: { agentIds: ["a1", "a9"] } });
    expect(await restoreKyoubeTools(early.core, "c1", early.kept, later)).toEqual({ restored: 1, remaining: [], pluginAbsent: false, error: null });
    expect(early.core.live("c1")[0]!.installs).toEqual([agentInstall("a1")]);
    // Purged after the keep.
    const late = await reinstalled({ access: { agentIds: ["a1", "a2"] } });
    late.core.agents.c1 = ["a1"];
    expect(await restoreKyoubeTools(late.core, "c1", late.kept, later)).toEqual({ restored: 1, remaining: [], pluginAbsent: false, error: null });
    expect(late.core.live("c1")[0]!.installs).toEqual([agentInstall("a1")]);
  });

  it("gives a connection none of whose agents is left to no agent, as the core leaves such a connection, with its tools", async () => {
    const { core, kept } = await reinstalled({ tools: ["data_query"], access: { agentIds: ["a2"] } });
    core.agents.c1 = ["a1"];
    expect(await restoreKyoubeTools(core, "c1", kept, later)).toEqual({ restored: 1, remaining: [], pluginAbsent: false, error: null });
    expect(core.live("c1")).toEqual([{ status: "active", enabled: true, installs: [], tools: ["data_query"], askFirst: [] }]);
  });

  it("pauses again a connection that was paused, and disables again one that was disabled", async () => {
    for (const options of [{ enabled: false }, { status: "disabled" }]) {
      const { core, kept, before } = await reinstalled(options);
      expect((await restoreKyoubeTools(core, "c1", kept, later)).restored).toBe(1);
      expect(core.live("c1")).toEqual(before);
      expect(core.calls.at(-1)).toBe(options.enabled === false ? 'patch n2 {"enabled":false}' : 'patch n2 {"status":"disabled"}');
    }
  });

  it("brings back an unfinished setup as an unfinished setup", async () => {
    const { core, kept } = await reinstalled({ status: "draft" });
    expect((await restoreKyoubeTools(core, "c1", kept, later)).restored).toBe(1);
    expect(core.calls).toEqual(["list c1", "connect c1"]);
    expect(core.live("c1")).toEqual([{ status: "draft", enabled: true, installs: [], tools: [], askFirst: [] }]);
  });

  it("leaves out a tool the new version no longer has", async () => {
    const { core, kept } = await reinstalled({ tools: ["data_query", "data_retired"] });
    await restoreKyoubeTools(core, "c1", kept, later);
    expect(core.live("c1")[0]!.tools).toEqual(["data_query"]);
  });

  it("waits while the kept connection is still live (the re-install has not archived it yet), and forgets it once that is too old to be a re-install", async () => {
    const core = new FakeToolCore();
    core.seed("c1");
    const store = new MemoryKeptStore();
    await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1"), now: KEPT_AT, log: () => {} });
    const kept = store.companies.c1!;
    core.calls = [];
    expect(await restoreKyoubeTools(core, "c1", kept, later)).toEqual({ restored: 0, remaining: kept, pluginAbsent: false, error: null });
    expect(await restoreKyoubeTools(core, "c1", kept, new Date(KEPT_AT.getTime() + KEPT_STALE_MS + 1))).toEqual({ restored: 0, remaining: [], pluginAbsent: false, error: null });
    expect(core.calls).toEqual(["list c1", "list c1"]);
  });

  it("keeps it, without a failure, while kyoube.apps is not back yet (connect answers 404)", async () => {
    const { core, kept } = await reinstalled();
    core.pluginReady = false;
    expect(await restoreKyoubeTools(core, "c1", kept, later)).toEqual({ restored: 0, remaining: kept, pluginAbsent: true, error: null });
  });

  it("after a failed finish, finishes the same connection on the next try instead of making another", async () => {
    const { core, kept, before } = await reinstalled();
    core.failOnce.add("finish c1");
    const first = await restoreKyoubeTools(core, "c1", kept, later);
    expect(first).toMatchObject({ restored: 0, pluginAbsent: false, error: expect.objectContaining({ status: 500 }) });
    expect(first.remaining).toEqual([{ ...kept[0], restoring: { connectionId: "n2", finished: false } }]);
    core.calls = [];
    expect(await restoreKyoubeTools(core, "c1", first.remaining, later)).toEqual({ restored: 1, remaining: [], pluginAbsent: false, error: null });
    expect(core.calls).toEqual(["list c1", "catalog n2", "finish c1 n2"]);
    expect(core.live("c1")).toEqual(before);
  });

  it("after a failed pause, only pauses on the next try", async () => {
    const { core, kept, before } = await reinstalled({ enabled: false });
    core.failOnce.add("patch n2");
    const first = await restoreKyoubeTools(core, "c1", kept, later);
    expect(first.remaining).toEqual([{ ...kept[0], restoring: { connectionId: "n2", finished: true } }]);
    core.calls = [];
    expect((await restoreKyoubeTools(core, "c1", first.remaining, later)).restored).toBe(1);
    expect(core.calls).toEqual(["list c1", 'patch n2 {"enabled":false}']);
    expect(core.live("c1")).toEqual(before);
  });

  it("lets go, and makes nothing again, when someone removes the connection a restore made before it is done", async () => {
    for (const [options, failing, finished] of [[{}, "finish c1", false], [{ enabled: false }, "patch n2", true]] as const) {
      const { core, kept } = await reinstalled(options);
      core.failOnce.add(failing);
      const first = await restoreKyoubeTools(core, "c1", kept, later);
      expect(first.remaining).toEqual([{ ...kept[0], restoring: { connectionId: "n2", finished } }]);
      core.connections.find((row) => row.id === "n2")!.status = "archived";
      core.calls = [];
      expect(await restoreKyoubeTools(core, "c1", first.remaining, later)).toEqual({ restored: 0, remaining: [], pluginAbsent: false, error: null });
      expect(core.calls).toEqual(["list c1"]);
      expect(core.live("c1")).toEqual([]);
    }
  });

  it("lets go when someone finished the connection a restore made", async () => {
    const again = await reinstalled();
    again.core.failOnce.add("finish c1");
    const half = await restoreKyoubeTools(again.core, "c1", again.kept, later);
    again.core.connections.find((row) => row.id === "n2")!.status = "active";
    again.core.calls = [];
    expect(await restoreKyoubeTools(again.core, "c1", half.remaining, later)).toEqual({ restored: 0, remaining: [], pluginAbsent: false, error: null });
    expect(again.core.calls).toEqual(["list c1"]);
  });

  it("works the same when the core brings back the archived connection itself, as 1207's connect does, and carries on with it after a failure", async () => {
    const { core, kept, before } = await reinstalled({ tools: ["data_query"], askFirst: ["data_query"], access: { agentIds: ["a1"] } });
    core.revive = true;
    core.failOnce.add("finish c1");
    const first = await restoreKyoubeTools(core, "c1", kept, later);
    expect(core.calls).toEqual(["list c1", "connect c1", "catalog k1", "agents c1", "finish c1 k1"]);
    expect(first.remaining).toEqual([{ ...kept[0], restoring: { connectionId: "k1", finished: false } }]);
    core.calls = [];
    // The kept connection is live again (a draft): the restore it belongs to finishes it, it does not wait.
    expect(await restoreKyoubeTools(core, "c1", first.remaining, later)).toEqual({ restored: 1, remaining: [], pluginAbsent: false, error: null });
    expect(core.calls).toEqual(["list c1", "catalog k1", "agents c1", "finish c1 k1"]);
    expect(core.live("c1")).toEqual(before);
  });

  it("brings a connection back as it was when kyoube.apps is re-installed again while a restore is half done", async () => {
    type Options = { enabled: boolean; tools?: string[]; askFirst?: string[] };
    const cases: Array<[Options, string]> = [[{ enabled: false, tools: ["data_query"], askFirst: ["data_query"] }, "finish c1"], [{ enabled: false }, "patch n2"]];
    for (const [options, failing] of cases) {
      const core = new FakeToolCore();
      core.seed("c1", options);
      const store = new MemoryKeptStore();
      const keep = (now: Date) => keepKyoubeTools(bind(core), store, { listCompanies: companies("c1"), now, log: () => {} });
      await keep(KEPT_AT);
      const before = core.live("c1");
      core.uninstallKyoubeApps();
      core.pluginReady = true;
      core.failOnce.add(failing);
      const first = await restoreKyoubeTools(core, "c1", store.companies.c1!, later);
      await store.edit((companies) => settleKept(companies, "c1", store.companies.c1!, first.remaining));
      // ensure-plugins re-installs kyoube.apps again: what the restore made is KyoubeAI's to archive, not a person's removal.
      const again = new Date(later.getTime() + 60_000);
      await keep(again);
      expect(store.companies.c1).toEqual([{ ...kept(options), connectionId: "n2", keptAt: again.toISOString() }]);
      // Until the re-install archives it, it waits.
      expect((await restoreKyoubeTools(core, "c1", store.companies.c1!, again)).remaining).toEqual(store.companies.c1);
      core.uninstallKyoubeApps();
      core.pluginReady = true;
      expect(await restoreKyoubeTools(core, "c1", store.companies.c1!, new Date(again.getTime() + 60_000))).toEqual({ restored: 1, remaining: [], pluginAbsent: false, error: null });
      expect(core.live("c1")).toEqual(before);
    }
    function kept(options: Options) {
      return { status: "active", enabled: options.enabled, tools: [...(options.tools ?? TOOL_NAMES)], askFirst: [...(options.askFirst ?? [])], access: "all_agents" };
    }
  });

  it("keeps as it is now a connection a person finished before kyoube.apps is re-installed again, in place of the restore that made it", async () => {
    const { core, kept } = await reinstalled({ tools: ["data_query", "data_delete"] });
    const store = new MemoryKeptStore();
    core.failOnce.add("finish c1");
    store.companies.c1 = (await restoreKyoubeTools(core, "c1", kept, later)).remaining;
    await core.finish("c1", "n2", { enabledCatalogEntryIds: ["n2-data_list_tables"], askFirstCatalogEntryIds: [], access: { agentIds: ["a2"] } });
    const again = new Date(later.getTime() + 60_000);
    await keepKyoubeTools(bind(core), store, { listCompanies: companies("c1"), now: again, log: () => {} });
    expect(store.companies.c1).toEqual([{ connectionId: "n2", keptAt: again.toISOString(), status: "active", enabled: true, tools: ["data_list_tables"], askFirst: [], access: { agentIds: ["a2"] } }]);
  });

  it("keeps everything for the next try when the connection list cannot be read", async () => {
    const { core, kept } = await reinstalled();
    core.failOnce.add("list c1");
    const outcome = await restoreKyoubeTools(core, "c1", kept, later);
    expect(outcome).toMatchObject({ restored: 0, remaining: kept, error: expect.objectContaining({ status: 500 }) });
    expect(core.calls).toEqual(["list c1"]);
  });
});

describe("settleKept", () => {
  const kept = (connectionId: string): KeptToolsConnection => ({ connectionId, keptAt: KEPT_AT.toISOString(), status: "active", enabled: true, tools: [], askFirst: [], access: "all_agents" });

  it("replaces the connections this restore handled with what is left of them, and keeps any another run added since", () => {
    const companies = { c1: [kept("k1"), kept("k2"), kept("k3")], c2: [kept("k9")] };
    settleKept(companies, "c1", [kept("k1"), kept("k2")], [{ ...kept("k2"), restoring: { connectionId: "n1", finished: false } }]);
    expect(companies).toEqual({ c1: [kept("k3"), { ...kept("k2"), restoring: { connectionId: "n1", finished: false } }], c2: [kept("k9")] });
  });

  it("drops the company once nothing is left", () => {
    const companies = { c1: [kept("k1")] };
    settleKept(companies, "c1", [kept("k1")], []);
    expect(companies).toEqual({});
  });
});
