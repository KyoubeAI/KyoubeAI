import { CoreApiError, type CompanySummary } from "./core-api.js";

/**
 * The gallery key of kyoube.apps' implicit connector: the core's `pluginAppSlug("kyoube.apps",
 * "default")` (packages/shared/src/plugin-apps.ts in core 2026.1207.0), the plugin key in hex
 * between `plugin-` and the app slug. kyoube.apps declares its 30 tools with the manifest's
 * top-level `tools`, and the core turns those into one connector whose single method is `default`.
 */
export const KYOUBE_TOOLS_GALLERY_KEY = "plugin-6b796f7562652e61707073-default";

/** The plugin whose re-install archives the Kyoube tools connections (ensure-plugins.ts keeps them first). */
export const KYOUBE_APPS_PLUGIN_KEY = "kyoube.apps";

/** Who a connection is for, as the core's finish takes it: the whole company, or these agents (possibly none). */
export type ToolsAccess = "all_agents" | { agentIds: string[] };

/** A row of the company's connection list, reduced to what the Kyoube tools steps read. */
export interface ToolConnectionRow {
  id: string;
  /** The gallery app it was made from; null when the row names none. */
  galleryKey: string | null;
  status: string;
  /** Absent when the core's row has no boolean `enabled` (false: paused). */
  enabled?: boolean;
  /** Who it is installed for (the core gives an agent the tools through these); absent when the row has no readable list. */
  installs?: Array<{ targetType: string; targetId: string }>;
}

/** What the Kyoube tools steps ask of the core's tool-access routes, with the board key. */
export interface KyoubeToolsApi {
  /** Every connection of the company, archived ones included, with the gallery key it was made from (null when none). Strict: an unreadable list throws. */
  listConnections(companyId: string): Promise<ToolConnectionRow[]>;
  connect(companyId: string, galleryKey: string, connectionMethodKey: "default"): Promise<{ connectionId: string }>;
  /** The connection's catalog; `toolName` is the tool's stable name, the same in every connection's catalog. */
  listCatalog(connectionId: string): Promise<Array<{ id: string; status: string; toolName?: string }>>;
  finish(companyId: string, connectionId: string, body: { enabledCatalogEntryIds: string[]; askFirstCatalogEntryIds: string[]; access: ToolsAccess }): Promise<void>;
  /** The entries the connection's own profile (`app:<id>`, which its finish writes) turns on; null when it has none. */
  listEnabledEntries(connectionId: string): Promise<Array<{ catalogEntryId: string | null; toolName: string | null }> | null>;
  /** The company's ask-first choices made at a finish, each with the connection and catalog entry it is for. */
  listAskFirst(companyId: string): Promise<Array<{ connectionId: string; catalogEntryId: string }>>;
  /** Pauses (`enabled: false`) or disables a connection. */
  updateConnection(connectionId: string, body: { enabled?: false; status?: "disabled" }): Promise<void>;
  /** The company's agents, terminated ones left out, as the core lists them. Strict: an unreadable list throws. */
  listAgents(companyId: string): Promise<Array<{ id: string }>>;
}

/**
 * Since core 2026.1202, a plugin's tools reach an agent only through a connection of the plugin's
 * connector installed for that agent or for the whole company. The core's migration made one for
 * each company that existed at the upgrade (services/plugin-connector-legacy-access.js); a company
 * made since, or any company of a fresh install, has none, so its agents would have no Kyoube tools.
 *
 * This makes the same connection the migration makes, in a company that has no connection of the
 * Kyoube tools at all: company-wide, with every active tool enabled and none asking first. A
 * company with one in any status is left alone: active or disabled (perhaps restricted since), a
 * draft (the core's own job mid-way, or a person's unfinished setup) or archived (someone removed
 * it). So a removal or a restriction is never undone. "removed" says a company has only archived
 * ones, for `kyoube doctor` to name. A re-install of kyoube.apps archives them too; those are kept
 * before it and brought back by {@link restoreKyoubeTools}, never by this.
 *
 * "plugin-absent" when the core has no such gallery app: kyoube.apps is not installed or not
 * ready (the core lists only ready plugins' connectors), which it answers with a 404 `Tool app
 * gallery entry not found` (services/tool-access.js:1339 in 2026.1207.0). A 422 is read the same
 * way; 1207's connect answers 422 only for Vercel Connect and Google Sheets methods, which this
 * connector never reaches. Any other refusal throws, for the pass to report.
 */
