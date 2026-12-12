import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { GuardReport, RulesApi } from "../src/agent-rules/api.js";
import { EMPTY_STATE, writeState } from "../src/agent-rules/state.js";
import { agentRulesEnabled, PASS_INTERVAL_MS, PLUGIN_POLL_MS, PLUGIN_WAIT_MS, runAgentRules } from "../src/commands/agent-rules.js";
import { NO_KEY_EXIT_CODE } from "../src/commands/ensure-plugins.js";
import type { KyoubeConfig } from "../src/config.js";
import { RENEWAL_CHECK_MS, type BoardKeyApi } from "../src/board-key-renewal.js";
import { readBoardKey, resolveBoardKeyPath, writeBoardKey } from "../src/key-store.js";
import { KYOUBE_TOOLS_GALLERY_KEY, type KyoubeToolsApi } from "../src/plugin-tools.js";
import { createKeptToolsStore, resolveKeptToolsPath } from "../src/plugin-tools-kept.js";
import { FakeToolCore } from "./fake-tool-core.js";

const QUIET_GUARD: GuardReport = { managers: [], updated: [], skipped: [], failures: [], selfTest: { status: "not_applicable", detail: "" } };

function api(overrides: Partial<RulesApi> = {}): RulesApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    listCompanies: async () => [{ id: "c1", name: "Acme" }],
    listAgents: async () => [],
    getGovernance: async () => ({ request_confirmation: { defaultPolicy: "human_only", cap: "human_only" }, request_checkbox_confirmation: { defaultPolicy: "human_only", cap: "human_only" }, request_item_verdicts: { defaultPolicy: "human_only", cap: "human_only" }, ask_user_questions: { defaultPolicy: "human_only", cap: "human_only" }, suggest_tasks: { defaultPolicy: "human_only", cap: "human_only" } }),
    setGovernance: async () => { calls.push("governance"); },
    getInstructionsBundle: async () => ({ mode: "managed", entryFile: "AGENTS.md", hasEntryFile: true, editable: true, legacyPromptTemplateActive: false }),
    readInstructionsFile: async () => ({ content: "", revisionId: null }),
    writeInstructionsFile: async () => {},
    reconcileGuard: async () => { calls.push("guard"); return QUIET_GUARD; },
    revertGuard: async () => { calls.push("unguard"); return { reverted: [], failures: [] }; },
    getAgentAccess: async () => [],
    applyGroups: async () => ({ protected: [], unprotected: [], people: [], skipped: [], failures: [] }),
    reportGroupSync: async () => {},
    getAskLevels: async () => ({}),
    updateAgentMetadata: async () => {},
    pluginReady: async () => true,
    // Acme already has the Kyoube tools, so a pass makes no tools write unless a test says otherwise.
    listConnections: async () => [{ id: "k1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "active" }],
    connect: async () => { calls.push("connect"); return { connectionId: "n1" }; },
    listCatalog: async () => [{ id: "e1", status: "active" }],
    finish: async () => { calls.push("finish"); },
    listEnabledEntries: async () => null,
    listAskFirst: async () => [],
    updateConnection: async () => {},
    listAgentAdapters: async () => [],
    updateAgentAdapter: async () => { calls.push("move"); },
    runnerEnabled: async () => true,
    ...overrides,
  };
}

async function setup(fake = api()) {
  const home = await mkdtemp(path.join(os.tmpdir(), "kyoube-cmd-"));
  const config = { version: 1, home, paperclipApiUrl: "http://app:3100", dataDatabaseUrl: "x", hermesHome: "x", pluginRoot: "x", publicUrl: "x", imageVersion: "x" } as KyoubeConfig;
  const lines: string[] = [];
  const sleeps: number[] = [];
  const deps = {
    readConfig: async () => config,
    createApi: () => fake,
    createKeyApi: () => keyApi(null).api,
    waitForHealth: async () => {},
    sleep: async (ms: number) => { sleeps.push(ms); },
    log: (line: string) => lines.push(line),
    now: () => new Date("2026-10-01T10:00:00Z"),
    // No core database in these tests: none of its terminated agents is on the retired adapter.
    readTerminatedAntigravityAgents: async () => [],
  };
  return { home, config, lines, sleeps, deps, fake };
}

