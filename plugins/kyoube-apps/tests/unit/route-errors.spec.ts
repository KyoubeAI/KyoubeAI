import { beforeEach, describe, expect, it } from "vitest";
import type { PluginApiRequestInput, PluginApiResponse } from "@paperclipai/plugin-sdk";
import { DataError, type DataErrorCode } from "../../src/data/errors.js";
import manifest from "../../src/manifest.js";
import { createAppsPlugin } from "../../src/plugin.js";
import { createScopedHarness } from "../host-scope.js";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * What every REST route of the plugin answers, through `onApiRequest`, for every class of error a
 * call can meet: no ready worker, a caller the route refuses, a body that does not parse, each
 * `DataError` code (with caller-safe details), an internal error, and an unknown route key in each
 * family. The status and the body are pinned here, so a change to how the routes are dispatched
 * cannot change what any caller sees.
 */

const COMPANY = "11111111-1111-4111-8111-111111111111";
const KYOUBE_CONFIG = { home: "/kyoubeai", hermesHome: "/kyoubeai/.hermes", dataDatabaseUrl: "postgres://x", publicUrl: "http://localhost:3100", paperclipApiUrl: "http://127.0.0.1:3100" };
const VISIBILITY_DIR = mkdtempSync(path.join(os.tmpdir(), "kyoube-apps-route-errors-"));

const USER: PluginApiRequestInput["actor"] = { actorType: "user", actorId: "admin-1", userId: "admin-1" };
const AGENT: PluginApiRequestInput["actor"] = { actorType: "agent", actorId: "agent-1", agentId: "agent-1", runId: "run-1" };
const HOLLOW: PluginApiRequestInput["actor"] = { actorType: "user", actorId: "", userId: "" };

type Family = "data" | "apps" | "connections" | "decisions" | "groups" | "mcp" | "skills";

/** One call per route that gets past parsing to the service, so the service's error is what answers. */
const ROUTES: Record<string, { family: Family; params?: Record<string, string>; query?: Record<string, string>; body?: unknown }> = {
  "skills.install": { family: "skills", body: { companyId: COMPANY } },
  "access.me": { family: "data" },
  "tables.list": { family: "data" },
  // A null description is the one place a REST body is looser than its data tool (createTableBody).
  "tables.create": { family: "data", body: { companyId: COMPANY, name: "contacts", description: null, fields: [{ name: "name", kind: "text" }] } },
  "tables.get": { family: "data", params: { table: "contacts" } },
  "tables.rename": { family: "data", params: { table: "contacts" }, body: { companyId: COMPANY, newName: "people" } },
  "tables.drop": { family: "data", params: { table: "contacts" }, body: { companyId: COMPANY } },
  "fields.add": { family: "data", params: { table: "contacts" }, body: { companyId: COMPANY, field: { name: "email", kind: "email" } } },
  "fields.update": { family: "data", params: { table: "contacts", field: "name" }, body: { companyId: COMPANY, displayName: "Name" } },
  "fields.remove": { family: "data", params: { table: "contacts", field: "name" }, body: { companyId: COMPANY } },
  "indexes.create": { family: "data", params: { table: "contacts" }, body: { companyId: COMPANY, fields: ["name"] } },
  "rows.insert": { family: "data", params: { table: "contacts" }, body: { companyId: COMPANY, rows: [{ name: "Ada" }] } },
  "rows.query": { family: "data", params: { table: "contacts" }, body: { companyId: COMPANY } },
  "rows.count": { family: "data", params: { table: "contacts" }, body: { companyId: COMPANY } },
  "rows.get": { family: "data", params: { table: "contacts", id: "33333333-3333-4333-8333-333333333333" } },
  "rows.update": { family: "data", params: { table: "contacts" }, body: { companyId: COMPANY, ids: ["33333333-3333-4333-8333-333333333333"], patch: { name: "Grace" } } },
  "rows.delete": { family: "data", params: { table: "contacts" }, body: { companyId: COMPANY, ids: ["33333333-3333-4333-8333-333333333333"] } },
  "sql.select": { family: "data", body: { companyId: COMPANY, sql: "select 1" } },
  "tables.review": { family: "data", params: { table: "contacts" } },
  "fields.refill": { family: "data", params: { table: "contacts", field: "name" }, body: { companyId: COMPANY } },
  "apps.list": { family: "apps" },
  "apps.create": { family: "apps", body: { companyId: COMPANY, manifest: { name: "CRM", slug: "crm", tables: [{ name: "contacts", access: "readwrite" }] }, source: "<html></html>" } },
  "apps.get": { family: "apps", params: { slug: "crm" } },
  "apps.update": { family: "apps", params: { slug: "crm" }, body: { companyId: COMPANY, manifest: { name: "CRM", slug: "crm", tables: [{ name: "contacts", access: "readwrite" }] }, source: "<html></html>" } },
  "apps.set_category": { family: "apps", params: { slug: "crm" }, body: { companyId: COMPANY, category: "Ops" } },
  "apps.publish": { family: "apps", params: { slug: "crm" }, body: { companyId: COMPANY } },
  "apps.rollback": { family: "apps", params: { slug: "crm" }, body: { companyId: COMPANY, version: 1 } },
  "apps.archive": { family: "apps", params: { slug: "crm" }, body: { companyId: COMPANY } },
  "decisions.decide": { family: "decisions", body: { companyId: COMPANY, state: "hello", questions: { q: { type: "check", statement: "It says hello." } } } },
  "decisions.status": { family: "decisions" },
  "groups.agent_access": { family: "groups", body: { companyId: COMPANY } },
  "groups.sync_report": { family: "groups", body: { companyId: COMPANY, syncedAt: "2026-11-01T00:00:00.000Z", error: null } },
  "connections.list": { family: "connections" },
  "connections.call": { family: "connections", params: { name: "crm" }, body: { companyId: COMPANY, method: "GET", path: "v1/items" } },
  "mcp.tools": { family: "mcp" },
  "mcp.call": { family: "mcp", body: { companyId: COMPANY, tool: "kyoubeai_data_query", arguments: { table: "contacts" } } },
};

