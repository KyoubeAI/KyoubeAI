import { describe, expect, it } from "vitest";
import type { AgentRef, GuardReport, GuardRevertReport, InstructionsBundle, RulesApi } from "../src/agent-rules/api.js";
import { GROUP_ROUTES, GUARD_PLUGIN_ROUTES, STUDIO_ROUTES } from "../src/agent-rules/api.js";
import { RULES_BLOCK, rulesBlock } from "../src/agent-rules/block.js";
import type { Governance } from "../src/agent-rules/governance.js";
import { applyPass, describeError, groupsPass, revertPass, syncReportError } from "../src/agent-rules/pass.js";
import { antigravityLines, failureLines, toolsLines } from "../src/agent-rules/report.js";
import { ANTIGRAVITY_SIGN_IN, type AntigravityCatalog, type MoveAgent } from "../src/antigravity-move.js";
import type { TerminatedAntigravityAgent } from "../src/antigravity-db.js";
import { EMPTY_STATE } from "../src/agent-rules/state.js";
import { CoreApiError } from "../src/core-api.js";
import { keepKyoubeTools, KYOUBE_TOOLS_GALLERY_KEY, type KyoubeToolsApi } from "../src/plugin-tools.js";
import { FakeToolCore, MemoryKeptStore, TOOL_NAMES } from "./fake-tool-core.js";

const NOW = new Date("2026-10-01T10:00:00Z");
const MANAGED: InstructionsBundle = { mode: "managed", entryFile: "AGENTS.md", hasEntryFile: true, editable: true, legacyPromptTemplateActive: false };
const FORBIDDEN = "forbidden: the kyoube CLI's rules token or a company owner or admin is required";
const QUIET_GUARD: GuardReport = { managers: [], updated: [], skipped: [], failures: [], selfTest: { status: "not_applicable", detail: "" } };

class FakeApi implements RulesApi {
  companies = [{ id: "c1", name: "Acme" }];
  agents: Record<string, AgentRef[]> = { c1: [{ id: "a1", name: "Writer", status: "idle" }, { id: "a2", name: "Gone", status: "terminated" }] };
  governance: Record<string, Governance> = { c1: {} };
  bundles: Record<string, InstructionsBundle> = {};
  files: Record<string, string> = { a1: "You are an agent.\n" };
  revisions: Record<string, number> = {};
  guard: GuardReport = QUIET_GUARD;
  calls: string[] = [];
  failing = new Set<string>();

  private check(key: string) {
    if (this.failing.has(key)) throw new Error(`refused ${key}`);
  }
  async listCompanies() { this.check("listCompanies"); return this.companies; }
  async listAgents(companyId: string) { this.check(`listAgents:${companyId}`); return this.agents[companyId] ?? []; }
  async getGovernance(companyId: string) { return structuredClone(this.governance[companyId] ?? {}); }
  async setGovernance(companyId: string, governance: Governance) { this.check(`setGovernance:${companyId}`); this.calls.push(`governance ${companyId}`); this.governance[companyId] = structuredClone(governance); }
  async getInstructionsBundle(agentId: string) { return this.bundles[agentId] ?? MANAGED; }
  async readInstructionsFile(agentId: string) { return { content: this.files[agentId] ?? "", revisionId: `rev-${agentId}-${this.revisions[agentId] ?? 0}` }; }
  async writeInstructionsFile(agentId: string, _path: string, content: string, baseRevisionId: string | null) {
    this.check(`write:${agentId}`);
    this.calls.push(`write ${agentId}`);
    if (baseRevisionId !== `rev-${agentId}-${this.revisions[agentId] ?? 0}`) throw new Error(`409 stale base ${baseRevisionId}`);
    this.files[agentId] = content;
    this.revisions[agentId] = (this.revisions[agentId] ?? 0) + 1;
  }
  async reconcileGuard(companyId: string) {
    if (this.failing.has("guard403")) throw new CoreApiError(403, { error: FORBIDDEN }, FORBIDDEN, `POST ${GUARD_PLUGIN_ROUTES.reconcile}`);
    if (this.failing.has("guard404")) throw new CoreApiError(404, { error: "Plugin not found" }, "Plugin not found", `POST ${GUARD_PLUGIN_ROUTES.reconcile}`);
    this.calls.push(`guard ${companyId}`);
    return this.guard;
  }
  async revertGuard(companyId: string): Promise<GuardRevertReport> {
    if (this.failing.has("guard403")) throw new CoreApiError(403, { error: FORBIDDEN }, FORBIDDEN, `POST ${GUARD_PLUGIN_ROUTES.revert}`);
    this.calls.push(`unguard ${companyId}`); return { reverted: [], failures: [] }; }
  async pluginReady() { return true; }
  access: Record<string, Array<{ agentId: string; allowedUserIds: string[] }>> = { c1: [] };
  groupsReport = { protected: [] as string[], unprotected: [] as string[], people: [] as string[], skipped: [] as Array<{ id: string; reason: string }>, failures: [] as Array<{ id: string; step: string; error: string }> };
  syncReports: Array<{ companyId: string; syncedAt: string; error: string | null }> = [];
  async getAgentAccess(companyId: string) {
    if (this.failing.has("access403")) throw new CoreApiError(403, { error: FORBIDDEN }, FORBIDDEN, `POST ${GROUP_ROUTES.access}`);
    this.check(`access:${companyId}`);
    return structuredClone(this.access[companyId] ?? []); }
  async applyGroups(companyId: string, agents: Array<{ agentId: string; allowedUserIds: string[] }>) { this.check(`applyGroups:${companyId}`); this.calls.push(`groups ${companyId} ${agents.length}`); return structuredClone(this.groupsReport); }
  async reportGroupSync(companyId: string, report: { syncedAt: string; error: string | null }) { this.syncReports.push({ companyId, ...report }); }
  levels: Record<string, Record<string, "none" | "any">> = { c1: {} };
  metadataWrites: Array<{ agentId: string; metadata: Record<string, unknown> }> = [];
  async getAskLevels(companyId: string) {
    if (this.failing.has("studio503")) throw new CoreApiError(503, { error: "Plugin worker not running" }, "Plugin worker not running", `POST ${STUDIO_ROUTES.askLevels}`);
    if (this.failing.has("studio403")) throw new CoreApiError(403, { error: FORBIDDEN }, FORBIDDEN, `POST ${STUDIO_ROUTES.askLevels}`);
    this.check(`levels:${companyId}`);
    return structuredClone(this.levels[companyId] ?? {});
  }
  async updateAgentMetadata(agentId: string, metadata: Record<string, unknown>) {
    this.check(`meta:${agentId}`);
    this.calls.push(`meta ${agentId}`);
    this.metadataWrites.push({ agentId, metadata: structuredClone(metadata) });
    for (const list of Object.values(this.agents)) for (const row of list) if (row.id === agentId) row.metadata = structuredClone(metadata);
  }
  /** Each company's tool connections; c1 already has the Kyoube tools, so the other tests see no tools step write. */
  toolConnections: Record<string, Array<{ id: string; galleryKey: string | null; status: string }>> = { c1: [{ id: "k1", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "active" }] };
  toolCalls: string[] = [];
  async listConnections(companyId: string) {
    this.check(`connections:${companyId}`);
    return structuredClone(this.toolConnections[companyId] ?? []);
  }
  async connect(companyId: string, galleryKey: string, _connectionMethodKey: "default") {
    if (this.failing.has("tools404")) throw new CoreApiError(404, { error: "Tool app gallery entry not found" }, "Tool app gallery entry not found", `POST /api/companies/${companyId}/tools/apps/connect`);
    this.check(`connect:${companyId}`);
    this.toolCalls.push(`connect ${companyId}`);
    const id = `conn-${companyId}`;
    (this.toolConnections[companyId] ??= []).push({ id, galleryKey, status: "draft" });
    return { connectionId: id };
  }
  async listCatalog() { return [{ id: "e1", status: "active" }]; }
  async finish(companyId: string, connectionId: string) {
    this.toolCalls.push(`finish ${companyId}`);
    for (const row of this.toolConnections[companyId] ?? []) if (row.id === connectionId) row.status = "active";
  }
  async listEnabledEntries(): Promise<null> { throw new Error("not used"); }
  async listAskFirst(): Promise<[]> { throw new Error("not used"); }
  async updateConnection(): Promise<void> { throw new Error("not used"); }
  /** Each company's agents as the Antigravity move reads them; none by default, so the other tests see no move. */
  adapterAgents: Record<string, MoveAgent[]> = {};
  runnerOn = true;
  runnerReads = 0;
  async listAgentAdapters(companyId: string) {
    this.check(`adapters:${companyId}`);
    return structuredClone(this.adapterAgents[companyId] ?? []);
  }
  async updateAgentAdapter(agentId: string, adapterType: "paperclip_runner", adapterConfig: Record<string, unknown>) {
    this.check(`move:${agentId}`);
    this.calls.push(`move ${agentId} ${String(adapterConfig.model)}`);
    for (const list of Object.values(this.adapterAgents)) {
      for (const row of list) if (row.id === agentId) Object.assign(row, { adapterType, adapterConfig: structuredClone(adapterConfig) });
    }
  }
  async runnerEnabled() {
    this.runnerReads += 1;
    return this.runnerOn;
  }
}