/** The core's view of the stored key "old" (id k1, expiring EXPIRES_AT); createKey mints "new" (k2, 30 days). */
function keyApi(expiresAt: string | null, overrides: Partial<BoardKeyApi> = {}) {
  const calls: string[] = [];
  const keys = [{ id: "k1", expiresAt }];
  const api: BoardKeyApi = {
    whoAmI: async (token) => { calls.push(`me ${token}`); return { userId: "u1", keyId: token === "new" ? "k2" : "k1" }; },
    listKeys: async () => { calls.push("list"); return [...keys]; },
    createKey: async () => { calls.push("create"); keys.push({ id: "k2", expiresAt: "2026-10-31T10:00:00.000Z" }); return { id: "k2", token: "new", expiresAt: "2026-10-31T10:00:00.000Z" }; },
    revokeKey: async (token, keyId) => { calls.push(`revoke ${keyId} with ${token}`); keys.splice(keys.findIndex((key) => key.id === keyId), 1); },
    ...overrides,
  };
  return { api, calls };
}

async function storeKey(config: KyoubeConfig) {
  await writeBoardKey(resolveBoardKeyPath(config), { token: "old", userId: "u1", createdAt: "2026-09-26T00:00:00.000Z" });
}

const ENV = { KYOUBE_BOARD_API_KEY: "k" };

describe("agentRulesEnabled", () => {
  it("is on unless KYOUBE_AGENT_RULES is off", () => {
    expect(agentRulesEnabled({})).toBe(true);
    expect(agentRulesEnabled({ KYOUBE_AGENT_RULES: "on" })).toBe(true);
    expect(agentRulesEnabled({ KYOUBE_AGENT_RULES: " OFF " })).toBe(false);
  });
});

