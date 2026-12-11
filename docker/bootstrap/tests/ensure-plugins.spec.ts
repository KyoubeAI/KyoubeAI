import { lstat, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ensurePlugins, NO_KEY_EXIT_CODE, runEnsurePlugins } from "../src/commands/ensure-plugins.js";
import type { KyoubeConfig } from "../src/config.js";
import { CoreApiError, type InstalledPlugin, type CoreClient } from "../src/core-api.js";
import { createKeptToolsStore, resolveKeptToolsPath } from "../src/plugin-tools-kept.js";
import { FakeToolCore } from "./fake-tool-core.js";

interface BundleOnDisk {
  pluginKey: string;
  version: string;
  /** Capabilities the bundle declares; used to model upstream's escalation check. */
  capabilities?: string[];
}

interface RegistryOptions {
  rows: InstalledPlugin[];
  /** What each local bundle directory contains, as the plugin loader would read it. */
  disk: Record<string, BundleOnDisk>;
  /** Capabilities each installed row was registered with, keyed by pluginKey. */
  installedCapabilities?: Record<string, string[]>;
  /** Override the upgrade route's behaviour for a specific failure shape. */
  onUpgrade?: (row: InstalledPlugin) => InstalledPlugin;
}

/**
 * A fake `CoreClient` that mirrors the parts of upstream's plugin registry,
 * lifecycle manager and loader that `ensurePlugins` actually depends on
 * (server/src/services/plugin-registry.ts, plugin-lifecycle.ts, plugin-loader.ts
 * in core 2026.831.1):
 *
 * - `POST /api/plugins/install` throws `conflict("Plugin already installed: <key>")`
 *   (HTTP 400) for any existing row whose status is not `uninstalled`, and
 *   reactivates the existing row when it is.
 * - `POST /api/plugins/:id/upgrade` re-reads the stored `packagePath`, and the
 *   loader throws `Upgrade for "<id>" introduces new capabilities that require
 *   approval: …` (surfaced as HTTP 400) when the new manifest adds capabilities.
 * - `DELETE /api/plugins/:id` without `purge` soft-deletes: the row survives with
 *   status `uninstalled`.
 */
function registryClient(options: RegistryOptions) {
  const rows: InstalledPlugin[] = options.rows.map((row) => ({ ...row }));
  const capabilities: Record<string, string[]> = { ...(options.installedCapabilities ?? {}) };
  const calls: string[] = [];

  const conflict = (key: string) =>
    new CoreApiError(
      400,
      { error: `Plugin already installed: ${key}` },
      `Plugin already installed: ${key}`,
    );

  const client = {
    apiBase: "http://app:3100",
    async getHealth() { return { status: "ok" }; },
    async waitForHealth() { return { status: "ok" }; },
    async listPlugins() { return rows.map((row) => ({ ...row })); },
    async installLocalPlugin(localPath: string) {
      calls.push(`install ${localPath}`);
      const bundle = options.disk[localPath];
      if (!bundle) throw new Error(`no bundle on disk at ${localPath}`);
      const existing = rows.find((row) => row.pluginKey === bundle.pluginKey);
      if (existing) {
        if (existing.status !== "uninstalled") throw conflict(bundle.pluginKey);
        existing.version = bundle.version;
        existing.status = "installed";
        existing.packagePath = localPath;
        capabilities[bundle.pluginKey] = bundle.capabilities ?? [];
        return { ...existing };
      }
      const created: InstalledPlugin = {
        id: `id-${rows.length + 1}`,
        pluginKey: bundle.pluginKey,
        version: bundle.version,
        status: "installed",
        packagePath: localPath,
      };
      rows.push(created);
      capabilities[bundle.pluginKey] = bundle.capabilities ?? [];
      return { ...created };
    },
    async upgradePlugin(pluginId: string) {
      calls.push(`upgrade ${pluginId}`);
      const row = rows.find((candidate) => candidate.id === pluginId);
      if (!row) throw new CoreApiError(404, { error: "Plugin not found" }, "Plugin not found");
      if (options.onUpgrade) {
        Object.assign(row, options.onUpgrade(row));
        return { ...row };
      }
      const bundle = row.packagePath ? options.disk[row.packagePath] : undefined;
      if (!bundle) throw new CoreApiError(400, { error: "Plugin not found" }, "Plugin not found");
      const added = (bundle.capabilities ?? []).filter(
        (capability) => !(capabilities[row.pluginKey] ?? []).includes(capability),
      );
      if (added.length > 0) {
        const message =
          `Upgrade for "${row.id}" introduces new capabilities that require approval: ${added.join(", ")}. ` +
          `The previous version declared [${(capabilities[row.pluginKey] ?? []).join(", ")}]. ` +
          "Please review and approve the capability escalation before upgrading.";
        throw new CoreApiError(400, { error: message }, message);
      }
      row.version = bundle.version;
      row.status = "ready";
      return { ...row };
    },
    async uninstallPlugin(pluginId: string, opts: { purge?: boolean } = {}) {
      calls.push(`uninstall ${pluginId}${opts.purge ? " purge" : ""}`);
      const row = rows.find((candidate) => candidate.id === pluginId);
      if (!row) throw new CoreApiError(404, { error: "Plugin not found" }, "Plugin not found");
      row.status = "uninstalled";
    },
    async listCompanies() { return []; },
    async listCompanySkills() { return []; },
    async listAgents() { return []; },
    async listMembers() { return []; },
    async listProjectFolders() { return []; },
    async installPluginSkills() { return { data: { status: "resolved" }, apps: { status: "resolved" }, texts: {} }; },
    async createSkillVersion() { throw new Error("not used"); },
    async createCliAuthChallenge() { throw new Error("not used"); },
    async getCliAuthChallengeStatus() { throw new Error("not used"); },
    async whoAmI() { throw new Error("not used"); },
    async setUserCompanyAccess() {},
    async demoteInstanceAdmin() {},
  } satisfies CoreClient;

  return { client, calls, rows };
}

