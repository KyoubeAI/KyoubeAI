import type { PluginApiRequestInput } from "@paperclipai/plugin-sdk";
import { describe, expect, it } from "vitest";
import { handleApiRequest } from "../../src/api-routes.js";
import type { AppService } from "../../src/apps/service.js";
import { handleMcpApiRequest } from "../../src/mcp/api-routes.js";
import { runTool } from "../../src/tool-runtime.js";
import { TOOL_DEFINITIONS } from "../../src/tools.js";
import { createStubService } from "../stub-service.js";

/**
 * sql_select's time limit depends on who is waiting for the answer (src/db/sql-reader.ts
 * CallerKind): the core's tool gateway answers an agent itself after 10 seconds, its RPC into the
 * plugin (the REST route, the MCP route, an action) after 30. Each way into `sqlSelect` must say
 * which it is; one that does not is given the shorter time by the reader.
 */
const COMPANY = "11111111-1111-4111-8111-111111111111";
const AGENT = { kind: "agent" as const, id: "a1", runId: "run-1" };
const sqlTool = TOOL_DEFINITIONS.find((tool) => tool.name === "data_sql_select")!;
const lastCall = (stub: ReturnType<typeof createStubService>): unknown[] => stub.calls.filter((call) => call.method === "sqlSelect").at(-1)!.args;

describe("who is waiting for a sql_select call", () => {
  it("is the tool gateway for an agent's tool call, which is also what a tool run that does not say is taken for", async () => {
    const stub = createStubService();
    await runTool(sqlTool, stub.service, COMPANY, AGENT, { sql: "select 1", params: [1] }, undefined, { caller: "tool" });
    expect(lastCall(stub)).toEqual([COMPANY, AGENT, "select 1", [1], { caller: "tool" }]);
    await runTool(sqlTool, stub.service, COMPANY, AGENT, { sql: "select 1" });
    expect(lastCall(stub)).toEqual([COMPANY, AGENT, "select 1", [], { caller: "tool" }]);
  });

  it("is the host for the MCP route", async () => {
    const data = createStubService();
    const apps = createStubService();
    const input = { routeKey: "mcp.call", method: "POST", path: "/mcp/call", params: {}, query: {}, body: { companyId: COMPANY, tool: "kyoubeai_data_sql_select", arguments: { sql: "select 1" } }, actor: { actorType: "user", actorId: "u1", userId: "u1" }, companyId: COMPANY, headers: {} } as unknown as PluginApiRequestInput;
    const response = await handleMcpApiRequest({ data: data.service, apps: apps.service as unknown as AppService }, input);
    expect(response?.status).toBe(200);
    expect(lastCall(data).at(-1)).toEqual({ caller: "host" });
  });

  it("is the host for the REST route", async () => {
    const stub = createStubService();
    const input = { routeKey: "sql.select", method: "POST", path: "/sql", params: {}, query: {}, body: { sql: "select 1", params: [] }, actor: { actorType: "user", actorId: "u1", userId: "u1" }, companyId: COMPANY, headers: {} } as unknown as PluginApiRequestInput;
    const response = await handleApiRequest(stub.service, input);
    expect(response.status).toBe(200);
    expect(lastCall(stub).at(-1)).toEqual({ caller: "host" });
  });
});