describe("runAgentRules: the Antigravity move and its runtime", () => {
  const UPSTREAM = { id: "u1", name: "Up", status: "idle", adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.8-flash-high" } };
  const RETIRED = { id: "g1", name: "Ava", status: "idle", adapterType: "antigravity_local", adapterConfig: { model: "gemini-3.8-flash-high" } };
  const CATALOG = { models: ["gemini-3.8-flash-high", "gemini-3.1-pro-low"], defaultModel: "gemini-3.1-pro-low" };

  it("starts the runtime setup once in --watch when an agent runs on the core's Antigravity, without waiting for it", async () => {
    const { deps } = await setup(api({ listAgentAdapters: async () => [UPSTREAM] }));
    const started: string[] = [];
    const ensureAntigravityRuntime = (home: string) => { started.push(home); return new Promise<never>(() => {}); };
    expect(await runAgentRules([], { watch: true }, ENV, { ...deps, ensureAntigravityRuntime, maxPasses: 3 })).toBe(0);
    expect(started).toHaveLength(1);
  });

  it("does not start it in --once, nor in --watch while no agent runs on the core's Antigravity", async () => {
    const started: string[] = [];
    const ensureAntigravityRuntime = async (home: string) => { started.push(home); };
    const once = await setup(api({ listAgentAdapters: async () => [UPSTREAM] }));
    expect(await runAgentRules([], { once: true }, ENV, { ...once.deps, ensureAntigravityRuntime })).toBe(0);
    const none = await setup(api());
    expect(await runAgentRules([], { watch: true }, ENV, { ...none.deps, ensureAntigravityRuntime, maxPasses: 2 })).toBe(0);
    expect(started).toEqual([]);
  });

  it("moves an agent with the model list it is given, says so once, and then starts the runtime setup for it", async () => {
    const agents = [structuredClone(RETIRED)];
    const fake = api({
      listAgentAdapters: async () => structuredClone(agents),
      updateAgentAdapter: async (agentId, adapterType, adapterConfig) => { Object.assign(agents.find((row) => row.id === agentId)!, { adapterType, adapterConfig }); },
    });
    const { deps, lines } = await setup(fake);
    const started: string[] = [];
    expect(await runAgentRules([], { watch: true }, ENV, {
      ...deps, maxPasses: 2, readAntigravityModels: async () => CATALOG, ensureAntigravityRuntime: async (home: string) => { started.push(home); },
    })).toBe(0);
    expect(agents[0]?.adapterType).toBe("paperclip_runner");
    expect(lines.filter((line) => line.startsWith("kyoube: moved"))).toHaveLength(1);
    expect(started).toHaveLength(1);
  });

  it("reads the terminated agents from the core database with the command's environment and moves them through the core", async () => {
    const moved: string[] = [];
    const fake = api({ updateAgentAdapter: async (agentId) => { moved.push(agentId); } });
    const { deps, lines } = await setup(fake);
    const envs: NodeJS.ProcessEnv[] = [];
    const readTerminatedAntigravityAgents = async (env: NodeJS.ProcessEnv) => {
      envs.push(env);
      return [{ ...structuredClone(RETIRED), id: "t1", name: "Tess", status: "terminated", companyId: "c1" }];
    };
    expect(await runAgentRules([], { once: true }, ENV, { ...deps, readAntigravityModels: async () => CATALOG, readTerminatedAntigravityAgents })).toBe(0);
    expect(envs).toEqual([ENV]);
    expect(moved).toEqual(["t1"]);
    expect(lines.find((line) => line.startsWith("kyoube: moved"))).toContain("Tess (terminated)");
  });

  it("stops reading the core database in --watch once a pass finds no agent left on the retired adapter", async () => {
    const terminated = [{ ...structuredClone(RETIRED), id: "t1", name: "Tess", status: "terminated", companyId: "c1" }];
    const fake = api({ updateAgentAdapter: async () => { terminated.length = 0; } });
    const { deps } = await setup(fake);
    let reads = 0;
    const readTerminatedAntigravityAgents = async () => { reads += 1; return structuredClone(terminated); };
    expect(await runAgentRules([], { watch: true }, ENV, { ...deps, maxPasses: 4, readAntigravityModels: async () => CATALOG, readTerminatedAntigravityAgents })).toBe(0);
    // The first pass moves Tess, the second finds no one left, and the last two read nothing.
    expect(reads).toBe(2);
  });

  it("keeps reading it while an agent on the retired adapter is left where the pass could not move it", async () => {
    const { deps } = await setup(api({ listAgentAdapters: async () => [structuredClone(RETIRED)], runnerEnabled: async () => false }));
    let reads = 0;
    const readTerminatedAntigravityAgents = async () => { reads += 1; return []; };
    await runAgentRules([], { watch: true }, ENV, { ...deps, maxPasses: 3, readAntigravityModels: async () => CATALOG, readTerminatedAntigravityAgents });
    expect(reads).toBe(3);
  });
});

describe("runAgentRules: the kept Kyoube tools connections", () => {
  it("says a malformed file of them once in --watch, and again only when the file changes", async () => {
    const { deps, home, lines } = await setup();
    const file = resolveKeptToolsPath(home);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "{ not json");
    let passes = 0;
    const sleep = async () => {
      passes += 1;
      if (passes === 2) await writeFile(file, "{ still not json");
    };
    expect(await runAgentRules([], { watch: true }, ENV, { ...deps, sleep, maxPasses: 4 })).toBe(0);
    expect(lines.filter((line) => line.startsWith("kyoube: ignoring malformed"))).toHaveLength(2);
  });
});