export async function ensureKyoubeTools(api: KyoubeToolsApi, companyId: string): Promise<"connected" | "present" | "removed" | "plugin-absent"> {
  const connections = (await api.listConnections(companyId)).filter((connection) => connection.galleryKey === KYOUBE_TOOLS_GALLERY_KEY);
  if (connections.length > 0) return connections.every((connection) => connection.status === "archived") ? "removed" : "present";
  let connectionId: string;
  try {
    ({ connectionId } = await api.connect(companyId, KYOUBE_TOOLS_GALLERY_KEY, "default"));
  } catch (error) {
    if (error instanceof CoreApiError && (error.status === 404 || error.status === 422)) return "plugin-absent";
    throw error;
  }
  try {
    const catalog = await api.listCatalog(connectionId);
    await api.finish(companyId, connectionId, {
      enabledCatalogEntryIds: catalog.filter((entry) => entry.status === "active").map((entry) => entry.id),
      askFirstCatalogEntryIds: [],
      access: "all_agents",
    });
  } catch (error) {
    // The connection stays, unfinished, and the next pass leaves it like any other: say what is left to do.
    throw new Error(
      `made the Kyoube tools connection ${connectionId}, but could not finish its setup (${reason(error)}): ${UNFINISHED_ADVICE}`,
      { cause: error },
    );
  }
  return "connected";
}

/** What a person does about a connection this step made but could not finish; the core's UI lists it under Plugins. */
const UNFINISHED_ADVICE = "an owner or admin finishes it in that company under Plugins, Kyoube Data & Apps; until then its agents have no Kyoube tools";

