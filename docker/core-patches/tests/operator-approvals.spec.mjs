import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// The approval entries of "Operators do not set up agents" (patches.mjs), one `describe` per entry.
//
// Core 2026.1117.0 (ghcr.io/paperclipai/paperclip:2026.1117.0, /app/server/dist), byte-exact, nothing
// edited. Each first test checks the fixture's length and sha256, so a hand edit is noticed.
//   routes:  routes/approvals.js, the approve (:254-260) and reject (:361-367) handlers' heads, from `router.post` to
//            the closing brace of the 404 block, one after the other:
//            { docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/routes/approvals.js bs=1 skip=11545 count=309 status=none'; docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/routes/approvals.js bs=1 skip=16819 count=308 status=none'; } > tests/fixtures/operator-approvals-routes-2026.1117.0.js
//   join:    routes/access.js, the join request approval from `await assertCompanyPermission` through the agent branch (:3277-3338):
//            docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/routes/access.js bs=1 skip=141573 count=3151 status=none' > tests/fixtures/operator-agent-join-approve-2026.1117.0.js
//   plugin:  services/plugin-host-services.js, approvals.decide from `async decide(params) {` through the approve/reject statement (:2600-2616):
//            docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/services/plugin-host-services.js bs=1 skip=128835 count=1219 status=none' > tests/fixtures/operator-plugin-approvals-2026.1117.0.js
//   grants:  services/invite-grants.js, grantsFromDefaults and agentJoinGrantsFromDefaults (:4-44), then lib/agent-permissions.js,
//            the new-agent defaults and their scopes (:2-26), one after the other:
//            { docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/services/invite-grants.js bs=1 skip=232 count=1586 status=none'; docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/lib/agent-permissions.js bs=1 skip=63 count=813 status=none'; } > tests/fixtures/operator-agent-join-grants-2026.1117.0.js
const FIXTURES = {
  routes: { name: "operator-approvals-routes-2026.1117.0.js", length: 617, sha256: "96acdaf524e7e4a85b2a23cd188c24df41786a42020042e2aa21c12d5dff9167" },
  join: { name: "operator-agent-join-approve-2026.1117.0.js", length: 3151, sha256: "8ffd2da5da7788f72d6ad672cba1020a9c942054bded79c060dd5bdd8a641afd" },
  plugin: { name: "operator-plugin-approvals-2026.1117.0.js", length: 1219, sha256: "596f2ede074b9a660ab282ecd0da987ddc4cfe6f1fad45af98bcae7548830355" },
  grants: { name: "operator-agent-join-grants-2026.1117.0.js", length: 2399, sha256: "69b793cd75427f83a0c5f7c388223907814d54292b2823e94efb1f946bd81f18" },
};
const bytesOf = ({ name }) => readFile(path.join(HERE, "fixtures", name));
const ROUTES = (await bytesOf(FIXTURES.routes)).toString("utf8");
const JOIN = (await bytesOf(FIXTURES.join)).toString("utf8");
const PLUGIN = (await bytesOf(FIXTURES.plugin)).toString("utf8");
const GRANTS = (await bytesOf(FIXTURES.grants)).toString("utf8");

const STANDING = "KyoubeAI role boundaries: operators don't set up agents";
const entryOf = (id) => PATCHES.find((patch) => patch.id === id);
const REMEDIATION = "Ask an owner or admin of the company.";
const C = "11111111-1111-4111-8111-111111111111";

/** The core's HttpError and `forbidden` (errors.js). */
class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
const forbidden = (message = "Forbidden", details) => new HttpError(403, message, details);
const notFound = (message = "Not found") => new HttpError(404, message);
const conflict = (message) => new HttpError(409, message);

/** The people the core's board decision treats differently; an operator holds what `grants` lists. */
const PEOPLE = {
  owner: { type: "board", source: "session", userId: "u-owner", role: "owner", grants: [] },
  admin: { type: "board", source: "session", userId: "u-admin", role: "admin", grants: [] },
  instanceAdmin: { type: "board", source: "session", userId: "u-root", role: "operator", isInstanceAdmin: true, grants: [] },
  local: { type: "board", source: "local_implicit", userId: "local-board", role: null, grants: [] },
  operator: { type: "board", source: "session", userId: "u-op", role: "operator", grants: ["joins:approve"] },
  operatorGranted: { type: "board", source: "session", userId: "u-op2", role: "operator", grants: ["joins:approve", "agents:create"] },
};
const ALLOWED_AS_BEFORE = ["owner", "admin", "instanceAdmin", "local", "operatorGranted"];

