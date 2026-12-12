import { pathToFileURL } from "node:url";

/**
 * The move from KyoubeAI's own Antigravity adapter to the core's.
 *
 * Up to 1.22 the image shipped `antigravity_local` (packages/adapter-antigravity), which ran Google's
 * `agy` CLI. Core 2026.1207.0 has its own Antigravity: an agent on the native runner,
 * `adapterType: "paperclip_runner"` with `provider: "acpx"`, `acpxAgent: "antigravity"` and an exact
 * `model`, which the UI calls "Google Antigravity". 1.23 no longer ships ours, and each agent-rules pass
 * (agent-rules/pass.ts) moves every agent still on it, in every company, with the rules on or off.
 *
 * The move sends only what upstream's Antigravity reads. On a change of adapter type the core builds the
 * new configuration from the request and carries over the keys every adapter shares (`env`, `cwd`,
 * `timeoutSec`, `graceSec`, `promptTemplate`, `bootstrapPromptTemplate`, `instructionsFilePath`,
 * `paperclipSkillSync`) and the instruction-bundle keys (core routes/agents.js:4865-4885), then adds
 * its runner defaults. Our adapter's other keys have no equivalent there and are dropped: `effort`
 * (an Antigravity model id carries its thinking level), `mode`, `variant`, `persistSession`,
 * `disableSlashCommands`, `extraArgs`, `addDirs` and `agyCommand`.
 */

export const RETIRED_ADAPTER_TYPE = "antigravity_local";
/** The retired adapter's package, as its record in the core's adapter-plugins.json names it. */
export const RETIRED_ADAPTER_PACKAGE = "@kyoube/adapter-antigravity";
export const RUNNER_ADAPTER_TYPE = "paperclip_runner";

/**
 * What a moved agent needs before it runs again, in the words the core's UI uses: the "Antigravity"
 * connection, with its "Antigravity sign-in" (a Google account) and "Gemini API key" methods, chosen on
 * the agent's Harness / Runtime page under "Choose a managed connection"; the page's "Retry now" checks
 * the agent again. The pass's report (agent-rules/report.ts) says it in these words, and update.sh's
 * notice in a verbatim copy.
 */
export const ANTIGRAVITY_SIGN_IN =
  "Each moved agent needs an Antigravity sign-in (Google account) or a Gemini API key: choose it as a managed connection on the agent's Harness / Runtime page, then press Retry now.";

/**
 * The core's own list of Antigravity models and its default, generated from the pinned runtime. Read
 * at run time, so a core update brings its own list.
 */
export const ANTIGRAVITY_MODELS_FILE = "/app/packages/shared/dist/antigravity-models.generated.js";

export interface AntigravityCatalog {
  /** The exact model ids of `apiKey.models`. */
  models: readonly string[];
  /** `apiKey.defaultModelId`. */
  defaultModel: string;
}

/** One agent as the move reads it: the company's agent list, with each agent's adapter configuration. */
export interface MoveAgent {
  id: string;
  name: string;
  status: string;
  adapterType: string;
  adapterConfig: Record<string, unknown>;
}

/** What the move asks of the core and the image; each read is strict, so a failure is never read as "nothing". */
export interface AntigravityMoveApi {
  listAgents(companyId: string): Promise<MoveAgent[]>;
  /**
   * The company's terminated agents still on `antigravity_local`, read from the core database
   * (antigravity-db.ts): the core's agent list leaves terminated agents out. Without it they are not moved.
   */
  listTerminatedAgents?(companyId: string): Promise<MoveAgent[]>;
  updateAgentAdapter(agentId: string, adapterType: "paperclip_runner", adapterConfig: Record<string, unknown>): Promise<void>;
  /** Whether `GET /api/adapters` lists `paperclip_runner` loaded and not disabled. */
  runnerEnabled(): Promise<boolean>;
  /** Upstream's model list and default, from the image ({@link readAntigravityCatalog}). */
  models(): Promise<AntigravityCatalog>;
}