const deps = (api: RulesApi) => ({ api, now: () => NOW });

describe("applyPass", () => {
  it("sets G1, reconciles G2 and writes the rules block, then records it all", async () => {
    const api = new FakeApi();
    const { report, state } = await applyPass(deps(api), EMPTY_STATE);
    expect(api.calls).toEqual(["governance c1", "guard c1", "groups c1 0", "write a1"]);
    expect(api.governance.c1?.request_confirmation).toEqual({ defaultPolicy: "human_only", cap: "human_only" });
    expect(api.files.a1?.startsWith(RULES_BLOCK)).toBe(true);
    expect(report.companies[0]).toMatchObject({ companyId: "c1", governance: "set", rulesUpdated: ["Writer"], writes: 2, failures: [] });
    expect(state.governancePrevious.c1?.request_confirmation).toBeNull();
    expect(state.lastPass).toEqual(report);
    expect(report.at).toBe(NOW.toISOString());
  });

  it("makes no writes on a second pass and keeps the first recorded governance", async () => {
    const api = new FakeApi();
    api.governance.c1 = { request_confirmation: { cap: "anyone" } };
    const first = await applyPass(deps(api), EMPTY_STATE);
    api.calls = [];
    const second = await applyPass(deps(api), first.state);
    expect(api.calls).toEqual(["guard c1", "groups c1 0"]);
    expect(second.report.companies[0]?.writes).toBe(0);
    expect(second.state.governancePrevious.c1?.request_confirmation).toEqual({ cap: "anyone" });
  });

  it("skips agents it may not edit and says why, without writing", async () => {
    const api = new FakeApi();
    api.agents.c1 = [
      { id: "ext", name: "External", status: "idle" },
      { id: "leg", name: "Legacy", status: "idle" },
      { id: "none", name: "Empty", status: "idle" },
      { id: "bad", name: "Broken", status: "idle" },
    ];
    api.bundles = { ext: { ...MANAGED, mode: "external" }, leg: { ...MANAGED, legacyPromptTemplateActive: true }, none: { ...MANAGED, hasEntryFile: false } };
    api.files = { bad: "<!-- kyoube:working-rules v1. x -->\nno end\n" };
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[0]?.skipped).toEqual([
      { agent: "External", reason: "its instructions are not a managed bundle KyoubeAI can edit (mode external)" },
      { agent: "Legacy", reason: "it still uses the legacy prompt template" },
      { agent: "Empty", reason: "its instructions bundle has no AGENTS.md" },
      { agent: "Broken", reason: "AGENTS.md: the rules block markers are incomplete or repeated (1 start, 0 end)" },
    ]);
    expect(api.calls.filter((call) => call.startsWith("write"))).toEqual([]);
  });

  it("leaves an agent waiting for approval alone, without a skipped entry (the plugin's report lists it)", async () => {
    const api = new FakeApi();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle" }, { id: "p1", name: "Hire", status: "pending_approval" }];
    api.files.p1 = "You are new.\n";
    const bundlesRead: string[] = [];
    const getBundle = api.getInstructionsBundle.bind(api);
    api.getInstructionsBundle = async (agentId: string) => { bundlesRead.push(agentId); return getBundle(agentId); };
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(bundlesRead).toEqual(["a1"]);
    expect(api.calls.filter((call) => call.startsWith("write"))).toEqual(["write a1"]);
    expect(api.files.p1).toBe("You are new.\n");
    expect(report.companies[0]?.skipped).toEqual([]);
  });

  it("carries the guard's skipped agents, failures and a failed self-test", async () => {
    const api = new FakeApi();
    api.guard = {
      ...QUIET_GUARD,
      skipped: [{ agentId: "m", name: "CTO", reason: "has an authorization policy KyoubeAI does not change" }],
      failures: [{ agentId: "x", name: "QA", step: "grants", error: "nope" }],
      selfTest: { status: "fail", detail: "QA can still assign to its manager CTO (allow_grant)" },
    };
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[0]?.skipped).toContainEqual({ agent: "CTO", reason: "has an authorization policy KyoubeAI does not change" });
    expect(report.companies[0]?.failures).toEqual([
      { step: "guard", agent: "QA", error: "grants: nope" },
      { step: "guard", error: "self-test failed: QA can still assign to its manager CTO (allow_grant)" },
    ]);
  });

  it("keeps going when one step or one agent fails", async () => {
    const api = new FakeApi();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle" }, { id: "a3", name: "Coder", status: "idle" }];
    api.files.a3 = "Code.\n";
    api.failing.add("setGovernance:c1");
    api.failing.add("write:a1");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    const company = report.companies[0]!;
    expect(company.governance).toBe("failed");
    expect(company.failures.map((failure) => `${failure.step} ${failure.agent ?? ""}`.trim())).toEqual(["governance", "rules Writer"]);
    expect(company.rulesUpdated).toEqual(["Coder"]);
    expect(api.calls).toContain("guard c1");
  });

  it("writes on the revision it read, so a save made in between is refused and kept, and the next pass adds the block", async () => {
    const api = new FakeApi();
    // Someone saves Writer's AGENTS.md between the pass's read and its write.
    const read = api.readInstructionsFile.bind(api);
    api.readInstructionsFile = async (agentId: string) => {
      const file = await read(agentId);
      api.files[agentId] = "Edited by a person.\n";
      api.revisions[agentId] = (api.revisions[agentId] ?? 0) + 1;
      return file;
    };
    const { report, state } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[0]?.failures.map((failure) => `${failure.step} ${failure.agent}`)).toEqual(["rules Writer"]);
    expect(report.companies[0]?.failures[0]?.error).toContain("stale base");
    expect(api.files.a1).toBe("Edited by a person.\n");
    api.readInstructionsFile = read;
    await applyPass(deps(api), state);
    expect(api.files.a1).toContain("Edited by a person.\n");
    expect(api.files.a1).toContain(RULES_BLOCK);
  });

  it("says the guard plugin is missing, and still writes the rules block", async () => {
    const api = new FakeApi();
    api.failing.add("guard404");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[0]?.failures[0]?.error).toMatch(/^the kyoube\.agent-rules plugin is not installed or not ready \(POST \/api\/plugins\/kyoube\.agent-rules\/api\/reconcile → 404\)/);
    expect(report.companies[0]?.rulesUpdated).toEqual(["Writer"]);
  });

  it("records a failure to list companies and stops there", async () => {
    const api = new FakeApi();
    api.failing.add("listCompanies");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.failures).toEqual([{ step: "list", error: "refused listCompanies" }]);
    expect(report.companies).toEqual([]);
  });

  it("records governance even when unchanged, to preserve pre-existing people-only settings", async () => {
    const api = new FakeApi();
    // Start with all five kinds already set to people-only
    api.governance.c1 = {
      request_confirmation: { defaultPolicy: "human_only", cap: "human_only" },
      request_checkbox_confirmation: { defaultPolicy: "human_only", cap: "human_only" },
      request_item_verdicts: { defaultPolicy: "human_only", cap: "human_only" },
      ask_user_questions: { defaultPolicy: "human_only", cap: "human_only" },
      suggest_tasks: { defaultPolicy: "human_only", cap: "human_only" },
    };
    const { report, state } = await applyPass(deps(api), EMPTY_STATE);
    // No governance write should have happened
    expect(api.calls.filter((call) => call.startsWith("governance"))).toEqual([]);
    // But the previous values should be recorded as empty (no change)
    expect(state.governancePrevious.c1).toEqual({});
  });
});

