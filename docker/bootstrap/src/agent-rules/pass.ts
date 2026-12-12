import { CoreApiError, type CompanySummary } from "../core-api.js";
import type { AgentRef, RulesApi } from "./api.js";
import { applyRules, removeRules, type RulesEdit } from "./block.js";
import { isBuiltInAgent } from "@kyoube/plugin-kit/worker";
import { askLevelOf, hasAskLevel, withAskLevel, type AskLevel } from "./ask-levels.js";
import { planGovernance, revertGovernance } from "./governance.js";
import { ensureKyoubeTools, restoreKyoubeTools, settleKept, type KeptToolsCompanies, type KeptToolsConnection, type KeptToolsStore } from "../plugin-tools.js";
import type { CompanyReport, Failure, PassReport } from "./report.js";
import type { AgentRulesState } from "./state.js";
import { moveAntigravityAgents, type AntigravityCatalog, type AntigravityMoveApi } from "../antigravity-move.js";
import type { TerminatedAntigravityAgent } from "../antigravity-db.js";

export interface PassDeps {
  api: RulesApi;
  now: () => Date;
  /**
   * The Kyoube tools connections `kyoube ensure-plugins` kept before re-installing kyoube.apps
   * (plugin-tools-kept.ts), which the tools step brings back. Without it nothing is brought back.
   */
  keptTools?: KeptToolsStore;
  /**
   * Upstream's Antigravity model list and default, read from the image (antigravity-move.ts
   * `readAntigravityCatalog`), for the Antigravity move. Without it an agent still on KyoubeAI's
   * retired adapter is reported as not moved.
   */
  antigravityModels?: () => Promise<AntigravityCatalog>;
  /**
   * Every company's terminated agents still on KyoubeAI's retired Antigravity adapter, read from the
   * core database (antigravity-db.ts), which the core's agent list leaves out. Without it they are not moved.
   */
  terminatedAntigravityAgents?: () => Promise<TerminatedAntigravityAgent[]>;
  /**
   * Called after a pass that found no agent on KyoubeAI's retired Antigravity adapter in any company:
   * none in the core's agent lists, none among the terminated agents read from the core database.
   * Nothing puts an agent on that adapter any more, so the caller can stop passing
   * `terminatedAntigravityAgents` (commands/agent-rules.ts).
   */
  noRetiredAntigravityLeft?: () => void;
}

/**
 * A failure as `kyoube doctor` should show it. A 404, 405 or 422 on a route
 * this feature depends on is the sign that a core update moved something,
 * so the message names that route. A 403 "does not have access to this company" is the core refusing a board key whose user is not a member. Any other 403 from a KyoubeAI plugin route means the plugin did not
 * accept the CLI's rules token (ruling R18), so the message names the company and the file.
 */