export interface MovedAgent {
  agentId: string;
  name: string;
  model: string;
  /** The model it had on our adapter; null when it named none. */
  previousModel: string | null;
  modelChanged: boolean;
  /** Set for a terminated agent, found through the core database. It does not run: core 2026.1207.0 has no way back from terminated. */
  terminated?: true;
}

export interface AntigravityMoveResult {
  moved: MovedAgent[];
  /** Agents the core refused to move, with the core's message; the next pass tries them again. */
  failed: Array<{ agentId: string; name: string; reason: string }>;
  /** Agents waiting for approval: the core freezes their configuration, so they move at the first pass after it. */
  waiting: Array<{ agentId: string; name: string }>;
  /** Set when the pass could not move anyone in this company, with why; the next pass tries again. */
  held: { reason: string; agents: Array<{ agentId: string; name: string }> } | null;
  /** Agents on the core's Antigravity once this pass is done, the ones it moved included; terminated agents are not counted. */
  upstreamAgents: number;
  /** Set when the database read of the company's terminated agents failed, with why: only those wait for the next pass. */
  unreadTerminated?: string;
}

/** Whether an agent runs on the core's own Antigravity. */
export function isUpstreamAntigravity(agent: Pick<MoveAgent, "adapterType" | "adapterConfig">): boolean {
  return agent.adapterType === RUNNER_ADAPTER_TYPE && agent.adapterConfig.provider === "acpx" && agent.adapterConfig.acpxAgent === "antigravity";
}

function configuredModel(old: Record<string, unknown>): string | null {
  return typeof old.model === "string" && old.model.trim().length > 0 ? old.model.trim() : null;
}

/**
 * The configuration a moved agent gets. The model stays when upstream lists that exact id, otherwise it
 * is upstream's default (`modelChanged`). Our adapter ran `agy --dangerously-skip-permissions` unless an
 * agent turned it off (`dangerouslySkipPermissions`, or its alias `yolo`, false), the equivalent of the
 * runner's "approve-all", which the core's UI also gives a new Antigravity agent; an agent that turned it
 * off gets "approve-reads", which asks before anything but a Paperclip read.
 */
