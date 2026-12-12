import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_SIGN_IN,
  moveAntigravityAgents,
  readAntigravityCatalog,
  upstreamAntigravityConfig,
  type AntigravityCatalog,
  type AntigravityMoveApi,
  type MoveAgent,
} from "../src/antigravity-move.js";

/** Core 2026.1207.0's own list and default (packages/shared/dist/antigravity-models.generated.js), cut to what the tests use. */
const CATALOG: AntigravityCatalog = {
  models: ["gemini-4-neon-high", "gemini-4-argon-high", "gemini-4-argon-medium", "gemini-3.8-flash-high", "gemini-3.1-pro-low"],
  defaultModel: "gemini-3.1-pro-low",
};

/** An agent as KyoubeAI 1.22's antigravity_local adapter stored it on the demo instance. */
const OLD_CONFIG = {
  cwd: "/kyoubeai/workspaces/ava",
  env: { FOO: { type: "plain", value: "bar" } },
  mode: "",
  model: "gemini-3.8-flash-high",
  effort: "high",
  variant: "",
  timeoutSec: 20000,
  modelReasoningEffort: "",
  instructionsFilePath: "/kyoubeai/instances/default/companies/c1/agents/a1/instructions/AGENTS.md",
  instructionsRootPath: "/kyoubeai/instances/default/companies/c1/agents/a1/instructions",
  instructionsEntryFile: "AGENTS.md",
  instructionsBundleMode: "managed",
  paperclipSkillSync: { desiredSkills: ["plugin/kyoube-apps/kyoube-data", "plugin/kyoube-apps/kyoube-apps"] },
};

class FakeCore implements AntigravityMoveApi {
  agents: MoveAgent[];
  runnerOn = true;
  catalog: AntigravityCatalog | Error = CATALOG;
  refuse = new Map<string, string>();
  listError: Error | null = null;
  updates: Array<{ agentId: string; adapterType: string; adapterConfig: Record<string, unknown> }> = [];
  reads: string[] = [];
  /** The core database's terminated agents; unset, as before a test gives one, the move reads none. */
  listTerminatedAgents?: (companyId: string) => Promise<MoveAgent[]>;

  constructor(agents: MoveAgent[]) {
    this.agents = agents;
  }
  async listAgents(companyId: string) {
    this.reads.push(`agents ${companyId}`);
    if (this.listError) throw this.listError;
    return structuredClone(this.agents);
  }
  async updateAgentAdapter(agentId: string, adapterType: "paperclip_runner", adapterConfig: Record<string, unknown>) {
    const refusal = this.refuse.get(agentId);
    if (refusal) throw new Error(refusal);
    this.updates.push({ agentId, adapterType, adapterConfig: structuredClone(adapterConfig) });
    // The core keeps the adapter-agnostic and instruction keys itself (routes/agents.js:4878-4885).
    // A terminated agent is not in the list the fake serves, as the core's own list leaves it out.
    const agent = this.agents.find((row) => row.id === agentId);
    if (!agent) return;
    agent.adapterType = adapterType;
    agent.adapterConfig = { ...adapterConfig, cwd: agent.adapterConfig.cwd };
  }
  async runnerEnabled() {
    this.reads.push("adapters");
    return this.runnerOn;
  }
  async models() {
    this.reads.push("models");
    if (this.catalog instanceof Error) throw this.catalog;
    return this.catalog;
  }
}

const agent = (id: string, name: string, adapterType: string, adapterConfig: Record<string, unknown> = OLD_CONFIG, status = "idle"): MoveAgent => ({
  id, name, status, adapterType, adapterConfig: structuredClone(adapterConfig),
});

