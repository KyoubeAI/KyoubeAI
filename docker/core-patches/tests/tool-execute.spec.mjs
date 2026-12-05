import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// Core 2026.1117.0 (ghcr.io/paperclipai/paperclip:2026.1117.0, /app/server/dist), byte-exact, nothing
// edited: routes/plugins.js from the route's doc comment to its closing `});` (:733-844), regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/routes/plugins.js bs=1 skip=30993 count=4779 status=none' > tests/fixtures/tool-execute-route-2026.1117.0.js
// The first test checks its sha256, so a hand edit is noticed.
const FIXTURE = { name: "tool-execute-route-2026.1117.0.js", length: 4779, sha256: "4c1c09dbabd20e144acf050eeaca7a313ace95c5df0e7a909faf38e88a507e73" };
const ROUTE = await readFile(path.join(HERE, "fixtures", FIXTURE.name), "utf8");

const entry = PATCHES.find((patch) => patch.id === "tool-execute-agents-only");
const MARKER = "kyoube-tool-execute";
const C = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const REFUSAL = { error: "Plugin tools run only inside an agent's run", code: "plugin_tool_agent_only" };

/** The statements of the route in `route`, between its opening and its closing `});`. */
function handler(route) {
  const open = '    router.post("/plugins/tools/execute", async (req, res) => {\n';
  const start = route.indexOf(open);
  const end = route.lastIndexOf("\n    });\n");
  if (start < 0 || end < start) throw new Error("no execute route");
  return route.slice(start + open.length, end);
}

/** The core's HttpError, as errors.js builds a 403. */
class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
const forbidden = (message) => new HttpError(403, message);

/** The core's assertBoardOrAgent and assertBoardOrgAccess (routes/authz.js:121-137): a member or an instance admin passes. */
function assertBoardOrAgent(req) {
  if (req.actor.type === "agent") return;
  if (req.actor.type === "board") {
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin || (req.actor.companyIds ?? []).length > 0) return;
    throw forbidden("Company membership or instance admin access required");
  }
  throw forbidden("Board or agent access required");
}

/**
 * Runs the route's statements from `route` for `actor` and a request naming AGENT's run in company C,
 * with the core's first check above and recording stand-ins for the rest: the company check, the
 * run-context check (the agent and run belong to C), the tool gateway an agent's call takes and the
 * dispatcher a person's call reached.
 */
async function execute(route, actor) {
  const answered = [];
  const scope = {
    req: { actor, body: { tool: "kyoube.apps:data_delete", parameters: { table: "invoices", ids: ["r1"] }, runContext: { agentId: AGENT, runId: RUN, companyId: C } } },
    res: { json: (value) => answered.push([200, value]), status: (code) => ({ json: (value) => answered.push([code, value]) }) },
    assertBoardOrAgent,
    assertCompanyAccess: vi.fn(),
    validateToolRunContextScope: vi.fn(async () => null),
    toolDeps: { toolDispatcher: { getTool: vi.fn(() => ({ name: "kyoube.apps:data_delete" })), executeTool: vi.fn(async () => ({ content: "deleted 1 row" })) } },
    toolGatewayDeps: { toolGateway: { executePluginTool: vi.fn(async () => ({ content: "deleted 1 row" })) } },
    ToolGatewayHttpError: class ToolGatewayHttpError extends Error {},
  };
  const run = new Function(...Object.keys(scope), `return (async () => {\n${handler(route)}\n})();`);
  let error = null;
  try {
    await run(...Object.values(scope));
  } catch (caught) {
    error = caught;
  }
  return {
    answered,
    error,
    checked: scope.assertCompanyAccess.mock.calls.length + scope.validateToolRunContextScope.mock.calls.length,
    dispatched: scope.toolDeps.toolDispatcher.executeTool.mock.calls,
    gateway: scope.toolGatewayDeps.toolGateway.executePluginTool.mock.calls,
  };
}

const PATCHED = () => applyToText(ROUTE, entry).text;
const person = (membershipRole, extra = {}) => ({
  type: "board", source: "session", userId: `u-${membershipRole}`, isInstanceAdmin: false, companyIds: [C],
  memberships: [{ companyId: C, status: "active", membershipRole }], ...extra,
});

