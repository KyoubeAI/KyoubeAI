import { ensureAdapters, resolveAdapterRoot } from "../adapters.js";
import { readConfig, resolveConfigPath, type KyoubeConfig } from "../config.js";
import { resolveBoardApiKey, resolveBoardKeyPath } from "../key-store.js";
import {
  CoreApiError,
  createCoreClient,
  type InstalledPlugin,
  type CoreClient,
  type CoreClientOptions,
} from "../core-api.js";
import { planPluginInstalls, scanPluginRoot, type LocalPluginBundle, type PluginPlan } from "../plugins.js";
import { createKyoubeToolsApi } from "../agent-rules/api.js";
import { keepKyoubeTools, KYOUBE_APPS_PLUGIN_KEY, type KyoubeToolsApi } from "../plugin-tools.js";
import { createKeptToolsStore, resolveKeptToolsPath } from "../plugin-tools-kept.js";
import { ensureKyoubeSkills } from "../skills.js";
import { harnessSkillFolders, removeLeftoverSkillLinks } from "../skill-links.js";
import { ensureSkillVersions } from "../skill-versions.js";
import { watch } from "../watch.js";

export interface EnsurePluginsDeps {
  client: CoreClient;
  scan: () => Promise<LocalPluginBundle[]>;
  log: (line: string) => void;
  /**
   * Called just before kyoube.apps is soft-uninstalled for a re-install, which archives every
   * company's Kyoube tools connection (core 2026.1207.0: plugin-lifecycle.js unload): keeps them
   * for the agent-rules pass to bring back (plugin-tools.ts). When it throws, the re-install does
   * not happen. {@link runEnsurePlugins} always gives it.
   */
  keepKyoubeTools?: () => Promise<void>;
}

export interface EnsurePluginsResult {
  installed: string[];
  upgraded: string[];
  skipped: string[];
  /** Rows still in the transient status `installed` at another version than the bundle's: their upgrade has to wait. */
  deferred: DeferredUpgrade[];
}

export interface DeferredUpgrade {
  pluginKey: string;
  installedVersion: string;
  bundleVersion: string;
}

/** How long `--watch` waits before looking again at a plugin whose upgrade is deferred, and how many looks it gives it. */
export const DEFERRED_RETRY_MS = 10_000;
export const DEFERRED_MAX_TRIES = 10;

/**
 * Whether a failed upgrade was rejected because the new manifest declares
 * capabilities the installed one did not.
 *
 * Upstream's plugin loader throws
 * `Upgrade for "<uuid>" introduces new capabilities that require approval: <caps>. …`
 * (server/src/services/plugin-loader.ts) and the upgrade route turns any
 * lifecycle error into `400 { error: <message> }`, so this is a message match
 * rather than a status/code match. Matched loosely — both substrings, case
 * insensitive — so wording drift upstream does not silently turn a capability
 * escalation into a hard failure.
 */
function isCapabilityEscalation(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return message.includes("new capabilities") && message.includes("approval");
}

/**
 * Bring one already-installed bundled plugin up to the version on disk.
 *
 * The happy path is `POST /api/plugins/:id/upgrade`, which re-reads the stored
 * `packagePath`. Re-installing instead would be rejected: upstream's registry
 * throws `conflict("Plugin already installed: <key>")` (HTTP 400) for any
 * existing row whose status is not `uninstalled`.
 *
 * A capability escalation cannot be approved from here. In core 2026.1207.0 the
 * upgrade route takes only a `version` (routes/plugins.js:1836), and the loader
 * refuses any added capability before it updates the row
 * (plugin-loader.js:1140-1149); no route approves one. So for Kyoube's own
 * bundled plugins we soft-uninstall (`DELETE`, no `purge`, so plugin-scoped
 * data survives) and install the same path again; upstream's registry
 * reactivates the existing row with the new manifest. Any other upgrade
 * failure propagates.
 *
 * The uninstall archives every connection of the plugin's connectors in every
 * company. For kyoube.apps those are the Kyoube tools connections, which are
 * kept first (`keepKyoubeTools`) for the agent-rules pass to bring back.
 */
