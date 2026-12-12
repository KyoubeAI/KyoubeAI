import { readConfig, resolveConfigPath, type KyoubeConfig } from "../config.js";
import { createCoreClient, type CoreClientOptions } from "../core-api.js";
import { ensureRulesToken, resolveBoardApiKey, resolveBoardKeyPath, resolveRulesTokenPath } from "../key-store.js";
import { createRulesApi, type RulesApi } from "../agent-rules/api.js";
import { createBoardKeyApi, renewBoardKeyIfDue, RENEWAL_CHECK_MS, revokeReplacedKey, type BoardKeyApi, type BoardKeyRenewal } from "../board-key-renewal.js";
import { applyPass, groupsPass, revertPass, type PassDeps } from "../agent-rules/pass.js";
import { antigravityLines, failureLines, summarize, toolsLines, type PassReport } from "../agent-rules/report.js";
import { readAntigravityCatalog, type AntigravityCatalog } from "../antigravity-move.js";
import { ensureAntigravityRuntime } from "../antigravity-runtime.js";
import { readTerminatedAntigravityAgents, type TerminatedAntigravityAgent } from "../antigravity-db.js";
import { coreDatabaseUrl } from "../license/core-db.js";
import { assertStateWritable, mergeGovernancePrevious, readState, resolveStatePath, writeState } from "../agent-rules/state.js";
import { createKeptToolsStore, resolveKeptToolsPath } from "../plugin-tools-kept.js";
import { watch } from "../watch.js";
import { NO_KEY_EXIT_CODE } from "./ensure-plugins.js";

export const PASS_INTERVAL_MS = 60_000;
/**
 * How often, and for how long, a pass waits for the plugin worker before it
 * runs anyway and records what it meets. A worker starts within seconds; a
 * disabled or broken plugin answers 503 too, and must not hold a pass for long.
 */
export const PLUGIN_POLL_MS = 2_000;
export const PLUGIN_WAIT_MS = 30_000;

/** `KYOUBE_AGENT_RULES=off` turns the loop off; anything else, unset included, leaves it on. */
export function agentRulesEnabled(env: NodeJS.ProcessEnv): boolean {
  return (env.KYOUBE_AGENT_RULES ?? "on").trim().toLowerCase() !== "off";
}

