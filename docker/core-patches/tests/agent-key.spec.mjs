import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// Core 2026.1207.0 (ghcr.io/paperclipai/paperclip:2026.1207.0, /app/server/dist), byte-exact, nothing
// edited: routes/agents.js, the agent key route from the newline before it to its closing `});` (:5267-5295),
// regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1207.0 -c 'dd if=/app/server/dist/routes/agents.js bs=1 skip=313262 count=968 status=none' > tests/fixtures/agent-key-route-2026.1207.0.js
// The first test checks its sha256, so a hand edit is noticed.
const FIXTURE = { name: "agent-key-route-2026.1207.0.js", length: 968, sha256: "4d01bf191630cadaf47555d42204e73dd991035b38a3af12984ad67344b42403" };
const ROUTE = await readFile(path.join(HERE, "fixtures", FIXTURE.name), "utf8");

const entry = PATCHES.find((patch) => patch.id === "agent-key-admins-only");
const MARKER = "kyoube-agent-key";
const C = "11111111-1111-4111-8111-111111111111";
const OTHER = "44444444-4444-4444-8444-444444444444";
const AGENT = "22222222-2222-4222-8222-222222222222";
const REFUSAL = {
  status: 403,
  message: "Creating an agent's API key requires an owner or admin of its company",
  details: { code: "agent_key_admin_required", remediation: "Ask an owner or admin of the company, or an instance admin, to create the key." },
};