describe("tool-execute-agents-only", () => {
  it("runs on the core 2026.1117.0 route recorded above, unedited", async () => {
    const bytes = await readFile(path.join(HERE, "fixtures", FIXTURE.name));
    expect(bytes.length).toBe(FIXTURE.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURE.sha256);
  });

  it("is a standing KyoubeAI patch on the execute route alone: once, right after assertBoardOrAgent, importing nothing, and a second apply matches nothing", () => {
    expect(entry.standing).toBe("KyoubeAI role boundaries: a person never runs a tool as an agent");
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/routes/plugins.js"]);
    expect(countMatches(ROUTE, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(ROUTE, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(handler(patched).split("\n").slice(0, 3).join("\n")).toBe(
      "        assertBoardOrAgent(req);\n" +
      `        /* ${MARKER} (SECURITY.md) */ if (req.actor.type !== "agent") { res.status(403).json({ error: "Plugin tools run only inside an agent's run", code: "plugin_tool_agent_only" }); return; }\n` +
      "        if (!toolDeps) {",
    );
    // Nothing else changes.
    expect(patched.replace(/ *\/\* kyoube-tool-execute[^\n]*\n/, "")).toBe(ROUTE);
  });

  it("is the route the core documents for agent runs, where an agent's call goes to the tool gateway and a person's reached the dispatcher", () => {
    expect(ROUTE).toContain("     * This is the primary endpoint used by the agent service to invoke\n     * plugin tools during an agent run.\n");
    expect(ROUTE).toContain('        if (req.actor.type === "agent" && toolGatewayDeps) {\n');
    expect(ROUTE).toContain("            const result = await toolDeps.toolDispatcher.executeTool(tool, parameters ?? {}, runContext);\n");
  });

  it("refuses an operator and an admin with a 403 before anything is read; the core alone ran the tool as the agent they named", async () => {
    for (const role of ["operator", "admin"]) {
      const before = await execute(ROUTE, person(role));
      expect(before.error, role).toBeNull();
      expect(before.dispatched, role).toEqual([["kyoube.apps:data_delete", { table: "invoices", ids: ["r1"] }, { agentId: AGENT, runId: RUN, companyId: C, projectId: "" }]]);
      expect(before.answered, role).toEqual([[200, { content: "deleted 1 row" }]]);
      const after = await execute(PATCHED(), person(role));
      expect([after.error, after.answered, after.checked, after.dispatched, after.gateway], role).toEqual([null, [[403, REFUSAL]], 0, [], []]);
    }
  });

  it("refuses an owner, an instance admin and the local board the same way: no person runs a tool as an agent", async () => {
    for (const actor of [
      person("owner"),
      person("operator", { isInstanceAdmin: true }),
      { type: "board", source: "local_implicit", userId: "local-board", userName: "Local Board", userEmail: null, isInstanceAdmin: true },
    ]) {
      const after = await execute(PATCHED(), actor);
      expect([after.error, after.answered, after.checked, after.dispatched, after.gateway], actor.source).toEqual([null, [[403, REFUSAL]], 0, [], []]);
    }
  });

  it("refuses a person in no company exactly as the core does, before the patch", async () => {
    const outsider = { type: "board", source: "session", userId: "u-outsider", isInstanceAdmin: false, companyIds: [], memberships: [] };
    const before = await execute(ROUTE, outsider);
    const after = await execute(PATCHED(), outsider);
    expect(after.error.message).toBe("Company membership or instance admin access required");
    expect([after.error.message, after.answered, after.dispatched]).toEqual([before.error.message, [], []]);
  });

  it("leaves an agent's own call as the core has it: through the tool gateway as itself", async () => {
    const agent = { type: "agent", agentId: AGENT, companyId: C, runId: RUN };
    const before = await execute(ROUTE, agent);
    const after = await execute(PATCHED(), agent);
    expect(after).toEqual(before);
    expect(after.error).toBeNull();
    expect(after.answered).toEqual([[200, { content: "deleted 1 row" }]]);
    expect(after.gateway).toEqual([[{
      actor: { type: "agent", agentId: AGENT, companyId: C, runId: RUN },
      tool: "kyoube.apps:data_delete",
      parameters: { table: "invoices", ids: ["r1"] },
      runContext: { agentId: AGENT, runId: RUN, companyId: C, projectId: "" },
    }]]);
    expect(after.dispatched).toEqual([]);
  });

  it("is checked by the Dockerfile: its one marker in routes/plugins.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`RUN test "$(grep -c '${MARKER}' /app/server/dist/routes/plugins.js)" -eq 1 \\\n && cd /app/server && node --check dist/routes/plugins.js`);
  });
});