const TERMINAL_DIR = "/opt/kyoube/plugins/terminal";
const APPS_DIR = "/opt/kyoube/plugins/apps";

describe("ensurePlugins", () => {
  it("installs missing bundles, upgrades outdated ones through the upgrade route, skips current ones", async () => {
    const { client, calls, rows } = registryClient({
      rows: [
        { id: "id-1", pluginKey: "kyoube.apps", version: "0.1.0", status: "ready", packagePath: APPS_DIR },
        { id: "id-2", pluginKey: "kyoube.other", version: "0.1.0", status: "ready", packagePath: "/opt/kyoube/plugins/other" },
      ],
      installedCapabilities: { "kyoube.apps": ["plugin.state.read"], "kyoube.other": ["plugin.state.read"] },
      disk: {
        [APPS_DIR]: { pluginKey: "kyoube.apps", version: "0.2.0", capabilities: ["plugin.state.read"] },
        "/opt/kyoube/plugins/other": { pluginKey: "kyoube.other", version: "0.1.0", capabilities: ["plugin.state.read"] },
        [TERMINAL_DIR]: { pluginKey: "kyoube.terminal", version: "0.2.0", capabilities: ["plugin.state.read"] },
      },
    });
    const lines: string[] = [];
    const result = await ensurePlugins({
      client,
      log: (line) => lines.push(line),
      scan: async () => [
        { dir: APPS_DIR, name: "apps", pluginKey: "kyoube.apps", version: "0.2.0" },
        { dir: "/opt/kyoube/plugins/other", name: "other", pluginKey: "kyoube.other", version: "0.1.0" },
        { dir: TERMINAL_DIR, name: "terminal", pluginKey: "kyoube.terminal", version: "0.2.0" },
      ],
    });
    // The outdated plugin goes through /upgrade, never a re-install (which the
    // registry would reject with "Plugin already installed").
    expect(calls).toEqual(["upgrade id-1", `install ${TERMINAL_DIR}`]);
    expect(result).toEqual({ installed: ["kyoube.terminal"], upgraded: ["kyoube.apps"], skipped: ["kyoube.other"], deferred: [] });
    expect(rows.find((row) => row.pluginKey === "kyoube.apps")).toMatchObject({ version: "0.2.0", status: "ready" });
    expect(lines.some((line) => line.includes("kyoube.terminal"))).toBe(true);
  });

  it("falls back to soft uninstall + reinstall when the upgrade needs capability approval", async () => {
    const { client, calls, rows } = registryClient({
      rows: [{ id: "id-1", pluginKey: "kyoube.terminal", version: "0.1.1", status: "ready", packagePath: TERMINAL_DIR }],
      installedCapabilities: { "kyoube.terminal": ["plugin.state.read"] },
      disk: {
        [TERMINAL_DIR]: {
          pluginKey: "kyoube.terminal",
          version: "0.1.2",
          capabilities: ["plugin.state.read", "activity.log.write"],
        },
      },
    });
    const lines: string[] = [];
    const result = await ensurePlugins({
      client,
      log: (line) => lines.push(line),
      scan: async () => [{ dir: TERMINAL_DIR, name: "terminal", pluginKey: "kyoube.terminal", version: "0.1.2" }],
    });
    expect(calls).toEqual(["upgrade id-1", "uninstall id-1", `install ${TERMINAL_DIR}`]);
    expect(result.upgraded).toEqual(["kyoube.terminal"]);
    // Soft delete: the same row is reactivated, so plugin-scoped data survives.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "id-1", version: "0.1.2", status: "installed" });
    expect(lines.some((line) => line.includes("needs board approval for new capabilities"))).toBe(true);
  });

  it("propagates an upgrade failure that is not a capability escalation", async () => {
    const message =
      "Cannot upgrade plugin in status 'error'. Plugin must be in 'ready' or 'upgrade_pending' status to be upgraded.";
    const { client, calls } = registryClient({
      rows: [{ id: "id-1", pluginKey: "kyoube.terminal", version: "0.1.1", status: "error", packagePath: TERMINAL_DIR }],
      disk: { [TERMINAL_DIR]: { pluginKey: "kyoube.terminal", version: "0.1.2" } },
      onUpgrade: () => { throw new CoreApiError(400, { error: message }, message); },
    });
    await expect(ensurePlugins({
      client,
      log: () => {},
      scan: async () => [{ dir: TERMINAL_DIR, name: "terminal", pluginKey: "kyoube.terminal", version: "0.1.2" }],
    })).rejects.toThrow("Cannot upgrade plugin in status 'error'");
    // No blind reinstall attempt on an unexpected failure.
    expect(calls).toEqual(["upgrade id-1"]);
  });

  it("mirrors upstream: re-installing an existing, non-uninstalled plugin is a 400 conflict", async () => {
    const { client } = registryClient({
      rows: [{ id: "id-1", pluginKey: "kyoube.terminal", version: "0.1.0", status: "ready", packagePath: TERMINAL_DIR }],
      disk: { [TERMINAL_DIR]: { pluginKey: "kyoube.terminal", version: "0.1.1" } },
    });
    await expect(client.installLocalPlugin(TERMINAL_DIR)).rejects.toMatchObject({
      status: 400,
      body: { error: "Plugin already installed: kyoube.terminal" },
    });
  });

  it("re-installs a previously uninstalled plugin instead of upgrading it", async () => {
    const { client, calls, rows } = registryClient({
      rows: [{ id: "id-1", pluginKey: "kyoube.terminal", version: "0.1.0", status: "uninstalled", packagePath: TERMINAL_DIR }],
      disk: { [TERMINAL_DIR]: { pluginKey: "kyoube.terminal", version: "0.1.1" } },
    });
    const result = await ensurePlugins({
      client,
      log: () => {},
      scan: async () => [{ dir: TERMINAL_DIR, name: "terminal", pluginKey: "kyoube.terminal", version: "0.1.1" }],
    });
    expect(calls).toEqual([`install ${TERMINAL_DIR}`]);
    expect(result.installed).toEqual(["kyoube.terminal"]);
    expect(rows[0]).toMatchObject({ id: "id-1", version: "0.1.1", status: "installed" });
  });

  it("fails when a plugin is installed but reports an error status", async () => {
    const { client } = registryClient({ rows: [], disk: {} });
    client.installLocalPlugin = async (localPath) => ({ id: "x", pluginKey: "kyoube.terminal", version: "0.2.0", status: "error", packagePath: localPath });
    await expect(ensurePlugins({
      client,
      log: () => {},
      scan: async () => [{ dir: TERMINAL_DIR, name: "terminal", pluginKey: "kyoube.terminal", version: "0.2.0" }],
    })).rejects.toThrow("kyoube.terminal installed with status error");
  });

  it("takes the reinstall fallback when upstream parks the upgrade in upgrade_pending", async () => {
    const { client, calls } = registryClient({
      rows: [{ id: "id-1", pluginKey: "kyoube.terminal", version: "0.1.1", status: "ready", packagePath: TERMINAL_DIR }],
      disk: { [TERMINAL_DIR]: { pluginKey: "kyoube.terminal", version: "0.1.2" } },
      onUpgrade: (row) => ({ ...row, status: "upgrade_pending" }),
    });
    const result = await ensurePlugins({
      client,
      log: () => {},
      scan: async () => [{ dir: TERMINAL_DIR, name: "terminal", pluginKey: "kyoube.terminal", version: "0.1.2" }],
    });
    expect(calls).toEqual(["upgrade id-1", "uninstall id-1", `install ${TERMINAL_DIR}`]);
    expect(result.upgraded).toEqual(["kyoube.terminal"]);
  });
});