export function describeError(error: unknown, company?: string): string {
  if (error instanceof CoreApiError && error.route) {
    if (isCompanyAccessRefusal(error)) {
      return `the core refused the board key in ${company ? `"${company}"` : "this company"} (${error.route} → 403): ${error.message}; add the board key's user to ${company ? `"${company}"` : "the company"} as a member (any role)`;
    }
    if (isRulesTokenRefusal(error)) {
      return `the plugin refused the kyoube CLI in ${company ? `"${company}"` : "this company"} (${error.route} → 403): ${error.message}; check that the rules token file (kyoube/rules-token on the home volume) exists and the node user can read it`;
    }
    if (error.status === 404 && error.route.includes("/api/plugins/kyoube.agent-rules/")) {
      return `the kyoube.agent-rules plugin is not installed or not ready (${error.route} → 404): ${error.message}`;
    }
    if ([404, 405, 422].includes(error.status)) return `the core no longer accepts ${error.route} (${error.status}): ${error.message}`;
    return `${error.route} failed (${error.status}): ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * A restore failure as the core answered it: the route, the status and the core's own message. A 404
 * or 422 here is the core refusing this connection's setup (an agent gone since the restore listed
 * them, say), not a moved route, so it is not put as one.
 */
function describeRestoreError(error: unknown, company: string): string {
  if (error instanceof CoreApiError && error.route && !isCompanyAccessRefusal(error)) return `${error.route} failed (${error.status}): ${error.message}`;
  return describeError(error, company);
}

/** The core's own refusal of a key whose user is not a member of the company; it comes before any plugin runs. */
function isCompanyAccessRefusal(error: unknown): boolean {
  return error instanceof CoreApiError && error.status === 403 && /does not have access to this company/i.test(error.message);
}

/** The guard, group and ask-level routes of the plugins refuse 403 without the rules token or an owner or admin caller. */
function isRulesTokenRefusal(error: unknown): boolean {
  return error instanceof CoreApiError && error.status === 403 && /\/api\/plugins\/kyoube\.(agent-rules|apps|studio)\//.test(error.route);
}

function companyReport(company: CompanySummary): CompanyReport {
  return { companyId: company.id, name: company.name || company.id, governance: "already", guard: null, groups: null, tools: null, rulesUpdated: [], askLevelsUpdated: [], skipped: [], failures: [], writes: 0 };
}

/**
 * The Kyoube tools (plugin-tools.ts). A company with connections kept before a re-install of
 * kyoube.apps gets them back as they were; any other is connected once when it has no connection of
 * them, and left alone when it has any. Runs with the rules on or off; a failure is this company's
 * and never stops the pass.
 */
async function toolsStep(deps: PassDeps, companyId: string, entry: CompanyReport, kept: KeptToolsConnection[] | undefined): Promise<void> {
  if (kept && kept.length > 0 && deps.keptTools) {
    const outcome = await restoreKyoubeTools(deps.api, companyId, kept, deps.now());
    entry.writes += outcome.restored;
    try {
      await deps.keptTools.edit((companies) => settleKept(companies, companyId, kept, outcome.remaining));
    } catch (error) {
      entry.failures.push({ step: "tools", error: `could not record which Kyoube tools connections are still to be brought back: ${describeError(error)}` });
    }
    if (outcome.error !== null) {
      entry.tools = "failed";
      entry.failures.push({ step: "tools", error: `could not bring back the Kyoube tools connection that re-installing kyoube.apps removed: ${describeRestoreError(outcome.error, entry.name)}` });
      return;
    }
    if (outcome.restored > 0) {
      entry.tools = "restored";
      return;
    }
    if (outcome.remaining.length > 0) {
      // Still live (the re-install is under way) or kyoube.apps not back yet: the next pass looks again.
      entry.tools = outcome.pluginAbsent ? "plugin-absent" : "present";
      return;
    }
  }
  try {
    entry.tools = await ensureKyoubeTools(deps.api, companyId);
    if (entry.tools === "connected") entry.writes += 1;
  } catch (error) {
    entry.tools = "failed";
    entry.failures.push({ step: "tools", error: `could not connect the Kyoube tools: ${describeError(error, entry.name)}` });
  }
}

/**
 * Every company's terminated agents on KyoubeAI's retired Antigravity adapter, read from the core
 * database once for the pass, and only when it has a company. Undefined without a reader or when the
 * read fails: a failed read, also one that throws before it starts, is the pass's failure, said once,
 * and the move then takes only the agents the core lists.
 */
async function readTerminated(deps: PassDeps, companies: CompanySummary[], report: PassReport): Promise<TerminatedAntigravityAgent[] | undefined> {
  if (!deps.terminatedAntigravityAgents || companies.length === 0) return undefined;
  try {
    return await deps.terminatedAntigravityAgents();
  } catch (error) {
    report.failures.push({
      step: "antigravity",
      error: `could not read the terminated agents from the core database (${describeError(error)}), so any of them still on KyoubeAI's retired Antigravity adapter were not moved; the next pass tries again`,
    });
    return undefined;
  }
}

/**
 * What the Antigravity move asks, for one pass: whether the core's native runner is on and upstream's
 * model list are each read once, and only when some company has an agent to move; the terminated
 * agents are the pass's one read of the core database (`readTerminated`).
 */
function antigravityMoveApi(deps: PassDeps, terminated: TerminatedAntigravityAgent[] | undefined): AntigravityMoveApi {
  let runner: Promise<boolean> | undefined;
  let models: Promise<AntigravityCatalog> | undefined;
  const readModels = deps.antigravityModels ?? (async () => { throw new Error("this kyoube has no reader for it"); });
  return {
    listAgents: (companyId) => deps.api.listAgentAdapters(companyId),
    ...(terminated
      ? { listTerminatedAgents: async (companyId: string) => terminated.filter((agent) => agent.companyId === companyId) }
      : {}),
    updateAgentAdapter: (agentId, adapterType, adapterConfig) => deps.api.updateAgentAdapter(agentId, adapterType, adapterConfig),
    runnerEnabled: () => (runner ??= deps.api.runnerEnabled()),
    models: () => (models ??= readModels()),
  };
}

