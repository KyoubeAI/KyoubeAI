import type { PluginApiRequestInput, PluginApiResponse, PluginApiRouteDeclaration } from "@paperclipai/plugin-sdk";
import { z } from "zod";
import { DataError, type DataErrorCode } from "./data/errors.js";
import type { DataActor } from "./data/permissions.js";
import type { DataService } from "./data/service.js";
import { guardFrom } from "./decisions/guardrail.js";
import { DATA_TOOL_PARAMS, dataToolParams } from "./tools.js";
import { formatIssues } from "./zod-issues.js";

type Method = "GET" | "POST";

export function route(routeKey: string, method: Method, path: string, auth: PluginApiRouteDeclaration["auth"] = "board-or-agent"): PluginApiRouteDeclaration {
  return {
    routeKey,
    method,
    path,
    auth,
    capability: "api.routes.register",
    companyResolution: method === "GET" ? { from: "query", key: "companyId" } : { from: "body", key: "companyId" },
  };
}

export const API_ROUTES: PluginApiRouteDeclaration[] = [
  // Installs the two managed skills into the body's company. Board-only: it is
  // how `kyoube ensure-plugins` reaches every company at each container start.
  // The worker cannot do this from its own start-up code — a host call made
  // outside a host-issued invocation carries no company scope, and the host
  // refuses `skills.managed.reconcile` without one — but an API request
  // resolved to a company is such an invocation. Answered in plugin.ts.
  route("skills.install", "POST", "/skills/install", "board"),
  route("access.me", "GET", "/access/me"),
  route("tables.list", "GET", "/tables"),
  route("tables.create", "POST", "/tables"),
  route("tables.get", "GET", "/tables/:table"),
  route("tables.rename", "POST", "/tables/:table/rename"),
  route("tables.drop", "POST", "/tables/:table/drop"),
  route("fields.add", "POST", "/tables/:table/fields"),
  route("fields.update", "POST", "/tables/:table/fields/:field/update"),
  route("fields.remove", "POST", "/tables/:table/fields/:field/remove"),
  route("indexes.create", "POST", "/tables/:table/indexes"),
  route("rows.insert", "POST", "/tables/:table/rows"),
  route("rows.query", "POST", "/tables/:table/rows/query"),
  route("rows.count", "POST", "/tables/:table/rows/count"),
  route("rows.get", "GET", "/tables/:table/rows/:id"),
  route("rows.update", "POST", "/tables/:table/rows/update"),
  route("rows.delete", "POST", "/tables/:table/rows/delete"),
  route("sql.select", "POST", "/sql"),
  route("tables.review", "GET", "/tables/:table/review"),
  route("fields.refill", "POST", "/tables/:table/fields/:field/refill"),
];

/**
 * The REST bodies: each is its data tool's own parameters (tools.ts) without what the route's path
 * carries (`table`, `field`) and without the guard's two ids, which `guardFrom` reads from the body
 * as it does on the routes that take no other body. The Data pages' actions and reads parse the same
 * schemas (data/actions.ts). One differs from its tool: over REST and from the Data pages a new
 * table's description may be null (`createTableBody`), as it always could.
 */
const createTableBody = DATA_TOOL_PARAMS.createTable.extend({ description: z.string().nullable().optional() });
const GUARD_KEYS = { issueId: true, confirmationId: true } as const;
const bodies = {
  "tables.create": createTableBody,
  "tables.rename": DATA_TOOL_PARAMS.renameTable.omit({ table: true, ...GUARD_KEYS }),
  "fields.add": DATA_TOOL_PARAMS.addField.omit({ table: true }),
  "fields.update": DATA_TOOL_PARAMS.updateField.omit({ table: true, field: true }),
  "indexes.create": DATA_TOOL_PARAMS.createIndex.omit({ table: true }),
  "rows.insert": DATA_TOOL_PARAMS.insert.omit({ table: true }),
  "rows.query": DATA_TOOL_PARAMS.query.omit({ table: true }),
  "rows.count": dataToolParams("data_count").omit({ table: true }),
  "rows.update": DATA_TOOL_PARAMS.update.omit({ table: true, ...GUARD_KEYS }),
  "rows.delete": DATA_TOOL_PARAMS.delete.omit({ table: true, ...GUARD_KEYS }),
  "sql.select": dataToolParams("data_sql_select"),
} as const;