describe("ensurePlugins re-installing kyoube.apps (which archives every company's Kyoube tools connection)", () => {
  /** kyoube.apps installed at 0.1.0; the bundle on disk is 0.2.0 and adds `added` to its capabilities. */
  function appsNeedingReinstall(added: string[] = ["activity.log.write"]) {
    return registryClient({
      rows: [{ id: "id-1", pluginKey: "kyoube.apps", version: "0.1.0", status: "ready", packagePath: APPS_DIR }],
      installedCapabilities: { "kyoube.apps": ["plugin.state.read"] },
      disk: { [APPS_DIR]: { pluginKey: "kyoube.apps", version: "0.2.0", capabilities: ["plugin.state.read", ...added] } },
    });
  }
  const appsBundle = async () => [{ dir: APPS_DIR, name: "apps", pluginKey: "kyoube.apps", version: "0.2.0" }];

  it("keeps the Kyoube tools connections first, then soft-uninstalls and installs", async () => {
    const { client, calls } = appsNeedingReinstall();
    const result = await ensurePlugins({ client, log: () => {}, scan: appsBundle, keepKyoubeTools: async () => { calls.push("keep"); } });
    expect(calls).toEqual(["upgrade id-1", "keep", "uninstall id-1", `install ${APPS_DIR}`]);
    expect(result.upgraded).toEqual(["kyoube.apps"]);
  });

  it("does not re-install kyoube.apps when they cannot be kept", async () => {
    const { client, calls, rows } = appsNeedingReinstall();
    await expect(ensurePlugins({ client, log: () => {}, scan: appsBundle, keepKyoubeTools: async () => { throw new Error("could not list the companies"); } })).rejects.toThrow("could not list the companies");
    expect(calls).toEqual(["upgrade id-1"]);
    expect(rows[0]).toMatchObject({ status: "ready", version: "0.1.0" });
  });

  it("keeps nothing for a plain upgrade of kyoube.apps, or for another plugin's re-install", async () => {
    const plain = appsNeedingReinstall([]);
    await ensurePlugins({ client: plain.client, log: () => {}, scan: appsBundle, keepKyoubeTools: async () => { plain.calls.push("keep"); } });
    expect(plain.calls).toEqual(["upgrade id-1"]);

    const terminal = registryClient({
      rows: [{ id: "id-1", pluginKey: "kyoube.terminal", version: "0.1.1", status: "ready", packagePath: TERMINAL_DIR }],
      installedCapabilities: { "kyoube.terminal": ["plugin.state.read"] },
      disk: { [TERMINAL_DIR]: { pluginKey: "kyoube.terminal", version: "0.1.2", capabilities: ["plugin.state.read", "activity.log.write"] } },
    });
    await ensurePlugins({
      client: terminal.client,
      log: () => {},
      scan: async () => [{ dir: TERMINAL_DIR, name: "terminal", pluginKey: "kyoube.terminal", version: "0.1.2" }],
      keepKyoubeTools: async () => { terminal.calls.push("keep"); },
    });
    expect(terminal.calls).toEqual(["upgrade id-1", "uninstall id-1", `install ${TERMINAL_DIR}`]);
  });
});