describe("upstreamAntigravityConfig", () => {
  it("keeps a model upstream lists and sends only what upstream's Antigravity reads; the core carries the rest", () => {
    expect(upstreamAntigravityConfig(OLD_CONFIG, CATALOG.models, CATALOG.defaultModel)).toEqual({
      adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.8-flash-high", acpxPermissionMode: "approve-all" },
      modelChanged: false,
    });
  });

  it("takes upstream's default for a model upstream does not list, or for none at all", () => {
    for (const model of ["claude-opus-5-5-high", "gemini-pro-orchestrator-neon", "Gemini 4 Argon (High)", "GEMINI-4-ARGON-HIGH", "", undefined]) {
      expect(upstreamAntigravityConfig({ ...OLD_CONFIG, model }, CATALOG.models, CATALOG.defaultModel)).toEqual({
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.1-pro-low", acpxPermissionMode: "approve-all" },
        modelChanged: true,
      });
    }
  });

  it("asks before anything but a Paperclip read when the agent ran without --dangerously-skip-permissions", () => {
    expect(upstreamAntigravityConfig({ ...OLD_CONFIG, dangerouslySkipPermissions: false }, CATALOG.models, CATALOG.defaultModel).adapterConfig.acpxPermissionMode).toBe("approve-reads");
    expect(upstreamAntigravityConfig({ ...OLD_CONFIG, yolo: false }, CATALOG.models, CATALOG.defaultModel).adapterConfig.acpxPermissionMode).toBe("approve-reads");
    expect(upstreamAntigravityConfig({ ...OLD_CONFIG, dangerouslySkipPermissions: true, yolo: false }, CATALOG.models, CATALOG.defaultModel).adapterConfig.acpxPermissionMode).toBe("approve-all");
    expect(upstreamAntigravityConfig({ ...OLD_CONFIG, dangerouslySkipPermissions: "false" }, CATALOG.models, CATALOG.defaultModel).adapterConfig.acpxPermissionMode).toBe("approve-all");
  });
});

