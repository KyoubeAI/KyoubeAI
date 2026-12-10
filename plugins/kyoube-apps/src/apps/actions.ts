import { optionalStr, str, type Params, type RegisterAction } from "../action-runtime.js";
import { DataError } from "../data/errors.js";
import type { DataActor } from "../data/permissions.js";
import { guardOption } from "../decisions/guardrail.js";
import { CATEGORY_NOT_IN_UPDATE } from "./category.js";
import { MAX_APP_NOTES } from "./manifest.js";
import { confirmations, parseDecideInput, parseRuntimeMethod, type AppService } from "./service.js";

/** The version union `AppService.get` takes; the merged runner asks for `"latest"`. */
function versionRef(params: Params): number | "current" | "latest" {
  const value = params.version;
  if (value === undefined || value === null) return "latest";
  if (value === "current" || value === "latest") return value;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  throw new DataError("invalid", "version must be an integer, current, or latest");
}

/** A numbered version, as a rollback requires. */
function versionNumber(params: Params): number {
  const value = params.version;
  if (typeof value !== "number" || !Number.isInteger(value)) throw new DataError("invalid", "version must be an integer");
  return value;
}

/** The same, but absent means "the latest version", as a publish allows. */
function optionalVersionNumber(params: Params): number | undefined {
  return params.version === undefined || params.version === null ? undefined : versionNumber(params);
}

/**
 * The note recorded with a new app version. Absent and null both mean "no
 * note"; anything else is checked rather than cast, so a number (or an object)
 * from a bridge caller is refused here instead of reaching the store as a
 * would-be string — the same rule the `apps_create`/`apps_update` tool schemas
 * and the REST body schema apply.
 */
function optionalNotes(params: Params): string | null {
  const value = params.notes;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new DataError("invalid", "notes must be a string");
  if (value.length > MAX_APP_NOTES) throw new DataError("invalid", `notes must be at most ${MAX_APP_NOTES} characters`);
  return value;
}

/** The connections each published app's current version declares, for the viewer's own app list. */
export async function declaredConnections(appService: AppService, c: string, a: DataActor): Promise<Array<{ slug: string; name: string; connections: Array<{ name: string; access: string }> }>> {
  const rows = (await appService.currentManifests(c, a)).map(({ app, version }) => ({
    slug: app.slug, name: app.name, connections: (version.manifest.connections ?? []).map((entry) => ({ name: entry.name, access: entry.access })),
  }));
  return rows.filter((row) => row.connections.length > 0);
}

/** The Apps pages' actions and a running app's (same actor rules; AppService enforces read/write/schema). */
export function registerAppActions(action: RegisterAction, deps: { appService: AppService }): void {
  const { appService } = deps;
  action("apps.list", (c, a) => appService.list(c, a));
  action("apps.get", (c, a, p) => appService.get(c, a, str(p, "slug"), versionRef(p)));
  // The category lives on the app, not in a version: create takes one (left out, the app has none) and
  // the service checks it; an update refuses one, as the REST route and apps_update do, rather than dropping it.
  action("apps.create", (c, a, p) => appService.create(c, a, p.manifest, p.source, optionalNotes(p), p.category));
  action("apps.update", (c, a, p) => {
    if (p.category !== undefined) throw new DataError("invalid", `category ${CATEGORY_NOT_IN_UPDATE}`);
    return appService.update(c, a, str(p, "slug"), p.manifest, p.source, optionalNotes(p));
  });
  // The service checks the category: null, "" and "Other" clear it, and anything that is not a string, a missing one included, is refused.
  action("apps.set_category", (c, a, p) => appService.setCategory(c, a, str(p, "slug"), p.category));
  action("apps.publish", (c, a, p) => appService.publish(c, a, str(p, "slug"), optionalVersionNumber(p), { ...confirmations(p), ...guardOption(p) }));
  action("apps.rollback", (c, a, p) => appService.rollback(c, a, str(p, "slug"), versionNumber(p), { ...confirmations(p), ...guardOption(p) }));
  action("apps.archive", (c, a, p) => appService.archive(c, a, str(p, "slug"), guardOption(p)));
  // The runner has no viewer name to show yet (the action context carries
  // ids, not display names), so the app sees an empty one.
  action("apps.runtime", (c, a, p) => appService.runtime(c, a, str(p, "slug"), ""));
  // One action for every data call a running app makes. The method is
  // narrowed here — before the service — so a page cannot name anything
  // outside the runtime surface; `params` stays opaque JSON that
  // AppService checks against the app's declared tables.
  action("apps.data", (c, a, p) => appService.runtimeData(c, a, str(p, "slug"), parseRuntimeMethod(p.method), (p.params ?? {}) as Params));
  // Typed decisions from a running app (docs/decisions.md). `set` and `input` arrive from app
  // code through the bridge; `parseDecideInput` and AppService check them before anything runs.
  action("apps.decide", (c, a, p) => appService.runtimeDecide(c, a, str(p, "slug"), str(p, "set"), parseDecideInput(p.input)));
  action("apps.connection_call", (c, a, p) => appService.runtimeConnection(c, a, str(p, "slug"), str(p, "name"), p.request));
  // App tasks (docs/app-tasks.md). `rowId` and `inputs` stay opaque here: TaskService checks them
  // against the published template. Only the named keys are passed on, never the host's extras.
  action("apps.task_start", (c, a, p) => appService.runtimeTaskStart(c, a, str(p, "slug"), str(p, "template"), { rowId: p.rowId, inputs: p.inputs }));
  action("apps.task_get", (c, a, p) => appService.runtimeTaskGet(c, a, str(p, "slug"), str(p, "id")));
  action("apps.task_list", (c, a, p) => {
    const template = optionalStr(p, "template");
    const rowId = optionalStr(p, "rowId");
    return appService.runtimeTaskList(c, a, str(p, "slug"), { ...(template !== undefined ? { template } : {}), ...(rowId !== undefined ? { rowId } : {}) });
  });
  action("apps.task_cancel", (c, a, p) => appService.runtimeTaskCancel(c, a, str(p, "slug"), str(p, "id")));
  action("apps.uses", async (c, a) => Object.fromEntries((await declaredConnections(appService, c, a)).map((row) => [row.slug, row.connections])));
  action("apps.decision_outcome", (c, a, p) => appService.decideOutcome(c, a, str(p, "slug"), str(p, "decisionId"), str(p, "question"), p.value));
  action("apps.publish_preview", (c, a, p) => appService.publishPreview(c, a, str(p, "slug"), p.version === undefined || p.version === null || p.version === "latest" ? "latest" : versionNumber(p)));
}