async function upgradeBundledPlugin(
  deps: EnsurePluginsDeps,
  key: string,
  pluginId: string,
  dir: string,
): Promise<InstalledPlugin> {
  const reinstall = async (why: string): Promise<InstalledPlugin> => {
    deps.log(
      `kyoube: ${key} upgrade needs board approval for new capabilities (${why}); ` +
        `re-installing from ${dir} via soft uninstall (plugin state is kept)`,
    );
    if (key === KYOUBE_APPS_PLUGIN_KEY && deps.keepKyoubeTools) await deps.keepKyoubeTools();
    await deps.client.uninstallPlugin(pluginId);
    return deps.client.installLocalPlugin(dir);
  };

  let record: InstalledPlugin;
  try {
    record = await deps.client.upgradePlugin(pluginId);
  } catch (error) {
    if (!isCapabilityEscalation(error)) throw error;
    return reinstall(error instanceof Error ? error.message : String(error));
  }
  // Defensive: upstream's lifecycle manager has a second capability-escalation
  // branch that parks the plugin in `upgrade_pending` instead of throwing. The
  // loader currently throws first, so this is unreachable today — but if that
  // order ever changes, take the same fallback rather than failing the status
  // check below.
  if (record.status === "upgrade_pending") {
    return reinstall("upstream returned status upgrade_pending");
  }
  return record;
}

/**
 * The core's answer to installing a key that already has a row, which is what a second
 * `ensure-plugins` (the watcher against `kyoube setup`) meets when the first got there first:
 * `HTTP 400 {"error":"Plugin already installed: <key>"}`. The registry throws a 409
 * `conflict` (plugin-registry.js:98, :139 in core 2026.1023.0) but the install route catches
 * every error into a 400 (routes/plugins.js:917), so the message is what identifies it.
 */
function isAlreadyInstalled(error: unknown, key: string): boolean {
  return error instanceof CoreApiError && error.status === 400 && error.message === `Plugin already installed: ${key}`;
}

export async function ensurePlugins(deps: EnsurePluginsDeps): Promise<EnsurePluginsResult> {
  const local = await deps.scan();
  const installed = await deps.client.listPlugins();
  const result: EnsurePluginsResult = { installed: [], upgraded: [], skipped: [], deferred: [] };
  const apply = async (plan: PluginPlan, retried: boolean): Promise<void> => {
    const key = plan.bundle.pluginKey;
    if (plan.action === "skip") {
      deps.log(`kyoube: ${key} skip (${plan.reason})`);
      result.skipped.push(key);
      // `installed` is not ready, and the planner leaves a version change to a later pass (plugins.ts).
      if (plan.installed?.status === "installed" && plan.installed.version !== plan.bundle.version) {
        result.deferred.push({ pluginKey: key, installedVersion: plan.installed.version, bundleVersion: plan.bundle.version });
      }
      return;
    }
    deps.log(`kyoube: ${key} ${plan.action} from ${plan.bundle.dir} (${plan.reason})`);
    let record: InstalledPlugin;
    if (plan.action === "upgrade") {
      const pluginId = plan.installed?.id;
      if (!pluginId) throw new Error(`${key} planned for upgrade without an installed record id`);
      record = await upgradeBundledPlugin(deps, key, pluginId, plan.bundle.dir);
    } else {
      try {
        record = await deps.client.installLocalPlugin(plan.bundle.dir);
      } catch (error) {
        if (retried || !isAlreadyInstalled(error, key)) throw error;
        // Another run installed it between our list and our install: look again and plan from what is there.
        const [again] = planPluginInstalls([plan.bundle], await deps.client.listPlugins());
        if (!again || again.action === "install") throw error;
        deps.log(`kyoube: ${key} was installed by another run; checking what it left`);
        return apply(again, true);
      }
    }
    if (record.status !== "ready" && record.status !== "installed") {
      throw new Error(`${key} installed with status ${record.status}`);
    }
    deps.log(`kyoube: ${key} now ${record.status} at version ${record.version}`);
    (plan.action === "install" ? result.installed : result.upgraded).push(key);
  };
  for (const plan of planPluginInstalls(local, installed)) await apply(plan, false);
  return result;
}