describe("runAgentRules", () => {
  it("needs a mode", async () => {
    const { deps, lines } = await setup();
    expect(await runAgentRules([], {}, ENV, deps)).toBe(1);
    expect(lines[0]).toContain("usage: kyoube agent-rules");
  });

  // Ruling R15: groups are their own feature. With the rules off a pass connects the Kyoube tools, moves
  // Antigravity agents (neither has anything to do here) and syncs the groups, and runs no rule step.
  const groupCalls = (calls: string[]): Partial<RulesApi> => ({
    getAgentAccess: async () => { calls.push("access"); return [{ agentId: "a1", allowedUserIds: [] }]; },
    applyGroups: async () => { calls.push("apply"); return { protected: ["a1"], unprotected: [], people: [], skipped: [], failures: [] }; },
    reportGroupSync: async () => { calls.push("report"); },
  });

  it("with the rules off, --watch runs the group step and none of the rules each pass and says so", async () => {
    const calls: string[] = [];
    const { deps, lines, sleeps, fake, home } = await setup(api(groupCalls(calls)));
    const statePath = path.join(home, ".kyoube", "agent-rules.json");
    // The rules were applied before the switch went off: lastPass must keep saying so for doctor.
    await writeState(statePath, { ...EMPTY_STATE, governancePrevious: { c1: { request_confirmation: null } }, lastPass: { at: "2026-10-01T09:00:00.000Z", mode: "apply", companies: [], failures: [] } });
    expect(await runAgentRules([], { watch: true }, { ...ENV, KYOUBE_AGENT_RULES: "off" }, { ...deps, maxPasses: 2 })).toBe(0);
    expect(fake.calls).toEqual([]); // no governance, guard or rules block
    expect(calls).toEqual(["access", "apply", "report", "access", "apply", "report"]);
    expect(sleeps).toEqual([PASS_INTERVAL_MS]);
    expect(lines).toEqual(["kyoube: agent rules are off (KYOUBE_AGENT_RULES=off); Kyoube tools, Antigravity agents and user groups only: 1 company, 1 change, 0 skipped, 0 failures"]);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    expect(saved.lastPass).toMatchObject({ mode: "apply", at: "2026-10-01T09:00:00.000Z" });
    expect(saved.governancePrevious).toEqual({ c1: { request_confirmation: null } });
    expect(saved.lastGroupsPass).toMatchObject({ mode: "groups", companies: [{ name: "Acme", groups: { protected: ["a1"] } }] });
  });

  it("with the rules off, --once exits 1 and prints a group failure", async () => {
    const { deps, lines } = await setup(api({ getAgentAccess: async () => { throw new Error("boom"); } }));
    expect(await runAgentRules([], { once: true }, { ...ENV, KYOUBE_AGENT_RULES: "off" }, deps)).toBe(1);
    expect(lines).toContain("kyoube: user groups: Acme: groups failed: boom");
  });

  it("off never touches groups, with the rules on or off", async () => {
    for (const env of [ENV, { ...ENV, KYOUBE_AGENT_RULES: "off" }]) {
      const calls: string[] = [];
      const { deps } = await setup(api(groupCalls(calls)));
      expect(await runAgentRules(["off"], {}, env, deps)).toBe(0);
      expect(calls).toEqual([]);
    }
  });

  it("--once runs one pass, saves the state file and logs the summary", async () => {
    const { deps, lines, home, fake } = await setup();
    expect(await runAgentRules([], { once: true }, ENV, deps)).toBe(0);
    expect(fake.calls).toEqual(["guard"]);
    expect(lines).toEqual(["kyoube: agent rules: 1 company, 0 changes, 0 skipped, 0 failures; self-test not applicable"]);
    const saved = JSON.parse(await readFile(path.join(home, ".kyoube", "agent-rules.json"), "utf8"));
    expect(saved.lastPass.mode).toBe("apply");
  });

  it("creates the rules token once (mode 600) and hands the same token to the API on every run, rules on, off or reverting", async () => {
    const { deps, home, lines } = await setup();
    const tokens: string[] = [];
    const fake = api();
    const capturing = { ...deps, createApi: (_opts: unknown, rulesToken: string) => { tokens.push(rulesToken); return fake; } };
    expect(await runAgentRules([], { once: true }, ENV, capturing)).toBe(0);
    expect(await runAgentRules([], { once: true }, { ...ENV, KYOUBE_AGENT_RULES: "off" }, capturing)).toBe(0);
    expect(await runAgentRules(["off"], {}, ENV, capturing)).toBe(0);
    const file = path.join(home, "kyoube", "rules-token");
    const stored = (await readFile(file, "utf8")).trim();
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(tokens).toEqual([stored, stored, stored]);
    expect(lines.join("\n")).not.toContain(stored);
  });

  it("says once, in its own line, that a pass connected the Kyoube tools in a company, with the rules on or off", async () => {
    for (const env of [ENV, { ...ENV, KYOUBE_AGENT_RULES: "off" }]) {
      let connections: Array<{ id: string; galleryKey: string | null; status: string }> = [];
      const fake = api({ listConnections: async () => connections });
      fake.finish = async () => { fake.calls.push("finish"); connections = [{ id: "n1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "active" }]; };
      const { deps, lines } = await setup(fake);
      expect(await runAgentRules([], { watch: true }, env, { ...deps, maxPasses: 2 })).toBe(0);
      expect(fake.calls.filter((call) => call === "connect" || call === "finish")).toEqual(["connect", "finish"]);
      expect(lines.filter((line) => line.startsWith("kyoube: Kyoube tools"))).toEqual(['kyoube: Kyoube tools connected in "Acme": every agent there can use them']);
    }
  });

  it("brings back, from the kept file on the home volume, a connection a re-install of kyoube.apps archived, and says so once", async () => {
    const core = new FakeToolCore();
    const k1 = core.seed("c1", { tools: ["data_query"], access: { agentIds: ["a1"] } });
    const before = core.live("c1");
    const tools = { listConnections: core.listConnections, connect: core.connect, listCatalog: core.listCatalog, finish: core.finish, listEnabledEntries: core.listEnabledEntries, listAskFirst: core.listAskFirst, updateConnection: core.updateConnection };
    const fake = api({
      ...(Object.fromEntries(Object.entries(tools).map(([name, method]) => [name, method.bind(core)])) as Partial<Omit<KyoubeToolsApi, "listAgents">>),
      // The connection's agent is still there: the restore keeps it.
      listAgents: async () => [{ id: "a1", name: "Writer", status: "idle" }],
    });
    const { deps, lines, home } = await setup(fake);
    await createKeptToolsStore(resolveKeptToolsPath(home)).edit((companies) => {
      companies.c1 = [{ connectionId: k1, keptAt: "2026-10-01T09:59:30.000Z", status: "active", enabled: true, tools: ["data_query"], askFirst: [], access: { agentIds: ["a1"] } }];
    });
    core.uninstallKyoubeApps();
    core.pluginReady = true;
    expect(await runAgentRules([], { watch: true }, ENV, { ...deps, maxPasses: 2 })).toBe(0);
    expect(core.live("c1")).toEqual(before);
    expect(await createKeptToolsStore(resolveKeptToolsPath(home)).read()).toEqual({});
    expect(lines.filter((line) => line.startsWith("kyoube: Kyoube tools"))).toEqual(['kyoube: Kyoube tools connection brought back in "Acme" as it was before kyoube.apps was re-installed']);
  });

  it("--once exits 1 and prints each failure", async () => {
    const { deps, lines } = await setup(api({ reconcileGuard: async () => { throw new Error("boom"); } }));
    expect(await runAgentRules([], { once: true }, ENV, deps)).toBe(1);
    expect(lines).toContain("kyoube: agent rules: Acme: guard failed: boom");
  });

  it("--once without a board key says so", async () => {
    const { deps } = await setup();
    expect(await runAgentRules([], { once: true }, {}, deps)).toBe(NO_KEY_EXIT_CODE);
  });

  it("--watch passes once a minute and logs an unchanged summary only once", async () => {
    const { deps, lines, sleeps, fake } = await setup();
    expect(await runAgentRules([], { watch: true }, ENV, { ...deps, maxPasses: 3 })).toBe(0);
    expect(fake.calls).toEqual(["guard", "guard", "guard"]);
    expect(sleeps).toEqual([PASS_INTERVAL_MS, PASS_INTERVAL_MS]);
    expect(lines).toHaveLength(1);
  });

  it("--watch says the missing key, a failed pass and a pass's failures each once while unchanged, all from one memory", async () => {
    // One step per pass; the wait between two passes moves to the next step.
    const script = ["no-key", "no-key", "ok", "ok", "down", "down", "ok", "down", "fail", "fail", "down", "fail", "no-key"];
    let step = 0;
    const env: NodeJS.ProcessEnv = {};
    const at = () => script[step];
    const fake = api({ reconcileGuard: async () => { if (at() === "fail") throw new Error("boom"); return QUIET_GUARD; } });
    const { deps, lines, sleeps } = await setup(fake);
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      if (ms !== PASS_INTERVAL_MS) return;
      step += 1;
      env.KYOUBE_BOARD_API_KEY = at() === "no-key" ? undefined : "k";
    };
    const waitForHealth = async () => { if (at() === "down") throw new Error("core down"); };
    expect(await runAgentRules([], { watch: true }, env, { ...deps, sleep, waitForHealth, maxPasses: script.length })).toBe(0);
    const ok = "kyoube: agent rules: 1 company, 0 changes, 0 skipped, 0 failures; self-test not applicable";
    const failed = "kyoube: agent rules: 1 company, 0 changes, 0 skipped, 1 failure; self-test not applicable";
    const failures = "kyoube: agent rules: Acme: guard failed: boom";
    const wait = "kyoube: agent rules wait for a board API key (kyoube setup)";
    const down = "kyoube: agent rules pass failed: core down";
    expect(lines).toEqual([wait, ok, down, down, failed, failures, down, failures, wait]);
    expect(sleeps).toEqual(Array(script.length - 1).fill(PASS_INTERVAL_MS));
  });

  it("--once says a missing key and a failed pass on their own lines", async () => {
    const { deps, lines } = await setup();
    expect(await runAgentRules([], { once: true }, {}, deps)).toBe(NO_KEY_EXIT_CODE);
    expect(await runAgentRules([], { once: true }, ENV, { ...deps, waitForHealth: async () => { throw new Error("core down"); } })).toBe(1);
    expect(lines).toEqual(["kyoube: no board API key yet — run kyoube setup", "kyoube: agent rules pass failed: core down"]);
  });

  it("--watch renews a stored key with under a week left before its first pass, the pass uses the new key, and the old one goes an hour later", async () => {
    for (const env of [{}, { KYOUBE_AGENT_RULES: "off" }]) {
      const { deps, config, lines } = await setup();
      await storeKey(config);
      const core = keyApi("2026-10-05T10:00:00.000Z");
      const keysSeen: Array<string | undefined> = [];
      const createApi = (opts: { apiKey?: string }) => { keysSeen.push(opts.apiKey); return api(); };
      let clock = new Date("2026-10-01T10:00:00Z").getTime();
      const sleep = async (ms: number) => { clock += ms; };
      const passes = RENEWAL_CHECK_MS / PASS_INTERVAL_MS + 1;
      expect(await runAgentRules([], { watch: true }, env, { ...deps, createApi, createKeyApi: () => core.api, sleep, now: () => new Date(clock), maxPasses: passes })).toBe(0);
      expect(core.calls).toEqual(["me old", "list", "create", "me new", "revoke k1 with new", "me new", "list"]);
      expect((await readBoardKey(resolveBoardKeyPath(config)))?.token).toBe("new");
      expect(new Set(keysSeen)).toEqual(new Set(["new"]));
      expect(lines[0]).toBe("kyoube: board key renewed; the new one expires 2026-10-31, and the old one is revoked within the hour");
    }
  });

  it("says when the replaced key cannot be revoked, once", async () => {
    const { deps, config, lines } = await setup();
    await storeKey(config);
    const core = keyApi("2026-10-05T10:00:00.000Z", { revokeKey: async () => { throw new Error("boom"); } });
    let clock = new Date("2026-10-01T10:00:00Z").getTime();
    const sleep = async (ms: number) => { clock += ms; };
    const passes = 2 * (RENEWAL_CHECK_MS / PASS_INTERVAL_MS) + 1;
    await runAgentRules([], { watch: true }, {}, { ...deps, createKeyApi: () => core.api, sleep, now: () => new Date(clock), maxPasses: passes });
    expect(lines.filter((line) => line.startsWith("kyoube: could not revoke the replaced board key k1;"))).toHaveLength(1);
  });

  it("--watch asks about the key at the first pass and then hourly, not every minute", async () => {
    const { deps, config } = await setup();
    await storeKey(config);
    const core = keyApi("2026-12-01T10:00:00.000Z");
    let clock = new Date("2026-10-01T10:00:00Z").getTime();
    const sleep = async (ms: number) => { clock += ms; };
    const passes = RENEWAL_CHECK_MS / PASS_INTERVAL_MS + 1;
    expect(await runAgentRules([], { watch: true }, {}, { ...deps, createKeyApi: () => core.api, sleep, now: () => new Date(clock), maxPasses: passes })).toBe(0);
    expect(core.calls).toEqual(["me old", "list", "me old", "list"]);
  });

  it("never renews a key from the environment or --api-key, nor in --once", async () => {
    const { deps, config } = await setup();
    await storeKey(config);
    let asked = 0;
    const createKeyApi = () => { asked += 1; return keyApi("2026-10-05T10:00:00.000Z").api; };
    await runAgentRules([], { watch: true }, ENV, { ...deps, createKeyApi, maxPasses: 1 });
    await runAgentRules([], { watch: true, "api-key": "flag" }, {}, { ...deps, createKeyApi, maxPasses: 1 });
    await runAgentRules([], { once: true }, {}, { ...deps, createKeyApi });
    expect(asked).toBe(0);
  });

  it("logs a failed renewal once, keeps the old key and still runs the pass", async () => {
    const { deps, config, lines, fake } = await setup();
    await storeKey(config);
    let clock = new Date("2026-10-01T10:00:00Z").getTime();
    const sleep = async (ms: number) => { clock += ms; };
    let attempts = 0;
    const core = keyApi("2026-10-05T10:00:00.000Z", { createKey: async () => { attempts += 1; throw new Error("boom"); } });
    const passes = 2 * (RENEWAL_CHECK_MS / PASS_INTERVAL_MS) + 1;
    expect(await runAgentRules([], { watch: true }, {}, { ...deps, createKeyApi: () => core.api, sleep, now: () => new Date(clock), maxPasses: passes })).toBe(0);
    expect(attempts).toBe(3);
    expect(lines.filter((line) => line.startsWith("kyoube: could not renew the board key: boom."))).toHaveLength(1);
    expect((await readBoardKey(resolveBoardKeyPath(config)))?.token).toBe("old");
    expect(fake.calls).toHaveLength(passes);
  });

  it("waits for the plugin worker before a pass", async () => {
    let probes = 0;
    const { deps, lines, sleeps, fake } = await setup(api({ pluginReady: async () => ++probes > 2 }));
    expect(await runAgentRules([], { watch: true }, ENV, { ...deps, maxPasses: 1 })).toBe(0);
    expect(sleeps).toEqual([PLUGIN_POLL_MS, PLUGIN_POLL_MS]);
    expect(fake.calls).toEqual(["guard"]);
    expect(lines).toEqual(["kyoube: agent rules: 1 company, 0 changes, 0 skipped, 0 failures; self-test not applicable"]);
  });

  it("runs the pass anyway once the plugin has had its time, so a plugin that never comes up is reported", async () => {
    const { deps, sleeps, fake } = await setup(api({ pluginReady: async () => false }));
    expect(await runAgentRules([], { once: true }, ENV, deps)).toBe(0);
    expect(sleeps).toHaveLength(PLUGIN_WAIT_MS / PLUGIN_POLL_MS);
    expect(fake.calls).toEqual(["guard"]);
  });

  it("off reverts even while the switch is off", async () => {
    const { deps, lines, fake } = await setup();
    expect(await runAgentRules(["off"], {}, { ...ENV, KYOUBE_AGENT_RULES: "off" }, deps)).toBe(0);
    // No recorded previous values, so the five people-only entries are removed: one governance write.
    expect(fake.calls).toEqual(["governance", "unguard"]);
    expect(lines[0]).toBe("kyoube: agent rules removed: 1 company, 1 change, 0 failures");
  });

  it("--once aborts before any pass if state file is unwritable", async () => {
    const { deps, lines, home, fake } = await setup();
    // Make .kyoube a regular file so mkdir fails
    await writeFile(path.join(home, ".kyoube"), "blocked");
    expect(await runAgentRules([], { once: true }, ENV, deps)).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(lines.some((line) => line.includes("agent rules pass failed"))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("--once aborts before any remote write when the state directory is read-only", async () => {
    const { deps, lines, home, fake } = await setup();
    const stateDir = path.join(home, ".kyoube");
    await mkdir(stateDir);
    await chmod(stateDir, 0o555);
    try {
      expect(await runAgentRules([], { once: true }, ENV, deps)).toBe(1);
      expect(fake.calls).toEqual([]);
      expect(lines.some((line) => line.includes("agent rules pass failed"))).toBe(true);
    } finally {
      await chmod(stateDir, 0o755);
    }
  });

  it("keeps the governance another pass saved while this one ran", async () => {
    let statePath = "";
    // This pass finds the five kinds already people-only, so it records nothing for c1; the other
    // pass, which set them, recorded what was there before.
    const { deps, home } = await setup(api({
      reconcileGuard: async () => {
        await writeState(statePath, { ...EMPTY_STATE, governancePrevious: { c1: { request_confirmation: null } } });
        return QUIET_GUARD;
      },
    }));
    statePath = path.join(home, ".kyoube", "agent-rules.json");
    expect(await runAgentRules([], { once: true }, ENV, deps)).toBe(0);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    expect(saved.governancePrevious).toEqual({ c1: { request_confirmation: null } });
    expect(saved.lastPass.mode).toBe("apply");
  });

  it.skipIf(process.getuid?.() === 0)("saves its own record when it cannot re-read the file, and says so", async () => {
    let statePath = "";
    const { deps, lines, home } = await setup(api({
      reconcileGuard: async () => {
        await writeState(statePath, EMPTY_STATE);
        await chmod(statePath, 0o000);
        return QUIET_GUARD;
      },
    }));
    statePath = path.join(home, ".kyoube", "agent-rules.json");
    expect(await runAgentRules([], { once: true }, ENV, deps)).toBe(1);
    expect(lines.some((line) => line.startsWith(`kyoube: agent rules: could not save ${statePath}: EACCES`))).toBe(true);
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    expect(saved.governancePrevious).toEqual({ c1: {} });
    expect(saved.lastPass.mode).toBe("apply");
  });

  it("off saves its record as it is, so the governance it put back is forgotten", async () => {
    const { deps, home } = await setup(api({ getGovernance: async () => ({ request_confirmation: { cap: "anyone" } }) }));
    const statePath = path.join(home, ".kyoube", "agent-rules.json");
    expect(await runAgentRules([], { once: true }, ENV, deps)).toBe(0);
    expect(JSON.parse(await readFile(statePath, "utf8")).governancePrevious.c1.request_confirmation).toEqual({ cap: "anyone" });
    expect(await runAgentRules(["off"], {}, ENV, deps)).toBe(0);
    expect(JSON.parse(await readFile(statePath, "utf8")).governancePrevious).toEqual({});
  });
});