/** The core's `access.decide` for `agents:create` in the actor's company, as the stand-in people hold it. */
const decideFor = (actor) =>
  actor.source === "local_implicit" || actor.isInstanceAdmin || actor.role === "owner" || actor.role === "admin" || actor.grants.includes("agents:create");
const access = (calls = []) => ({
  decide: vi.fn(async (input) => {
    calls.push(input);
    return { allowed: decideFor(input.actor) };
  }),
  canUser: vi.fn(async (companyId, userId, key) => {
    calls.push({ companyId, userId, key });
    const person = Object.values(PEOPLE).find((p) => p.userId === userId);
    return Boolean(person) && key === "agents:create" && decideFor(person);
  }),
});

describe("hire-decision-agent-setup", () => {
  const entry = entryOf("hire-decision-agent-setup");
  const MARKER = "kyoube-operator-setup:hire";
  const MESSAGE = "Deciding an agent's hire requires permission to create agents";
  const patchedText = () => applyToText(ROUTES, entry).text;

  /** Both handlers, as the core builds them: the fixture's heads plus the line the core runs next. */
  function handlers(text, approvals) {
    const [approve, reject] = text.split(/(?=    router\.post\("\/approvals\/:id\/reject")/);
    const svc = {
      getById: vi.fn(async (id) => approvals[id] ?? null),
      approve: vi.fn(async (id) => ({ approval: { id, status: "approved" } })),
      reject: vi.fn(async (id) => ({ id, status: "rejected" })),
    };
    const accessCalls = [];
    const stand = access(accessCalls);
    const routes = {};
    const router = { post: (route, _validate, handler) => (routes[route] = handler) };
    const source = `${approve}        res.json(await svc.approve(id));\n    });\n${reject}        res.json(await svc.reject(id));\n    });\n`
      // A dynamic import resolves against the core's routes/ folder; the stand-in takes its place here.
      .replaceAll('import("../errors.js")', "Promise.resolve({ forbidden })");
    new Function("router", "validate", "resolveApprovalSchema", "assertBoard", "requireApprovalAccess", "svc", "access", "forbidden", source)(
      router,
      (schema) => schema,
      {},
      (req) => { if (req.actor.type !== "board") throw forbidden("Board access required"); },
      async (_req, id) => Boolean(approvals[id]),
      svc,
      stand,
      forbidden,
    );
    const call = async (route, who, id) => {
      const res = { statusCode: 200, body: undefined, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
      try {
        await routes[route]({ actor: typeof who === "string" ? PEOPLE[who] : who, params: { id } }, res);
        return { res };
      } catch (error) {
        return { error, res };
      }
    };
    return { svc, call, accessCalls, access: stand };
  }
  const HIRE = { "hire-1": { id: "hire-1", companyId: C, type: "hire_agent" } };

  it("runs on the core 2026.1117.0 text recorded above, unedited", async () => {
    const bytes = await bytesOf(FIXTURES.routes);
    expect(bytes.length).toBe(FIXTURES.routes.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURES.routes.sha256);
  });

  it("is a standing operator-setup patch, twice (approve and reject), idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(2);
    expect(entry.files).toEqual(["server/dist/routes/approvals.js"]);
    expect(countMatches(ROUTES, entry.pattern)).toBe(2);
    const { text: patched, count } = applyToText(ROUTES, entry);
    expect(count).toBe(2);
    expect(patched.split(MARKER).length - 1).toBe(2);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("an operator cannot approve or reject a hire", async () => {
    const { svc, call } = handlers(patchedText(), HIRE);
    for (const route of ["/approvals/:id/approve", "/approvals/:id/reject"]) {
      const { error, res } = await call(route, "operator", "hire-1");
      expect(error, route).toMatchObject({ status: 403, message: MESSAGE, details: { code: "hire_decision_agent_setup_required", remediation: REMEDIATION } });
      expect(res.body).toBeUndefined();
    }
    expect(svc.approve).not.toHaveBeenCalled();
    expect(svc.reject).not.toHaveBeenCalled();
  });

  it("asks the core's decision for agents:create in the approval's company, as the actor", async () => {
    const { call, accessCalls } = handlers(patchedText(), HIRE);
    await call("/approvals/:id/approve", "operator", "hire-1");
    expect(accessCalls).toEqual([{ actor: PEOPLE.operator, action: "agents:create", resource: { type: "company", companyId: C } }]);
  });

  it("owner, admin, instance-admin operator, local board, and an operator given agents:create decide a hire as before", async () => {
    for (const who of ALLOWED_AS_BEFORE) {
      for (const [route, verb] of [["/approvals/:id/approve", "approve"], ["/approvals/:id/reject", "reject"]]) {
        const patched = handlers(patchedText(), HIRE);
        const core = handlers(ROUTES, HIRE);
        const a = await patched.call(route, who, "hire-1");
        const b = await core.call(route, who, "hire-1");
        expect(a.error, `${who} ${verb}`).toBeUndefined();
        expect(a.res.body, `${who} ${verb}`).toEqual(b.res.body);
        expect(patched.svc[verb]).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("other approval types are unchanged for an operator", async () => {
    const approvals = { "b-1": { id: "b-1", companyId: C, type: "budget_override_required" }, "c-1": { id: "c-1", companyId: C, type: "approve_ceo_strategy" } };
    for (const id of Object.keys(approvals)) {
      for (const route of ["/approvals/:id/approve", "/approvals/:id/reject"]) {
        const patched = handlers(patchedText(), approvals);
        const core = handlers(ROUTES, approvals);
        const a = await patched.call(route, "operator", id);
        const b = await core.call(route, "operator", id);
        expect(a.error).toBeUndefined();
        expect(a.res.body).toEqual(b.res.body);
        expect(patched.accessCalls).toEqual([]);
      }
    }
  });

  it("an approval the person cannot read is the core's 404, and an agent is the core's refusal, before any decision", async () => {
    const { svc, call, accessCalls } = handlers(patchedText(), HIRE);
    const missing = await call("/approvals/:id/approve", "operator", "nope");
    expect(missing.res.statusCode).toBe(404);
    expect(missing.res.body).toEqual({ error: "Approval not found" });
    const agent = await call("/approvals/:id/reject", { type: "agent", grants: [] }, "hire-1");
    expect(agent.error).toMatchObject({ status: 403, message: "Board access required" });
    expect(accessCalls).toEqual([]);
    expect(svc.approve).not.toHaveBeenCalled();
    expect(svc.reject).not.toHaveBeenCalled();
  });

  it("differs from the core only by the inserted check and the marker", () => {
    expect(patchedText().replace(/ *\/\* kyoube-operator-setup:hire[^\n]*\n(?:[^\n]*\n){5}/g, "")).toBe(ROUTES);
  });

  it("is checked by the Dockerfile: its two markers in routes/approvals.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/routes/approvals.js)" -eq 2`);
    expect(dockerfile).toContain("node --check dist/routes/approvals.js");
  });
});

describe("agent-join-approval-agent-setup", () => {
  const entry = entryOf("agent-join-approval-agent-setup");
  const MARKER = "kyoube-operator-setup:join";
  const MESSAGE = "Approving an agent's join request requires permission to create agents";
  const patchedText = () => applyToText(JOIN, entry).text;

  /** The approval, run as the core runs it, over a stand-in database holding one pending request. */
  async function approve(text, who, requestType) {
    const request = { id: "jr-1", companyId: C, inviteId: "inv-1", status: "pending_approval", requestType, requestingUserId: requestType === "human" ? "u-new" : null, agentName: "Scout", adapterType: "process", capabilities: null, agentDefaultsPayload: null, createdAgentId: null };
    const calls = [];
    const rows = { joinRequests: [request], invites: [{ id: "inv-1", defaultsPayload: {} }] };
    const db = { select: () => ({ from: (table) => ({ where: () => Promise.resolve(rows[table.name]).then((r) => ({ then: (fn) => Promise.resolve(fn(r)) })) }) }) };
    const stand = access(calls);
    stand.ensureMembership = vi.fn(async () => undefined);
    stand.setPrincipalGrants = vi.fn(async () => undefined);
    const lifecycle = { requestHire: vi.fn(async () => ({ id: "agent-new" })) };
    const names = { and: () => null, eq: () => null, joinRequests: { name: "joinRequests" }, invites: { name: "invites" } };
    const fn = new Function(
      ...Object.keys(names),
      "db", "req", "companyId", "requestId", "access", "agentsLifecycle", "forbidden", "notFound", "conflict",
      "assertCompanyPermission", "resolveHumanInviteRole", "humanJoinGrantsFromDefaults", "assertLegacyAgentInviteAdapterType",
      "agents", "resolveJoinRequestAgentManagerId", "deduplicateAgentName", "agentJoinGrantsFromDefaults",
      `return (async () => {\n${text}\nreturn createdAgentId;\n})();`,
    );
    const req = { actor: typeof who === "string" ? PEOPLE[who] : who };
    try {
      const createdAgentId = await fn(
        ...Object.values(names), db, req, C, "jr-1", stand, lifecycle, forbidden, notFound, conflict,
        async (r, _company, key) => { if (!(r.actor.source === "local_implicit" || r.actor.isInstanceAdmin || r.actor.role === "owner" || r.actor.role === "admin" || r.actor.grants.includes(key))) throw forbidden("Permission denied"); },
        () => "operator", () => [], () => undefined,
        { list: async () => [{ id: "ceo", name: "CEO", status: "idle" }] }, () => "ceo", (name) => name, () => [],
      );
      return { createdAgentId, lifecycle, stand, calls };
    } catch (error) {
      return { error, lifecycle, stand, calls };
    }
  }

  it("runs on the core 2026.1117.0 text recorded above, unedited", async () => {
    const bytes = await bytesOf(FIXTURES.join);
    expect(bytes.length).toBe(FIXTURES.join.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURES.join.sha256);
  });

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/routes/access.js"]);
    expect(countMatches(JOIN, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(JOIN, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("approving an agent join request needs agents:create: an operator holding joins:approve is refused, and no agent is created", async () => {
    const { error, lifecycle, stand, calls } = await approve(patchedText(), "operator", "agent");
    expect(error).toMatchObject({ status: 403, message: MESSAGE, details: { code: "agent_join_agent_setup_required", remediation: REMEDIATION } });
    expect(lifecycle.requestHire).not.toHaveBeenCalled();
    expect(stand.ensureMembership).not.toHaveBeenCalled();
    expect(stand.setPrincipalGrants).not.toHaveBeenCalled();
    expect(calls).toEqual([{ actor: PEOPLE.operator, action: "agents:create", resource: { type: "company", companyId: C } }]);
  });

  it("an owner, admin, instance admin, local board and an operator given agents:create approve it as before", async () => {
    for (const who of ALLOWED_AS_BEFORE) {
      const patched = await approve(patchedText(), who, "agent");
      const core = await approve(JOIN, who, "agent");
      expect(patched.error, who).toBeUndefined();
      expect(patched.createdAgentId, who).toBe(core.createdAgentId);
      expect(patched.lifecycle.requestHire).toHaveBeenCalledTimes(1);
    }
  });

  it("a person's join request is unchanged for an operator, with no decision asked", async () => {
    const patched = await approve(patchedText(), "operator", "human");
    const core = await approve(JOIN, "operator", "human");
    expect(patched.error).toBeUndefined();
    expect(patched.stand.ensureMembership.mock.calls).toEqual(core.stand.ensureMembership.mock.calls);
    expect(patched.stand.setPrincipalGrants.mock.calls).toEqual(core.stand.setPrincipalGrants.mock.calls);
    expect(patched.stand.decide).not.toHaveBeenCalled();
  });

  it("the core's own permission check still comes first", async () => {
    const { error, calls } = await approve(patchedText(), { type: "board", source: "session", role: "operator", grants: [] }, "agent");
    expect(error).toMatchObject({ status: 403, message: "Permission denied" });
    expect(calls).toEqual([]);
  });

  it("differs from the core only by the inserted check and the marker", () => {
    expect(patchedText().replace(/ *\/\* kyoube-operator-setup:join[^\n]*\n[^\n]*\n[^\n]*\n/, "")).toBe(JOIN);
  });

  it("is checked by the Dockerfile: its one marker in routes/access.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/routes/access.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/routes/access.js");
  });
});

// The permission keys the core accepts in an invitation (PERMISSION_KEYS of @paperclipai/shared), as far as these tests name them.
const PERMISSION_KEYS = [
  "agents:create", "agents:configure", "agents:read", "agents:suggest-changes", "skills:create", "skills:suggest-changes",
  "environments:manage", "tools:admin", "tools:manage_connections", "tools:manage_profiles", "tools:manage_runtime", "tools:use",
  "tools:view_audit", "audit:view_agent_actions", "commentary:view", "users:invite", "users:manage_permissions", "joins:approve",
  "tasks:assign", "tasks:assign_scope", "tasks:manage_active_checkouts", "inbox:manage",
];
/** The core's agentJoinGrantsFromDefaults (services/invite-grants.js), run from the bytes above. */
const coreAgentJoinGrants = new Function("PERMISSION_KEYS", `${GRANTS.replace(/^export /gm, "")}\nreturn agentJoinGrantsFromDefaults;`)(PERMISSION_KEYS);

describe("agent-join-grants-within-inviter", () => {
  const entry = entryOf("agent-join-grants-within-inviter");
  const FILE = "server/dist/routes/access.js";
  const MARKER = "kyoube-operator-setup:agent-join-grants";
  const AGENT = "agent-new";
  const OPERATOR_SIX = ["users:invite", "tasks:assign", "tools:use", "tools:view_audit", "audit:view_agent_actions", "commentary:view"];
  /** The company's people as the core stores them: a membership (role, status) and the grants they hold. */
  const MEMBERS = {
    "u-owner": { membershipRole: "owner", status: "active", grants: ["users:manage_permissions", "joins:approve", "agents:create", "users:invite", "tasks:assign"] },
    "u-admin": { membershipRole: "admin", status: "active", grants: ["joins:approve", "agents:create", "users:invite", "tasks:assign"] },
    "u-op": { membershipRole: "operator", status: "active", grants: OPERATOR_SIX },
    "u-member": { membershipRole: "member", status: "active", grants: OPERATOR_SIX },
    "u-was-admin": { membershipRole: "operator", status: "active", grants: OPERATOR_SIX },
    "u-suspended-admin": { membershipRole: "admin", status: "suspended", grants: ["joins:approve", "agents:create", "users:invite", "tasks:assign"] },
    "u-root": { membershipRole: "operator", status: "active", grants: OPERATOR_SIX },
  };
  const INSTANCE_ADMINS = new Set(["u-root"]);
  const ESCALATING = [
    { permissionKey: "users:manage_permissions" },
    { permissionKey: "joins:approve" },
    { permissionKey: "agents:create" },
    { permissionKey: "tasks:assign" },
    { permissionKey: "users:invite", scope: null },
    { permissionKey: "commentary:view" },
  ];
  const patchedText = () => PATCHES.filter((patch) => patch.files.includes(FILE)).reduce((text, patch) => applyToText(text, patch).text, JOIN);

  /** The approval, run as the core runs it, by an owner, of an agent's join request through an invitation `invitedByUserId` made. */
  async function approve(text, { invitedByUserId, grants = ESCALATING, requestType = "agent" }) {
    const request = { id: "jr-1", companyId: C, inviteId: "inv-1", status: "pending_approval", requestType, requestingUserId: requestType === "human" ? "u-new" : null, agentName: "Scout", adapterType: "process", capabilities: null, agentDefaultsPayload: null, createdAgentId: null };
    const invite = { id: "inv-1", invitedByUserId, defaultsPayload: { agent: { grants } } };
    const rows = { joinRequests: [request], invites: [invite] };
    const db = { select: () => ({ from: (table) => ({ where: () => Promise.resolve(rows[table.name]).then((r) => ({ then: (fn) => Promise.resolve(fn(r)) })) }) }) };
    const asked = [];
    const stand = {
      decide: vi.fn(async () => ({ allowed: true })),
      ensureMembership: vi.fn(async () => undefined),
      setPrincipalGrants: vi.fn(async () => undefined),
      getMembership: vi.fn(async (companyId, principalType, principalId) => {
        asked.push(["getMembership", principalId]);
        const member = MEMBERS[principalId];
        return member ? { companyId, principalType, principalId, membershipRole: member.membershipRole, status: member.status } : null;
      }),
      isInstanceAdmin: vi.fn(async (userId) => {
        asked.push(["isInstanceAdmin", userId]);
        return INSTANCE_ADMINS.has(userId);
      }),
      // The core's hasPermission: an active member's own grant (services/authorization.js decidePrincipalGrant).
      hasPermission: vi.fn(async (companyId, principalType, principalId, key) => {
        asked.push(["hasPermission", principalId, key]);
        const member = MEMBERS[principalId];
        return principalType === "user" && member?.status === "active" && member.grants.includes(key);
      }),
    };
    const lifecycle = { requestHire: vi.fn(async () => ({ id: AGENT })) };
    const names = { and: () => null, eq: () => null, joinRequests: { name: "joinRequests" }, invites: { name: "invites" } };
    const fn = new Function(
      ...Object.keys(names),
      "db", "req", "companyId", "requestId", "access", "agentsLifecycle", "forbidden", "notFound", "conflict",
      "assertCompanyPermission", "resolveHumanInviteRole", "humanJoinGrantsFromDefaults", "assertLegacyAgentInviteAdapterType",
      "agents", "resolveJoinRequestAgentManagerId", "deduplicateAgentName", "agentJoinGrantsFromDefaults",
      `return (async () => {\n${text}\nreturn createdAgentId;\n})();`,
    );
    const createdAgentId = await fn(
      ...Object.values(names), db, { actor: PEOPLE.owner }, C, "jr-1", stand, lifecycle, forbidden, notFound, conflict,
      async () => {}, () => "operator", () => [{ permissionKey: "commentary:view", scope: null }], () => undefined,
      { list: async () => [{ id: "ceo", name: "CEO", status: "idle" }] }, () => "ceo", (name) => name, coreAgentJoinGrants,
    );
    const given = stand.setPrincipalGrants.mock.calls.map(([companyId, principalType, principalId, list]) => ({ companyId, principalType, principalId, list }));
    return { createdAgentId, given, asked, lifecycle };
  }
  const keysOf = (outcome) => outcome.given[0].list.map((grant) => grant.permissionKey);
  const NEW_AGENT_DEFAULTS = coreAgentJoinGrants({}, AGENT);

  it("runs on the core 2026.1117.0 texts recorded above, unedited", async () => {
    for (const fixture of [FIXTURES.join, FIXTURES.grants]) {
      const bytes = await bytesOf(fixture);
      expect(bytes.length, fixture.name).toBe(fixture.length);
      expect(createHash("sha256").update(bytes).digest("hex"), fixture.name).toBe(fixture.sha256);
    }
    // Every new agent gets the core's new-agent defaults on top of what the invitation names.
    expect(NEW_AGENT_DEFAULTS.map((grant) => grant.permissionKey)).toContain("agents:configure");
    expect(NEW_AGENT_DEFAULTS.map((grant) => grant.permissionKey)).not.toContain("users:manage_permissions");
  });

  it("is a standing operator-setup patch, once, idempotent, after agent-join-approval-agent-setup, matching the core's text and the text that entry leaves", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual([FILE]);
    expect(PATCHES.indexOf(entry)).toBe(PATCHES.indexOf(entryOf("agent-join-approval-agent-setup")) + 1);
    expect(countMatches(JOIN, entry.pattern)).toBe(1);
    const before = applyToText(JOIN, entryOf("agent-join-approval-agent-setup")).text;
    expect(countMatches(before, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(before, entry);
    expect(count).toBe(1);
    expect(patched).toBe(patchedText());
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("an operator's invitation naming users:manage_permissions and the rest gives the agent only what the operator holds, and the join still succeeds", async () => {
    const outcome = await approve(patchedText(), { invitedByUserId: "u-op" });
    expect(outcome.createdAgentId).toBe(AGENT);
    expect(outcome.given).toHaveLength(1);
    expect(outcome.given[0]).toMatchObject({ companyId: C, principalType: "agent", principalId: AGENT });
    const keys = keysOf(outcome);
    for (const key of ["users:manage_permissions", "joins:approve", "agents:create"]) expect(keys, key).not.toContain(key);
    for (const key of ["tasks:assign", "users:invite", "commentary:view"]) expect(keys, key).toContain(key);
    // Exactly what the core gives for an invitation naming only the keys the operator holds: the new-agent defaults stay.
    expect(outcome.given[0].list).toEqual(coreAgentJoinGrants({ agent: { grants: [{ permissionKey: "tasks:assign" }, { permissionKey: "users:invite", scope: null }, { permissionKey: "commentary:view" }] } }, AGENT));
  });

  it("the brief's case: an operator naming users:manage_permissions and tasks:assign gets the agent tasks:assign, as an invitation naming only that would", async () => {
    const grants = [{ permissionKey: "users:manage_permissions" }, { permissionKey: "tasks:assign" }];
    const outcome = await approve(patchedText(), { invitedByUserId: "u-op", grants });
    expect(keysOf(outcome)).not.toContain("users:manage_permissions");
    expect(outcome.given[0].list).toEqual(coreAgentJoinGrants({ agent: { grants: [{ permissionKey: "tasks:assign" }] } }, AGENT));
  });

  it("a named new-agent default the operator does not hold, with a wider scope, gives the agent the core's own default instead", async () => {
    const grants = [{ permissionKey: "tasks:assign_scope", scope: {} }, { permissionKey: "inbox:manage" }];
    const outcome = await approve(patchedText(), { invitedByUserId: "u-op", grants });
    expect(outcome.given[0].list).toEqual(NEW_AGENT_DEFAULTS);
    expect(outcome.given[0].list.find((grant) => grant.permissionKey === "tasks:assign_scope").scope).toEqual({ subtreeRootAgentId: AGENT });
  });

  it("an invitation made by an owner, an admin, an instance admin, the local board, or no person (an agent or the system) gives what the unpatched core gives", async () => {
    for (const invitedByUserId of ["u-owner", "u-admin", "u-root", "local-board", null, undefined]) {
      const patched = await approve(patchedText(), { invitedByUserId });
      const core = await approve(JOIN, { invitedByUserId });
      expect(patched.given, String(invitedByUserId)).toEqual(core.given);
      expect(keysOf(patched), String(invitedByUserId)).toContain("users:manage_permissions");
      expect(patched.asked.filter(([question]) => question === "hasPermission"), String(invitedByUserId)).toEqual([]);
    }
  });

  it("an inviter who is no longer an owner or admin at approval (demoted, suspended, legacy member, gone) gives only what they hold then", async () => {
    for (const invitedByUserId of ["u-was-admin", "u-member", "u-suspended-admin", "u-gone"]) {
      const outcome = await approve(patchedText(), { invitedByUserId });
      expect(keysOf(outcome), invitedByUserId).not.toContain("users:manage_permissions");
      expect(keysOf(outcome), invitedByUserId).not.toContain("joins:approve");
    }
    // Someone with no active membership holds nothing: the agent gets the new-agent defaults alone.
    expect((await approve(patchedText(), { invitedByUserId: "u-gone" })).given[0].list).toEqual(NEW_AGENT_DEFAULTS);
    expect((await approve(patchedText(), { invitedByUserId: "u-suspended-admin" })).given[0].list).toEqual(NEW_AGENT_DEFAULTS);
  });

  it("without the entry the core gives the agent every key an operator's invitation names (the hole)", async () => {
    const core = await approve(JOIN, { invitedByUserId: "u-op" });
    expect(keysOf(core)).toEqual(expect.arrayContaining(["users:manage_permissions", "joins:approve", "agents:create"]));
  });

  it("a person's join request is unchanged, with nothing asked about the inviter", async () => {
    const patched = await approve(patchedText(), { invitedByUserId: "u-op", requestType: "human" });
    const core = await approve(JOIN, { invitedByUserId: "u-op", requestType: "human" });
    expect(patched.given).toEqual(core.given);
    expect(patched.asked).toEqual([]);
  });

  it("differs from the earlier text only by the inserted statements and the marker", () => {
    const before = applyToText(JOIN, entryOf("agent-join-approval-agent-setup")).text;
    const after = applyToText(before, entry).text;
    const beforeLines = before.split("\n");
    const afterLines = after.split("\n");
    let i = 0;
    const added = [];
    for (const line of afterLines) {
      if (i < beforeLines.length && line === beforeLines[i]) i++;
      else added.push(line);
    }
    expect(i).toBe(beforeLines.length);
    expect(added[0]).toContain(MARKER);
    expect(after.indexOf(MARKER)).toBeGreaterThan(after.indexOf("const grants = agentJoinGrantsFromDefaults(invite.defaultsPayload, created.id);"));
    expect(after.indexOf(MARKER)).toBeLessThan(after.indexOf('await access.setPrincipalGrants(companyId, "agent", created.id, grants'));
  });

  it("is checked by the Dockerfile: its one marker in routes/access.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/routes/access.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/routes/access.js");
  });
});

describe("plugin-hire-decision-agent-setup", () => {
  const entry = entryOf("plugin-hire-decision-agent-setup");
  const MARKER = "kyoube-operator-setup:plugin-hire";
  const MESSAGE = "Deciding an agent's hire requires permission to create agents";
  const patchedText = () => applyToText(PLUGIN, entry).text;

  /** approvals.decide, as the core builds it, over a stand-in approval service. */
  function decider(text, approvals) {
    const calls = [];
    const approvalSvc = {
      getById: vi.fn(async (id) => approvals[id] ?? null),
      approve: vi.fn(async (id) => ({ approval: { id, status: "approved" }, applied: true })),
      reject: vi.fn(async (id) => ({ approval: { id, status: "rejected" }, applied: false })),
    };
    const stand = access(calls);
    const build = new Function(
      "ensureCompanyId", "ensurePluginAvailableForCompany", "approvalSvc", "requireActiveHumanMember", "access",
      `return { ${text} return { approval, applied }; } };`,
    );
    const { decide } = build((id) => id, async () => undefined, approvalSvc, async () => undefined, stand);
    return { decide, approvalSvc, calls, stand };
  }
  const run = async (text, approvals, who, action = "approve", id = "hire-1") => {
    const d = decider(text, approvals);
    try {
      return { ...d, result: await d.decide({ companyId: C, approvalId: id, action, actorUserId: who ? PEOPLE[who].userId : undefined }) };
    } catch (error) {
      return { ...d, error };
    }
  };
  const HIRE = { "hire-1": { id: "hire-1", companyId: C, type: "hire_agent" } };

  it("runs on the core 2026.1117.0 text recorded above, unedited", async () => {
    const bytes = await bytesOf(FIXTURES.plugin);
    expect(bytes.length).toBe(FIXTURES.plugin.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURES.plugin.sha256);
  });

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/services/plugin-host-services.js"]);
    expect(countMatches(PLUGIN, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(PLUGIN, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("a plugin deciding a hire for an operator is refused, approving or rejecting, and nothing is decided", async () => {
    for (const action of ["approve", "reject"]) {
      const { error, approvalSvc, calls } = await run(patchedText(), HIRE, "operator", action);
      expect(error, action).toBeInstanceOf(Error);
      expect(error.message).toBe(MESSAGE);
      expect(approvalSvc.approve).not.toHaveBeenCalled();
      expect(approvalSvc.reject).not.toHaveBeenCalled();
      expect(calls).toEqual([{ companyId: C, userId: PEOPLE.operator.userId, key: "agents:create" }]);
    }
  });

  it("for an owner, admin, instance admin, local board or an operator given agents:create it passes as before", async () => {
    for (const who of ALLOWED_AS_BEFORE) {
      const patched = await run(patchedText(), HIRE, who);
      const core = await run(PLUGIN, HIRE, who);
      expect(patched.error, who).toBeUndefined();
      expect(patched.result).toEqual(core.result);
      expect(patched.approvalSvc.approve).toHaveBeenCalledTimes(1);
    }
  });

  it("other approval types are unchanged for an operator, with no decision asked", async () => {
    const approvals = { "b-1": { id: "b-1", companyId: C, type: "budget_override_required" } };
    for (const action of ["approve", "reject"]) {
      const patched = await run(patchedText(), approvals, "operator", action, "b-1");
      const core = await run(PLUGIN, approvals, "operator", action, "b-1");
      expect(patched.error).toBeUndefined();
      expect(patched.result).toEqual(core.result);
      expect(patched.calls).toEqual([]);
    }
  });

  it("the core's own refusals come first: unknown approval, no person named", async () => {
    expect((await run(patchedText(), HIRE, "operator", "approve", "nope")).error.message).toBe('Approval "nope" not found');
    const nobody = await run(patchedText(), HIRE, undefined);
    expect(nobody.error.message).toBe("actorUserId is required to decide an approval on behalf of a board user");
    expect(nobody.calls).toEqual([]);
  });

  it("differs from the core only by the inserted check and the marker", () => {
    expect(patchedText().replace(/ *\/\* kyoube-operator-setup:plugin-hire[^\n]*\n[^\n]*\n[^\n]*\n[^\n]*\n/, "")).toBe(PLUGIN);
  });

  it("is checked by the Dockerfile: its one marker in services/plugin-host-services.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/services/plugin-host-services.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/services/plugin-host-services.js");
  });
});
