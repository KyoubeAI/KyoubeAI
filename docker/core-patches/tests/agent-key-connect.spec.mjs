import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// Core 2026.1207.0 (ghcr.io/paperclipai/paperclip:2026.1207.0, /app/server/dist), byte-exact, nothing
// edited: the two places that make an agent API key for a person outside routes/agents.js, each from the
// newline before its agents:create decision to the key's insert. services/headless-identity.js connectAgent
// (:263-321), behind the headless API's POST /companies/:companyId/agents/connect, which answers the new
// key's token; and services/board-auth.js approveCliAuthChallenge (:422-480), the approval of a CLI sign-in
// that asked for an agent key (POST /cli-auth/challenges/:id/approve), whose CLI holds the token whose hash
// the key stores. Regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1207.0 -c 'dd if=/app/server/dist/services/headless-identity.js bs=1 skip=12029 count=3134 status=none' > tests/fixtures/agent-key-connect-headless-2026.1207.0.js
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1207.0 -c 'dd if=/app/server/dist/services/board-auth.js bs=1 skip=20097 count=3282 status=none' > tests/fixtures/agent-key-connect-cli-2026.1207.0.js
// The first test checks their sha256, so a hand edit is noticed.
const FIXTURES = {
  headless: { name: "agent-key-connect-headless-2026.1207.0.js", length: 3134, sha256: "17791c39569409cc79119b925878c3279f9f6f9dc84b498888fe6775221fd7ab" },
  cli: { name: "agent-key-connect-cli-2026.1207.0.js", length: 3282, sha256: "9c3a17d4a34236e085093fac8a685ad12b2b5da93385e4065118b71b8535dde6" },
};
const HEADLESS = await readFile(path.join(HERE, "fixtures", FIXTURES.headless.name), "utf8");
const CLI = await readFile(path.join(HERE, "fixtures", FIXTURES.cli.name), "utf8");

const entry = PATCHES.find((patch) => patch.id === "agent-key-connect-admins-only");
const MARKER = "kyoube-agent-key-connect";
const C = "11111111-1111-4111-8111-111111111111";
const OTHER = "44444444-4444-4444-8444-444444444444";
const AGENT = "22222222-2222-4222-8222-222222222222";
const REFUSAL = {
  status: 403,
  message: "Creating an agent's API key requires an owner or admin of its company",
  details: { code: "agent_key_admin_required", remediation: "Ask an owner or admin of the company, or an instance admin, to create the key." },
};
const CHECK = (actor, companyId) =>
  `/* ${MARKER} (SECURITY.md) */ if (!(${actor}.source === "local_implicit" || ${actor}.isInstanceAdmin || (${actor}.memberships ?? []).some((m) => m.companyId === ${companyId} && m.status === "active" && (m.membershipRole === "owner" || m.membershipRole === "admin")))) throw forbidden("Creating an agent's API key requires an owner or admin of its company", { code: "agent_key_admin_required", remediation: "Ask an owner or admin of the company, or an instance admin, to create the key." });\n`;

/** The core's HttpError, as errors.js builds one. */
class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
const forbidden = (message = "Forbidden", details) => new HttpError(403, message, details);
const conflict = (message = "Conflict", details) => new HttpError(409, message, details);

/**
 * The core's decision as these slices ask it: agents:create on the company, and agent_config:update on an
 * existing agent, for whoever holds them. `grants` says who does: the core gives owners, admins and (on the
 * core alone) operators agents:create; KyoubeAI's role patches take it from operators, and an owner can give it
 * back to one person. An instance admin and the local board hold everything.
 */
function decisionFor(grants) {
  return vi.fn(async ({ actor, action, resource }) => {
    const role = (actor.memberships ?? []).find((m) => m.companyId === resource.companyId && m.status === "active")?.membershipRole;
    const allowed = actor.source === "local_implicit" || actor.isInstanceAdmin || grants.has(role);
    return allowed ? { allowed: true, reason: "allow_grant" } : { allowed: false, reason: "deny_missing_grant", explanation: `Missing permission: ${action}` };
  });
}
const AGENT_MANAGERS = new Set(["owner", "admin", "operator"]);

