import { CoreApiError } from "./core-api.js";

/**
 * The gallery key of kyoube.apps' implicit connector: the core's `pluginAppSlug("kyoube.apps",
 * "default")` (packages/shared/src/plugin-apps.ts in core 2026.1207.0), the plugin key in hex
 * between `plugin-` and the app slug. kyoube.apps declares its 30 tools with the manifest's
 * top-level `tools`, and the core turns those into one connector whose single method is `default`.
 */
export const KYOUBE_TOOLS_GALLERY_KEY = "plugin-6b796f7562652e61707073-default";

/** What the Kyoube tools step asks of the core's tool-access routes, with the board key. */
export interface KyoubeToolsApi {
  /** Every connection of the company, archived ones included, with the gallery key it was made from (null when none). Strict: an unreadable list throws. */
  listConnections(companyId: string): Promise<{ id: string; galleryKey: string | null; status: string }[]>;
  connect(companyId: string, galleryKey: string, connectionMethodKey: "default"): Promise<{ connectionId: string }>;
  listCatalog(connectionId: string): Promise<{ id: string; status: string }[]>;
  finish(companyId: string, connectionId: string, body: { enabledCatalogEntryIds: string[]; askFirstCatalogEntryIds: []; access: "all_agents" }): Promise<void>;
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
 * it). So a removal or a restriction is never undone.
 *
 * "plugin-absent" when the core has no such gallery app: kyoube.apps is not installed or not
 * ready (the core lists only ready plugins' connectors), which it answers with a 404 `Tool app
 * gallery entry not found` (services/tool-access.js:1339 in 2026.1207.0). A 422 is read the same
 * way; 1207's connect answers 422 only for Vercel Connect and Google Sheets methods, which this
 * connector never reaches. Any other refusal throws, for the pass to report.
 */
export async function ensureKyoubeTools(api: KyoubeToolsApi, companyId: string): Promise<"connected" | "present" | "plugin-absent"> {
  const connections = await api.listConnections(companyId);
  if (connections.some((connection) => connection.galleryKey === KYOUBE_TOOLS_GALLERY_KEY)) return "present";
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
    const reason = error instanceof CoreApiError && error.route ? `${error.route} → ${error.status}: ${error.message}` : error instanceof Error ? error.message : String(error);
    throw new Error(
      `made the Kyoube tools connection ${connectionId}, but could not finish its setup (${reason}): ${UNFINISHED_ADVICE}`,
      { cause: error },
    );
  }
  return "connected";
}

/** What a person does about a connection this step made but could not finish; the core's UI lists it under Plugins. */
const UNFINISHED_ADVICE = "an owner or admin finishes it in that company under Plugins, Kyoube Data & Apps; until then its agents have no Kyoube tools";