describe("revertPass", () => {
  it("puts governance back, asks the plugin to revert, removes the blocks and forgets the record", async () => {
    const api = new FakeApi();
    api.governance.c1 = { request_confirmation: { cap: "anyone" } };
    const applied = await applyPass(deps(api), EMPTY_STATE);
    api.calls = [];
    const { report, state } = await revertPass(deps(api), applied.state);
    expect(api.governance.c1).toEqual({ request_confirmation: { cap: "anyone" } });
    expect(api.calls).toEqual(["governance c1", "unguard c1", "write a1"]);
    expect(api.files.a1).toBe("You are an agent.\n\n## Handoffs\n\nNone. To add a standing handoff, write a line such as\n\"QA Agent tests every code change before it is marked done.\"\n");
    expect(state.governancePrevious).toEqual({});
    expect(report.mode).toBe("revert");
    expect(report.companies[0]?.governance).toBe("restored");
  });

  it("without a recorded value, removes only KyoubeAI's exact entries", async () => {
    const api = new FakeApi();
    await applyPass(deps(api), EMPTY_STATE);
    await revertPass(deps(api), EMPTY_STATE);
    expect(api.governance.c1).toEqual({});
  });

  it("with empty recorded governance (pre-existing people-only), makes no governance write", async () => {
    const api = new FakeApi();
    // Start with all five kinds already set to people-only
    api.governance.c1 = {
      request_confirmation: { defaultPolicy: "human_only", cap: "human_only" },
      request_checkbox_confirmation: { defaultPolicy: "human_only", cap: "human_only" },
      request_item_verdicts: { defaultPolicy: "human_only", cap: "human_only" },
      ask_user_questions: { defaultPolicy: "human_only", cap: "human_only" },
      suggest_tasks: { defaultPolicy: "human_only", cap: "human_only" },
    };
    // Run apply first to record empty previous
    const applied = await applyPass(deps(api), EMPTY_STATE);
    api.calls = [];
    // Now run revert with that state
    const { report, state } = await revertPass(deps(api), applied.state);
    // No governance write should happen since we're just restoring what was there
    expect(api.calls.filter((call) => call.startsWith("governance"))).toEqual([]);
    // Governance should be unchanged (still all people-only)
    expect(api.governance.c1).toEqual({
      request_confirmation: { defaultPolicy: "human_only", cap: "human_only" },
      request_checkbox_confirmation: { defaultPolicy: "human_only", cap: "human_only" },
      request_item_verdicts: { defaultPolicy: "human_only", cap: "human_only" },
      ask_user_questions: { defaultPolicy: "human_only", cap: "human_only" },
      suggest_tasks: { defaultPolicy: "human_only", cap: "human_only" },
    });
    expect(state.governancePrevious).toEqual({});
  });
});

describe("group step", () => {
  it("reads agent access, applies it after the guard, and reports the sync", async () => {
    const api = new FakeApi();
    api.access.c1 = [{ agentId: "a1", allowedUserIds: ["u1"] }];
    api.groupsReport.people = ["u1"];
    const { report } = await applyPass({ api, now: () => NOW }, EMPTY_STATE);
    expect(api.calls).toContain("groups c1 1");
    expect(report.companies[0]!.groups?.people).toEqual(["u1"]);
    expect(api.syncReports).toEqual([{ companyId: "c1", syncedAt: NOW.toISOString(), error: null }]);
  });

  it("skips the group step entirely when agent access cannot be read", async () => {
    const api = new FakeApi();
    api.failing.add("access:c1");
    const { report } = await applyPass({ api, now: () => NOW }, EMPTY_STATE);
    expect(api.calls.some((call) => call.startsWith("groups "))).toBe(false);
    expect(report.companies[0]!.failures).toContainEqual(expect.objectContaining({ step: "groups" }));
    expect(api.syncReports[0]!.error).toMatch(/refused access:c1/);
  });

  it("never applies an unreadable agent-access list as no groups", async () => {
    const api = new FakeApi();
    api.getAgentAccess = async () => { throw new Error("kyoube.apps returned an unreadable agent-access list: no agents array"); };
    const { report } = await applyPass({ api, now: () => NOW }, EMPTY_STATE);
    expect(api.calls.some((call) => call.startsWith("groups "))).toBe(false);
    expect(report.companies[0]!.failures).toContainEqual({ step: "groups", error: expect.stringMatching(/unreadable agent-access list/) });
    expect(api.syncReports[0]!.error).toMatch(/unreadable agent-access list/);
  });

  it("names the company and the rules token file when a plugin refuses the CLI", async () => {
    const api = new FakeApi();
    api.failing.add("guard403");
    api.failing.add("access403");
    const { report } = await applyPass({ api, now: () => NOW }, EMPTY_STATE);
    const failures = report.companies[0]!.failures;
    expect(failures).toContainEqual({ step: "guard", error: expect.stringMatching(/^the plugin refused the kyoube CLI in "Acme" \(POST \/api\/plugins\/kyoube\.agent-rules\/api\/reconcile → 403\): .*; check that the rules token file \(kyoube\/rules-token on the home volume\) exists and the node user can read it$/) });
    expect(failures).toContainEqual({ step: "groups", error: expect.stringMatching(/^the plugin refused the kyoube CLI in "Acme" \(POST \/api\/plugins\/kyoube\.apps\/api\/groups\/agent-access → 403\)/) });
    // Nothing applied, and no sync report the same refusal would only bounce.
    expect(api.calls.some((call) => call.startsWith("groups "))).toBe(false);
    expect(api.syncReports).toEqual([]);
    expect(failureLines(report)[0]).toMatch(/^kyoube: agent rules: Acme: guard failed: the plugin refused the kyoube CLI in "Acme"/);
  });

  it("tells the operator to add the board key's user when the core refuses the company", () => {
    const refusal = new CoreApiError(403, { error: "User does not have access to this company" }, "User does not have access to this company", "POST /api/plugins/kyoube.agent-rules/api/reconcile");
    const message = describeError(refusal, "Acme");
    expect(message).toContain('add the board key\'s user to "Acme" as a member (any role)');
    expect(message).not.toContain("rules token file");
    expect(describeError(new CoreApiError(403, { error: FORBIDDEN }, FORBIDDEN, "POST /api/plugins/kyoube.agent-rules/api/reconcile"), "Acme")).toContain("rules token file");
  });

  it("names the company on a refused revert too", async () => {
    const api = new FakeApi();
    api.failing.add("guard403");
    const { report } = await revertPass({ api, now: () => NOW }, EMPTY_STATE);
    expect(report.companies[0]!.failures).toContainEqual({ step: "guard", error: expect.stringMatching(/refused the kyoube CLI in "Acme".*\/revert → 403/) });
  });

  it("reports group failures from the plugin as pass failures", async () => {
    const api = new FakeApi();
    api.groupsReport.failures = [{ id: "u2", step: "grants", error: "nope" }];
    const { report } = await applyPass({ api, now: () => NOW }, EMPTY_STATE);
    expect(report.companies[0]!.failures).toContainEqual({ step: "groups", agent: "u2", error: "grants: nope" });
    expect(api.syncReports[0]!.error).toBe("1 failure(s); see kyoube doctor");
  });
});

describe("group step: sync report and a missing kyoube.apps (R17)", () => {
  it("cuts a long error to fit the sync-report route's 2000-character cap", async () => {
    const api = new FakeApi();
    const long = "x".repeat(5000);
    api.getAgentAccess = async () => { throw new Error(long); };
    const { report } = await applyPass({ api, now: () => NOW }, EMPTY_STATE);
    const sent = api.syncReports[0]!.error!;
    expect(sent).toHaveLength(1991);
    expect(sent).toBe(`${"x".repeat(1990)}…`);
    // The pass report keeps the whole message for kyoube doctor.
    expect(report.companies[0]!.failures).toContainEqual({ step: "groups", error: long });
    expect(syncReportError("short")).toBe("short");
    expect(syncReportError("y".repeat(2000))).toBe("y".repeat(2000));
    expect(syncReportError(null)).toBeNull();
  });

  for (const [what, error] of [
    ["not installed (404 Plugin not found)", new CoreApiError(404, { error: "Plugin not found" }, "Plugin not found", `POST ${GROUP_ROUTES.access}`)],
    ["not ready (503)", new CoreApiError(503, { error: "plugin not ready" }, "plugin not ready", `POST ${GROUP_ROUTES.access}`)],
  ] as const) {
    it(`skips the group step quietly when kyoube.apps is ${what}`, async () => {
      const api = new FakeApi();
      api.getAgentAccess = async () => { throw error; };
      const { report } = await applyPass({ api, now: () => NOW }, EMPTY_STATE);
      expect(api.calls.some((call) => call.startsWith("groups "))).toBe(false);
      expect(api.syncReports).toEqual([]);
      expect(report.companies[0]!.failures).toEqual([]);
      expect(report.companies[0]!.groups).toBeNull();
    });
  }

  it("still reports any other read failure, such as a 404 for a moved route", async () => {
    const api = new FakeApi();
    api.getAgentAccess = async () => { throw new CoreApiError(404, { error: "Not found" }, "Not found", `POST ${GROUP_ROUTES.access}`); };
    const { report } = await applyPass({ api, now: () => NOW }, EMPTY_STATE);
    expect(report.companies[0]!.failures).toContainEqual({ step: "groups", error: expect.stringContaining("the core no longer accepts") });
    expect(api.syncReports).toHaveLength(1);
  });
});