export const NO_KEY_EXIT_CODE = 2;

/**
 * Runtime dependencies for {@link runEnsurePlugins}, injectable so tests can drive the
 * health-wait / retry loop without touching disk or the network. Each field defaults to
 * the real implementation; callers (`cli.ts`, `setup.ts`) keep using the two-argument form.
 */
export interface RunEnsurePluginsDeps {
  readConfig: (filePath: string) => Promise<KyoubeConfig>;
  createClient: (opts: CoreClientOptions) => CoreClient;
  /** The tool-access calls that keep the Kyoube tools connections before a re-install of kyoube.apps. */
  createToolsApi: (opts: CoreClientOptions) => KyoubeToolsApi;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

const defaultRunEnsurePluginsDeps: RunEnsurePluginsDeps = {
  readConfig,
  createClient: createCoreClient,
  createToolsApi: createKyoubeToolsApi,
  sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (line: string) => console.log(line),
};

/** What an unclaimed instance says: `--watch` says it once while nothing else happens, not every minute. */
const NO_KEY_LINE =
  "kyoube: no board API key yet. Sign up as the first admin in the browser, then run:\n" +
  "  docker compose exec app kyoube setup\n" +
  "(or set KYOUBE_BOARD_API_KEY in .env). Kyoube plugins are not installed until then.";

/** How long `--watch` waits after a pass that found no key or failed. */
const WATCH_RETRY_MS = 60_000;

export async function runEnsurePlugins(
  flags: Record<string, string | true>,
  env: NodeJS.ProcessEnv,
  deps: Partial<RunEnsurePluginsDeps> = {},
): Promise<number> {
  const { readConfig: loadConfig, createClient, createToolsApi, sleep, log } = { ...defaultRunEnsurePluginsDeps, ...deps };
  const config = await loadConfig(resolveConfigPath(env));
  const apiBase = typeof flags["api-base"] === "string" ? flags["api-base"] : config.paperclipApiUrl;
  const watching = flags.watch === true;
  const explicitKey = typeof flags["api-key"] === "string" ? flags["api-key"] : undefined;
  const keyPath = resolveBoardKeyPath(config);
  const deferredTries = new Map<string, number>();

  /** One pass: the one-shot run's exit code, or "no-key". It throws when something on the way fails. */
  const pass = async (): Promise<number | "no-key"> => {
    while (true) {
      const probe = createClient({ apiBase });
      await probe.waitForHealth({ timeoutMs: 15 * 60_000, intervalMs: 2000 });
      const apiKey = await resolveBoardApiKey(env, keyPath, explicitKey);
      if (!apiKey) return "no-key";
      const client = createClient({ apiBase, apiKey });
      const result = await ensurePlugins({
        client,
        scan: () => scanPluginRoot(config.pluginRoot),
        log,
        keepKyoubeTools: async () => {
          const companies = await keepKyoubeTools(createToolsApi({ apiBase, apiKey }), createKeptToolsStore(resolveKeptToolsPath(config.home), log), {
            listCompanies: () => client.listCompanies(),
            now: new Date(),
            log,
          });
          log(`kyoube: kept the Kyoube tools connections of ${companies} ${companies === 1 ? "company" : "companies"}; the agent-rules loop brings them back once kyoube.apps is installed again`);
        },
      });
      // A row that has not settled cannot be upgraded yet. Watching looks again shortly, a bounded
      // number of times per plugin; a one-shot run says so and exits non-zero.
      for (const key of [...deferredTries.keys()]) {
        if (!result.deferred.some((entry) => entry.pluginKey === key)) deferredTries.delete(key);
      }
      const waiting = result.deferred.filter((entry) => {
        const tries = (deferredTries.get(entry.pluginKey) ?? 0) + 1;
        deferredTries.set(entry.pluginKey, tries);
        return tries < DEFERRED_MAX_TRIES;
      });
      if (watching && waiting.length > 0) {
        log(`kyoube: ${waiting.map((entry) => entry.pluginKey).join(", ")} not ready yet at the old version; looking again in ${DEFERRED_RETRY_MS / 1000} s`);
        await sleep(DEFERRED_RETRY_MS);
        continue;
      }
      for (const entry of result.deferred) {
        const message = `${entry.pluginKey} is not ready (status installed): installed ${entry.installedVersion}, bundle ${entry.bundleVersion}`;
        log(watching ? `kyoube: giving up on ${message}; run kyoube ensure-plugins again once it settles` : `kyoube: ${message}; upgrade not done, run kyoube ensure-plugins again once it settles`);
      }
      log(
        `kyoube: plugins ok (installed ${result.installed.length}, upgraded ${result.upgraded.length}, skipped ${result.skipped.length})`,
      );
      // Best effort: the startup seed already registers the bundled adapters, and a refused install
      // (adapter management hidden or cloud-managed) must not hold up the skills below.
      if (client.listAdapters && client.installLocalAdapter) {
        try {
          await ensureAdapters({
            client: {
              listAdapters: () => client.listAdapters!(),
              installLocalAdapter: (p) => client.installLocalAdapter!(p),
            },
            adapterRoot: resolveAdapterRoot(env),
            log,
          });
        } catch (error) {
          log(`kyoube: could not register the bundled adapters (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      // A skill from before core 2026.1117 has no saved version, and the core gives agents none
      // without one. Before the install, which brings an old Kyoube skill text up to this
      // release's: the old text is then saved first and stays in the skill's versions. A skill
      // the install creates gets its first version from the core.
      try {
        await ensureSkillVersions(client, { log });
      } catch (error) {
        log(`kyoube: could not check the skills' saved versions (${error instanceof Error ? error.message : String(error)})`);
      }
      // Every pass, not only after an install: the worker cannot reach a
      // company's skill library from its own start-up code, so this is how a
      // company that already existed gets the Kyoube skills after an upgrade.
      await ensureKyoubeSkills(client, { sleep, log });
      // After the install, which may move a Kyoube skill off its old catalog folder: a harness
      // keeps its link to that folder under the skill's old name, and its agents would be given
      // the old text next to the current one.
      try {
        await removeLeftoverSkillLinks(client, { home: config.home, folders: harnessSkillFolders(config), log });
      } catch (error) {
        log(`kyoube: could not check the harnesses' skill links (${error instanceof Error ? error.message : String(error)})`);
      }
      return !watching && result.deferred.length > 0 ? 1 : 0;
    }
  };
  const failedLine = (error: unknown) => `kyoube: ensure-plugins failed: ${error instanceof Error ? error.message : String(error)}`;

  if (!watching) {
    try {
      const outcome = await pass();
      if (outcome !== "no-key") return outcome;
      log(NO_KEY_LINE);
      return NO_KEY_EXIT_CODE;
    } catch (error) {
      log(failedLine(error));
      return 1;
    }
  }
  // Until a pass gets through, then the watcher ends. A failure is said every time it happens; the
  // missing key goes to the loop as a thrown line, which it says once while nothing else happens.
  await watch({
    intervalMs: WATCH_RETRY_MS,
    sleep,
    log,
    pass: async () => {
      let outcome: number | "no-key";
      try {
        outcome = await pass();
      } catch (error) {
        log(failedLine(error));
        return "retry";
      }
      if (outcome === "no-key") throw new Error(NO_KEY_LINE);
      return "done";
    },
  });
  return 0;
}
