import type { PluginApiRequestInput, PluginApiResponse, PluginApiRouteDeclaration } from "@paperclipai/plugin-sdk";
import { z } from "zod";
import { handleRoute, ok, unknownRoute } from "../api-routes.js";
import { DataError } from "../data/errors.js";
import { guardOption, guardToolParams } from "../decisions/guardrail.js";
import { formatIssues } from "../zod-issues.js";
import { CATEGORY_NOT_IN_UPDATE } from "./category.js";
import { APP_MANIFEST_SCHEMA, MAX_APP_NOTES } from "./manifest.js";
import { confirmations, type AppService } from "./service.js";

type Method = "GET" | "POST";

function route(routeKey: string, method: Method, path: string): PluginApiRouteDeclaration {
  return {
    routeKey,
    method,
    path,
    auth: "board-or-agent",
    capability: "api.routes.register",
    companyResolution: method === "GET" ? { from: "query", key: "companyId" } : { from: "body", key: "companyId" },
  };
}

export const APP_API_ROUTES: PluginApiRouteDeclaration[] = [
  route("apps.list", "GET", "/apps"),
  route("apps.create", "POST", "/apps"),
  route("apps.get", "GET", "/apps/:slug"),
  route("apps.update", "POST", "/apps/:slug"),
  route("apps.set_category", "POST", "/apps/:slug/category"),
  route("apps.publish", "POST", "/apps/:slug/publish"),
  route("apps.rollback", "POST", "/apps/:slug/rollback"),
  route("apps.archive", "POST", "/apps/:slug/archive"),
];

// Bodies stay non-strict at the top level: the host resolves the company from
// `body.companyId` (see `companyResolution` above), so it arrives alongside
// these fields. The manifest itself is the shared strict schema, so a typo
// inside it is rejected rather than silently dropped. The category lives on the
// app, not in a version: create takes one and the category route changes it, so
// an update refuses one, rather than dropping it as a non-strict body would.
const writeFields = { manifest: APP_MANIFEST_SCHEMA, source: z.string().min(1), notes: z.string().max(MAX_APP_NOTES).nullable().optional() };
const createBody = z.object({ ...writeFields, category: z.string().nullable().optional() });
const updateBody = z.object({ ...writeFields, category: z.never({ error: CATEGORY_NOT_IN_UPDATE }).optional() });
const categoryBody = z.object({ category: z.string().nullable() });
const confirmFields = { decisionsConfirmed: z.boolean().optional(), connectionsConfirmed: z.boolean().optional(), tasksConfirmed: z.boolean().optional(), linksConfirmed: z.boolean().optional() };
const publishBody = z.object({ version: z.number().int().optional(), ...confirmFields, ...guardToolParams });
const rollbackBody = z.object({ version: z.number().int(), ...confirmFields, ...guardToolParams });

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) throw new DataError("invalid", formatIssues(parsed.error, "body"));
  return parsed.data;
}

function slugOf(input: PluginApiRequestInput): string {
  const value = input.params.slug;
  if (!value) throw new DataError("invalid", "slug is required");
  return value;
}

/** `?version=` accepts an integer, `current`, or `latest` (the default). */
function versionOf(input: PluginApiRequestInput): number | "current" | "latest" {
  const raw = typeof input.query.version === "string" ? input.query.version.trim() : "";
  if (raw === "" || raw === "latest") return "latest";
  if (raw === "current") return "current";
  const version = Number(raw);
  if (!Number.isInteger(version)) throw new DataError("invalid", "version must be an integer, current, or latest");
  return version;
}

/**
 * The REST half of the Apps surface. Returns `null` — not a 404 — for a route
 * that belongs to the Data half, so `plugin.ts` can try this dispatcher first
 * and fall through to `handleApiRequest`. Every apps route key is answered
 * here, so an unknown one can never reach the data dispatcher.
 */
export async function handleAppsApiRequest(
  apps: AppService,
  input: PluginApiRequestInput,
  log?: (message: string, meta?: Record<string, unknown>) => void,
): Promise<PluginApiResponse | null> {
  if (!input.routeKey.startsWith("apps.")) return null;
  // The raw error goes to the operator log, never the request body, which carries an app's whole source.
  return handleRoute(input, async ({ companyId, actor }) => {
    switch (input.routeKey) {
      case "apps.list": return ok(await apps.list(companyId, actor));
      case "apps.create": { const b = parse(createBody, input.body); return ok(await apps.create(companyId, actor, b.manifest, b.source, b.notes ?? null, b.category)); }
      case "apps.get": return ok(await apps.get(companyId, actor, slugOf(input), versionOf(input)));
      case "apps.update": { const b = parse(updateBody, input.body); return ok(await apps.update(companyId, actor, slugOf(input), b.manifest, b.source, b.notes ?? null)); }
      case "apps.set_category": { const b = parse(categoryBody, input.body); return ok(await apps.setCategory(companyId, actor, slugOf(input), b.category)); }
      // The guardrail's ids ride along only when the body carries them (docs/decisions.md).
      case "apps.publish": { const b = parse(publishBody, input.body); return ok(await apps.publish(companyId, actor, slugOf(input), b.version, { ...confirmations(b), ...guardOption(input.body) })); }
      case "apps.rollback": { const b = parse(rollbackBody, input.body); return ok(await apps.rollback(companyId, actor, slugOf(input), b.version, { ...confirmations(b), ...guardOption(input.body) })); }
      case "apps.archive": return ok(await apps.archive(companyId, actor, slugOf(input), guardOption(input.body)));
      default: return unknownRoute(input);
    }
  }, { failure: "apps api request failed", log });
}