const agentCount = (count: number) => `${count} ${count === 1 ? "agent" : "agents"}`;

/**
 * The Antigravity move (antigravity-move.ts): every agent of the company still on KyoubeAI's retired
 * `antigravity_local` moves to the core's own Antigravity. Runs with the rules on or off. An agent it
 * cannot move cannot run, so each is this company's failure, and the next pass tries again; nothing
 * here stops the pass. True when the company had an agent on the retired adapter, moved or not, or
 * its agents could not be listed.
 */
async function antigravityStep(move: AntigravityMoveApi, companyId: string, entry: CompanyReport): Promise<boolean> {
  let result: Awaited<ReturnType<typeof moveAntigravityAgents>>;
  try {
    result = await moveAntigravityAgents(move, companyId);
  } catch (error) {
    entry.failures.push({ step: "antigravity", error: `could not list the agents to move to the core's own Antigravity: ${describeError(error, entry.name)}` });
    return true;
  }
  if (result.moved.length > 0 || result.upstreamAgents > 0) entry.antigravity = { moved: result.moved, agents: result.upstreamAgents };
  entry.writes += result.moved.length;
  if (result.unreadTerminated) entry.failures.push({ step: "antigravity", error: result.unreadTerminated });
  for (const failed of result.failed) {
    entry.failures.push({ step: "antigravity", agent: failed.name, error: `could not move it from KyoubeAI's retired Antigravity adapter to the core's own Antigravity, so it cannot run; the next pass tries again: ${failed.reason}` });
  }
  if (result.held) {
    const count = result.held.agents.length;
    entry.failures.push({
      step: "antigravity",
      error: `${agentCount(count)} on KyoubeAI's retired Antigravity adapter (${result.held.agents.map((agent) => agent.name).join(", ")}) ${count === 1 ? "was" : "were"} not moved to the core's own Antigravity, so ${count === 1 ? "it cannot" : "they cannot"} run: ${result.held.reason}`,
    });
  }
  for (const waiting of result.waiting) {
    entry.skipped.push({ agent: waiting.name, reason: "it waits for approval on KyoubeAI's retired Antigravity adapter, and the core keeps its configuration as it is until then: it moves to the core's own Antigravity at the first pass after its approval" });
  }
  return result.unreadTerminated !== undefined || result.moved.length + result.failed.length + result.waiting.length + (result.held?.agents.length ?? 0) > 0;
}

/** After the last company: tells the caller when the pass found no agent on the retired adapter anywhere (`noRetiredAntigravityLeft`). */
function settleRetiredAntigravity(deps: PassDeps, terminated: TerminatedAntigravityAgent[] | undefined, found: boolean): void {
  if (terminated !== undefined && terminated.length === 0 && !found) deps.noRetiredAntigravityLeft?.();
}

/** The connections waiting to be brought back, read once per pass; an unreadable store is the pass's failure and brings nothing back. */
async function readKept(deps: PassDeps, report: PassReport): Promise<KeptToolsCompanies> {
  if (!deps.keptTools) return {};
  try {
    return await deps.keptTools.read();
  } catch (error) {
    report.failures.push({ step: "tools", error: `could not read which Kyoube tools connections are waiting to be brought back: ${describeError(error)}` });
    return {};
  }
}

async function listCompanies(deps: PassDeps, report: PassReport): Promise<CompanySummary[] | null> {
  try {
    return await deps.api.listCompanies();
  } catch (error) {
    report.failures.push({ step: "list", error: describeError(error) });
    return null;
  }
}

/** Edits one agent's entry file with `edit`, only when the core says KyoubeAI may. */
async function editAgent(api: RulesApi, agent: AgentRef, entry: CompanyReport, edit: (content: string) => RulesEdit): Promise<void> {
  try {
    const bundle = await api.getInstructionsBundle(agent.id);
    if (bundle.mode !== "managed" || !bundle.editable) {
      entry.skipped.push({ agent: agent.name, reason: `its instructions are not a managed bundle KyoubeAI can edit (mode ${bundle.mode ?? "none"})` });
      return;
    }
    if (bundle.legacyPromptTemplateActive) {
      entry.skipped.push({ agent: agent.name, reason: "it still uses the legacy prompt template" });
      return;
    }
    if (!bundle.hasEntryFile) {
      entry.skipped.push({ agent: agent.name, reason: `its instructions bundle has no ${bundle.entryFile}` });
      return;
    }
    const file = await api.readInstructionsFile(agent.id, bundle.entryFile);
    const result = edit(file.content);
    if (result.kind === "corrupt") {
      entry.skipped.push({ agent: agent.name, reason: `${bundle.entryFile}: ${result.reason}` });
      return;
    }
    if (result.kind === "changed") {
      // Written on the revision just read: if someone saved the file in between, the core
      // refuses (409) and this agent is retried on the next pass, so their edit is never lost.
      await api.writeInstructionsFile(agent.id, bundle.entryFile, result.content, file.revisionId);
      entry.rulesUpdated.push(agent.name);
      entry.writes += 1;
    }
  } catch (error) {
    entry.failures.push({ step: "rules", agent: agent.name, error: describeError(error) });
  }
}

