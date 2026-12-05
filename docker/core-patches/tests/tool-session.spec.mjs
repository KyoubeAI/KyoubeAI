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
// edited: routes/tool-gateway.js, the session route from the newline before it to its closing `});` (:443-478),
// regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/routes/tool-gateway.js bs=1 skip=20351 count=1485 status=none' > tests/fixtures/tool-session-route-2026.1117.0.js
// The first test checks its sha256, so a hand edit is noticed.
const FIXTURE = { name: "tool-session-route-2026.1117.0.js", length: 1485, sha256: "2634df58a3de175e089ca7e7418101cafb2e6f3ac978b022ae9af53da79e246f" };
const ROUTE = await readFile(path.join(HERE, "fixtures", FIXTURE.name), "utf8");

const entry = PATCHES.find((patch) => patch.id === "tool-session-agents-only");
const MARKER = "kyoube-tool-session";
const C = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const REFUSAL = { error: "Tool gateway sessions open only for an agent's own run", code: "tool_session_agent_only" };

/** The statements of the route in `route`, between its opening and its closing `});`. */
function handler(route) {
  const open = '    router.post("/tool-gateway/sessions", async (req, res) => {\n';
  const start = route.indexOf(open);
  const end = route.lastIndexOf("\n    });\n");
  if (start < 0 || end < start) throw new Error("no session route");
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

/** The core's getActorInfo (routes/authz.js), for the two actors here. */
const getActorInfo = (req) => (req.actor.type === "agent"
  ? { actorType: "agent", actorId: req.actor.agentId }
  : { actorType: "user", actorId: req.actor.userId });

/**
 * Runs the route's statements from `route` for `actor` and a request naming AGENT's running run in
 * company C, with the core's first check above and recording stand-ins for the rest: the company
 * check, the gateway's createSession (which checks the agent and run belong to C and the run is
 * running) and the route's error answer.
 */
async function open(route, actor) {
  const answered = [];
  const scope = {
    req: { actor, body: { companyId: C, agentId: AGENT, runId: RUN, ttlMs: 60_000 } },
    res: { json: (value) => answered.push([200, value]), status: (code) => ({ json: (value) => answered.push([code, value]) }) },
    assertBoardOrAgent,
    getActorInfo,
    assertCompanyAccess: vi.fn(),
    toolGateway: { createSession: vi.fn(async () => ({ id: "s1", token: "pcgw_s1", expiresAt: new Date("2026-12-05T00:01:00Z") })) },
    sendGatewayError: (res, err) => res.status(err.status ?? 500).json({ error: err.message }),
  };
  const run = new Function(...Object.keys(scope), `return (async () => {\n${handler(route)}\n})();`);
  await run(...Object.values(scope));
  return { answered, checked: scope.assertCompanyAccess.mock.calls.length, created: scope.toolGateway.createSession.mock.calls };
}

const PATCHED = () => applyToText(ROUTE, entry).text;
const person = (membershipRole, extra = {}) => ({
  type: "board", source: "session", userId: `u-${membershipRole}`, isInstanceAdmin: false, companyIds: [C],
  memberships: [{ companyId: C, status: "active", membershipRole }], ...extra,
});
const OPENED = [201, { sessionId: "s1", token: "pcgw_s1", expiresAt: "2026-12-05T00:01:00.000Z", toolsUrl: "/api/tool-gateway/tools", callUrl: "/api/tool-gateway/tools/call" }];

describe("tool-session-agents-only", () => {
  it("runs on the core 2026.1117.0 route recorded above, unedited", async () => {
    const bytes = await readFile(path.join(HERE, "fixtures", FIXTURE.name));
    expect(bytes.length).toBe(FIXTURE.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURE.sha256);
  });

  it("is a standing KyoubeAI patch on the session route alone: once, right after assertBoardOrAgent, importing nothing, and a second apply matches nothing", () => {
    expect(entry.standing).toBe("KyoubeAI role boundaries: a person never runs a tool as an agent");
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/routes/tool-gateway.js"]);
    expect(countMatches(ROUTE, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(ROUTE, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(handler(patched).split("\n").slice(0, 4).join("\n")).toBe(
      "        try {\n" +
      "            assertBoardOrAgent(req);\n" +
      `            /* ${MARKER} (SECURITY.md) */ if (req.actor.type !== "agent") { res.status(403).json({ error: "Tool gateway sessions open only for an agent's own run", code: "tool_session_agent_only" }); return; }\n` +
      "            const actor = getActorInfo(req);",
    );
    // Nothing else changes.
    expect(patched.replace(/ *\/\* kyoube-tool-session[^\n]*\n/, "")).toBe(ROUTE);
  });

  it("is the route where a person names the agent and run, and an agent's session is built from its key", () => {
    expect(ROUTE).toContain('            const agentId = req.actor.type === "agent" ? req.actor.agentId : body.agentId;\n');
    expect(ROUTE).toContain('            const runId = req.actor.type === "agent" ? (req.actor.runId ?? body.runId) : body.runId;\n');
  });

  it("refuses an operator and an admin with a 403 before anything is read; the core alone opened them a session as the agent they named", async () => {
    for (const role of ["operator", "admin"]) {
      const before = await open(ROUTE, person(role));
      expect(before.created, role).toEqual([[{ companyId: C, agentId: AGENT, runId: RUN, issueId: null, projectId: null, ttlMs: 60_000, actorType: "user", actorId: `u-${role}` }]]);
      expect(before.answered, role).toEqual([OPENED]);
      const after = await open(PATCHED(), person(role));
      expect([after.answered, after.checked, after.created], role).toEqual([[[403, REFUSAL]], 0, []]);
    }
  });

  it("refuses an owner, an instance admin and the local board the same way", async () => {
    for (const actor of [
      person("owner"),
      person("operator", { isInstanceAdmin: true }),
      { type: "board", source: "local_implicit", userId: "local-board", userName: "Local Board", userEmail: null, isInstanceAdmin: true },
    ]) {
      const after = await open(PATCHED(), actor);
      expect([after.answered, after.checked, after.created], actor.source).toEqual([[[403, REFUSAL]], 0, []]);
    }
  });

  it("refuses a person in no company exactly as the core does, before the patch", async () => {
    const outsider = { type: "board", source: "session", userId: "u-outsider", isInstanceAdmin: false, companyIds: [], memberships: [] };
    const before = await open(ROUTE, outsider);
    const after = await open(PATCHED(), outsider);
    expect(after.answered).toEqual([[403, { error: "Company membership or instance admin access required" }]]);
    expect([after.answered, after.created]).toEqual([before.answered, []]);
  });

  it("leaves an agent's own session as the core has it: its company, itself and its key's run", async () => {
    const agent = { type: "agent", agentId: AGENT, companyId: C, runId: RUN };
    const before = await open(ROUTE, agent);
    const after = await open(PATCHED(), agent);
    expect(after).toEqual(before);
    expect(after.answered).toEqual([OPENED]);
    expect(after.created).toEqual([[{ companyId: C, agentId: AGENT, runId: RUN, issueId: null, projectId: null, ttlMs: 60_000, actorType: "agent", actorId: AGENT }]]);
  });

  it("is checked by the Dockerfile: its one marker in routes/tool-gateway.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`RUN test "$(grep -c '${MARKER}' /app/server/dist/routes/tool-gateway.js)" -eq 1 \\\n && cd /app/server && node --check dist/routes/tool-gateway.js`);
  });
});