export function upstreamAntigravityConfig(
  old: Record<string, unknown>,
  upstreamModels: readonly string[],
  defaultModel: string,
): { adapterConfig: Record<string, unknown>; modelChanged: boolean } {
  const current = configuredModel(old);
  const keep = current !== null && upstreamModels.includes(current);
  const skipPermissions = typeof old.dangerouslySkipPermissions === "boolean"
    ? old.dangerouslySkipPermissions
    : typeof old.yolo === "boolean" ? old.yolo : true;
  return {
    adapterConfig: {
      provider: "acpx",
      acpxAgent: "antigravity",
      model: keep ? current : defaultModel,
      acpxPermissionMode: skipPermissions ? "approve-all" : "approve-reads",
    },
    modelChanged: !keep,
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Moves every agent of the company still on `antigravity_local` to the core's Antigravity: one
 * `PATCH /api/agents/:id` each. The core's company agent list leaves terminated agents out, so those
 * are found through the core database (`listTerminatedAgents`) and moved through the same call, which
 * the core accepts for a terminated agent. Core 2026.1207.0 cannot bring a terminated agent back (its
 * lifecycle policy refuses resume, modules/agent-lifecycle/domain/policy.js), so this only keeps every
 * agent record off an adapter the image no longer has, as Step 2 asks. An unreadable agent list throws;
 * a failed database read holds only the terminated agents (`unreadTerminated`). While the core's native
 * runner is off, or upstream's model list cannot be read, it moves no one and says why in `held`; it
 * never turns the runner on. An agent the core refuses is listed in `failed` and the others still move.
 */
export async function moveAntigravityAgents(api: AntigravityMoveApi, companyId: string): Promise<AntigravityMoveResult> {
  const agents = await api.listAgents(companyId);
  const result: AntigravityMoveResult = { moved: [], failed: [], waiting: [], held: null, upstreamAgents: agents.filter(isUpstreamAntigravity).length };
  const retired = agents.filter((agent) => agent.adapterType === RETIRED_ADAPTER_TYPE);
  result.waiting = retired.filter((agent) => agent.status === "pending_approval").map((agent) => ({ agentId: agent.id, name: agent.name }));
  let terminated: MoveAgent[] = [];
  if (api.listTerminatedAgents) {
    const listed = new Set(agents.map((agent) => agent.id));
    try {
      terminated = (await api.listTerminatedAgents(companyId))
        .filter((agent) => agent.adapterType === RETIRED_ADAPTER_TYPE && agent.status === "terminated" && !listed.has(agent.id));
    } catch (error) {
      result.unreadTerminated = `could not read the company's terminated agents from the core database (${message(error)}), so any of them still on KyoubeAI's retired Antigravity adapter were not moved; the next pass tries again`;
    }
  }
  const toMove = [...retired.filter((agent) => agent.status !== "pending_approval"), ...terminated];
  if (toMove.length === 0) return result;

  const named = toMove.map((agent) => ({ agentId: agent.id, name: agent.name }));
  let runnerOn: boolean;
  try {
    runnerOn = await api.runnerEnabled();
  } catch (error) {
    result.held = { reason: `could not read whether the core's native runner is on (${message(error)}), so they were not moved; the next pass tries again`, agents: named };
    return result;
  }
  if (!runnerOn) {
    result.held = {
      reason: "the core's native runner is off, and the core's Antigravity runs on it: an instance admin turns on KyoubeAI Runner under Settings → Adapters, and they move at the next pass",
      agents: named,
    };
    return result;
  }
  let catalog: AntigravityCatalog;
  try {
    catalog = await api.models();
  } catch (error) {
    result.held = { reason: `upstream's Antigravity model list could not be read (${message(error)}), so they were not moved; the next pass tries again`, agents: named };
    return result;
  }

  for (const agent of toMove) {
    const { adapterConfig, modelChanged } = upstreamAntigravityConfig(agent.adapterConfig, catalog.models, catalog.defaultModel);
    try {
      await api.updateAgentAdapter(agent.id, RUNNER_ADAPTER_TYPE, adapterConfig);
      const isTerminated = agent.status === "terminated";
      result.moved.push({
        agentId: agent.id, name: agent.name, model: adapterConfig.model as string, previousModel: configuredModel(agent.adapterConfig), modelChanged,
        ...(isTerminated ? { terminated: true as const } : {}),
      });
      if (!isTerminated) result.upstreamAgents += 1;
    } catch (error) {
      result.failed.push({ agentId: agent.id, name: agent.name, reason: message(error) });
    }
  }
  return result;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Upstream's Antigravity model ids and default from the core's generated catalog
 * (`ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey`). Throws, naming the file, when it is missing or not
 * that shape, or when its default is not in its own list.
 */
export async function readAntigravityCatalog(file: string = ANTIGRAVITY_MODELS_FILE): Promise<AntigravityCatalog> {
  let loaded: Record<string, unknown>;
  try {
    loaded = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`could not load ${file}: ${message(error)}`);
  }
  const catalog = record(loaded.ANTIGRAVITY_GENERATED_MODEL_CATALOG);
  if (!catalog) throw new Error(`${file} exports no ANTIGRAVITY_GENERATED_MODEL_CATALOG`);
  const apiKey = record(catalog.apiKey);
  const rows = apiKey?.models;
  if (!Array.isArray(rows) || rows.length === 0 || !rows.every((row) => typeof record(row)?.id === "string" && (record(row)!.id as string).length > 0)) {
    throw new Error(`${file} has no apiKey.models list of model ids`);
  }
  const models = rows.map((row) => record(row)!.id as string);
  const defaultModel = apiKey!.defaultModelId;
  if (typeof defaultModel !== "string" || !models.includes(defaultModel)) {
    throw new Error(`${file} names the default model ${String(defaultModel)}, which its apiKey.models list does not hold`);
  }
  return { models, defaultModel };
}