function fakeConfig(): KyoubeConfig {
  return {
    version: 1,
    dataDatabaseUrl: "postgres://x",
    home: path.join(os.tmpdir(), "kyoube-ensure-plugins-test-home-missing"),
    hermesHome: path.join(os.tmpdir(), "kyoube-ensure-plugins-test-home-missing", ".hermes"),
    pluginRoot: path.join(os.tmpdir(), "kyoube-ensure-plugins-test-plugins-missing"),
    paperclipApiUrl: "http://fake-paperclip:1",
    publicUrl: "http://fake-paperclip:1",
    imageVersion: "test",
  };
}

function fakeRunClient(
  waitForHealth: CoreClient["waitForHealth"],
  extras: Partial<Pick<CoreClient, "listCompanies" | "listCompanySkills" | "installPluginSkills" | "createSkillVersion">> = {},
): CoreClient {
  return {
    apiBase: "http://fake-paperclip:1",
    getHealth: async () => ({ status: "ok" }),
    waitForHealth,
    listPlugins: async () => [],
    listCompanies: extras.listCompanies ?? (async () => []),
    listCompanySkills: extras.listCompanySkills ?? (async () => []),
    listAgents: async () => [],
    listMembers: async () => [],
    listProjectFolders: async () => [],
    installPluginSkills: extras.installPluginSkills ?? (async () => { throw new Error("not used"); }),
    createSkillVersion: extras.createSkillVersion ?? (async () => { throw new Error("not used"); }),
    installLocalPlugin: async (localPath: string) => ({ id: "x", pluginKey: "kyoube.terminal", version: "0.1.0", status: "ready", packagePath: localPath }),
    upgradePlugin: async () => { throw new Error("not used"); },
    uninstallPlugin: async () => { throw new Error("not used"); },
    createCliAuthChallenge: async () => { throw new Error("not used"); },
    getCliAuthChallengeStatus: async () => { throw new Error("not used"); },
    whoAmI: async () => { throw new Error("not used"); },
    setUserCompanyAccess: async () => {},
    demoteInstanceAdmin: async () => {},
  } satisfies CoreClient;
}