/** The status each `DataError` code answers on the data, apps, connections and decisions routes. */
const REST_STATUS: Record<DataErrorCode, number> = {
  invalid: 400, forbidden: 403, not_found: 404, conflict: 409, limit: 413,
  disabled: 403, budget_exceeded: 429, too_large: 413, provider_rejected: 502, provider_unavailable: 503, timeout: 504,
  held: 409, rejected_by_person: 403, guardrail_context_required: 428,
};
const CODES = Object.keys(REST_STATUS) as DataErrorCode[];

/** The operator-log line each family writes for an internal error. */
const FAILURE_LOG: Record<Family, { level: string; message: string }> = {
  data: { level: "error", message: "api request failed" },
  apps: { level: "error", message: "apps api request failed" },
  connections: { level: "error", message: "connections api request failed" },
  decisions: { level: "error", message: "decisions request failed" },
  groups: { level: "error", message: "groups api request failed" },
  mcp: { level: "warn", message: "tool failed" },
  skills: { level: "error", message: "skill install failed" },
};

const INTERNAL = { status: 500, body: { error: "error: internal error", code: "error" } };
const UNAUTHENTICATED = { status: 403, body: { error: "forbidden: unauthenticated", code: "forbidden" } };
const BOARD_ONLY = { status: 403, body: { error: "forbidden: board access required", code: "forbidden" } };
const PERSON_ONLY = { status: 403, body: { error: "forbidden: assistant connections act as a person", code: "forbidden" } };
const CLI_OR_ADMIN = { status: 403, body: { error: "forbidden: the kyoube CLI's rules token or a company owner or admin is required", code: "forbidden" } };

let failure: Error | null = null;

/** A service whose every method answers, or throws `failure` once a test sets it. */
function stubService(): never {
  return new Proxy({}, {
    get(_target, method: string) {
      if (method === "then") return undefined;
      return async () => {
        if (failure) throw failure;
        if (method === "count") return 3;
        return { method };
      };
    },
  }) as never;
}

/** The pool the group routes reach; it fails as the services do. */
const fakePool = {
  query: async () => {
    if (failure) throw failure;
    return { rows: [], rowCount: 0 };
  },
  connect: async () => ({ query: fakePool.query, release: () => undefined }),
  end: async () => undefined,
};