async function editAgents(api: RulesApi, companyId: string, entry: CompanyReport, editFor: (agent: AgentRef) => (content: string) => RulesEdit): Promise<void> {
  let agents: AgentRef[];
  try {
    agents = await api.listAgents(companyId);
  } catch (error) {
    entry.failures.push({ step: "rules", error: describeError(error) });
    return;
  }
  for (const agent of agents) {
    // The core freezes the config of an agent waiting for approval, and an instructions write
    // updates its adapterConfig. No skipped entry: the plugin's report lists it as waiting.
    if (agent.status === "terminated" || agent.status === "pending_approval") continue;
    await editAgent(api, agent, entry, editFor(agent));
  }
}

/** kyoube.apps's sync-report route refuses an `error` longer than this. */
export const SYNC_ERROR_MAX = 2000;

/** The error as the sync report can carry it: cut to fit the route's cap, marked with an ellipsis. */
export function syncReportError(error: string | null): string | null {
  return error !== null && error.length > SYNC_ERROR_MAX ? `${error.slice(0, SYNC_ERROR_MAX - 10)}…` : error;
}

/**
 * Whether the core answered for a KyoubeAI plugin the way it does before that plugin is installed (404
 * `Plugin not found`) or while its worker starts (503), as `pluginReady` in api.ts reads them.
 */
function pluginNotStarted(error: unknown): boolean {
  return error instanceof CoreApiError && (error.status === 503 || (error.status === 404 && error.message === "Plugin not found"));
}

/**
 * Groups (docs/groups.md): read who may assign which agent from kyoube.apps, have kyoube.agent-rules
 * apply it, and tell kyoube.apps how it went. A failed read skips the step: an unreadable list must
 * never be applied as "no groups", which would lift every restriction. While kyoube.apps is not
 * installed or not started, the step is skipped quietly: there are no groups to read yet.
 */
async function groupsStep(deps: PassDeps, companyId: string, entry: CompanyReport): Promise<void> {
  const syncedAt = deps.now().toISOString();
  let error: string | null = null;
  try {
    let access: Awaited<ReturnType<PassDeps["api"]["getAgentAccess"]>>;
    try {
      access = await deps.api.getAgentAccess(companyId);
    } catch (caught) {
      // kyoube.apps not installed yet, or its worker not started: no groups to read, so nothing to
      // apply, nothing to report and no failure. The next pass reads them.
      if (pluginNotStarted(caught)) return;
      throw caught;
    }
    const groups = await deps.api.applyGroups(companyId, access);
    entry.groups = groups;
    entry.writes += groups.protected.length + groups.unprotected.length + groups.people.length;
    for (const skipped of groups.skipped) entry.skipped.push({ agent: skipped.id, reason: skipped.reason });
    for (const failure of groups.failures) entry.failures.push({ step: "groups", agent: failure.id, error: `${failure.step}: ${failure.error}` });
    if (groups.failures.length > 0) error = `${groups.failures.length} failure(s); see kyoube doctor`;
  } catch (caught) {
    error = describeError(caught, entry.name);
    entry.failures.push({ step: "groups", error });
    // Refused: the sync report would be refused the same way.
    if (isRulesTokenRefusal(caught)) return;
  }
  try {
    await deps.api.reportGroupSync(companyId, { syncedAt, error: syncReportError(error) });
  } catch (caught) {
    entry.failures.push({ step: "groups", error: `could not report the sync: ${describeError(caught, entry.name)}` });
  }
}

/** Records one metadata write of the ask-level step, or its failure; true when it was written. */
async function writeAskLevel(deps: PassDeps, agent: AgentRef & { metadata: Record<string, unknown> | null }, level: AskLevel, entry: CompanyReport): Promise<boolean> {
  try {
    await deps.api.updateAgentMetadata(agent.id, withAskLevel(agent.metadata, level));
    entry.askLevelsUpdated = [...(entry.askLevelsUpdated ?? []), agent.name];
    entry.writes += 1;
    return true;
  } catch (error) {
    entry.failures.push({ step: "asklevels", agent: agent.name, error: describeError(error, entry.name) });
    return false;
  }
}