describe("groupsPass (KYOUBE_AGENT_RULES=off, ruling R15)", () => {
  it("runs only the group step in every company and records it apart from the last rules pass", async () => {
    const api = new FakeApi();
    api.access.c1 = [{ agentId: "a1", allowedUserIds: [] }];
    const before = { ...EMPTY_STATE, lastPass: { at: "2026-10-01T09:00:00.000Z", mode: "apply" as const, companies: [], failures: [] } };
    const { report, state } = await groupsPass({ api, now: () => NOW }, before);
    expect(api.calls).toEqual(["groups c1 1"]);
    expect(api.files.a1).toBe("You are an agent.\n");
    expect(report).toMatchObject({ mode: "groups", companies: [{ name: "Acme", governance: "already", guard: null, rulesUpdated: [] }] });
    expect(api.syncReports).toEqual([{ companyId: "c1", syncedAt: NOW.toISOString(), error: null }]);
    expect(state.lastPass).toEqual(before.lastPass);
    expect(state.lastGroupsPass).toBe(report);
  });
});

describe("Kyoube tools step (core 2026.1207.0: plugin tools reach agents only through a connection)", () => {
  /** Acme already has the Kyoube tools; Beta was created after the update and has none. */
  function twoCompanies() {
    const api = new FakeApi();
    api.companies = [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }];
    api.agents.c2 = [];
    api.governance.c2 = {};
    api.access.c2 = [];
    api.levels.c2 = {};
    return api;
  }

  it("connects the Kyoube tools in a company that has none, says so, and counts the write", async () => {
    const api = twoCompanies();
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(api.toolCalls).toEqual(["connect c2", "finish c2"]);
    expect(report.companies.map((company) => company.tools)).toEqual(["present", "connected"]);
    expect(report.companies[1]).toMatchObject({ name: "Beta", failures: [] });
    expect(report.companies[1]!.writes).toBeGreaterThanOrEqual(1);
    expect(toolsLines(report)).toEqual(['kyoube: Kyoube tools connected in "Beta": every agent there can use them']);
    expect(failureLines(report)).toEqual([]);
  });

  it("runs before the group step and leaves the rest of the pass as it was", async () => {
    const api = twoCompanies();
    const order: string[] = [];
    const connect = api.connect.bind(api);
    api.connect = async (companyId, galleryKey, method) => { order.push(`tools ${companyId}`); return connect(companyId, galleryKey, method); };
    const applyGroups = api.applyGroups.bind(api);
    api.applyGroups = async (companyId, agents) => { order.push(`groups ${companyId}`); return applyGroups(companyId, agents); };
    await applyPass(deps(api), EMPTY_STATE);
    expect(order).toEqual(["groups c1", "tools c2", "groups c2"]);
    expect(api.calls).toEqual(["governance c1", "guard c1", "groups c1 0", "write a1", "governance c2", "guard c2", "groups c2 0"]);
  });

  it("makes no second connection on the next pass", async () => {
    const api = twoCompanies();
    const first = await applyPass(deps(api), EMPTY_STATE);
    const second = await applyPass(deps(api), first.state);
    expect(api.toolCalls).toEqual(["connect c2", "finish c2"]);
    expect(second.report.companies.map((company) => company.tools)).toEqual(["present", "present"]);
    expect(toolsLines(second.report)).toEqual([]);
  });

  it("leaves a removed (archived) connection alone on every pass", async () => {
    const api = twoCompanies();
    api.toolConnections.c2 = [{ id: "k2", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "archived" }];
    const first = await applyPass(deps(api), EMPTY_STATE);
    await applyPass(deps(api), first.state);
    expect(api.toolCalls).toEqual([]);
    expect(api.toolConnections.c2).toEqual([{ id: "k2", galleryKey: KYOUBE_TOOLS_GALLERY_KEY, status: "archived" }]);
  });

  it("also runs with the rules off (KYOUBE_AGENT_RULES=off), before the group step", async () => {
    const api = twoCompanies();
    const { report } = await groupsPass(deps(api), EMPTY_STATE);
    expect(api.toolCalls).toEqual(["connect c2", "finish c2"]);
    expect(api.calls).toEqual(["groups c1 0", "groups c2 0"]);
    expect(report.companies.map((company) => company.tools)).toEqual(["present", "connected"]);
    expect(toolsLines(report)).toEqual(['kyoube: Kyoube tools connected in "Beta": every agent there can use them']);
  });

  it("is quiet while kyoube.apps is not installed or not ready (connect answers 404)", async () => {
    const api = twoCompanies();
    api.failing.add("tools404");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[1]!.tools).toBe("plugin-absent");
    expect(failureLines(report)).toEqual([]);
    expect(toolsLines(report)).toEqual([]);
  });

  it("records a failure in that company's report and goes on with the pass and the other companies", async () => {
    const api = twoCompanies();
    api.companies = [{ id: "c2", name: "Beta" }, { id: "c3", name: "Gamma" }];
    for (const id of ["c3"]) { api.agents[id] = []; api.governance[id] = {}; api.access[id] = []; api.levels[id] = {}; }
    api.failing.add("connect:c2");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    const [beta, gamma] = report.companies;
    expect(beta!.failures).toEqual([{ step: "tools", error: "could not connect the Kyoube tools: refused connect:c2" }]);
    expect(beta!.tools).toBe("failed");
    expect(gamma!.tools).toBe("connected");
    expect(api.calls).toEqual(["governance c2", "guard c2", "groups c2 0", "governance c3", "guard c3", "groups c3 0"]);
    expect(failureLines(report)).toEqual(["kyoube: agent rules: Beta: tools failed: could not connect the Kyoube tools: refused connect:c2"]);
  });

  it("never connects when the connection list cannot be read", async () => {
    const api = twoCompanies();
    api.failing.add("connections:c2");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(api.toolCalls).toEqual([]);
    expect(report.companies[1]!.failures).toEqual([{ step: "tools", error: "could not connect the Kyoube tools: refused connections:c2" }]);
  });

  it("names the route and the company when the core refuses it", async () => {
    const api = twoCompanies();
    const refusal = "User does not have access to this company";
    api.connect = async (companyId) => { throw new CoreApiError(403, { error: refusal }, refusal, `POST /api/companies/${companyId}/tools/apps/connect`); };
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[1]!.failures).toEqual([
      { step: "tools", error: expect.stringMatching(/^could not connect the Kyoube tools: the core refused the board key in "Beta" \(POST \/api\/companies\/c2\/tools\/apps\/connect → 403\)/) },
    ]);
  });

  it("is not part of kyoube agent-rules off", async () => {
    const api = twoCompanies();
    await revertPass(deps(api), EMPTY_STATE);
    expect(api.toolCalls).toEqual([]);
  });
});