describe("runEnsurePlugins", () => {
  it("in --watch mode, retries through a health-check outage instead of exiting, then installs once healthy", async () => {
    let healthCalls = 0;
    const client = fakeRunClient(async () => {
      healthCalls += 1;
      if (healthCalls === 1) throw new Error("connect ECONNREFUSED");
      return { status: "ok" };
    });
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await runEnsurePlugins(
      { watch: true, "api-key": "test-key" },
      {},
      {
        readConfig: async () => fakeConfig(),
        createClient: () => client,
        sleep: async (ms) => { sleeps.push(ms); },
        log: (line) => lines.push(line),
      },
    );
    expect(code).toBe(0);
    expect(healthCalls).toBe(2);
    expect(sleeps).toEqual([60_000]);
    expect(lines.some((line) => line.includes("plugins ok"))).toBe(true);
  });

  it("installs the Kyoube skills into every company once the plugins are ok, and reports the count", async () => {
    const installed: string[] = [];
    const client = fakeRunClient(async () => ({ status: "ok" }), {
      listCompanies: async () => [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }],
      installPluginSkills: async (companyId) => { installed.push(companyId); return { data: { status: "created" }, apps: { status: "created" }, texts: {} }; },
    });
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await runEnsurePlugins({ "api-key": "test-key" }, {}, { readConfig: async () => fakeConfig(), createClient: () => client, sleep: async (ms) => { sleeps.push(ms); }, log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(installed).toEqual(["c1", "c2"]);
    expect(sleeps).toEqual([]);
    expect(lines.some((line) => line.includes("Kyoube skills ensured in 2/2 companies"))).toBe(true);
  });

  it("saves a version of each skill that has none, so agents are given it, before the install brings old texts up to date", async () => {
    const order: string[] = [];
    const client = fakeRunClient(async () => ({ status: "ok" }), {
      listCompanies: async () => [{ id: "c1", name: "Acme" }],
      installPluginSkills: async (companyId) => { order.push(`install ${companyId}`); return { data: { status: "resolved" }, apps: { status: "resolved" }, texts: {} }; },
      listCompanySkills: async () => [
        { id: "s1", slug: "kyoube-data", key: "plugin/kyoube-apps/kyoube-data", name: "Kyoube Data", sourceType: "catalog", currentVersionId: null, sourceLocator: null },
        { id: "s2", slug: "kyoube-apps", key: "plugin/kyoube-apps/kyoube-apps", name: "Kyoube Apps", sourceType: "catalog", currentVersionId: "v2", sourceLocator: null },
      ],
      createSkillVersion: async (companyId, skillId) => { order.push(`version ${companyId}/${skillId}`); return { id: "v1" }; },
    });
    const lines: string[] = [];
    const code = await runEnsurePlugins({ "api-key": "test-key" }, {}, { readConfig: async () => fakeConfig(), createClient: () => client, sleep: async () => {}, log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(order).toEqual(["version c1/s1", "install c1"]);
    expect(lines).toContain("kyoube: saved a version of 1 skill that had none, so agents get them again from their next run: Acme (kyoube-data)");
  });

  it("says which Kyoube skills' texts the install brought up to date, and which it left because they were edited", async () => {
    const client = fakeRunClient(async () => ({ status: "ok" }), {
      listCompanies: async () => [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }],
      installPluginSkills: async (companyId) => ({
        data: { status: "resolved" },
        apps: { status: "resolved" },
        texts: companyId === "c1"
          ? { "kyoube-data": "refreshed", "kyoube-apps": "refreshed", "kyoube-decisions": "current" }
          : { "kyoube-data": "edited", "kyoube-apps": "failed", "kyoube-decisions": "unsaved" },
      }),
    });
    const lines: string[] = [];
    const code = await runEnsurePlugins({ "api-key": "test-key" }, {}, { readConfig: async () => fakeConfig(), createClient: () => client, sleep: async () => {}, log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lines).toContain("kyoube: brought the text of these Kyoube skills up to this release's, keeping the old text in each skill's versions: Acme (kyoube-data, kyoube-apps)");
    expect(lines).toContain("kyoube: left the text of these Kyoube skills as it is, since it was edited in the company: Beta (kyoube-data)");
    expect(lines).toContain("kyoube: could not bring the text of these Kyoube skills up to this release's; tried again at the next start: Beta (kyoube-apps, kyoube-decisions)");
  });

  it("after the install, removes a harness's link to an old skill folder that the install left unused", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "kyoube-ensure-links-"));
    const oldFolder = path.join(home, "instances", "default", "skills", "c1", "__catalog__", "kyoube-data--de17f88ac6");
    await mkdir(oldFolder, { recursive: true });
    const links = path.join(home, ".gemini", "config", "skills");
    await mkdir(links, { recursive: true });
    const leftover = path.join(links, "kyoube-data--de17f88ac6");
    await symlink(oldFolder, leftover);
    let installed = false;
    const client = fakeRunClient(async () => ({ status: "ok" }), {
      listCompanies: async () => [{ id: "c1", name: "Acme" }],
      // Until the install, the Kyoube Data skill runs from its old folder; the install moves it.
      listCompanySkills: async () => [
        installed
          ? { id: "s1", slug: "plugin-apps-kyoube-data", key: "plugin/kyoube-apps/kyoube-data", name: "plugin-apps-kyoube-data", sourceType: "managed", currentVersionId: "v2", sourceLocator: null }
          : { id: "s1", slug: "kyoube-data", key: "plugin/kyoube-apps/kyoube-data", name: "kyoube-data", sourceType: "catalog", currentVersionId: "v1", sourceLocator: oldFolder },
      ],
      installPluginSkills: async () => {
        installed = true;
        return { data: { status: "resolved" }, apps: { status: "resolved" }, texts: { "kyoube-data": "refreshed" } };
      },
    });
    const lines: string[] = [];
    const config = { ...fakeConfig(), home, hermesHome: path.join(home, ".hermes") };
    const code = await runEnsurePlugins({ "api-key": "test-key" }, {}, { readConfig: async () => config, createClient: () => client, sleep: async () => {}, log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(await lstat(leftover).then(() => true, () => false)).toBe(false);
    expect(await lstat(oldFolder).then(() => true, () => false)).toBe(true);
    expect(lines).toContain(`kyoube: removed 1 old link to skill folders that no skill uses any more, so agents see only the current skills: ${leftover}`);
  });

  it("still installs the Kyoube skills and returns 0 when registering a bundled adapter is refused", async () => {
    const adapterRoot = path.join(await mkdtemp(path.join(os.tmpdir(), "kyoube-ensure-adapters-")), "adapters");
    await mkdir(path.join(adapterRoot, "antigravity"), { recursive: true });
    await writeFile(
      path.join(adapterRoot, "antigravity", "package.json"),
      JSON.stringify({ name: "@kyoube/adapter-antigravity", version: "0.1.0", paperclip: { adapterType: "antigravity_local" } }),
    );
    const installed: string[] = [];
    const client: CoreClient = {
      ...fakeRunClient(async () => ({ status: "ok" }), {
        listCompanies: async () => [{ id: "c1", name: "Acme" }],
        installPluginSkills: async (companyId) => { installed.push(companyId); return { data: { status: "created" }, apps: { status: "created" }, texts: {} }; },
      }),
      listAdapters: async () => [],
      installLocalAdapter: async () => { throw new CoreApiError(403, {}, "Adapter management is managed by the hosting operator on this instance", "POST /api/adapters/install"); },
    };
    const lines: string[] = [];
    const code = await runEnsurePlugins(
      { "api-key": "test-key" },
      { KYOUBE_ADAPTER_ROOT: adapterRoot },
      { readConfig: async () => fakeConfig(), createClient: () => client, sleep: async () => {}, log: (line) => lines.push(line) },
    );
    expect(code).toBe(0);
    expect(installed).toEqual(["c1"]);
    expect(lines.some((line) => line.startsWith("kyoube: could not register the bundled adapters"))).toBe(true);
  });

  it("retries a company whose worker is still activating, and only reports the ones that never took the skills", async () => {
    const attempts: Record<string, number> = {};
    const client = fakeRunClient(async () => ({ status: "ok" }), {
      listCompanies: async () => [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }, { id: "c3", name: "Gamma" }],
      installPluginSkills: async (companyId) => {
        attempts[companyId] = (attempts[companyId] ?? 0) + 1;
        // Beta's first call lands before the worker is ready; Gamma's never works.
        if (companyId === "c2" && attempts[companyId] === 1) throw new CoreApiError(503, { error: "plugin not ready" }, "plugin not ready");
        if (companyId === "c3") throw new CoreApiError(502, { code: "WORKER_UNAVAILABLE" }, "Plugin is not ready");
        return { data: { status: "resolved" }, apps: { status: "resolved" }, texts: {} };
      },
    });
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await runEnsurePlugins({ "api-key": "test-key" }, {}, { readConfig: async () => fakeConfig(), createClient: () => client, sleep: async (ms) => { sleeps.push(ms); }, log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(attempts.c1).toBe(1);
    expect(attempts.c2).toBe(2);
    expect(attempts.c3).toBeGreaterThan(2);
    expect(sleeps.length).toBeGreaterThan(0);
    const output = lines.join("\n");
    expect(output).toContain("Kyoube skills ensured in 2/3 companies");
    expect(output).toContain("Gamma");
    expect(output).not.toContain("Beta (");
  });

  it("without --watch, returns 1 (not 2) when the health check fails, and does not retry", async () => {
    const client = fakeRunClient(async () => { throw new Error("connect ECONNREFUSED"); });
    const sleeps: number[] = [];
    const code = await runEnsurePlugins(
      {},
      {},
      {
        readConfig: async () => fakeConfig(),
        createClient: () => client,
        sleep: async (ms) => { sleeps.push(ms); },
        log: () => {},
      },
    );
    expect(code).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("without --watch, returns NO_KEY_EXIT_CODE when healthy but no board API key is available", async () => {
    const client = fakeRunClient(async () => ({ status: "ok" }));
    const sleeps: number[] = [];
    const code = await runEnsurePlugins(
      {},
      {},
      {
        readConfig: async () => fakeConfig(),
        createClient: () => client,
        sleep: async (ms) => { sleeps.push(ms); },
        log: () => {},
      },
    );
    expect(code).toBe(NO_KEY_EXIT_CODE);
    expect(sleeps).toEqual([]);
  });

  it("--watch on an unclaimed instance says once that there is no board API key, not every minute, and installs once there is one", async () => {
    const client = fakeRunClient(async () => ({ status: "ok" }));
    const env: NodeJS.ProcessEnv = {};
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await runEnsurePlugins({ watch: true }, env, {
      readConfig: async () => fakeConfig(),
      createClient: () => client,
      // Someone claims the instance and runs kyoube setup three minutes in.
      sleep: async (ms) => { sleeps.push(ms); if (sleeps.length === 3) env.KYOUBE_BOARD_API_KEY = "k"; },
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(sleeps).toEqual([60_000, 60_000, 60_000]);
    expect(lines.filter((line) => line.startsWith("kyoube: no board API key yet."))).toEqual([
      "kyoube: no board API key yet. Sign up as the first admin in the browser, then run:\n" +
        "  docker compose exec app kyoube setup\n" +
        "(or set KYOUBE_BOARD_API_KEY in .env). Kyoube plugins are not installed until then.",
    ]);
    expect(lines.some((line) => line.includes("plugins ok"))).toBe(true);
  });

  it("--watch says that there is no board API key again after a pass that failed for another reason", async () => {
    let healthCalls = 0;
    // Pass 2 cannot reach the core; passes 1 and 3 find no key; pass 4 has one.
    const client = fakeRunClient(async () => {
      healthCalls += 1;
      if (healthCalls === 2) throw new Error("connect ECONNREFUSED");
      return { status: "ok" };
    });
    const env: NodeJS.ProcessEnv = {};
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await runEnsurePlugins({ watch: true }, env, {
      readConfig: async () => fakeConfig(),
      createClient: () => client,
      sleep: async (ms) => { sleeps.push(ms); if (sleeps.length === 3) env.KYOUBE_BOARD_API_KEY = "k"; },
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(sleeps).toEqual([60_000, 60_000, 60_000]);
    expect(lines.filter((line) => line.startsWith("kyoube: no board API key yet.") || line.startsWith("kyoube: ensure-plugins failed")).map((line) => line.slice(0, 40))).toEqual([
      "kyoube: no board API key yet. Sign up as",
      "kyoube: ensure-plugins failed: connect E",
      "kyoube: no board API key yet. Sign up as",
    ]);
  });

  it("--watch still logs a failure that repeats every time it happens", async () => {
    let healthCalls = 0;
    const client = fakeRunClient(async () => {
      healthCalls += 1;
      if (healthCalls <= 3) throw new Error("connect ECONNREFUSED");
      return { status: "ok" };
    });
    const lines: string[] = [];
    const code = await runEnsurePlugins({ watch: true, "api-key": "k" }, {}, {
      readConfig: async () => fakeConfig(), createClient: () => client, sleep: async () => {}, log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines.filter((line) => line === "kyoube: ensure-plugins failed: connect ECONNREFUSED")).toHaveLength(3);
  });
});

describe("runEnsurePlugins with a row still in status installed at another version", () => {
  /** One bundle on disk, `kyoube.terminal` at 0.2.0, under a throwaway plugin root. */
  async function configWithTerminalBundle(): Promise<KyoubeConfig> {
    const root = path.join(await mkdtemp(path.join(os.tmpdir(), "kyoube-ensure-deferred-")), "plugins");
    await mkdir(path.join(root, "terminal", "dist"), { recursive: true });
    await writeFile(path.join(root, "terminal", "dist", "manifest.js"), 'export default { id: "kyoube.terminal", version: "0.2.0" };\n');
    return { ...fakeConfig(), pluginRoot: root };
  }

  const settling = (version: string, status: string): InstalledPlugin => ({ id: "id-1", pluginKey: "kyoube.terminal", version, status, packagePath: "/x" });

  it("--watch sleeps and tries again until the row is ready, then upgrades it", async () => {
    const config = await configWithTerminalBundle();
    const answers = [settling("0.1.0", "installed"), settling("0.1.0", "installed"), settling("0.1.0", "ready")];
    let lists = 0;
    const upgrades: string[] = [];
    const client: CoreClient = {
      ...fakeRunClient(async () => ({ status: "ok" })),
      listPlugins: async () => [answers[Math.min(lists++, answers.length - 1)]!],
      upgradePlugin: async (id) => { upgrades.push(id); return settling("0.2.0", "ready"); },
    };
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await runEnsurePlugins({ watch: true, "api-key": "k" }, {}, { readConfig: async () => config, createClient: () => client, sleep: async (ms) => { sleeps.push(ms); }, log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lists).toBe(3);
    expect(upgrades).toEqual(["id-1"]);
    expect(sleeps.filter((ms) => ms === 10_000)).toHaveLength(2);
  });

  it("--watch gives up on that plugin after 10 tries, says so once, and finishes the pass", async () => {
    const config = await configWithTerminalBundle();
    let lists = 0;
    const client: CoreClient = {
      ...fakeRunClient(async () => ({ status: "ok" })),
      listPlugins: async () => { lists += 1; return [settling("0.1.0", "installed")]; },
    };
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await runEnsurePlugins({ watch: true, "api-key": "k" }, {}, { readConfig: async () => config, createClient: () => client, sleep: async (ms) => { sleeps.push(ms); }, log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lists).toBe(10);
    expect(sleeps.filter((ms) => ms === 10_000)).toHaveLength(9);
    expect(lines.filter((line) => line.includes("giving up on kyoube.terminal"))).toHaveLength(1);
  });

  it("a one-shot run exits non-zero and names the plugin and both versions", async () => {
    const config = await configWithTerminalBundle();
    const client: CoreClient = { ...fakeRunClient(async () => ({ status: "ok" })), listPlugins: async () => [settling("0.1.0", "installed")] };
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await runEnsurePlugins({ "api-key": "k" }, {}, { readConfig: async () => config, createClient: () => client, sleep: async (ms) => { sleeps.push(ms); }, log: (line) => lines.push(line) });
    expect(code).toBe(1);
    expect(lines.some((line) => line.includes("kyoube.terminal") && line.includes("0.1.0") && line.includes("0.2.0") && line.includes("not ready"))).toBe(true);
    expect(sleeps.filter((ms) => ms === 10_000)).toHaveLength(0);
  });
});

describe("runEnsurePlugins keeping the Kyoube tools before it re-installs kyoube.apps", () => {
  it("writes each company's connection to the kept file on the home volume before the uninstall, and says so", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "kyoube-ensure-kept-"));
    const root = path.join(home, "plugins");
    await mkdir(path.join(root, "apps", "dist"), { recursive: true });
    await writeFile(path.join(root, "apps", "dist", "manifest.js"), 'export default { id: "kyoube.apps", version: "0.2.0" };\n');
    const config = { ...fakeConfig(), home, pluginRoot: root };
    const core = new FakeToolCore();
    const k1 = core.seed("c1", { askFirst: ["data_delete"] });
    const order: string[] = [];
    const escalation = 'Upgrade for "id-1" introduces new capabilities that require approval: activity.log.write. The previous version declared [plugin.state.read]. Please review and approve the capability escalation before upgrading.';
    const client: CoreClient = {
      ...fakeRunClient(async () => ({ status: "ok" }), {
        listCompanies: async () => [{ id: "c1", name: "Acme" }],
        installPluginSkills: async () => ({ data: { status: "resolved" }, apps: { status: "resolved" }, texts: {} }),
      }),
      listPlugins: async () => [{ id: "id-1", pluginKey: "kyoube.apps", version: "0.1.0", status: "ready", packagePath: path.join(root, "apps") }],
      upgradePlugin: async () => { throw new CoreApiError(400, { error: escalation }, escalation); },
      uninstallPlugin: async () => {
        order.push("uninstall");
        core.uninstallKyoubeApps();
      },
      installLocalPlugin: async (localPath) => {
        order.push("install");
        return { id: "id-1", pluginKey: "kyoube.apps", version: "0.2.0", status: "ready", packagePath: localPath };
      },
    };
    const listConnections = core.listConnections.bind(core);
    core.listConnections = async (companyId) => { order.push(`list ${companyId}`); return listConnections(companyId); };
    const toolsKeys: Array<string | undefined> = [];
    const lines: string[] = [];
    const code = await runEnsurePlugins({ "api-key": "board-key" }, {}, {
      readConfig: async () => config,
      createClient: () => client,
      createToolsApi: (opts) => { toolsKeys.push(opts.apiKey); return core; },
      sleep: async () => {},
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(order).toEqual(["list c1", "uninstall", "install"]);
    expect(toolsKeys).toEqual(["board-key"]);
    const kept = await createKeptToolsStore(resolveKeptToolsPath(home)).read();
    expect(kept).toEqual({ c1: [expect.objectContaining({ connectionId: k1, status: "active", enabled: true, askFirst: ["data_delete"], access: "all_agents" })] });
    expect(lines).toContain("kyoube: kept the Kyoube tools connections of 1 company; the agent-rules loop brings them back once kyoube.apps is installed again");
  });
});

describe("ensurePlugins when another run installs the same plugin at the same moment", () => {
  const bundle = { dir: TERMINAL_DIR, name: "terminal", pluginKey: "kyoube.terminal", version: "0.2.0" };
  /** The core's answer to an install of a key that has a row: HTTP 400 `Plugin already installed: <key>` (core 2026.1023.0: services/plugin-registry.js:98 and :139, caught into 400 at routes/plugins.js:917). */
  const alreadyInstalled = () => new CoreApiError(400, { error: "Plugin already installed: kyoube.terminal" }, "Plugin already installed: kyoube.terminal");

  function racingClient(afterConflict: InstalledPlugin[]) {
    const calls: string[] = [];
    let lists = 0;
    const client = {
      ...fakeRunClient(async () => ({ status: "ok" })),
      listPlugins: async () => { calls.push("list"); return lists++ === 0 ? [] : afterConflict; },
      installLocalPlugin: async (): Promise<InstalledPlugin> => { calls.push("install"); throw alreadyInstalled(); },
      upgradePlugin: async (id: string): Promise<InstalledPlugin> => { calls.push(`upgrade ${id}`); return { id, pluginKey: "kyoube.terminal", version: "0.2.0", status: "ready", packagePath: TERMINAL_DIR }; },
    } satisfies CoreClient;
    return { client, calls };
  }

  it("lists again and counts it as installed when the row is at the bundle's version", async () => {
    const { client, calls } = racingClient([{ id: "id-1", pluginKey: "kyoube.terminal", version: "0.2.0", status: "installed", packagePath: TERMINAL_DIR }]);
    const result = await ensurePlugins({ client, log: () => {}, scan: async () => [bundle] });
    expect(calls).toEqual(["list", "install", "list"]);
    expect(result).toMatchObject({ installed: [], skipped: ["kyoube.terminal"], deferred: [] });
  });

  it("upgrades it when the other run's row is at another version and ready", async () => {
    const { client, calls } = racingClient([{ id: "id-1", pluginKey: "kyoube.terminal", version: "0.1.0", status: "ready", packagePath: TERMINAL_DIR }]);
    const result = await ensurePlugins({ client, log: () => {}, scan: async () => [bundle] });
    expect(calls).toEqual(["list", "install", "list", "upgrade id-1"]);
    expect(result.upgraded).toEqual(["kyoube.terminal"]);
  });

  it("still fails when the re-list shows no row (the conflict was something else)", async () => {
    const { client } = racingClient([]);
    await expect(ensurePlugins({ client, log: () => {}, scan: async () => [bundle] })).rejects.toThrow("Plugin already installed");
  });

  it("does not hide other install failures", async () => {
    const client = { ...fakeRunClient(async () => ({ status: "ok" })), installLocalPlugin: async (): Promise<InstalledPlugin> => { throw new CoreApiError(400, { error: "Invalid localPath" }, "Invalid localPath"); } };
    await expect(ensurePlugins({ client, log: () => {}, scan: async () => [bundle] })).rejects.toThrow("Invalid localPath");
  });
});