// Invariant (Ruling P2-R23): the actor is narrowed to "user" | "agent" from
// the host-authenticated `input.actor` ONLY — never from `input.body` (an
// untrusted request payload) — and must never produce `{ kind: "system" }`
// (see `systemActor()` in data/service.ts), which grants unconditional
// schema access and is plugin-internal only.
export function actorFromRequest(input: PluginApiRequestInput): DataActor {
  const actor = input.actor;
  if (actor.actorType === "agent") return { kind: "agent", id: actor.agentId ?? actor.actorId, runId: actor.runId ?? null };
  return { kind: "user", id: actor.userId ?? actor.actorId, runId: null };
}

const STATUS_FOR_CODE: Record<DataErrorCode, number> = {
  invalid: 400, forbidden: 403, not_found: 404, conflict: 409, limit: 413,
  disabled: 403, budget_exceeded: 429, too_large: 413, provider_rejected: 502, provider_unavailable: 503, timeout: 504,
  held: 409, rejected_by_person: 403, guardrail_context_required: 428,
};

export function statusForError(error: unknown): number {
  return error instanceof DataError ? STATUS_FOR_CODE[error.code] : 500;
}

/** The caller-visible body for a `DataError`: its own message and code, plus its caller-safe details. */
export function errorBody(error: DataError): Record<string, unknown> {
  return { ...(error.details ?? {}), error: error.message, code: error.code };
}

/** A route's 200 answer. */
export function ok(body: unknown): PluginApiResponse {
  return { status: 200, body };
}

/** The answer for a route key no handler of its family knows. */
export function unknownRoute(input: PluginApiRequestInput): PluginApiResponse {
  return { status: 404, body: { error: `unknown route ${input.routeKey}`, code: "not_found" } };
}

/** The 403 a route answers a caller it does not serve, worded by the route. */
export function forbidden(message: string): PluginApiResponse {
  return { status: 403, body: { error: message, code: "forbidden" } };
}

/** What a route answers for an error that is not a `DataError`: never the error's own text (ruling P2-R24). */
const INTERNAL_ERROR: PluginApiResponse = { status: 500, body: { error: "error: internal error", code: "error" } };

/** How the REST routes answer a `DataError`: its status (STATUS_FOR_CODE) and `errorBody`. */
export function dataErrorResponse(error: DataError): PluginApiResponse {
  return { status: statusForError(error), body: errorBody(error) };
}

export interface RouteOptions {
  /** Present on a route that serves people only: an agent is refused with this message, before anything else. */
  agentRefusal?: string;
  /**
   * Whether a caller whose host-supplied actor carries no id is refused (403 "forbidden:
   * unauthenticated") before anything runs (ruling P2-R23). Default true. The board-only routes that
   * vouch for their caller another way (the rules token, the host's `board` auth) turn it off.
   */
  requireActorId?: boolean;
  /** How a `DataError` answers (default `dataErrorResponse`). */
  dataError?: (error: DataError) => PluginApiResponse;
  /** The operator-log line for an error that is not a `DataError`; the meta is the route key, the company and the error. */
  failure: string;
  log?: (message: string, meta?: Record<string, unknown>) => void;
}

/**
 * The one wrapper every REST route runs in: the caller checks, then `run` with the company and an
 * actor taken from the host-authenticated `input.actor` only (never the body), then the error
 * mapping. A `DataError` answers through `options.dataError`; anything else is logged for the
 * operator (never the request body) and answered as an internal error, whose text the caller never
 * sees (ruling P2-R24).
 */
export async function handleRoute(
  input: PluginApiRequestInput,
  run: (call: { companyId: string; actor: DataActor }) => Promise<PluginApiResponse>,
  options: RouteOptions,
): Promise<PluginApiResponse> {
  if (options.agentRefusal !== undefined && input.actor.actorType === "agent") return forbidden(options.agentRefusal);
  // Ruling P2-R23: refuse before dispatching when the host-supplied actor carries no id (empty or
  // missing `actorId`), rather than letting a hollow actor reach a service.
  if (options.requireActorId !== false && !input.actor.actorId) return forbidden("forbidden: unauthenticated");
  const companyId = input.companyId;
  try {
    return await run({ companyId, actor: actorFromRequest(input) });
  } catch (error) {
    if (error instanceof DataError) return (options.dataError ?? dataErrorResponse)(error);
    options.log?.(options.failure, { routeKey: input.routeKey, companyId, error: String(error) });
    return INTERNAL_ERROR;
  }
}

/**
 * A data route's body, or a Data page action's params (`root` "params"), parsed by its schema above;
 * refused as `invalid`, naming each field that does not parse.
 */