describe("Kyoube tools kept across a re-install of kyoube.apps (which archives every connection of it)", () => {
  const LATER = new Date(NOW.getTime() + 60_000);
  const TOOL_METHODS = ["listConnections", "connect", "listCatalog", "finish", "listEnabledEntries", "listAskFirst", "updateConnection"] as const;

  /** Acme (c1) and Beta (c2), whose tool routes are the fake core's; `reinstall` is what ensure-plugins does to kyoube.apps. */
  function world() {
    const api = new FakeApi();
    api.companies = [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }];
    api.agents.c2 = [];
    api.governance.c2 = {};
    api.access.c2 = [];
    api.levels.c2 = {};
    const core = new FakeToolCore();
    // One company's agents for the rules, the keep, the restore and the core's finish alike.
    core.agentsOf = (companyId) => (api.agents[companyId] ?? []).map((agent) => agent.id);
    const tools = Object.fromEntries(TOOL_METHODS.map((method) => [method, (core[method] as (...args: unknown[]) => unknown).bind(core)])) as unknown as KyoubeToolsApi;
    Object.assign(api, tools);
    const store = new MemoryKeptStore();
    const reinstall = async () => {
      await keepKyoubeTools(api, store, { listCompanies: async () => api.companies, now: NOW, log: () => {} });
      core.uninstallKyoubeApps();
      core.pluginReady = true;
    };
    const pass = (state = EMPTY_STATE) => applyPass({ api, now: () => LATER, keptTools: store }, state);
    return { api, core, store, reinstall, pass };
  }

  it("an active connection survives a re-install with the same tools, ask-first tools and access, and is said once", async () => {
    const { core, store, reinstall, pass } = world();
    core.seed("c1", { tools: ["data_list_tables", "data_query", "data_delete"], askFirst: ["data_delete"], access: { agentIds: ["a1"] } });
    core.seed("c2");
    const before = [core.live("c1"), core.live("c2")];
    await reinstall();
    expect([core.live("c1"), core.live("c2")]).toEqual([[], []]);
    const { report } = await pass();
    expect([core.live("c1"), core.live("c2")]).toEqual(before);
    expect(report.companies.map((company) => company.tools)).toEqual(["restored", "restored"]);
    expect(report.companies.every((company) => company.writes >= 1)).toBe(true);
    expect(failureLines(report)).toEqual([]);
    expect(toolsLines(report)).toEqual([
      'kyoube: Kyoube tools connection brought back in "Acme" as it was before kyoube.apps was re-installed',
      'kyoube: Kyoube tools connection brought back in "Beta" as it was before kyoube.apps was re-installed',
    ]);
    expect(store.companies).toEqual({});
    const second = await pass();
    expect(second.report.companies.map((company) => company.tools)).toEqual(["present", "present"]);
    expect(toolsLines(second.report)).toEqual([]);
  });

  it("a paused or disabled connection comes back paused or disabled", async () => {
    const { core, reinstall, pass } = world();
    core.seed("c1", { enabled: false, tools: ["data_query"] });
    core.seed("c2", { status: "disabled" });
    const before = [core.live("c1"), core.live("c2")];
    await reinstall();
    await pass();
    expect([core.live("c1"), core.live("c2")]).toEqual(before);
    expect(before.map((company) => [company[0]!.status, company[0]!.enabled])).toEqual([["active", false], ["disabled", true]]);
  });

  it("a company that had an archived connection, or none, gets nothing from the restore", async () => {
    const { core, store, reinstall, pass } = world();
    core.seed("c1", { status: "archived" });
    await reinstall();
    expect(store.companies).toEqual({});
    core.calls = [];
    const { report } = await pass();
    // Acme's removal stands; Beta, which had none, gets the one connection every pass gives a company without any (plugin-tools.ts).
    expect(core.live("c1")).toEqual([]);
    expect(core.live("c2")).toEqual([{ status: "active", enabled: true, installs: [{ targetType: "company", targetId: "c2" }], tools: [...TOOL_NAMES].sort(), askFirst: [] }]);
    expect(core.calls.filter((call) => call.startsWith("connect"))).toEqual(["connect c2"]);
    expect(report.companies.map((company) => company.tools)).toEqual(["removed", "connected"]);
  });

  it("a restore that fails is retried on the next pass, finishing the same connection, and never stops the pass", async () => {
    const { api, core, store, reinstall, pass } = world();
    core.seed("c1");
    core.seed("c2");
    const before = core.live("c1");
    await reinstall();
    core.failOnce.add("finish c1");
    const first = await pass();
    const [acme, beta] = first.report.companies;
    expect(acme!.tools).toBe("failed");
    expect(acme!.failures).toEqual([{ step: "tools", error: expect.stringMatching(/^could not bring back the Kyoube tools connection that re-installing kyoube\.apps removed: POST \/api\/companies\/c1\/tools\/apps\/\S+\/finish failed \(500\): boom$/) }]);
    expect(beta!.tools).toBe("restored");
    expect(api.calls).toEqual(["governance c1", "guard c1", "groups c1 0", "write a1", "governance c2", "guard c2", "groups c2 0"]);
    expect(store.companies.c1).toEqual([expect.objectContaining({ restoring: { connectionId: expect.any(String), finished: false } })]);

    const second = await pass(first.state);
    expect(second.report.companies[0]!.tools).toBe("restored");
    expect(core.live("c1")).toEqual(before);
    expect(core.connections.filter((row) => row.companyId === "c1" && row.status !== "archived")).toHaveLength(1);
    expect(store.companies).toEqual({});
  });

  it("an agent purged between the keep and the restore is left out, and the others get their tools back", async () => {
    const { api, core, reinstall, pass } = world();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle" }, { id: "a3", name: "Editor", status: "idle" }];
    core.seed("c1", { tools: ["data_query"], access: { agentIds: ["a1", "a3"] } });
    await reinstall();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle" }];
    const { report } = await pass();
    expect(report.companies[0]!.tools).toBe("restored");
    expect(failureLines(report)).toEqual([]);
    expect(core.live("c1")).toEqual([{ status: "active", enabled: true, installs: [{ targetType: "agent", targetId: "a1" }], tools: ["data_query"], askFirst: [] }]);
  });

  it("a restore the core refuses says what the core answered", async () => {
    const { core, reinstall, pass } = world();
    core.seed("c1", { access: { agentIds: ["a1"] } });
    await reinstall();
    // The agent is gone by the time the finish runs, after the restore listed it.
    core.agentsOf = () => [];
    const { report } = await pass();
    expect(report.companies[0]!.failures).toEqual([
      { step: "tools", error: expect.stringMatching(/^could not bring back the Kyoube tools connection that re-installing kyoube\.apps removed: POST \/api\/companies\/c1\/tools\/apps\/\S+\/finish failed \(422\): All app access agent ids must belong to the same company$/) },
    ]);
  });

  it("a connection a restore made and a person removed before it was done stays removed, and the entry goes", async () => {
    const { core, store, reinstall, pass } = world();
    core.seed("c1");
    await reinstall();
    core.failOnce.add("finish c1");
    const first = await pass();
    expect(first.report.companies[0]!.tools).toBe("failed");
    for (const row of core.connections) if (row.companyId === "c1" && row.status !== "archived") row.status = "archived";
    core.calls = [];
    const second = await pass(first.state);
    const third = await pass(second.state);
    expect(store.companies).toEqual({});
    expect(core.calls.filter((call) => call === "connect c1")).toEqual([]);
    expect(core.live("c1")).toEqual([]);
    expect([second, third].map(({ report }) => report.companies[0]!.tools)).toEqual(["removed", "removed"]);
  });

  it("the kept connection is cleared once brought back, so a person's later removal sticks", async () => {
    const { core, store, reinstall, pass } = world();
    core.seed("c1");
    await reinstall();
    await pass();
    expect(store.companies).toEqual({});
    for (const row of core.connections) if (row.companyId === "c1") row.status = "archived";
    core.calls = [];
    const later = await pass();
    await pass(later.state);
    expect(core.live("c1")).toEqual([]);
    expect(core.calls.filter((call) => call === "connect c1")).toEqual([]);
    expect(later.report.companies[0]!.tools).toBe("removed");
  });

  it("waits quietly while kyoube.apps is not back yet, then brings it back", async () => {
    const { core, store, reinstall, pass } = world();
    core.seed("c1");
    const before = core.live("c1");
    await reinstall();
    core.pluginReady = false;
    const first = await pass();
    expect(first.report.companies[0]!.tools).toBe("plugin-absent");
    expect(failureLines(first.report)).toEqual([]);
    expect(store.companies.c1).toHaveLength(1);
    core.pluginReady = true;
    await pass(first.state);
    expect(core.live("c1")).toEqual(before);
  });

  it("says so when it cannot record what it brought back, and goes on", async () => {
    const { core, store, reinstall, pass } = world();
    core.seed("c1");
    await reinstall();
    store.failEdit = true;
    const { report } = await pass();
    expect(report.companies[0]!.tools).toBe("restored");
    expect(report.companies[0]!.failures).toEqual([{ step: "tools", error: "could not record which Kyoube tools connections are still to be brought back: EACCES: permission denied" }]);
    expect(report.companies[1]!.failures).toEqual([]);
  });

  it("a kept file it cannot read is a failure of the pass, and every company still gets its other steps", async () => {
    const { api, core, store, reinstall } = world();
    core.seed("c1");
    await reinstall();
    store.read = async () => { throw new Error("EIO: i/o error"); };
    const { report } = await applyPass({ api, now: () => LATER, keptTools: store }, EMPTY_STATE);
    expect(report.failures).toEqual([{ step: "tools", error: "could not read which Kyoube tools connections are waiting to be brought back: EIO: i/o error" }]);
    expect(report.companies.map((company) => company.tools)).toEqual(["removed", "connected"]);
  });

  it("brings them back with the rules off too", async () => {
    const { api, core, store, reinstall } = world();
    core.seed("c1");
    const before = core.live("c1");
    await reinstall();
    const { report } = await groupsPass({ api, now: () => LATER, keptTools: store }, EMPTY_STATE);
    expect(report.companies[0]!.tools).toBe("restored");
    expect(core.live("c1")).toEqual(before);
  });
});