export interface RunAgentRulesDeps {
  readConfig: (filePath: string) => Promise<KyoubeConfig>;
  /** `rulesToken` goes in the body of every plugin route call (ruling R18). */
  createApi: (opts: CoreClientOptions, rulesToken: string) => RulesApi;
  /** Renews the stored board key before the core lets it expire (board-key-renewal.ts). */
  createKeyApi: (opts: Pick<CoreClientOptions, "apiBase">) => BoardKeyApi;
  waitForHealth: (apiBase: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  now: () => Date;
  /** Upstream's Antigravity model list and default, for the Antigravity move (antigravity-move.ts). */
  readAntigravityModels: () => Promise<AntigravityCatalog>;
  /**
   * Installs the core's Antigravity runtime when it is missing (antigravity-runtime.ts). `--watch` starts
   * it without waiting, once per start, at the first pass that finds an agent on the core's Antigravity.
   */
  ensureAntigravityRuntime: (home: string, log: (line: string) => void) => Promise<unknown>;
  /**
   * Terminated agents still on KyoubeAI's retired Antigravity adapter, from the core database at the
   * command's DATABASE_URL (antigravity-db.ts): the core's agent list leaves them out. Read once a pass,
   * until a pass finds no agent left on that adapter.
   */
  readTerminatedAntigravityAgents: (env: NodeJS.ProcessEnv) => Promise<TerminatedAntigravityAgent[]>;
  /** Ends `--watch` after this many passes; tests only. */
  maxPasses?: number;
}

const defaultDeps: RunAgentRulesDeps = {
  readConfig,
  createApi: createRulesApi,
  createKeyApi: createBoardKeyApi,
  waitForHealth: async (apiBase) => {
    await createCoreClient({ apiBase }).waitForHealth({ timeoutMs: 15 * 60_000, intervalMs: 2000 });
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (line) => console.log(line),
  now: () => new Date(),
  readAntigravityModels: () => readAntigravityCatalog(),
  ensureAntigravityRuntime: (home, log) => ensureAntigravityRuntime({ home, log, env: process.env }),
  readTerminatedAntigravityAgents: (env) => readTerminatedAntigravityAgents(coreDatabaseUrl(env)),
};

/** Agents on the core's Antigravity once the pass is done, in every company. */
function antigravityAgents(report: PassReport): number {
  return report.companies.reduce((sum, company) => sum + (company.antigravity?.agents ?? 0), 0);
}

const USAGE = "usage: kyoube agent-rules --once | --watch | off";

/** What the loop logs about a renewal; nothing when the key was not due. */
export function renewalLine(renewal: BoardKeyRenewal | null): string {
  if (renewal?.status === "renewed") {
    const expires = renewal.expiresAt ? `expires ${renewal.expiresAt.slice(0, 10)}` : "never expires";
    return `kyoube: board key renewed; the new one ${expires}, and the old one is revoked within the hour`;
  }
  if (renewal?.status === "failed") {
    return (
      `kyoube: could not renew the board key: ${renewal.reason}. It is tried again in an hour; if the key expires, ` +
      "plugin updates and the agent rules stop until kyoube setup issues a new one (docs/operations.md)"
    );
  }
  return "";
}

/**
 * The core reports healthy before its plugin loader has started the workers,
 * and the entrypoint starts this loop at the same moment, so a first pass can
 * meet a 503 that a few seconds would have cleared. That pass would then be
 * what `kyoube doctor` shows until the next one, a minute later.
 */
async function waitForPlugin(api: RulesApi, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (let waited = 0; waited < PLUGIN_WAIT_MS; waited += PLUGIN_POLL_MS) {
    if (await api.pluginReady()) return;
    await sleep(PLUGIN_POLL_MS);
  }
}

/**
 * Keeps the agent working rules (docs/agent-rules.md) in force: `--once` runs
 * one pass, `--watch` one pass a minute for the life of the container (the
 * entrypoint starts it), and `off` takes everything back out. In `--watch` an
 * unchanged summary or failure is logged once, not every minute. Each pass also
 * connects the Kyoube tools in a company that has none, and brings back the
 * connections a re-install of kyoube.apps archived (plugin-tools.ts), and moves
 * any agent still on KyoubeAI's retired Antigravity adapter to the core's own
 * (antigravity-move.ts); `--watch` then installs the core's Antigravity runtime
 * in the background once per start if an agent needs it (antigravity-runtime.ts).
 * With KYOUBE_AGENT_RULES=off, `--once` and `--watch` run only those and the
 * user-groups step (docs/groups.md). `--watch` also renews the board key `kyoube setup` stored,
 * once it has less than a week left (board-key-renewal.ts): it checks at the
 * first pass and then hourly, whatever KYOUBE_AGENT_RULES is set to.
 */
export async function runAgentRules(
  positionals: string[],
  flags: Record<string, string | true>,
  env: NodeJS.ProcessEnv,
  overrides: Partial<RunAgentRulesDeps> = {},
): Promise<number> {
  const deps = { ...defaultDeps, ...overrides };
  const mode = positionals[0] === "off" ? "off" : flags.once === true ? "once" : flags.watch === true ? "watch" : null;
  if (!mode) {
    deps.log(USAGE);
    return 1;
  }
  // With the rules off, `--once` and `--watch` still run the Kyoube tools and group steps, and only
  // those (ruling R15): groups are their own feature. `off` reverts the rules and never touches groups
  // or the Kyoube tools.
  const groupsOnly = mode !== "off" && !agentRulesEnabled(env);

  const config = await deps.readConfig(resolveConfigPath(env));
  const statePath = resolveStatePath(config.home);
  const keyPath = resolveBoardKeyPath(config);
  const rulesTokenPath = resolveRulesTokenPath(config);
  const explicitKey = typeof flags["api-key"] === "string" ? flags["api-key"] : undefined;
  let lastSummary = "";
  let lastFailures = "";
  let lastKeyLine = "";
  let lastKeyCheck = Number.NEGATIVE_INFINITY;
  let replacedKeyId: string | null = null;
  let passes = 0;
  let runtimeSetupStarted = false;
  // The Kyoube tools connections kyoube ensure-plugins kept before re-installing kyoube.apps, which the pass
  // brings back: one store for the life of the command, so it says a malformed file once, not every minute.
  const keptTools = createKeptToolsStore(resolveKeptToolsPath(config.home), deps.log);
  // Set once a pass finds no agent on KyoubeAI's retired Antigravity adapter in any company, live or terminated
  // (pass.ts). Nothing puts an agent on it any more, so later passes stop reading the core database for one.
  let retiredAntigravityGone = false;

  /**
   * One pass: "no-key" when there is no board key yet, else 1 when it left failures and 0 when not.
   * It throws when something on the way fails. In `--watch` it says its summary and failures only
   * when they changed since the last pass said them (lastSummary, lastFailures).
   */
  const pass = async (): Promise<number | "no-key"> => {
    await deps.waitForHealth(config.paperclipApiUrl);
    let apiKey = await resolveBoardApiKey(env, keyPath, explicitKey);
    if (!apiKey) return "no-key";
    // Only the key kyoube setup stored is renewed; one from the environment or --api-key is the operator's.
    const keyIsStored = !explicitKey && !env.KYOUBE_BOARD_API_KEY?.trim();
    if (mode === "watch" && keyIsStored && deps.now().getTime() - lastKeyCheck >= RENEWAL_CHECK_MS) {
      lastKeyCheck = deps.now().getTime();
      const keyApi = deps.createKeyApi({ apiBase: config.paperclipApiUrl });
      if (replacedKeyId) {
        if (!(await revokeReplacedKey({ api: keyApi, keyPath, keyId: replacedKeyId }).catch(() => false))) {
          deps.log(`kyoube: could not revoke the replaced board key ${replacedKeyId}; it expires on its own within a week`);
        }
        replacedKeyId = null;
      }
      const renewal = await renewBoardKeyIfDue({ api: keyApi, keyPath, now: deps.now() }).catch(
        (error: unknown): BoardKeyRenewal => ({ status: "failed", reason: error instanceof Error ? error.message : String(error) }),
      );
      const keyLine = renewalLine(renewal);
      if (keyLine && keyLine !== lastKeyLine) deps.log(keyLine);
      lastKeyLine = keyLine;
      if (renewal?.status === "renewed") {
        replacedKeyId = renewal.oldKeyId;
        apiKey = (await resolveBoardApiKey(env, keyPath)) ?? apiKey;
      }
    }
    // Created on the first run (mode 600, as node), then reused; the plugins read the same file.
    const rulesToken = await ensureRulesToken(rulesTokenPath);
    const api = deps.createApi({ apiBase: config.paperclipApiUrl, apiKey }, rulesToken);
    const passDeps: PassDeps = {
      api,
      now: deps.now,
      keptTools,
      antigravityModels: deps.readAntigravityModels,
      ...(retiredAntigravityGone
        ? {}
        : {
            terminatedAntigravityAgents: () => deps.readTerminatedAntigravityAgents(env),
            noRetiredAntigravityLeft: () => { retiredAntigravityGone = true; },
          }),
    };
    const state = await readState(statePath, deps.log);
    // Pre-flight: unwritable state aborts the pass before any remote write happens. A probe
    // rather than a rewrite of the file, which could undo a save another pass made since the read.
    await assertStateWritable(statePath);
    await waitForPlugin(api, deps.sleep);
    const result = mode === "off" ? await revertPass(passDeps, state) : groupsOnly ? await groupsPass(passDeps, state) : await applyPass(passDeps, state);
    let writeErrorLine = "";
    const couldNotSave = (error: unknown) => {
      writeErrorLine = `kyoube: agent rules: could not save ${statePath}: ${error instanceof Error ? error.message : String(error)}`;
    };
    let next = result.state;
    if (mode !== "off") {
      // After a restart the loop's first pass and install.sh/update.sh's --once overlap: keep the
      // governance values the other one saved meanwhile. `off` saves its record as it is, so its
      // deletions stick. A malformed file was already reported by the read above.
      try {
        const fresh = await readState(statePath, () => {});
        // A group-only pass changed nothing else, so it keeps the file as it now is and adds its report.
        next = groupsOnly
          ? { ...fresh, lastGroupsPass: result.state.lastGroupsPass ?? null }
          : { ...result.state, governancePrevious: mergeGovernancePrevious(fresh.governancePrevious, result.state.governancePrevious) };
      } catch (readError) {
        couldNotSave(readError);
      }
    }
    try {
      await writeState(statePath, next);
    } catch (writeError) {
      couldNotSave(writeError);
    }
    const summary = summarize(result.report);
    const failures = failureLines(result.report).join("\n");
    const allFailures = failures + (writeErrorLine ? (failures ? "\n" : "") + writeErrorLine : "");
    // A company gets its Kyoube tools connection once, and an agent moves to the core's Antigravity
    // once, so these are said once, never repeated.
    for (const line of toolsLines(result.report)) deps.log(line);
    for (const line of antigravityLines(result.report)) deps.log(line);
    if (mode === "watch" && !runtimeSetupStarted && antigravityAgents(result.report) > 0) {
      // In the background: the loop never waits for a download, and a failure is logged and tried again
      // at the next start.
      runtimeSetupStarted = true;
      void deps.ensureAntigravityRuntime(config.home, deps.log).catch((error: unknown) => {
        deps.log(`kyoube: Antigravity runtime: setup failed (${error instanceof Error ? error.message : String(error)})`);
      });
    }
    if (mode !== "watch" || summary !== lastSummary) deps.log(summary);
    if (allFailures && (mode !== "watch" || allFailures !== lastFailures)) deps.log(allFailures);
    lastSummary = summary;
    lastFailures = allFailures;
    return allFailures ? 1 : 0;
  };
  const failedLine = (error: unknown) => `kyoube: agent rules pass failed: ${error instanceof Error ? error.message : String(error)}`;

  if (mode !== "watch") {
    try {
      const outcome = await pass();
      if (outcome !== "no-key") return outcome;
      deps.log("kyoube: no board API key yet — run kyoube setup");
      return NO_KEY_EXIT_CODE;
    } catch (error) {
      deps.log(failedLine(error));
      return 1;
    }
  }
  // A pass a minute for the life of the container. The pass keeps its own memory of what it said:
  // the wait for a key, a failed pass and a pass's failures are each said once while unchanged, and a
  // failed pass is weighed against the failures before it, which watch()'s own memory does not do.
  await watch({
    intervalMs: PASS_INTERVAL_MS,
    sleep: deps.sleep,
    log: deps.log,
    pass: async () => {
      try {
        if ((await pass()) === "no-key") {
          if (lastSummary !== "no-key") deps.log("kyoube: agent rules wait for a board API key (kyoube setup)");
          lastSummary = "no-key";
        }
      } catch (error) {
        const line = failedLine(error);
        if (line !== lastFailures) deps.log(line);
        lastFailures = line;
      }
      passes += 1;
      return deps.maxPasses !== undefined && passes >= deps.maxPasses ? "done" : "retry";
    },
  });
  return 0;
}