/** The route, status and message of a refused call, else the error's message. */
function reason(error: unknown): string {
  if (error instanceof CoreApiError && error.route) return `${error.route} → ${error.status}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * One connection of the Kyoube tools as it was before a re-install of kyoube.apps archived it, by
 * tool name rather than catalog entry id: a new connection gets a catalog of its own, with new ids.
 */
export interface KeptToolsConnection {
  /** The connection the re-install archives. */
  connectionId: string;
  /** When it was kept (ISO), to tell a re-install under way from one that never archived it. */
  keptAt: string;
  /** "active", "disabled", or "draft" for an unfinished setup, which comes back unfinished. */
  status: string;
  /** False when it was paused. */
  enabled: boolean;
  /** The tools it turned on and the ones that asked first, by name. */
  tools: string[];
  askFirst: string[];
  access: ToolsAccess;
  /**
   * The connection a restore made: not finished yet, or finished but not yet paused or disabled
   * again. The next try carries on with it rather than making another.
   */
  restoring?: { connectionId: string; finished: boolean };
}

/** Kept connections by company id. */
export type KeptToolsCompanies = Record<string, KeptToolsConnection[]>;

/** Where the kept connections wait across restarts (plugin-tools-kept.ts keeps them in a file on the home volume). */
export interface KeptToolsStore {
  read(): Promise<KeptToolsCompanies>;
  /** Reads them again, applies `change` and writes them back, so what another process wrote in between stays. */
  edit(change: (companies: KeptToolsCompanies) => void): Promise<void>;
}

/**
 * How long a kept connection may stay live before it is forgotten. A re-install archives it within
 * seconds of being kept; one still live after this was never archived (the uninstall failed), and
 * restoring it later would undo the removal of a person who archives it.
 */
export const KEPT_STALE_MS = 10 * 60_000;

const unique = (values: string[]) => [...new Set(values)];

function accessOf(companyId: string, installs: Array<{ targetType: string; targetId: string }>): ToolsAccess {
  if (installs.some((install) => install.targetType === "company" && install.targetId === companyId)) return "all_agents";
  return { agentIds: unique(installs.filter((install) => install.targetType === "agent").map((install) => install.targetId)) };
}

/**
 * The access with only the agents the company still has. Purging an agent leaves its installs
 * behind (core 2026.1207.0: agent-deletion.js deletes none, and tool_connection_installs.target_id
 * has no foreign key), so the core lists them; a finish naming one refuses 422 "All app access agent
 * ids must belong to the same company" (services/tool-access.js assertAgentsInCompany). A terminated
 * agent is left out too: it never runs again. With none left the access names no agent, as the core
 * leaves a connection whose agents are all gone: on, with nobody to use it.
 */
async function withAgentsLeft(api: KyoubeToolsApi, companyId: string, access: ToolsAccess): Promise<ToolsAccess> {
  if (access === "all_agents" || access.agentIds.length === 0) return access;
  const agents = new Set((await api.listAgents(companyId)).map((agent) => agent.id));
  return { agentIds: access.agentIds.filter((agentId) => agents.has(agentId)) };
}

async function keepConnection(
  api: KyoubeToolsApi,
  companyId: string,
  row: ToolConnectionRow,
  askFirst: Array<{ connectionId: string; catalogEntryId: string }>,
  now: Date,
): Promise<KeptToolsConnection> {
  if (typeof row.enabled !== "boolean" || !Array.isArray(row.installs)) {
    throw new Error(`the core listed the Kyoube tools connection ${row.id} without its enabled flag or its installs`);
  }
  const access = await withAgentsLeft(api, companyId, accessOf(companyId, row.installs));
  const kept: KeptToolsConnection = { connectionId: row.id, keptAt: now.toISOString(), status: row.status, enabled: row.enabled, tools: [], askFirst: [], access };
  if (row.status === "draft") return kept;
  const names = new Map((await api.listCatalog(row.id)).flatMap((entry) => (entry.toolName ? [[entry.id, entry.toolName] as const] : [])));
  const name = (catalogEntryId: string | null) => (catalogEntryId ? names.get(catalogEntryId) : undefined);
  kept.tools = unique(((await api.listEnabledEntries(row.id)) ?? []).flatMap((entry) => entry.toolName ?? name(entry.catalogEntryId) ?? []));
  kept.askFirst = unique(askFirst.filter((choice) => choice.connectionId === row.id).flatMap((choice) => name(choice.catalogEntryId) ?? []));
  return kept;
}

/**
 * Before `kyoube ensure-plugins` soft-uninstalls kyoube.apps to re-install it, which archives every
 * company's Kyoube tools connection (core 2026.1207.0: plugin-lifecycle.js unload →
 * retirePluginAppConnections), keeps each company's live ones, a draft included: status, paused or
 * not, the tools turned on and asking first by name, and who it is for (the agents the company
 * still has). An archived one is not kept: someone removed it, and it stays removed. The
 * agent-rules pass brings the kept ones back ({@link restoreKyoubeTools}).
 *
 * A connection a restore made and has not finished bringing back is the re-install's to archive,
 * not a person's to remove: its entry is handed it, keeping what it kept, and waits for the
 * re-install again. One a person finished since is theirs: it is kept as it is now, in place of
 * that entry.
 *
 * A company it cannot read is skipped and named in a log line, so one company never holds back the
 * re-install, which kyoube.apps needs to run again. It throws, and the re-install must not go on,
 * when the companies cannot be listed or the store cannot be written. Returns how many companies
 * have a connection kept.
 */
export async function keepKyoubeTools(
  api: KyoubeToolsApi,
  store: KeptToolsStore,
  options: { listCompanies: () => Promise<CompanySummary[]>; now: Date; log: (line: string) => void },
): Promise<number> {
  const companies = await options.listCompanies();
  const already = await store.read();
  const found: KeptToolsCompanies = {};
  /** By company: entries whose restore made a live connection, handed it (`back`) or giving way to it (`gone`). */
  const made: Record<string, { back: MadeBy[]; gone: MadeBy[] }> = {};
  for (const company of companies) {
    const entries = already[company.id] ?? [];
    try {
      const rows: ToolConnectionRow[] = [];
      const back: MadeBy[] = [];
      const gone: MadeBy[] = [];
      for (const row of await api.listConnections(company.id)) {
        if (row.galleryKey !== KYOUBE_TOOLS_GALLERY_KEY || row.status === "archived") continue;
        const maker = entries.find((entry) => entry.restoring?.connectionId === row.id);
        if (maker && (maker.restoring!.finished || row.status === "draft")) back.push({ connectionId: maker.connectionId, made: row.id });
        else if (maker) {
          gone.push({ connectionId: maker.connectionId, made: row.id });
          rows.push(row);
        } else if (!entries.some((entry) => entry.connectionId === row.id)) rows.push(row);
        // Otherwise kept before and still live: the entry for it is there.
      }
      const askFirst = rows.some((row) => row.status !== "draft") ? await api.listAskFirst(company.id) : [];
      const kept: KeptToolsConnection[] = [];
      for (const row of rows) kept.push(await keepConnection(api, company.id, row, askFirst, options.now));
      if (kept.length > 0) found[company.id] = kept;
      if (back.length > 0 || gone.length > 0) made[company.id] = { back, gone };
    } catch (error) {
      options.log(
        `kyoube: could not keep the Kyoube tools connection of "${company.name || company.id}" before re-installing kyoube.apps (${reason(error)}); ` +
          "the re-install removes it, and an owner or admin connects Kyoube Data & Apps there again",
      );
    }
  }
  const keptAt = options.now.toISOString();
  const touched = [...new Set([...Object.keys(found), ...Object.keys(made)])];
  await store.edit((companiesKept) => {
    for (const companyId of touched) {
      const is = (entry: KeptToolsConnection, by: MadeBy) => entry.connectionId === by.connectionId && entry.restoring?.connectionId === by.made;
      let list = companiesKept[companyId] ?? [];
      for (const by of made[companyId]?.back ?? []) {
        const entry = list.find((candidate) => is(candidate, by));
        if (!entry) continue;
        // The restore starts again once the re-install has archived the connection it made.
        Object.assign(entry, { connectionId: by.made, keptAt });
        delete entry.restoring;
      }
      list = list.filter((entry) => !(made[companyId]?.gone ?? []).some((by) => is(entry, by)));
      const known = new Set(list.map((entry) => entry.connectionId));
      list = [...list, ...(found[companyId] ?? []).filter((entry) => !known.has(entry.connectionId))];
      if (list.length > 0) companiesKept[companyId] = list;
      else delete companiesKept[companyId];
    }
  });
  return touched.length;
}

/** A kept entry (by the connection it kept) and the connection its restore made. */
interface MadeBy {
  connectionId: string;
  made: string;
}

/** What {@link restoreKyoubeTools} did for one company. */
export interface RestoreOutcome {
  /** Connections brought back as they were. */
  restored: number;
  /** The kept connections still to bring back, with how far a restore got; empty when done. */
  remaining: KeptToolsConnection[];
  /** kyoube.apps is not back yet (connect answered 404 or 422): nothing failed, the next pass tries again. */
  pluginAbsent: boolean;
  /** The first failure; the connections after it wait in `remaining` too. */
  error: unknown;
}

type Step = "done" | "dropped" | "waiting" | "plugin-absent";

async function restoreConnection(api: KyoubeToolsApi, companyId: string, kept: KeptToolsConnection, rows: Map<string, ToolConnectionRow>, now: Date): Promise<Step> {
  if (kept.restoring) {
    const made = rows.get(kept.restoring.connectionId);
    // Not listed: kyoube.apps is not ready, so the core leaves its connections out. It is listed again once it is.
    if (!made) return "waiting";
    // Someone removed the connection this restore made: it stays removed, as any other removal. (A
    // re-install of kyoube.apps archives it too, but keepKyoubeTools hands it to this entry first.)
    if (made.status === "archived") return "dropped";
    // Someone finished it in the meantime: theirs now.
    if (!kept.restoring.finished && made.status !== "draft") return "dropped";
  } else {
    const source = rows.get(kept.connectionId);
    if (source && source.status !== "archived") {
      return now.getTime() - Date.parse(kept.keptAt) > KEPT_STALE_MS ? "dropped" : "waiting";
    }
    try {
      const { connectionId } = await api.connect(companyId, KYOUBE_TOOLS_GALLERY_KEY, "default");
      kept.restoring = { connectionId, finished: false };
    } catch (error) {
      if (error instanceof CoreApiError && (error.status === 404 || error.status === 422)) return "plugin-absent";
      throw error;
    }
  }
  if (kept.status === "draft") return "done";
  const restoring = kept.restoring!;
  if (!restoring.finished) {
    const ids = new Map((await api.listCatalog(restoring.connectionId)).flatMap((entry) => (entry.status === "active" && entry.toolName ? [[entry.toolName, entry.id] as const] : [])));
    const enabled = kept.tools.flatMap((tool) => ids.get(tool) ?? []);
    const askFirst = kept.askFirst.flatMap((tool) => ids.get(tool) ?? []).filter((id) => enabled.includes(id));
    // An agent can be purged after the keep too.
    const access = await withAgentsLeft(api, companyId, kept.access);
    await api.finish(companyId, restoring.connectionId, { enabledCatalogEntryIds: enabled, askFirstCatalogEntryIds: askFirst, access });
    restoring.finished = true;
  }
  // The finish leaves it active and enabled; put a pause or a disable back.
  const pause = { ...(kept.enabled ? {} : { enabled: false as const }), ...(kept.status === "disabled" ? { status: "disabled" as const } : {}) };
  if (Object.keys(pause).length > 0) await api.updateConnection(restoring.connectionId, pause);
  return "done";
}

/**
 * Brings back a company's Kyoube tools connections that {@link keepKyoubeTools} kept before a
 * re-install of kyoube.apps: connects again, finishes with the same tools and ask-first tools (by
 * name, on the new catalog; a tool the new version no longer has is left out) and the same access
 * (less any agent purged since), then pauses or disables it again if it was. A draft comes back a
 * draft. A connection a restore made that someone removes before it is done lets the entry go. Core 2026.1207.0's
 * connect revives the company's archived connection of the app as a draft, with its id
 * (services/tool-access.js connectGalleryApp), so the connection usually comes back as itself.
 *
 * A kept connection still live is left waiting (the re-install is under way), and forgotten after
 * {@link KEPT_STALE_MS}. It never throws: a failure is returned with what is left, and a half-made
 * connection is carried on with by the next try instead of a second one being made.
 */
export async function restoreKyoubeTools(api: KyoubeToolsApi, companyId: string, kept: KeptToolsConnection[], now: Date): Promise<RestoreOutcome> {
  let rows: Map<string, ToolConnectionRow>;
  try {
    rows = new Map((await api.listConnections(companyId)).map((row) => [row.id, row]));
  } catch (error) {
    return { restored: 0, remaining: kept, pluginAbsent: false, error };
  }
  const outcome: RestoreOutcome = { restored: 0, remaining: [], pluginAbsent: false, error: null };
  for (const entry of kept) {
    if (outcome.error !== null || outcome.pluginAbsent) {
      outcome.remaining.push(entry);
      continue;
    }
    const working = structuredClone(entry);
    try {
      const step = await restoreConnection(api, companyId, working, rows, now);
      if (step === "done") outcome.restored += 1;
      if (step === "waiting") outcome.remaining.push(entry);
      if (step === "plugin-absent") {
        outcome.pluginAbsent = true;
        outcome.remaining.push(entry);
      }
    } catch (error) {
      outcome.error = error;
      outcome.remaining.push(working);
    }
  }
  return outcome;
}

/**
 * The store's side of a restore: the connections it handled (`before`) give way to what is left of
 * them (`after`); any another run kept for the company since stay. A company with none left goes.
 */
export function settleKept(companies: KeptToolsCompanies, companyId: string, before: KeptToolsConnection[], after: KeptToolsConnection[]): void {
  const handled = new Set(before.map((entry) => entry.connectionId));
  const next = [...(companies[companyId] ?? []).filter((entry) => !handled.has(entry.connectionId)), ...after];
  if (next.length > 0) companies[companyId] = next;
  else delete companies[companyId];
}