describe("ask levels", () => {
  it("copies a level into the agent's metadata, then writes the block for that level", async () => {
    const api = new FakeApi();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle", metadata: { note: "kept" } }];
    api.levels.c1 = { a1: "none" };
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(api.calls).toEqual(["governance c1", "guard c1", "groups c1 0", "meta a1", "write a1"]);
    expect(api.metadataWrites).toEqual([{ agentId: "a1", metadata: { note: "kept", kyoubeAskLevel: "none" } }]);
    expect(api.files.a1?.startsWith(rulesBlock("none"))).toBe(true);
    expect(report.companies[0]).toMatchObject({ askLevelsUpdated: ["Writer"], failures: [] });
  });

  it("puts back a level an agent changed itself, and keeps the agent's other metadata keys", async () => {
    const api = new FakeApi();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle", metadata: { kyoubeAskLevel: "any", paperclipNote: 1 } }];
    await applyPass(deps(api), EMPTY_STATE);
    expect(api.metadataWrites).toEqual([{ agentId: "a1", metadata: { paperclipNote: 1 } }]);
    expect(api.files.a1?.startsWith(RULES_BLOCK)).toBe(true);
  });

  it("makes no writes once metadata and blocks agree", async () => {
    const api = new FakeApi();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle", metadata: {} }];
    api.levels.c1 = { a1: "any" };
    const first = await applyPass(deps(api), EMPTY_STATE);
    expect(api.metadataWrites).toEqual([{ agentId: "a1", metadata: { kyoubeAskLevel: "any" } }]);
    api.calls = [];
    const second = await applyPass(deps(api), first.state);
    expect(api.calls).toEqual(["guard c1", "groups c1 0"]);
    expect(second.report.companies[0]?.writes).toBe(0);
  });

  it("leaves terminated and waiting agents alone, and keeps a built-in agent at its line whatever Studio says", async () => {
    const api = new FakeApi();
    api.agents.c1 = [
      { id: "b1", name: "Coach", status: "idle", metadata: { paperclipBuiltInAgent: { key: "reflection-coach", featureKeys: [] } } },
      { id: "t1", name: "Gone", status: "terminated", metadata: null },
      { id: "w1", name: "New", status: "pending_approval", metadata: null },
      { id: "bt", name: "Old coach", status: "terminated", metadata: { paperclipBuiltInAgent: { key: "reflection-coach", featureKeys: [] }, kyoubeAskLevel: "any" } },
      { id: "bw", name: "New coach", status: "pending_approval", metadata: { paperclipBuiltInAgent: { key: "reflection-coach", featureKeys: [] }, kyoubeAskLevel: "any" } },
    ];
    api.levels.c1 = { b1: "none", t1: "none", w1: "none", bt: "none", bw: "none" };
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(api.metadataWrites).toEqual([]);
    expect(api.files.b1?.startsWith(RULES_BLOCK)).toBe(true);
    expect(report.companies[0]).toMatchObject({ askLevelsUpdated: [], failures: [] });
  });

  it("puts a built-in agent that raised its own level back at its line, keeping the core's marker", async () => {
    const api = new FakeApi();
    const marker = { key: "reflection-coach", featureKeys: ["reflection"] };
    api.agents.c1 = [{ id: "b1", name: "Coach", status: "idle", metadata: { paperclipBuiltInAgent: marker, kyoubeAskLevel: "any" } }];
    api.levels.c1 = { b1: "any" };
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(api.metadataWrites).toEqual([{ agentId: "b1", metadata: { paperclipBuiltInAgent: marker } }]);
    expect(api.files.b1?.startsWith(RULES_BLOCK)).toBe(true);
    expect(report.companies[0]).toMatchObject({ askLevelsUpdated: ["Coach"], failures: [] });
  });

  it("copies Studio's level to an agent that gave itself a marker the core would not read", async () => {
    const api = new FakeApi();
    const forged = { key: "reflection-coach" };
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle", metadata: { paperclipBuiltInAgent: forged } }];
    api.levels.c1 = { a1: "none" };
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(api.metadataWrites).toEqual([{ agentId: "a1", metadata: { paperclipBuiltInAgent: forged, kyoubeAskLevel: "none" } }]);
    expect(api.files.a1?.startsWith(rulesBlock("none"))).toBe(true);
    expect(report.companies[0]).toMatchObject({ askLevelsUpdated: ["Writer"], failures: [] });
  });

  it("holds a built-in agent's block at its line even when putting its level back fails", async () => {
    const api = new FakeApi();
    api.agents.c1 = [{ id: "b1", name: "Coach", status: "idle", metadata: { paperclipBuiltInAgent: { key: "reflection-coach", featureKeys: [] }, kyoubeAskLevel: "any" } }];
    api.failing.add("meta:b1");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[0]?.failures).toEqual([{ step: "asklevels", agent: "Coach", error: "refused meta:b1" }]);
    expect(api.files.b1?.startsWith(RULES_BLOCK)).toBe(true);
  });

  it("never writes the metadata of an agent the core listed without a metadata field", async () => {
    const api = new FakeApi();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle", metadata: undefined }];
    api.levels.c1 = { a1: "none" };
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(api.metadataWrites).toEqual([]);
    expect(api.files.a1?.startsWith(RULES_BLOCK)).toBe(true);
    expect(report.companies[0]).toMatchObject({ askLevelsUpdated: [], failures: [], skipped: [] });
  });

  it("ignores a level for an agent that is not in the company", async () => {
    const api = new FakeApi();
    api.levels.c1 = { elsewhere: "any" };
    await applyPass(deps(api), EMPTY_STATE);
    expect(api.metadataWrites).toEqual([]);
  });

  it("skips the copy and reports it when the levels cannot be read, and the block follows the metadata", async () => {
    const api = new FakeApi();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle", metadata: { kyoubeAskLevel: "any" } }];
    api.failing.add("levels:c1");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(api.metadataWrites).toEqual([]);
    expect(report.companies[0]?.failures).toEqual([{ step: "asklevels", error: "refused levels:c1" }]);
    expect(api.files.a1?.startsWith(rulesBlock("any"))).toBe(true);
  });

  it("names the rules token file when Studio refuses the CLI", async () => {
    const api = new FakeApi();
    api.failing.add("studio403");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[0]?.failures[0]?.error).toMatch(/kyoube\/rules-token/);
  });

  it("skips quietly while Studio's worker is not running", async () => {
    const api = new FakeApi();
    api.failing.add("studio503");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[0]?.failures).toEqual([]);
    expect(api.metadataWrites).toEqual([]);
  });

  it("records a failed metadata write, and the block keeps the level the agent still has", async () => {
    const api = new FakeApi();
    api.agents.c1 = [{ id: "a1", name: "Writer", status: "idle", metadata: null }];
    api.levels.c1 = { a1: "none" };
    api.failing.add("meta:a1");
    const { report } = await applyPass(deps(api), EMPTY_STATE);
    expect(report.companies[0]?.failures).toEqual([{ step: "asklevels", agent: "Writer", error: "refused meta:a1" }]);
    expect(api.files.a1?.startsWith(RULES_BLOCK)).toBe(true);
  });

  it("off removes the key from every agent that has it, built-in agents included, keeping the rest of its metadata", async () => {
    const api = new FakeApi();
    const marker = { key: "reflection-coach", featureKeys: [] };
    api.agents.c1 = [
      { id: "a1", name: "Writer", status: "idle", metadata: { kyoubeAskLevel: "none", note: "kept" } },
      { id: "a3", name: "Plain", status: "idle", metadata: { note: "untouched" } },
      { id: "b1", name: "Coach", status: "idle", metadata: { paperclipBuiltInAgent: marker, kyoubeAskLevel: "any" } },
      { id: "u1", name: "Unlisted", status: "idle", metadata: undefined },
    ];
    api.files = { a1: `${rulesBlock("none")}\n\nYou are an agent.\n`, a3: "You are an agent.\n", b1: "You are a coach.\n", u1: "You are an agent.\n" };
    const { report } = await revertPass(deps(api), EMPTY_STATE);
    expect(api.metadataWrites).toEqual([{ agentId: "a1", metadata: { note: "kept" } }, { agentId: "b1", metadata: { paperclipBuiltInAgent: marker } }]);
    expect(api.files.a1).toBe("You are an agent.\n");
    expect(report.companies[0]?.failures).toEqual([]);
  });
});