/**
 * Ask levels (docs/agent-rules.md, "Agent questions"): read each agent's level from kyoube.studio
 * and copy it into the agent's metadata, where the core patch reads it. Returns the level each
 * agent now has, for its rules block. A failed read skips the copy and is never applied as "no
 * levels": every agent keeps the level its metadata already holds. While Studio is not installed
 * or not started, the step is skipped quietly. Terminated agents and agents waiting for approval
 * are left alone. A built-in agent stays at its line whatever Studio says: a level in its metadata
 * (which it can edit itself) is removed, with the core's marker kept as it is, and the core patch
 * holds it at its line too. An agent listed without a metadata field is never written: writing
 * the level alone would wipe the metadata the list left out.
 */
async function askLevelsStep(deps: PassDeps, companyId: string, entry: CompanyReport): Promise<Map<string, AskLevel>> {
  const now = new Map<string, AskLevel>();
  let agents: AgentRef[];
  try {
    agents = await deps.api.listAgents(companyId);
  } catch (error) {
    entry.failures.push({ step: "asklevels", error: describeError(error, entry.name) });
    return now;
  }
  let levels: Record<string, "none" | "any"> | null = null;
  try {
    levels = await deps.api.getAskLevels(companyId);
  } catch (error) {
    if (!pluginNotStarted(error)) entry.failures.push({ step: "asklevels", error: describeError(error, entry.name) });
  }
  for (const agent of agents) {
    if (agent.status === "terminated" || agent.status === "pending_approval") continue;
    const metadata = agent.metadata;
    if (metadata === undefined) continue;
    if (isBuiltInAgent(metadata)) {
      now.set(agent.id, "line");
      if (hasAskLevel(metadata)) await writeAskLevel(deps, { ...agent, metadata }, "line", entry);
      continue;
    }
    const current = askLevelOf(metadata);
    now.set(agent.id, current);
    if (!levels) continue;
    const desired: AskLevel = levels[agent.id] ?? "line";
    if (desired === current) continue;
    if (await writeAskLevel(deps, { ...agent, metadata }, desired, entry)) now.set(agent.id, desired);
  }
  return now;
}

/**
 * `kyoube agent-rules off`: the ask-level key comes out of every agent's metadata that has it,
 * built-in agents included; every other key stays. An agent listed without a metadata field is
 * never written.
 */
async function clearAskLevels(api: RulesApi, companyId: string, entry: CompanyReport): Promise<void> {
  let agents: AgentRef[];
  try {
    agents = await api.listAgents(companyId);
  } catch (error) {
    entry.failures.push({ step: "asklevels", error: describeError(error, entry.name) });
    return;
  }
  for (const agent of agents) {
    if (agent.status === "terminated" || agent.status === "pending_approval" || agent.metadata === undefined || !hasAskLevel(agent.metadata)) continue;
    try {
      await api.updateAgentMetadata(agent.id, withAskLevel(agent.metadata, "line"));
      entry.writes += 1;
    } catch (error) {
      entry.failures.push({ step: "asklevels", agent: agent.name, error: describeError(error, entry.name) });
    }
  }
}

/**
 * A pass while KYOUBE_AGENT_RULES=off (ruling R15): the Kyoube tools, the Antigravity move and the group
 * steps alone, in every company. Groups are their own feature, so deleting a group still lifts its restrictions with the
 * rules off, and agents need their tools either way. No governance, guard or rules block; recorded
 * as `lastGroupsPass`, leaving `lastPass` as it was.
 */
export async function groupsPass(deps: PassDeps, state: AgentRulesState): Promise<{ report: PassReport; state: AgentRulesState }> {
  const report: PassReport = { at: deps.now().toISOString(), mode: "groups", companies: [], failures: [] };
  const companies = (await listCompanies(deps, report)) ?? [];
  const kept = await readKept(deps, report);
  const terminated = await readTerminated(deps, companies, report);
  const move = antigravityMoveApi(deps, terminated);
  let retiredFound = false;
  for (const company of companies) {
    const entry = companyReport(company);
    await toolsStep(deps, company.id, entry, kept[company.id]);
    retiredFound = (await antigravityStep(move, company.id, entry)) || retiredFound;
    await groupsStep(deps, company.id, entry);
    report.companies.push(entry);
  }
  settleRetiredAntigravity(deps, terminated, retiredFound);
  return { report, state: { ...state, lastGroupsPass: report } };
}