describe("moveAntigravityAgents", () => {
  it("moves an agent whose model upstream lists with one update, keeping its model", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local")]);
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates).toEqual([{
      agentId: "a1",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.8-flash-high", acpxPermissionMode: "approve-all" },
    }]);
    expect(result).toEqual({
      moved: [{ agentId: "a1", name: "Ava", model: "gemini-3.8-flash-high", previousModel: "gemini-3.8-flash-high", modelChanged: false }],
      failed: [],
      waiting: [],
      held: null,
      upstreamAgents: 1,
    });
  });

  it("moves an agent on a model upstream does not list to upstream's default and says it changed", async () => {
    const core = new FakeCore([agent("a1", "Opus", "antigravity_local", { ...OLD_CONFIG, model: "claude-opus-5-5-high" })]);
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates.map((update) => update.adapterConfig.model)).toEqual(["gemini-3.1-pro-low"]);
    expect(result.moved).toEqual([{ agentId: "a1", name: "Opus", model: "gemini-3.1-pro-low", previousModel: "claude-opus-5-5-high", modelChanged: true }]);
  });

  it("leaves every other adapter alone, the core's own Antigravity included", async () => {
    const upstream = agent("u1", "Already", "paperclip_runner", { provider: "acpx", acpxAgent: "antigravity", model: "gemini-4-neon-high" });
    const core = new FakeCore([
      agent("c1a", "Claude", "claude_local", { model: "claude-opus-5-5" }),
      agent("r1", "Runner Claude", "paperclip_runner", { provider: "acpx", acpxAgent: "claude", model: "claude-opus-5-5" }),
      upstream,
      agent("a1", "Ava", "antigravity_local"),
    ]);
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates.map((update) => update.agentId)).toEqual(["a1"]);
    expect(result.moved.map((moved) => moved.name)).toEqual(["Ava"]);
    expect(result.upstreamAgents).toBe(2);
  });

  it("moves a terminated agent the core's list leaves out, found through the core database, through the same core call", async () => {
    // GET /api/companies/:id/agents leaves terminated agents out (core services/agents.js:18-20); PATCH /api/agents/:id
    // changes a terminated agent's adapter (checked on core 2026.1207.0), so only the finding goes through the database.
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local")]);
    const reads: string[] = [];
    core.listTerminatedAgents = async (companyId) => {
      reads.push(companyId);
      return [
        agent("gone", "Gone", "antigravity_local", { model: "claude-opus-5-5-high", dangerouslySkipPermissions: false }, "terminated"),
        agent("a1", "Ava", "antigravity_local", { model: "gemini-3.8-flash-high" }, "terminated"),
      ];
    };
    const result = await moveAntigravityAgents(core, "c1");
    expect(reads).toEqual(["c1"]);
    expect(core.updates).toEqual([
      { agentId: "a1", adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.8-flash-high", acpxPermissionMode: "approve-all" } },
      { agentId: "gone", adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.1-pro-low", acpxPermissionMode: "approve-reads" } },
    ]);
    expect(result.moved).toEqual([
      { agentId: "a1", name: "Ava", model: "gemini-3.8-flash-high", previousModel: "gemini-3.8-flash-high", modelChanged: false },
      { agentId: "gone", name: "Gone", model: "gemini-3.1-pro-low", previousModel: "claude-opus-5-5-high", modelChanged: true, terminated: true },
    ]);
    // A terminated agent does not run, so it does not call for the runtime.
    expect(result.upstreamAgents).toBe(1);
    expect(result.unreadTerminated).toBeUndefined();
  });

  it("still moves the listed agents when the database read of terminated agents fails, and says that only the terminated ones are held", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local")]);
    core.listTerminatedAgents = async () => { throw new Error("connect ECONNREFUSED 172.18.0.2:5432"); };
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates.map((update) => update.agentId)).toEqual(["a1"]);
    expect(result.moved.map((moved) => moved.name)).toEqual(["Ava"]);
    expect(result.held).toBeNull();
    expect(result.unreadTerminated).toBe(
      "could not read the company's terminated agents from the core database (connect ECONNREFUSED 172.18.0.2:5432), so any of them still on KyoubeAI's retired Antigravity adapter were not moved; the next pass tries again",
    );
  });

  it("holds the terminated agents with the listed ones while the core's native runner is off", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local")]);
    core.runnerOn = false;
    core.listTerminatedAgents = async () => [agent("gone", "Gone", "antigravity_local", OLD_CONFIG, "terminated")];
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates).toEqual([]);
    expect(result.held?.agents).toEqual([{ agentId: "a1", name: "Ava" }, { agentId: "gone", name: "Gone" }]);
  });

  it("lists an agent the core refused under failed with the core's message, moves the others and never throws", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local"), agent("a2", "Bo", "antigravity_local"), agent("a3", "Cy", "antigravity_local")]);
    core.refuse.set("a2", "Agent configuration changed while you were editing.");
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates.map((update) => update.agentId)).toEqual(["a1", "a3"]);
    expect(result.moved.map((moved) => moved.name)).toEqual(["Ava", "Cy"]);
    expect(result.failed).toEqual([{ agentId: "a2", name: "Bo", reason: "Agent configuration changed while you were editing." }]);
    expect(result.upstreamAgents).toBe(2);
  });

  it("makes no call on a second pass once every agent has moved", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local"), agent("a2", "Bo", "antigravity_local", { ...OLD_CONFIG, model: "gemini-pro-orchestrator-neon" })]);
    await moveAntigravityAgents(core, "c1");
    core.updates = [];
    core.reads = [];
    const second = await moveAntigravityAgents(core, "c1");
    expect(core.updates).toEqual([]);
    expect(core.reads).toEqual(["agents c1"]);
    expect(second).toEqual({ moved: [], failed: [], waiting: [], held: null, upstreamAgents: 2 });
  });

  it("reads nothing more than the agents where none is on the retired adapter", async () => {
    const core = new FakeCore([agent("c1a", "Claude", "claude_local", { model: "claude-opus-5-5" })]);
    core.runnerOn = false;
    core.catalog = new Error("no such file");
    expect(await moveAntigravityAgents(core, "c1")).toEqual({ moved: [], failed: [], waiting: [], held: null, upstreamAgents: 0 });
    expect(core.reads).toEqual(["agents c1"]);
  });

  it("makes no update while the core's native runner is off, and says where to turn it on; it never turns it on itself", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local"), agent("a2", "Bo", "antigravity_local")]);
    core.runnerOn = false;
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates).toEqual([]);
    expect(core.reads).toEqual(["agents c1", "adapters"]);
    expect(result.moved).toEqual([]);
    expect(result.held?.agents).toEqual([{ agentId: "a1", name: "Ava" }, { agentId: "a2", name: "Bo" }]);
    expect(result.held?.reason).toMatch(/native runner is off/);
    expect(result.held?.reason).toMatch(/turns on KyoubeAI Runner under Settings → Adapters/);
  });

  it("makes no update when upstream's model list cannot be read, and says why", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local")]);
    core.catalog = new Error("/app/packages/shared/dist/antigravity-models.generated.js has no apiKey.models list");
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates).toEqual([]);
    expect(result.held?.agents).toEqual([{ agentId: "a1", name: "Ava" }]);
    expect(result.held?.reason).toContain("has no apiKey.models list");
    expect(result.held?.reason).toMatch(/model list/);
  });

  it("makes no update when it cannot read whether the runner is on", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local")]);
    core.runnerEnabled = async () => { throw new Error("GET /api/adapters failed (500): boom"); };
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates).toEqual([]);
    expect(result.held?.reason).toContain("GET /api/adapters failed (500): boom");
  });

  it("leaves an agent waiting for approval, whose configuration the core freezes, for the pass after its approval", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local"), agent("p1", "New", "antigravity_local", OLD_CONFIG, "pending_approval")]);
    const result = await moveAntigravityAgents(core, "c1");
    expect(core.updates.map((update) => update.agentId)).toEqual(["a1"]);
    expect(result.waiting).toEqual([{ agentId: "p1", name: "New" }]);
  });

  it("throws when the agent list cannot be read, so an unreadable list is never taken as no agents", async () => {
    const core = new FakeCore([agent("a1", "Ava", "antigravity_local")]);
    core.listError = new Error("the core returned an unreadable agent list for c1");
    await expect(moveAntigravityAgents(core, "c1")).rejects.toThrow("unreadable agent list");
    expect(core.updates).toEqual([]);
  });
});