describe("Antigravity move step (KyoubeAI's antigravity_local retired in 1.23)", () => {
  const CATALOG: AntigravityCatalog = { models: ["gemini-3.8-flash-high", "gemini-3.1-pro-low"], defaultModel: "gemini-3.1-pro-low" };
  const old = (id: string, name: string, model: string, status = "idle"): MoveAgent => ({
    id, name, status, adapterType: "antigravity_local", adapterConfig: { model, effort: "high", timeoutSec: 20000 },
  });
  function moveDeps(api: FakeApi, reads: string[] = []) {
    return { ...deps(api), antigravityModels: async () => { reads.push("models"); return CATALOG; } };
  }

  it("moves the company's agents in an apply pass, counts the writes and says it once, with the sign-in each needs", async () => {
    const api = new FakeApi();
    api.adapterAgents.c1 = [old("g1", "Ava", "gemini-3.8-flash-high"), old("g2", "Opus", "claude-opus-5-5-high"), old("g3", "Plain", "")];
    const { report } = await applyPass(moveDeps(api), EMPTY_STATE);
    expect(api.calls.filter((call) => call.startsWith("move"))).toEqual(["move g1 gemini-3.8-flash-high", "move g2 gemini-3.1-pro-low", "move g3 gemini-3.1-pro-low"]);
    expect(report.companies[0]?.antigravity).toEqual({
      moved: [
        { agentId: "g1", name: "Ava", model: "gemini-3.8-flash-high", previousModel: "gemini-3.8-flash-high", modelChanged: false },
        { agentId: "g2", name: "Opus", model: "gemini-3.1-pro-low", previousModel: "claude-opus-5-5-high", modelChanged: true },
        { agentId: "g3", name: "Plain", model: "gemini-3.1-pro-low", previousModel: null, modelChanged: true },
      ],
      agents: 3,
    });
    expect(report.companies[0]?.failures).toEqual([]);
    expect(report.companies[0]?.writes).toBe(2 + 3);
    expect(antigravityLines(report)).toEqual([
      "kyoube: moved 3 agents in \"Acme\" from KyoubeAI's retired Antigravity adapter to the core's own Antigravity (Google Antigravity on the Harness / Runtime page): Ava, Opus, Plain. " +
        "The core's Antigravity has no model claude-opus-5-5-high, so Opus is on gemini-3.1-pro-low; Plain named no model and is on gemini-3.1-pro-low. " +
        ANTIGRAVITY_SIGN_IN,
    ]);
    const second = await applyPass(moveDeps(api), EMPTY_STATE);
    expect(second.report.companies[0]?.antigravity).toEqual({ moved: [], agents: 3 });
    expect(antigravityLines(second.report)).toEqual([]);
  });

  it("moves them in a pass with the rules off too, before the group step", async () => {
    const api = new FakeApi();
    api.adapterAgents.c1 = [old("g1", "Ava", "gemini-3.8-flash-high")];
    const { report } = await groupsPass(moveDeps(api), EMPTY_STATE);
    expect(api.calls).toEqual(["move g1 gemini-3.8-flash-high", "groups c1 0"]);
    expect(report.companies[0]?.antigravity?.moved.map((moved) => moved.name)).toEqual(["Ava"]);
  });

  it("never moves anyone in kyoube agent-rules off", async () => {
    const api = new FakeApi();
    api.adapterAgents.c1 = [old("g1", "Ava", "gemini-3.8-flash-high")];
    await revertPass(moveDeps(api), EMPTY_STATE);
    expect(api.calls.filter((call) => call.startsWith("move"))).toEqual([]);
  });

  it("reads the runner and the model list once a pass, whatever the number of companies", async () => {
    const api = new FakeApi();
    api.companies = [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }];
    api.adapterAgents = { c1: [old("g1", "Ava", "gemini-3.8-flash-high")], c2: [old("g2", "Bo", "gemini-3.8-flash-high")] };
    const reads: string[] = [];
    await applyPass(moveDeps(api, reads), EMPTY_STATE);
    expect(api.calls.filter((call) => call.startsWith("move"))).toEqual(["move g1 gemini-3.8-flash-high", "move g2 gemini-3.8-flash-high"]);
    expect(api.runnerReads).toBe(1);
    expect(reads).toEqual(["models"]);
  });

  it("reports the agents as not moved while the core's native runner is off, and the rest of the pass runs", async () => {
    const api = new FakeApi();
    api.runnerOn = false;
    api.adapterAgents.c1 = [old("g1", "Ava", "gemini-3.8-flash-high"), old("g2", "Bo", "gemini-3.8-flash-high")];
    const { report } = await applyPass(moveDeps(api), EMPTY_STATE);
    expect(api.calls).toEqual(["governance c1", "guard c1", "groups c1 0", "write a1"]);
    expect(report.companies[0]?.failures).toEqual([{
      step: "antigravity",
      error: "2 agents on KyoubeAI's retired Antigravity adapter (Ava, Bo) were not moved to the core's own Antigravity, so they cannot run: the core's native runner is off, and the core's Antigravity runs on it: an instance admin turns on KyoubeAI Runner under Settings → Adapters, and they move at the next pass",
    }]);
    expect(antigravityLines(report)).toEqual([]);
  });

  it("reports the agents as not moved when the model list cannot be read", async () => {
    const api = new FakeApi();
    api.adapterAgents.c1 = [old("g1", "Ava", "gemini-3.8-flash-high")];
    const { report } = await applyPass({ ...deps(api), antigravityModels: async () => { throw new Error("could not load /app/packages/shared/dist/antigravity-models.generated.js: not found"); } }, EMPTY_STATE);
    expect(api.calls.filter((call) => call.startsWith("move"))).toEqual([]);
    expect(report.companies[0]?.failures).toEqual([{
      step: "antigravity",
      error: "1 agent on KyoubeAI's retired Antigravity adapter (Ava) was not moved to the core's own Antigravity, so it cannot run: upstream's Antigravity model list could not be read (could not load /app/packages/shared/dist/antigravity-models.generated.js: not found), so they were not moved; the next pass tries again",
    }]);
  });

  it("reports an agent the core refused by name and still moves the others", async () => {
    const api = new FakeApi();
    api.adapterAgents.c1 = [old("g1", "Ava", "gemini-3.8-flash-high"), old("g2", "Bo", "gemini-3.8-flash-high")];
    api.failing.add("move:g1");
    const { report } = await applyPass(moveDeps(api), EMPTY_STATE);
    expect(api.calls.filter((call) => call.startsWith("move"))).toEqual(["move g2 gemini-3.8-flash-high"]);
    expect(report.companies[0]?.failures).toEqual([{ step: "antigravity", agent: "Ava", error: "could not move it from KyoubeAI's retired Antigravity adapter to the core's own Antigravity, so it cannot run; the next pass tries again: refused move:g1" }]);
    expect(failureLines(report)).toContain("kyoube: agent rules: Acme / Ava: antigravity failed: could not move it from KyoubeAI's retired Antigravity adapter to the core's own Antigravity, so it cannot run; the next pass tries again: refused move:g1");
    expect(antigravityLines(report)).toEqual([
      `kyoube: moved 1 agent in "Acme" from KyoubeAI's retired Antigravity adapter to the core's own Antigravity (Google Antigravity on the Harness / Runtime page): Bo. ${ANTIGRAVITY_SIGN_IN}`,
    ]);
  });

  it("moves the terminated agents the core database holds on the retired adapter, read once a pass, and names them as terminated", async () => {
    const api = new FakeApi();
    api.companies = [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }];
    api.adapterAgents = { c1: [old("g1", "Ava", "gemini-3.8-flash-high")], c2: [] };
    let reads = 0;
    const terminatedAntigravityAgents = async () => {
      reads += 1;
      return [
        { ...old("t1", "Tess", "claude-opus-5-5-high", "terminated"), companyId: "c1" },
        { ...old("t2", "Rex", "gemini-3.8-flash-high", "terminated"), companyId: "c2" },
      ];
    };
    const { report } = await applyPass({ ...moveDeps(api), terminatedAntigravityAgents }, EMPTY_STATE);
    expect(reads).toBe(1);
    expect(api.calls.filter((call) => call.startsWith("move"))).toEqual(["move g1 gemini-3.8-flash-high", "move t1 gemini-3.1-pro-low", "move t2 gemini-3.8-flash-high"]);
    // Terminated agents do not run, so they do not count toward the runtime setup.
    expect(report.companies.map((company) => company.antigravity?.agents)).toEqual([1, 0]);
    expect(report.companies.map((company) => company.failures)).toEqual([[], []]);
    expect(antigravityLines(report)).toEqual([
      "kyoube: moved 2 agents in \"Acme\" from KyoubeAI's retired Antigravity adapter to the core's own Antigravity (Google Antigravity on the Harness / Runtime page): Ava, Tess (terminated). " +
        "The core's Antigravity has no model claude-opus-5-5-high, so Tess is on gemini-3.1-pro-low. " +
        ANTIGRAVITY_SIGN_IN,
      `kyoube: moved 1 agent in "Beta" from KyoubeAI's retired Antigravity adapter to the core's own Antigravity (Google Antigravity on the Harness / Runtime page): Rex (terminated). ${ANTIGRAVITY_SIGN_IN}`,
    ]);
  });

  it("reports a failed database read of terminated agents once, as the pass's failure, also when it throws before it starts, and still moves the listed agents", async () => {
    const unset = new Error("DATABASE_URL is not set: run this inside the app container (docker compose exec app kyoube ...)");
    const readers: Record<string, () => Promise<TerminatedAntigravityAgent[]>> = {
      rejects: async () => { throw unset; },
      // coreDatabaseUrl throws before the read starts, so no promise is made.
      throws: () => { throw unset; },
    };
    for (const [kind, reader] of Object.entries(readers)) {
      const api = new FakeApi();
      api.companies = [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }];
      api.adapterAgents = { c1: [old("g1", "Ava", "gemini-3.8-flash-high")], c2: [] };
      let reads = 0;
      const terminatedAntigravityAgents = () => { reads += 1; return reader(); };
      const { report } = await applyPass({ ...moveDeps(api), terminatedAntigravityAgents }, EMPTY_STATE);
      expect(reads, kind).toBe(1);
      expect(api.calls.filter((call) => call.startsWith("move")), kind).toEqual(["move g1 gemini-3.8-flash-high"]);
      expect(report.companies[0]?.antigravity?.moved.map((moved) => moved.name), kind).toEqual(["Ava"]);
      expect(report.failures, kind).toEqual([{
        step: "antigravity",
        error: "could not read the terminated agents from the core database (DATABASE_URL is not set: run this inside the app container (docker compose exec app kyoube ...)), so any of them still on KyoubeAI's retired Antigravity adapter were not moved; the next pass tries again",
      }]);
      expect(report.companies.map((company) => company.failures), kind).toEqual([[], []]);
    }
  });

  it("says when a pass found no agent on the retired adapter in any company, live or terminated, with the rules on or off", async () => {
    for (const run of [applyPass, groupsPass]) {
      const api = new FakeApi();
      api.companies = [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }];
      api.adapterAgents = { c1: [{ id: "x1", name: "Claude", status: "idle", adapterType: "claude_local", adapterConfig: {} }], c2: [] };
      let told = 0;
      await run({ ...moveDeps(api), terminatedAntigravityAgents: async () => [], noRetiredAntigravityLeft: () => { told += 1; } }, EMPTY_STATE);
      expect(told, run.name).toBe(1);
    }
  });

  it("does not say so while an agent is on the retired adapter or the pass could not tell", async () => {
    const terminated = { ...old("t1", "Tess", "gemini-3.8-flash-high", "terminated"), companyId: "c1" };
    const cases: Array<[string, (api: FakeApi) => void, () => Promise<TerminatedAntigravityAgent[]>]> = [
      ["a terminated agent moved this pass", () => {}, async () => [terminated]],
      ["a live agent moved this pass", (api) => { api.adapterAgents.c2 = [old("g1", "Ava", "gemini-3.8-flash-high")]; }, async () => []],
      ["a live agent held while the runner is off", (api) => { api.runnerOn = false; api.adapterAgents.c2 = [old("g1", "Ava", "gemini-3.8-flash-high")]; }, async () => []],
      ["a live agent the core refused", (api) => { api.failing.add("move:g1"); api.adapterAgents.c2 = [old("g1", "Ava", "gemini-3.8-flash-high")]; }, async () => []],
      ["an agent waiting for approval", (api) => { api.adapterAgents.c2 = [old("p1", "New", "gemini-3.8-flash-high", "pending_approval")]; }, async () => []],
      ["an unreadable agent list", (api) => { api.failing.add("adapters:c2"); }, async () => []],
      ["an unreadable database", () => {}, async () => { throw new Error("connection refused"); }],
    ];
    for (const [name, arrange, terminatedAntigravityAgents] of cases) {
      const api = new FakeApi();
      api.companies = [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }];
      arrange(api);
      let told = 0;
      await applyPass({ ...moveDeps(api), terminatedAntigravityAgents, noRetiredAntigravityLeft: () => { told += 1; } }, EMPTY_STATE);
      expect(told, name).toBe(0);
    }
  });

  it("neither reads the core database nor says anything in a pass with no company", async () => {
    const api = new FakeApi();
    api.companies = [];
    let reads = 0;
    let told = 0;
    await applyPass({ ...moveDeps(api), terminatedAntigravityAgents: async () => { reads += 1; return []; }, noRetiredAntigravityLeft: () => { told += 1; } }, EMPTY_STATE);
    expect([reads, told]).toEqual([0, 0]);
  });

  it("reports an unreadable agent list as this company's failure, never as no agents", async () => {
    const api = new FakeApi();
    api.failing.add("adapters:c1");
    const { report } = await applyPass(moveDeps(api), EMPTY_STATE);
    expect(report.companies[0]?.failures).toEqual([{ step: "antigravity", error: "could not list the agents to move to the core's own Antigravity: refused adapters:c1" }]);
    expect(api.calls).toEqual(["governance c1", "guard c1", "groups c1 0", "write a1"]);
  });

  it("names an agent waiting for approval as skipped until its approval", async () => {
    const api = new FakeApi();
    api.adapterAgents.c1 = [old("p1", "New", "gemini-3.8-flash-high", "pending_approval")];
    const { report } = await applyPass(moveDeps(api), EMPTY_STATE);
    expect(api.calls.filter((call) => call.startsWith("move"))).toEqual([]);
    expect(report.companies[0]?.skipped).toContainEqual({ agent: "New", reason: "it waits for approval on KyoubeAI's retired Antigravity adapter, and the core keeps its configuration as it is until then: it moves to the core's own Antigravity at the first pass after its approval" });
    expect(report.companies[0]?.failures).toEqual([]);
  });

  it("counts the agents already on the core's Antigravity, for the runtime setup", async () => {
    const api = new FakeApi();
    api.adapterAgents.c1 = [{ id: "u1", name: "Up", status: "idle", adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.8-flash-high" } }];
    const { report } = await applyPass(moveDeps(api), EMPTY_STATE);
    expect(report.companies[0]?.antigravity).toEqual({ moved: [], agents: 1 });
  });

  it("leaves a company with no Antigravity agent without an antigravity entry", async () => {
    const api = new FakeApi();
    api.adapterAgents.c1 = [{ id: "x1", name: "Claude", status: "idle", adapterType: "claude_local", adapterConfig: {} }];
    const { report } = await applyPass(moveDeps(api), EMPTY_STATE);
    expect(report.companies[0]).not.toHaveProperty("antigravity");
    expect(api.runnerReads).toBe(0);
  });
});