/** A recording stand-in for the transaction: the company's agents (`existing`) and the key rows inserted. */
function transaction(existing) {
  const inserted = [];
  return {
    inserted,
    tx: {
      select: () => ({ from: () => ({ where: async () => existing }) }),
      insert: () => ({ values: (values) => ({ returning: async () => { inserted.push(values); return [{ id: "k1", ...values }]; } }) }),
    },
  };
}

/** Runs `slice` (the statements recorded above, patched or not) with stand-ins for what the core has in scope. */
async function run(slice, scope, result) {
  const body = new Function(...Object.keys(scope), `return (async () => {\n${slice}\nreturn ${result};\n})();`);
  try {
    return { key: await body(...Object.values(scope)), error: null };
  } catch (thrown) {
    return { key: null, error: { status: thrown.status, message: thrown.message, details: thrown.details } };
  }
}

/** connectAgent's slice for `actor` connecting an agent named "scripted" to C (new unless `existing` holds one). */
async function connect(slice, actor, { grants = AGENT_MANAGERS, existing = [] } = {}) {
  const { tx, inserted } = transaction(existing);
  const decide = decisionFor(grants);
  const made = [];
  const outcome = await run(slice, {
    authorizationService: () => ({ decide }),
    tx, req: { actor }, companyId: C, forbidden, conflict, trimmedName: "scripted", input: { name: "scripted" },
    agents: {}, and: () => ({}), eq: () => ({}), ne: () => ({}), agentApiKeys: {},
    deriveAgentUrlKey: (name) => name.toLowerCase(),
    company: { id: C, defaultResponsibleUserId: null, requireBoardApprovalForNewAgents: false },
    createHeadlessAgentInTransaction: async (_tx, values) => { made.push(values.name); return { id: AGENT, status: "active", name: values.name }; },
    normalizeAgentRole: (role) => role ?? "general",
    createHeadlessAgentToken: () => "pcp_raw", hashAgentToken: (token) => `hash:${token}`,
  }, "keyRow");
  return { ...outcome, inserted: inserted.map(({ agentId, keyHash }) => [agentId, keyHash]), made, asked: decide.mock.calls.map(([input]) => input.action) };
}

/** approveCliAuthChallenge's slice for the person `userId` with `access` approving an agent-key sign-in into C. */
async function approve(slice, userId, access, { grants = AGENT_MANAGERS, existing = [] } = {}) {
  const { tx, inserted } = transaction(existing);
  const decide = decisionFor(grants);
  const made = [];
  const outcome = await run(slice, {
    authorizationService: () => ({ decide }),
    tx, userId, access, targetCompanyId: C, forbidden, conflict, requestedName: "scripted",
    challenge: { requestedAgentRole: "general", pendingKeyName: "cli", pendingKeyHash: "hash:cli" },
    agents: {}, and: () => ({}), eq: () => ({}), ne: () => ({}), agentApiKeys: {},
    deriveAgentUrlKey: (name) => name.toLowerCase(),
    targetCompany: { id: C, requireBoardApprovalForNewAgents: false },
    createHeadlessAgentInTransaction: async (_tx, values) => { made.push(values.name); return { id: AGENT, status: "active", name: values.name }; },
    normalizeAgentRole: (role) => role ?? "general",
  }, "createdAgentKey");
  return { ...outcome, inserted: inserted.map(({ agentId, keyHash }) => [agentId, keyHash]), made, asked: decide.mock.calls.map(([input]) => input.action) };
}