/** The statements of the route in `route`, between its opening and its closing `});`. */
function handler(route) {
  const open = '    router.post("/agents/:id/keys", validate(createAgentKeySchema), async (req, res) => {\n';
  const start = route.indexOf(open);
  const end = route.lastIndexOf("\n    });\n");
  if (start < 0 || end < start) throw new Error("no agent key route");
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
const forbidden = (message = "Forbidden", details) => new HttpError(403, message, details);

/** The core's assertBoard (routes/authz.js:107-111): a person passes, an agent is refused. */
const assertBoard = (req) => { if (req.actor.type !== "board") throw forbidden("Board access required"); };

/** The core's assertBoardKeyCanManageAgentKeys (routes/agents.js:5250-5256, new in 2026.1207.0): a scoped or profile-locked board key is refused. */
function assertBoardKeyCanManageAgentKeys(req) {
  if (req.actor.source === "board_key" && (req.actor.keyLockedProfile || req.actor.keyScopes)) {
    throw forbidden("Scoped or profile-locked board API keys cannot manage agent API keys", { code: "scope_denied" });
  }
}

/** The core's hasCompanyAccess (routes/authz.js:214-222), for a person. */
const hasCompanyAccess = (req, companyId) => req.actor.source === "local_implicit" || (req.actor.companyIds ?? []).includes(companyId);

/**
 * The core's assertCompanyAccess (routes/authz.js:145-179) for a person's POST: a member of the
 * company, and for a write not a viewer, unless an instance admin; the local board passes.
 */
function assertCompanyAccess(req, companyId) {
  if (req.actor.source === "local_implicit") return;
  if (!(req.actor.companyIds ?? []).includes(companyId)) throw forbidden("User does not have access to this company");
  if (!req.actor.isInstanceAdmin && Array.isArray(req.actor.memberships)) {
    const membership = req.actor.memberships.find((item) => item.companyId === companyId);
    if (!membership || membership.status !== "active") throw forbidden("User does not have active company access");
    if (membership.membershipRole === "viewer") throw forbidden("Viewer access is read-only");
  }
}

/** The grants a role holds by default (services/company-member-roles.js): who holds agents:create. */
const MANAGES_AGENTS = new Set(["owner", "admin", "operator"]);

/**
 * The core's getAccessibleAgent (routes/agents.js:1278-1286) for a person: getAccessibleResource
 * (routes/authz.js:241-248), a 404 outside the agent's company and then the company check above, and
 * assertBoardCanManageAgentsForCompany (:1059-1077), which asks the company check again and refuses
 * whoever lacks agents:create. An instance admin and the local board hold every grant.
 */
async function getAccessibleAgent(req, res, id) {
  const agent = { id, companyId: C, name: "smoke-agent" };
  if (!hasCompanyAccess(req, agent.companyId)) {
    res.status(404).json({ error: "Agent not found" });
    return null;
  }
  assertCompanyAccess(req, agent.companyId);
  const role = (req.actor.memberships ?? []).find((m) => m.companyId === C && m.status === "active")?.membershipRole;
  if (!(req.actor.source === "local_implicit" || req.actor.isInstanceAdmin || MANAGES_AGENTS.has(role))) {
    throw forbidden("Missing permission: agents:create", { code: "authorization_denied" });
  }
  return agent;
}

/**
 * Runs the route's statements from `route` for `actor` asking a key for AGENT, with the core's first
 * check above and recording stand-ins for the rest: the agent lookup, the key's creation and the
 * activity log. An error the route throws is what the core's error handler answers.
 */
async function create(route, actor) {
  const answered = [];
  const scope = {
    req: { actor, method: "POST", params: { id: AGENT }, body: { name: "script" } },
    res: { json: (value) => answered.push([200, value]), status: (code) => ({ json: (value) => answered.push([code, value]) }) },
    assertBoard,
    assertBoardKeyCanManageAgentKeys,
    getAccessibleAgent,
    svc: { createApiKey: vi.fn(async (id, name, scope, options) => ({ id: "k1", name, scope: scope ?? { kind: "standard" }, token: "pcp_k1", responsibleUserId: options.responsibleUserId })) },
    logActivity: vi.fn(async () => {}),
    db: {},
    forbidden,
  };
  const run = new Function(...Object.keys(scope), `return (async () => {\n${handler(route)}\n})();`);
  let error = null;
  try {
    await run(...Object.values(scope));
  } catch (thrown) {
    error = { status: thrown.status, message: thrown.message, details: thrown.details };
  }
  return { answered, error, created: scope.svc.createApiKey.mock.calls, logged: scope.logActivity.mock.calls.length };
}

const PATCHED = () => applyToText(ROUTE, entry).text;
const person = (membershipRole, extra = {}) => ({
  type: "board", source: "session", userId: `u-${membershipRole}`, isInstanceAdmin: false, companyIds: [C],
  memberships: [{ companyId: C, status: "active", membershipRole }], ...extra,
});
const MADE = (userId) => [[201, { id: "k1", name: "script", scope: { kind: "standard" }, token: "pcp_k1", responsibleUserId: userId }]];

describe("agent-key-admins-only", () => {
  it("runs on the core 2026.1207.0 route recorded above, unedited", async () => {
    const bytes = await readFile(path.join(HERE, "fixtures", FIXTURE.name));
    expect(bytes.length).toBe(FIXTURE.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURE.sha256);
  });

  it("is a standing KyoubeAI patch on the key route alone: once, right after the agent's lookup, importing nothing, and a second apply matches nothing", () => {
    expect(entry.standing).toBe("KyoubeAI role boundaries: a person never runs a tool as an agent");
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/routes/agents.js"]);
    expect(countMatches(ROUTE, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(ROUTE, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(handler(patched).split("\n").slice(4, 9).join("\n")).toBe(
      "        if (!agent) {\n" +
      "            return;\n" +
      "        }\n" +
      `        /* ${MARKER} (SECURITY.md) */ if (!(req.actor.source === "local_implicit" || req.actor.isInstanceAdmin || (req.actor.memberships ?? []).some((m) => m.companyId === agent.companyId && m.status === "active" && (m.membershipRole === "owner" || m.membershipRole === "admin")))) throw forbidden("Creating an agent's API key requires an owner or admin of its company", { code: "agent_key_admin_required", remediation: "Ask an owner or admin of the company, or an instance admin, to create the key." });\n` +
      "        const key = await svc.createApiKey(id, req.body.name, req.body.scope, {",
    );
    // Nothing else changes.
    expect(patched.replace(/ *\/\* kyoube-agent-key[^\n]*\n/, "")).toBe(ROUTE);
  });

  it("is the route that answers the new key's token to the person who asked, as the agent's key", () => {
    expect(ROUTE).toContain("        const key = await svc.createApiKey(id, req.body.name, req.body.scope, {\n            responsibleUserId: req.actor.userId ?? null,\n");
    expect(ROUTE).toContain("        res.status(201).json(key);\n");
  });

  it("refuses an operator with a 403 before a key is made or logged; the core alone gave them one", async () => {
    const before = await create(ROUTE, person("operator"));
    expect([before.answered, before.error, before.logged]).toEqual([MADE("u-operator"), null, 1]);
    const after = await create(PATCHED(), person("operator"));
    expect([after.answered, after.error, after.created, after.logged]).toEqual([[], REFUSAL, [], 0]);
  });

  it("refuses an operator who owns another company: only a role in the agent's own company counts", async () => {
    const actor = person("operator", { companyIds: [C, OTHER], memberships: [{ companyId: OTHER, status: "active", membershipRole: "owner" }, { companyId: C, status: "active", membershipRole: "operator" }] });
    const after = await create(PATCHED(), actor);
    expect([after.answered, after.error, after.created]).toEqual([[], REFUSAL, []]);
  });

  it("lets an owner, an admin, an instance admin and the local board create one as before", async () => {
    for (const actor of [
      person("owner"),
      person("admin"),
      person("operator", { userId: "u-instance-admin", isInstanceAdmin: true }),
      { type: "board", source: "local_implicit", userId: "local-board", userName: "Local Board", userEmail: null, isInstanceAdmin: true },
      // The core always makes the local board an instance admin (middleware/auth.js:154); here its own branch of the check alone admits it.
      { type: "board", source: "local_implicit", userId: "local-board-alone", userName: "Local Board", userEmail: null, isInstanceAdmin: false },
    ]) {
      const before = await create(ROUTE, actor);
      const after = await create(PATCHED(), actor);
      expect(after).toEqual(before);
      expect([after.answered, after.error, after.logged], actor.userId).toEqual([MADE(actor.userId), null, 1]);
    }
  });

  it("answers a viewer, a person outside the company, an agent and a scoped board key as the core does before the patch: the patch is never reached", async () => {
    const outsider = { type: "board", source: "session", userId: "u-outsider", isInstanceAdmin: false, companyIds: [], memberships: [] };
    const agent = { type: "agent", source: "agent_key", agentId: AGENT, companyId: C };
    // An owner's board key limited to some scopes: the core's own key check (2026.1207.0) refuses it first.
    const scopedKey = person("owner", { source: "board_key", userId: "u-scoped-key", keyScopes: ["agents:read"] });
    const expected = [
      [person("viewer"), [], { status: 403, message: "Viewer access is read-only", details: undefined }],
      [outsider, [[404, { error: "Agent not found" }]], null],
      [agent, [], { status: 403, message: "Board access required", details: undefined }],
      [scopedKey, [], { status: 403, message: "Scoped or profile-locked board API keys cannot manage agent API keys", details: { code: "scope_denied" } }],
    ];
    for (const [actor, answered, error] of expected) {
      const before = await create(ROUTE, actor);
      const after = await create(PATCHED(), actor);
      expect(after).toEqual(before);
      expect([after.answered, after.error, after.created], actor.userId ?? actor.agentId).toEqual([answered, error, []]);
    }
  });

  it("is checked by the Dockerfile: its one marker in routes/agents.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`RUN test "$(grep -c '${MARKER}' /app/server/dist/routes/agents.js)" -eq 1 \\\n && cd /app/server && node --check dist/routes/agents.js`);
  });
});
