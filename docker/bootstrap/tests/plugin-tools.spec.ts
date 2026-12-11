import { describe, expect, it } from "vitest";
import { CoreApiError } from "../src/core-api.js";
import { ensureKyoubeTools, KYOUBE_TOOLS_GALLERY_KEY, type KyoubeToolsApi } from "../src/plugin-tools.js";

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

  for (const status of ["active", "disabled", "draft", "archived"]) {
    it(`leaves a company alone that has a ${status} connection of the Kyoube tools`, async () => {
      // active or disabled: set up, perhaps restricted since; draft: the core's own legacy-access
      // job mid-way, or a person's unfinished setup; archived: someone removed it.
      const api = new FakeTools();
      api.connections.c1 = [{ id: "k1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status }];
      expect(await ensureKyoubeTools(api, "c1")).toBe("present");
      expect(api.calls).toEqual(["list c1"]);
      expect(api.finished).toEqual([]);
    });
  }

  it("counts an archived connection even when a later one of another app is active", async () => {
    const api = new FakeTools();
    api.connections.c1 = [
      { id: "gh", galleryKey: "github", status: "active" },
      { id: "k1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "archived" },
    ];
    expect(await ensureKyoubeTools(api, "c1")).toBe("present");
    expect(api.calls).toEqual(["list c1"]);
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