const patched = (slice) => applyToText(slice, entry).text;
const memberships = (membershipRole, extra = []) => [...extra, { companyId: C, status: "active", membershipRole }];
const person = (membershipRole, extra = {}) => ({ type: "board", source: "session", userId: `u-${membershipRole}`, isInstanceAdmin: false, companyIds: [C], memberships: memberships(membershipRole), ...extra });
const access = (membershipRole, extra = {}) => ({ user: { id: `u-${membershipRole}` }, isInstanceAdmin: false, companyIds: [C], memberships: memberships(membershipRole), ...extra });
const MADE_CONNECT = [[AGENT, "hash:pcp_raw"]];
const MADE_CLI = [[AGENT, "hash:cli"]];
const EXISTING = [{ id: AGENT, name: "scripted", status: "active" }];

describe("agent-key-connect-admins-only", () => {
  // connectAgent names the key by the time it is made; one fixed time lets a run before the patch and one after compare whole.
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T12:00:00.000Z"));
  });
  afterAll(() => vi.useRealTimers());

  it("runs on the core 2026.1207.0 code recorded above, unedited", async () => {
    for (const fixture of Object.values(FIXTURES)) {
      const bytes = await readFile(path.join(HERE, "fixtures", fixture.name));
      expect(bytes.length, fixture.name).toBe(fixture.length);
      expect(createHash("sha256").update(bytes).digest("hex"), fixture.name).toBe(fixture.sha256);
    }
  });

  it("is a standing KyoubeAI patch on the two files: once in each, right after the core's agents:create refusal, importing nothing, and a second apply matches nothing", () => {
    expect(entry.standing).toBe("KyoubeAI role boundaries: a person never runs a tool as an agent");
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(2);
    expect(entry.files).toEqual(["server/dist/services/headless-identity.js", "server/dist/services/board-auth.js"]);
    for (const [slice, actor, companyId, indent] of [[HEADLESS, "req.actor", "companyId", "            "], [CLI, "authActor", "targetCompanyId", "                "]]) {
      expect(countMatches(slice, entry.pattern), actor).toBe(1);
      const { text, count } = applyToText(slice, entry);
      expect(count, actor).toBe(1);
      expect(text.split(MARKER).length - 1, actor).toBe(1);
      expect(text).not.toContain("/opt/kyoube");
      expect(countMatches(text, entry.pattern), actor).toBe(0);
      const refusal = `${indent}if (!createDecision.allowed) {\n${indent}    throw forbidden(createDecision.explanation ?? "Missing permission: agents:create", { code: "forbidden", reason: createDecision.reason });\n${indent}}\n`;
      expect(text, actor).toContain(refusal + indent + CHECK(actor, companyId));
      // Nothing else changes.
      expect(text.replace(/ *\/\* kyoube-agent-key-connect[^\n]*\n/, ""), actor).toBe(slice);
    }
  });

  it("does not match the agent key route agent-key-admins-only patches, so no route gets the check twice", async () => {
    const route = await readFile(path.join(HERE, "fixtures", "agent-key-route-2026.1207.0.js"), "utf8");
    expect(countMatches(route, entry.pattern)).toBe(0);
  });

  it("is where each makes the key a person takes away: a new agent's or an existing one's, as the agent's own key", () => {
    expect(HEADLESS).toContain("            const rawToken = createHeadlessAgentToken();\n            const keyHash = hashAgentToken(rawToken);\n");
    expect(HEADLESS).toContain("                .insert(agentApiKeys)\n");
    expect(CLI).toContain("                    keyHash: challenge.pendingKeyHash,\n");
    expect(CLI).toContain("                    .insert(agentApiKeys)\n");
  });

  it("refuses an operator holding agents:create with a 403 before an agent or a key is made, on both; the core alone gave them one", async () => {
    for (const existing of [[], EXISTING]) {
      const before = await connect(HEADLESS, person("operator"), { existing });
      expect([before.inserted, before.error]).toEqual([MADE_CONNECT, null]);
      const after = await connect(patched(HEADLESS), person("operator"), { existing });
      expect([after.key, after.error, after.inserted, after.made, after.asked]).toEqual([null, REFUSAL, [], [], ["agents:create"]]);
      const beforeCli = await approve(CLI, "u-operator", access("operator"), { existing });
      expect([beforeCli.inserted, beforeCli.error]).toEqual([MADE_CLI, null]);
      const afterCli = await approve(patched(CLI), "u-operator", access("operator"), { existing });
      expect([afterCli.key, afterCli.error, afterCli.inserted, afterCli.made, afterCli.asked]).toEqual([null, REFUSAL, [], [], ["agents:create"]]);
    }
  });

  it("refuses an operator who owns another company, and a member whose grant comes from a role other than owner or admin: only an owner or admin role in the key's company counts", async () => {
    const elsewhere = [{ companyId: OTHER, status: "active", membershipRole: "owner" }];
    const after = await connect(patched(HEADLESS), person("operator", { companyIds: [C, OTHER], memberships: memberships("operator", elsewhere) }));
    expect([after.error, after.inserted]).toEqual([REFUSAL, []]);
    const afterCli = await approve(patched(CLI), "u-operator", access("operator", { companyIds: [C, OTHER], memberships: memberships("operator", elsewhere) }));
    expect([afterCli.error, afterCli.inserted]).toEqual([REFUSAL, []]);
    // A viewer an owner gave agents:create, and an owner's membership that is no longer active.
    const grants = new Set(["owner", "admin", "operator", "viewer"]);
    expect((await connect(patched(HEADLESS), person("viewer"), { grants })).error).toEqual(REFUSAL);
    expect((await approve(patched(CLI), "u-viewer", access("viewer"), { grants })).error).toEqual(REFUSAL);
    const lapsed = [{ companyId: C, status: "suspended", membershipRole: "owner" }];
    expect((await connect(patched(HEADLESS), person("owner", { memberships: lapsed }), { grants: new Set(["owner", undefined]) })).error).toEqual(REFUSAL);
  });

  it("lets an owner, an admin, an instance admin and the local board make one as before", async () => {
    for (const existing of [[], EXISTING]) {
      for (const actor of [
        person("owner"),
        person("admin"),
        person("operator", { userId: "u-instance-admin", isInstanceAdmin: true }),
        { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true },
        // Its own branch of the check alone admits the local board.
        { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: false },
      ]) {
        const before = await connect(HEADLESS, actor, { existing });
        const after = await connect(patched(HEADLESS), actor, { existing });
        expect(after, actor.userId).toEqual(before);
        expect([after.inserted, after.error], actor.userId).toEqual([MADE_CONNECT, null]);
      }
      for (const [userId, who] of [["u-owner", access("owner")], ["u-admin", access("admin")], ["u-instance-admin", access("operator", { isInstanceAdmin: true })]]) {
        const before = await approve(CLI, userId, who, { existing });
        const after = await approve(patched(CLI), userId, who, { existing });
        expect(after, userId).toEqual(before);
        expect([after.inserted, after.error], userId).toEqual([MADE_CLI, null]);
      }
    }
  });

  it("answers a person without agents:create as the core does before the patch: the patch is never reached", async () => {
    const without = new Set(["owner", "admin"]);
    const missing = { status: 403, message: "Missing permission: agents:create", details: { code: "forbidden", reason: "deny_missing_grant" } };
    for (const [slice, call] of [[HEADLESS, (code) => connect(code, person("operator"), { grants: without })], [CLI, (code) => approve(code, "u-operator", access("operator"), { grants: without })]]) {
      const before = await call(slice);
      const after = await call(patched(slice));
      expect(after).toEqual(before);
      expect([after.error, after.inserted]).toEqual([missing, []]);
    }
  });

  it("is checked by the Dockerfile: its one marker in each served file, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    for (const file of ["headless-identity.js", "board-auth.js"]) {
      expect(dockerfile).toContain(`RUN test "$(grep -c '${MARKER}' /app/server/dist/services/${file})" -eq 1 \\\n && cd /app/server && node --check dist/services/${file}`);
    }
  });
});