export function parseBody<K extends keyof typeof bodies>(key: K, body: unknown, root = "body"): z.infer<(typeof bodies)[K]> {
  const parsed = bodies[key].safeParse(body ?? {});
  if (!parsed.success) throw new DataError("invalid", formatIssues(parsed.error, root));
  return parsed.data as z.infer<(typeof bodies)[K]>;
}

function param(input: PluginApiRequestInput, name: string): string {
  const value = input.params[name];
  if (!value) throw new DataError("invalid", `${name} is required`);
  return value;
}

export function handleApiRequest(
  service: DataService,
  input: PluginApiRequestInput,
  log?: (message: string, meta?: Record<string, unknown>) => void,
): Promise<PluginApiResponse> {
  return handleRoute(input, async ({ companyId, actor }) => {
    const body = await dispatch(service, input, companyId, actor);
    return body === undefined ? unknownRoute(input) : ok(body);
  }, { failure: "api request failed", log });
}

async function dispatch(service: DataService, input: PluginApiRequestInput, companyId: string, actor: DataActor): Promise<unknown> {
  switch (input.routeKey) {
    case "access.me": return service.myAccess(companyId, actor);
    case "tables.list": return service.listTables(companyId, actor);
    case "tables.create": { const b = parseBody("tables.create", input.body); return service.createTable(companyId, actor, { name: b.name, displayName: b.displayName, description: b.description, fields: b.fields }); }
    case "tables.get": return service.describeTable(companyId, actor, param(input, "table"));
    // The covered calls (the guardrail, docs/decisions.md) also take `issueId` and `confirmationId`;
    // the body schemas are not strict, so both pass through them and `guardFrom` reads only those.
    case "tables.rename": { const b = parseBody("tables.rename", input.body); return service.renameTable(companyId, actor, param(input, "table"), b.newName, guardFrom(input.body)); }
    case "tables.drop": return service.dropTable(companyId, actor, param(input, "table"), guardFrom(input.body));
    case "fields.add": { const b = parseBody("fields.add", input.body); return service.addField(companyId, actor, param(input, "table"), b.field); }
    case "fields.update": { const b = parseBody("fields.update", input.body); return service.updateField(companyId, actor, param(input, "table"), param(input, "field"), { displayName: b.displayName, description: b.description, required: b.required, choices: b.choices, decision: b.decision }); }
    case "fields.remove": return service.removeField(companyId, actor, param(input, "table"), param(input, "field"), guardFrom(input.body));
    case "indexes.create": { const b = parseBody("indexes.create", input.body); return service.createIndex(companyId, actor, param(input, "table"), b.fields, b.unique ?? false); }
    case "rows.insert": { const b = parseBody("rows.insert", input.body); return service.insert(companyId, actor, param(input, "table"), b.rows); }
    case "rows.query": { const b = parseBody("rows.query", input.body); return service.query(companyId, actor, param(input, "table"), { where: b.where, orderBy: b.orderBy, limit: b.limit, offset: b.offset, fields: b.fields }); }
    case "rows.count": { const b = parseBody("rows.count", input.body); return { count: await service.count(companyId, actor, param(input, "table"), b.where) }; }
    case "rows.get": return service.get(companyId, actor, param(input, "table"), param(input, "id"));
    case "rows.update": { const b = parseBody("rows.update", input.body); return service.update(companyId, actor, param(input, "table"), { ids: b.ids, where: b.where }, b.patch, undefined, guardFrom(input.body)); }
    case "rows.delete": { const b = parseBody("rows.delete", input.body); return service.delete(companyId, actor, param(input, "table"), { ids: b.ids, where: b.where }, undefined, guardFrom(input.body)); }
    // The SQL tool's schema is read by name (dataToolParams), so its output is untyped here; it has checked both.
    case "sql.select": { const b = parseBody("sql.select", input.body); return service.sqlSelect(companyId, actor, b.sql as string, (b.params as unknown[] | undefined) ?? [], { caller: "host" }); }
    case "tables.review": {
      const field = typeof input.query.field === "string" && input.query.field ? input.query.field : null;
      const number = (key: string) => (typeof input.query[key] === "string" && /^\d+$/.test(input.query[key] as string) ? Number(input.query[key]) : undefined);
      return service.listReview(companyId, actor, param(input, "table"), { field, limit: number("limit"), offset: number("offset") });
    }
    case "fields.refill": return service.refillAiColumn(companyId, actor, param(input, "table"), param(input, "field"));
    default: return undefined;
  }
}