async function setup(opts: { ready?: boolean } = {}) {
  const harness = createScopedHarness({ manifest });
  harness.seed({
    accessMembers: [{ id: "m1", companyId: COMPANY, principalType: "user", principalId: "admin-1", status: "active", membershipRole: "admin", grants: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" }],
    agents: [{ id: "agent-1", companyId: COMPANY, name: "Builder", status: "idle" } as never],
    companies: [{ id: COMPANY, name: "Acme" } as never],
  });
  const plugin = createAppsPlugin({
    loadKyoubeConfig: async () => KYOUBE_CONFIG,
    migrationsDir: "/nowhere",
    visibilityDir: VISIBILITY_DIR,
    createPool: () => fakePool as never,
    migrate: async () => [],
    startDataIndexes: async () => ({ stop: async () => undefined }) as never,
    createService: () => stubService(),
    createAppService: () => stubService(),
    createDecisionService: () => stubService(),
    createConnectionService: () => stubService(),
    licence: { unlocked: async () => true },
    rulesTokenPath: path.join(VISIBILITY_DIR, "no-token"),
  });
  if (opts.ready !== false) await harness.host.outside(() => plugin.definition.setup(harness.ctx));
  harness.logs.length = 0;
  const call = async (routeKey: string, actor: PluginApiRequestInput["actor"] = USER, overrides: Partial<PluginApiRequestInput> = {}): Promise<PluginApiResponse> => {
    const declared = manifest.apiRoutes?.find((route) => route.routeKey === routeKey);
    const spec = ROUTES[routeKey] ?? { family: "data" as const };
    return (await plugin.definition.onApiRequest!({
      routeKey, method: declared?.method ?? "POST", path: declared?.path ?? "/", params: spec.params ?? {}, query: spec.query ?? {}, body: spec.body,
      actor, companyId: COMPANY, headers: {}, ...overrides,
    } as PluginApiRequestInput))!;
  };
  return { harness, plugin, call };
}

beforeEach(() => {
  failure = null;
});

describe("every route, every error class (onApiRequest)", () => {
  it("covers every route the manifest declares", () => {
    expect(Object.keys(ROUTES).sort()).toEqual((manifest.apiRoutes ?? []).map((route) => route.routeKey).sort());
  });

  it("answers 503 on every route before the worker is ready", async () => {
    const { call } = await setup({ ready: false });
    for (const routeKey of Object.keys(ROUTES)) {
      expect({ routeKey, response: await call(routeKey) }).toEqual({ routeKey, response: { status: 503, body: { error: "plugin not ready" } } });
    }
  });

  it("answers each route for a signed-in person", async () => {
    const { call } = await setup();
    for (const routeKey of Object.keys(ROUTES)) {
      expect({ routeKey, status: (await call(routeKey)).status }).toEqual({ routeKey, status: 200 });
    }
    expect(await call("connections.list")).toEqual({ status: 200, body: { connections: { method: "list" } } });
    expect(await call("rows.count")).toEqual({ status: 200, body: { count: 3 } });
    expect(await call("groups.sync_report")).toEqual({ status: 200, body: { ok: true } });
  });

  it("refuses a caller with no id, and an agent on the routes that are a person's", async () => {
    const { call } = await setup();
    for (const [routeKey, spec] of Object.entries(ROUTES)) {
      const hollow = await call(routeKey, HOLLOW);
      const agent = await call(routeKey, AGENT);
      const expected = {
        // skills.install checks only that the caller is not an agent: the host's `board` auth vouches for the rest.
        hollow: spec.family === "skills" ? { status: 200 } : spec.family === "groups" ? CLI_OR_ADMIN : UNAUTHENTICATED,
        agent: spec.family === "skills" || spec.family === "groups" ? BOARD_ONLY : spec.family === "mcp" ? PERSON_ONLY : { status: 200 },
      };
      expect({ routeKey, hollow: hollow.status === 200 ? { status: 200 } : hollow, agent: agent.status === 200 ? { status: 200 } : agent }).toEqual({ routeKey, ...expected });
    }
  });

  it("answers an unknown route key in each family with 404", async () => {
    const { call } = await setup();
    for (const routeKey of ["tables.nope", "apps.nope", "connections.nope", "decisions.nope", "groups.nope", "mcp.nope", "nope"]) {
      expect({ routeKey, response: await call(routeKey) }).toEqual({ routeKey, response: { status: 404, body: { error: `unknown route ${routeKey}`, code: "not_found" } } });
    }
  });

  it("maps every DataError code, with its details, on every route", async () => {
    const { call } = await setup();
    for (const code of CODES) {
      failure = new DataError(code, `the ${code} reason`, { details: { confirmationId: "card-1" } });
      for (const [routeKey, spec] of Object.entries(ROUTES)) {
        const response = await call(routeKey);
        let expected: PluginApiResponse;
        if (spec.family === "groups") {
          expected = { status: code === "invalid" ? 400 : 500, body: { error: `${code}: the ${code} reason`, code } };
        } else if (spec.family === "skills") {
          // The skill import never reaches a service; the host's reconcile answers it.
          expected = { status: 200, body: response.body };
        } else if (routeKey === "mcp.tools") {
          expected = { status: 200, body: response.body };
        } else if (spec.family === "mcp") {
          expected = REST_STATUS[code] < 500
            ? { status: 200, body: { outcome: "rejected", status: REST_STATUS[code], code, message: `${code}: the ${code} reason {"confirmationId":"card-1"}` } }
            : INTERNAL;
        } else {
          expected = { status: REST_STATUS[code], body: { confirmationId: "card-1", error: `${code}: the ${code} reason`, code } };
        }
        expect({ routeKey, code, response }).toEqual({ routeKey, code, response: expected });
      }
    }
  });

  it("answers an internal error with 500 and the family's operator-log line, never the error's text", async () => {
    const { call, harness } = await setup();
    failure = new Error("driver said: password authentication failed");
    for (const [routeKey, spec] of Object.entries(ROUTES)) {
      if (spec.family === "skills" || routeKey === "mcp.tools") continue;
      harness.logs.length = 0;
      expect({ routeKey, response: await call(routeKey) }).toEqual({ routeKey, response: INTERNAL });
      const meta = spec.family === "mcp"
        ? { tool: "data_query", actorKind: "user", actorId: "admin-1", message: "error: driver said: password authentication failed" }
        : { routeKey, companyId: COMPANY, error: "Error: driver said: password authentication failed" };
      expect({ routeKey, logs: harness.logs }).toEqual({ routeKey, logs: [{ ...FAILURE_LOG[spec.family], meta }] });
    }
  });

  it("answers the skill import's own failure with 500 and its operator-log line", async () => {
    const { call, harness } = await setup();
    harness.ctx.skills.managed.reconcile = async () => { throw new Error("reconcile broke"); };
    expect(await call("skills.install")).toEqual({ status: 500, body: { error: "error: skill install failed", code: "error" } });
    expect(harness.logs.map((entry) => [entry.level, entry.message, entry.meta])).toEqual([["error", FAILURE_LOG.skills.message, { companyId: COMPANY, error: "Error: reconcile broke" }]]);
  });

  it("answers a body that does not parse with 400 and the reason", async () => {
    const { call } = await setup();
    const bad: Array<[string, unknown, PluginApiResponse]> = [
      ["tables.create", { companyId: COMPANY, name: 5 }, { status: 400, body: { error: "invalid: name Invalid input: expected string, received number; fields Invalid input: expected array, received undefined", code: "invalid" } }],
      ["tables.rename", { companyId: COMPANY }, { status: 400, body: { error: "invalid: newName Invalid input: expected string, received undefined", code: "invalid" } }],
      // The bodies are the data tools' own schemas, so a name is refused where the tool refuses it, before the service.
      ["tables.create", { companyId: COMPANY, name: "", fields: [] }, { status: 400, body: { error: "invalid: name Too small: expected string to have >=1 characters", code: "invalid" } }],
      ["tables.rename", { companyId: COMPANY, newName: "x".repeat(64) }, { status: 400, body: { error: "invalid: newName Too big: expected string to have <=63 characters", code: "invalid" } }],
      ["fields.add", { companyId: COMPANY, field: { name: "owner", kind: "relation", options: { relationTable: "" } } }, { status: 400, body: { error: "invalid: field.options.relationTable Too small: expected string to have >=1 characters", code: "invalid" } }],
      ["indexes.create", { companyId: COMPANY, fields: [""] }, { status: 400, body: { error: "invalid: fields.0 Too small: expected string to have >=1 characters", code: "invalid" } }],
      ["fields.add", { companyId: COMPANY, field: { name: "x", kind: "nope" } }, { status: 400, body: { error: expect.stringMatching(/^invalid: field\.kind Invalid option: expected one of /), code: "invalid" } }],
      ["fields.update", { companyId: COMPANY, displayName: 5 }, { status: 400, body: { error: "invalid: displayName Invalid input: expected string, received number", code: "invalid" } }],
      ["indexes.create", { companyId: COMPANY, fields: [] }, { status: 400, body: { error: "invalid: fields Too small: expected array to have >=1 items", code: "invalid" } }],
      ["rows.insert", { companyId: COMPANY, rows: [] }, { status: 400, body: { error: "invalid: rows Too small: expected array to have >=1 items", code: "invalid" } }],
      ["rows.query", { companyId: COMPANY, orderBy: "x" }, { status: 400, body: { error: "invalid: orderBy Invalid input: expected array, received string", code: "invalid" } }],
      ["rows.update", { companyId: COMPANY, ids: ["a"] }, { status: 400, body: { error: "invalid: patch Invalid input: expected record, received undefined", code: "invalid" } }],
      ["rows.delete", { companyId: COMPANY, ids: "a" }, { status: 400, body: { error: "invalid: ids Invalid input: expected array, received string", code: "invalid" } }],
      ["sql.select", { companyId: COMPANY, sql: "" }, { status: 400, body: { error: "invalid: sql Too small: expected string to have >=1 characters", code: "invalid" } }],
      // The SQL body is data_sql_select's own schema, found by name (tools.ts dataToolParams): its bounds hold here too.
      ["sql.select", { companyId: COMPANY, sql: "x".repeat(20_001) }, { status: 400, body: { error: "invalid: sql Too big: expected string to have <=20000 characters", code: "invalid" } }],
      ["sql.select", { companyId: COMPANY, sql: "select 1", params: Array.from({ length: 51 }, () => 1) }, { status: 400, body: { error: "invalid: params Too big: expected array to have <=50 items", code: "invalid" } }],
      ["apps.create", { companyId: COMPANY, source: "" }, { status: 400, body: { error: expect.stringMatching(/^invalid: manifest Invalid input: expected object, received undefined; source Too small/), code: "invalid" } }],
      ["apps.publish", { companyId: COMPANY, version: "2" }, { status: 400, body: { error: "invalid: version Invalid input: expected number, received string", code: "invalid" } }],
      ["apps.rollback", { companyId: COMPANY }, { status: 400, body: { error: "invalid: version Invalid input: expected number, received undefined", code: "invalid" } }],
      ["decisions.decide", { companyId: COMPANY, state: "x" }, { status: 400, body: { error: expect.stringMatching(/^invalid: questions Invalid input/), code: "invalid" } }],
      ["groups.sync_report", { companyId: COMPANY, syncedAt: "yesterday", error: null }, { status: 400, body: { error: "invalid sync report", code: "invalid" } }],
      ["mcp.call", { companyId: COMPANY, tool: "kyoubeai_data_query" }, { status: 400, body: { error: "invalid: arguments Invalid input: expected record, received undefined", code: "invalid" } }],
    ];
    for (const [routeKey, body, expected] of bad) {
      expect({ routeKey, response: await call(routeKey, USER, { body }) }).toEqual({ routeKey, response: expected });
    }
    // A missing route parameter is the same refusal on every route that reads one.
    expect(await call("tables.get", USER, { params: {} })).toEqual({ status: 400, body: { error: "invalid: table is required", code: "invalid" } });
    expect(await call("apps.get", USER, { params: {} })).toEqual({ status: 400, body: { error: "invalid: slug is required", code: "invalid" } });
    expect(await call("apps.get", USER, { params: { slug: "crm" }, query: { version: "two" } })).toEqual({ status: 400, body: { error: "invalid: version must be an integer, current, or latest", code: "invalid" } });
    expect(await call("connections.call", USER, { params: { name: "Not A Name" } })).toEqual({ status: 400, body: { error: "invalid: connection name is not valid", code: "invalid" } });
    // An MCP tool's own arguments are refused inside a 200 the assistant reads.
    expect(await call("mcp.call", USER, { body: { companyId: COMPANY, tool: "kyoubeai_data_query", arguments: { table: 5 } } })).toEqual({
      status: 200, body: { outcome: "rejected", status: 400, code: "invalid", message: "invalid: table Invalid input: expected string, received number" },
    });
    expect(await call("mcp.call", USER, { body: { companyId: COMPANY, tool: "kyoubeai_nope", arguments: {} } })).toEqual({ status: 404, body: { error: "not_found: no tool kyoubeai_nope", code: "not_found" } });
  });
});