/** One pass: in every company, the Kyoube tools (brought back after a re-install, else connected once), the Antigravity move, G1, then G2 through the plugin, then groups, ask levels and the rules block. Each step and each agent fails on its own. */
export async function applyPass(deps: PassDeps, state: AgentRulesState): Promise<{ report: PassReport; state: AgentRulesState }> {
  const report: PassReport = { at: deps.now().toISOString(), mode: "apply", companies: [], failures: [] };
  const governancePrevious = { ...state.governancePrevious };
  const companies = (await listCompanies(deps, report)) ?? [];
  const kept = await readKept(deps, report);
  const terminated = await readTerminated(deps, companies, report);
  const move = antigravityMoveApi(deps, terminated);
  let retiredFound = false;

  for (const company of companies) {
    const entry = companyReport(company);
    await toolsStep(deps, company.id, entry, kept[company.id]);
    retiredFound = (await antigravityStep(move, company.id, entry)) || retiredFound;
    try {
      const plan = planGovernance(await deps.api.getGovernance(company.id));
      // Record governance even when unchanged, to preserve pre-existing people-only settings.
      // The first recorded value wins: a later pass must not record KyoubeAI's own entry as
      // "what was there before".
      governancePrevious[company.id] = { ...plan.previous, ...(governancePrevious[company.id] ?? {}) };
      if (plan.changed) {
        await deps.api.setGovernance(company.id, plan.next);
        entry.governance = "set";
        entry.writes += 1;
      }
    } catch (error) {
      entry.governance = "failed";
      entry.failures.push({ step: "governance", error: describeError(error) });
    }

    try {
      const guard = await deps.api.reconcileGuard(company.id);
      entry.guard = guard;
      entry.writes += guard.updated.length;
      for (const skipped of guard.skipped) entry.skipped.push({ agent: skipped.name, reason: skipped.reason });
      for (const failure of guard.failures) entry.failures.push({ step: "guard", agent: failure.name, error: `${failure.step}: ${failure.error}` });
      if (guard.selfTest.status === "fail") entry.failures.push({ step: "guard", error: `self-test failed: ${guard.selfTest.detail}` });
    } catch (error) {
      entry.failures.push({ step: "guard", error: describeError(error, entry.name) });
    }

    await groupsStep(deps, company.id, entry);
    const levels = await askLevelsStep(deps, company.id, entry);
    await editAgents(deps.api, company.id, entry, (agent) => (content) => applyRules(content, levels.get(agent.id) ?? askLevelOf(agent.metadata)));
    report.companies.push(entry);
  }
  settleRetiredAntigravity(deps, terminated, retiredFound);

  return { report, state: { ...state, governancePrevious, lastPass: report } };
}

/** `kyoube agent-rules off`: G1 back as it was, G2 undone by the plugin, the ask levels and the blocks removed. */
export async function revertPass(deps: PassDeps, state: AgentRulesState): Promise<{ report: PassReport; state: AgentRulesState }> {
  const report: PassReport = { at: deps.now().toISOString(), mode: "revert", companies: [], failures: [] };
  const governancePrevious = { ...state.governancePrevious };
  const companies = (await listCompanies(deps, report)) ?? [];

  for (const company of companies) {
    const entry = companyReport(company);
    try {
      const { next, changed } = revertGovernance(await deps.api.getGovernance(company.id), governancePrevious[company.id]);
      if (changed) {
        await deps.api.setGovernance(company.id, next);
        entry.governance = "restored";
        entry.writes += 1;
      }
      delete governancePrevious[company.id];
    } catch (error) {
      entry.governance = "failed";
      entry.failures.push({ step: "governance", error: describeError(error) });
    }

    try {
      const reverted = await deps.api.revertGuard(company.id);
      entry.writes += reverted.reverted.length;
      for (const failure of reverted.failures) entry.failures.push({ step: "guard", agent: failure.name, error: `${failure.step}: ${failure.error}` });
    } catch (error) {
      entry.failures.push({ step: "guard", error: describeError(error, entry.name) });
    }

    await clearAskLevels(deps.api, company.id, entry);
    await editAgents(deps.api, company.id, entry, () => removeRules);
    report.companies.push(entry);
  }

  return { report, state: { ...state, governancePrevious, lastPass: report } };
}