describe("ANTIGRAVITY_SIGN_IN", () => {
  it("says what the core's UI calls the sign-in and where a person chooses it", () => {
    expect(ANTIGRAVITY_SIGN_IN).toBe(
      "Each moved agent needs an Antigravity sign-in (Google account) or a Gemini API key: choose it as a managed connection on the agent's Harness / Runtime page, then press Retry now.",
    );
  });
});

describe("readAntigravityCatalog", () => {
  /** The shape of core 2026.1207.0's generated catalog, cut short. */
  const GENERATED = `// Generated by packages/paperclip-runner/scripts/generate-antigravity-models.mjs from the
/* BEGIN GENERATED CATALOG */
export const ANTIGRAVITY_GENERATED_MODEL_CATALOG = {
    "schema": "paperclip.antigravity.model_catalog.v1",
    "apiKey": {
        "defaultModelId": "gemini-3.1-pro-low",
        "models": [
            { "id": "gemini-4-neon-high", "label": "Gemini 4 Neon (High)" },
            { "id": "gemini-3.8-flash-high", "label": "Gemini 3.8 Flash (High)" },
            { "id": "gemini-3.1-pro-low", "label": "Gemini 3.1 Pro (Low)" }
        ]
    },
    "families": [{ "id": "gemini-3.1-pro", "label": "Gemini 3.1 Pro", "levels": ["high", "low"] }]
};
/* END GENERATED CATALOG */
`;
  async function file(name: string, text: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "kyoube-agy-catalog-"));
    const target = path.join(dir, name);
    await writeFile(target, text);
    return target;
  }

  it("reads the API-key model ids and the default from the core's generated catalog", async () => {
    expect(await readAntigravityCatalog(await file("antigravity-models.generated.js", GENERATED))).toEqual({
      models: ["gemini-4-neon-high", "gemini-3.8-flash-high", "gemini-3.1-pro-low"],
      defaultModel: "gemini-3.1-pro-low",
    });
  });

  it("refuses a file that is missing, a catalog without the list, and a default the list does not hold", async () => {
    await expect(readAntigravityCatalog("/nonexistent/antigravity-models.generated.js")).rejects.toThrow(/antigravity-models\.generated\.js/);
    await expect(readAntigravityCatalog(await file("a.js", "export const OTHER = {};\n"))).rejects.toThrow(/ANTIGRAVITY_GENERATED_MODEL_CATALOG/);
    await expect(readAntigravityCatalog(await file("b.js", 'export const ANTIGRAVITY_GENERATED_MODEL_CATALOG = { "apiKey": { "defaultModelId": "x" } };\n'))).rejects.toThrow(/apiKey\.models/);
    await expect(readAntigravityCatalog(await file("c.js", 'export const ANTIGRAVITY_GENERATED_MODEL_CATALOG = { "apiKey": { "defaultModelId": "x", "models": [{ "id": "y" }] } };\n'))).rejects.toThrow(/default model x/);
    await expect(readAntigravityCatalog(await file("d.js", 'export const ANTIGRAVITY_GENERATED_MODEL_CATALOG = { "apiKey": { "defaultModelId": "y", "models": [{ "id": "y" }, { "label": "no id" }] } };\n'))).rejects.toThrow(/apiKey\.models/);
  });
});
