import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// The invitation entry of "Operators do not set up agents" (patches.mjs): agent-invite-needs-agents-create.
//
// Core 2026.1117.0 (ghcr.io/paperclipai/paperclip:2026.1117.0, /app/server/dist), byte-exact, nothing
// edited. The first test checks each fixture's length and sha256, so a hand edit is noticed.
//   create: routes/access.js, assertCompanyPermission, assertCanGenerateOpenClawInvitePrompt and
//           createCompanyInviteForCompany (:2329-2420), from `async function assertCompanyPermission` to the closing
//           brace and newline of createCompanyInviteForCompany:
//           docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/routes/access.js bs=1 skip=99791 count=3951 status=none' > tests/fixtures/operator-invite-create-2026.1117.0.js
//   routes: routes/access.js, the two routes that call createCompanyInviteForCompany, POST /companies/:companyId/invites
//           and POST /companies/:companyId/openclaw/invite-prompt (:2566-2646), from the first `router.post` to the
//           second's closing `});` and newline:
//           docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/routes/access.js bs=1 skip=109514 count=3822 status=none' > tests/fixtures/operator-invite-routes-2026.1117.0.js
// The join approval fixture (tests/operator-approvals.spec.mjs) is read to apply every routes/access.js entry together.
const FIXTURES = {
  create: { name: "operator-invite-create-2026.1117.0.js", length: 3951, sha256: "483dc3fada14557ea11c956f5b98ffbda520b8585948dcc6113695c8e0e25a99" },
  routes: { name: "operator-invite-routes-2026.1117.0.js", length: 3822, sha256: "1624fafae102a8d0e12ed1182301cd719142ee6fd17a893431d4f886269302d2" },
};
const bytesOf = ({ name }) => readFile(path.join(HERE, "fixtures", name));
const CREATE = (await bytesOf(FIXTURES.create)).toString("utf8");
const ROUTES = (await bytesOf(FIXTURES.routes)).toString("utf8");
const JOIN = await readFile(path.join(HERE, "fixtures", "operator-agent-join-approve-2026.1117.0.js"), "utf8");
const ROLES = await readFile(path.join(HERE, "fixtures", "company-delete-member-roles-2026.1117.0.js"), "utf8");

const STANDING = "KyoubeAI role boundaries: operators don't set up agents";
const FILE = "server/dist/routes/access.js";
const entryOf = (id) => PATCHES.find((patch) => patch.id === id);
const entry = entryOf("agent-invite-needs-agents-create");
const MARKER = "kyoube-operator-setup:agent-invite";
const REFUSAL = {
  status: 403,
  message: "Inviting agents requires permission to create agents",
  details: {
    code: "agent_invite_agent_create_required",
    remediation: 'Invite people with allowedJoinTypes "human", and ask an owner or admin of the company to invite agents.',
  },
};
const C = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-08T12:00:00.000Z");
const INVITE = "/companies/:companyId/invites";
const OPENCLAW = "/companies/:companyId/openclaw/invite-prompt";

/** The core's HttpError, as errors.js builds it. */
class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
const forbidden = (message = "Forbidden", details) => new HttpError(403, message, details);
const unauthorized = (message = "Unauthorized") => new HttpError(401, message);
const conflict = (message, details) => new HttpError(409, message, details);

/** The core's grantsForHumanRole (services/company-member-roles.js), run from its bytes. */
const grantsForHumanRole = new Function(`${ROLES.replace(/^export /gm, "")}\nreturn grantsForHumanRole;`)();

const OPERATOR_SIX = ["users:invite", "tasks:assign", "tools:use", "tools:view_audit", "audit:view_agent_actions", "commentary:view"];
/** The people the core's decisions treat differently, with the grants each holds in the company. */
const PEOPLE = {
  owner: { type: "board", source: "session", userId: "u-owner", companyIds: [C], grants: ["users:manage_permissions", "joins:approve", "agents:create", ...OPERATOR_SIX] },
  admin: { type: "board", source: "session", userId: "u-admin", companyIds: [C], grants: ["joins:approve", "agents:create", ...OPERATOR_SIX] },
  instanceAdmin: { type: "board", source: "session", userId: "u-root", companyIds: [C], isInstanceAdmin: true, grants: OPERATOR_SIX },
  local: { type: "board", source: "local_implicit", userId: "local-board", grants: [] },
  operator: { type: "board", source: "session", userId: "u-op", companyIds: [C], grants: OPERATOR_SIX },
  operatorGranted: { type: "board", source: "session", userId: "u-op2", companyIds: [C], grants: [...OPERATOR_SIX, "agents:create"] },
  viewer: { type: "board", source: "session", userId: "u-viewer", companyIds: [C], grants: ["commentary:view"] },
};
const ALLOWED_AS_BEFORE = ["owner", "admin", "instanceAdmin", "local", "operatorGranted"];
/** A CEO agent of the company holding users:invite (the OpenClaw route asks a CEO agent). */
const CEO = { type: "agent", agentId: "agent-ceo", companyId: C, grants: ["users:invite"] };

/** The core's decision for agents:create in the company: the local board, an instance admin, or the grant. */
const decideFor = (actor) => actor.type === "board" && (actor.source === "local_implicit" || actor.isInstanceAdmin === true || actor.grants.includes("agents:create"));

/**
 * The fixture's functions and both routes, run as the core runs them, over stand-ins for what they call.
 * `createText` is the core's createCompanyInviteForCompany text, patched or not.
 */
function build(createText) {
  const inserted = [];
  const activity = [];
  const asked = [];
  const access = {
    // The core's canUser: the board decision for the key (an instance admin passes, else the person's own grant).
    canUser: vi.fn(async (_companyId, userId, key) => {
      const person = Object.values(PEOPLE).find((p) => p.userId === userId);
      return Boolean(person) && (person.isInstanceAdmin === true || person.grants.includes(key));
    }),
    hasPermission: vi.fn(async (_companyId, principalType, principalId, key) => principalType === "agent" && principalId === CEO.agentId && CEO.grants.includes(key)),
    decide: vi.fn(async (input) => {
      asked.push(input);
      return { allowed: decideFor(input.actor) };
    }),
  };
  const agents = { getById: vi.fn(async (id) => (id === CEO.agentId ? { id, companyId: C, role: "ceo" } : null)) };
  let rows = 0;
  const db = {
    insert: () => ({
      values: (values) => ({
        returning: async () => {
          const row = { id: `inv-${++rows}`, ...values, createdAt: NOW, updatedAt: NOW, acceptedAt: null, revokedAt: null };
          inserted.push(row);
          return [row];
        },
      }),
    }),
  };
  const routes = {};
  const names = {
    router: { post: (route, _validate, handler) => (routes[route] = handler) },
    validate: (schema) => schema,
    createCompanyInviteSchema: {},
    createOpenClawInvitePromptSchema: {},
    // The core's assertCompanyAccess for a member's POST (routes/authz.js:145-179), as far as these people need it.
    assertCompanyAccess: (req, companyId) => {
      if (req.actor.type === "agent" && req.actor.companyId !== companyId) throw forbidden("Agent key cannot access another company");
      if (req.actor.type === "board" && req.actor.source !== "local_implicit" && !(req.actor.companyIds ?? []).includes(companyId)) {
        throw forbidden("User does not have access to this company");
      }
    },
    isLocalImplicit: (req) => req.actor.type === "board" && req.actor.source === "local_implicit",
    access,
    agents,
    forbidden,
    unauthorized,
    conflict,
    grantsForHumanRole,
    mergeInviteDefaults: (payload, agentMessage, humanRole) => ({ ...(payload ?? {}), ...(humanRole ? { humanRole } : {}), ...(agentMessage ? { agentMessage } : {}) }),
    companyInviteExpiresAt: () => new Date(NOW.getTime() + 72 * 3600 * 1000),
    INVITE_TOKEN_MAX_RETRIES: 3,
    createInviteToken: () => `pcp_invite_${rows + 1}`,
    db,
    invites: { name: "invites" },
    hashToken: (token) => `sha256:${token}`,
    isInviteTokenHashCollisionError: () => false,
    logActivity: vi.fn(async (_db, row) => { activity.push(row); }),
    extractInviteHumanRole: (invite) => invite.defaultsPayload?.humanRole ?? null,
    getInviteCompanyBranding: async () => ({ name: "Smoke Co" }),
    toInviteSummaryResponse: (_req, token) => ({ invitePath: `/invite/${token}`, inviteUrl: null, onboardingTextPath: null, onboardingTextUrl: null, inviteMessage: null }),
    opts: { authPublicBaseUrl: null },
  };
  new Function(...Object.keys(names), `${createText}\n${ROUTES}`)(...Object.values(names));
  /** Runs one route as `who` with `body`; returns the response, or the error the core's handler would turn into one. */
  const call = async (route, who, body = {}) => {
    const res = { statusCode: 200, body: undefined, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    try {
      await routes[route]({ actor: typeof who === "string" ? PEOPLE[who] : who, params: { companyId: C }, body, method: "POST" }, res);
      return { res };
    } catch (error) {
      return { error, res };
    }
  };
  return { call, inserted, activity, asked, access };
}
const patchedText = () => applyToText(CREATE, entry).text;

/** Runs the same request against the patched text and the core's, and returns both outcomes. */
async function both(route, who, body) {
  const patched = build(patchedText());
  const core = build(CREATE);
  const a = { ...(await patched.call(route, who, body)), ...patched };
  const b = { ...(await core.call(route, who, body)), ...core };
  return { patched: a, core: b };
}

describe("agent-invite-needs-agents-create", () => {
  it("runs on the core 2026.1117.0 texts recorded above, unedited", async () => {
    for (const fixture of Object.values(FIXTURES)) {
      const bytes = await bytesOf(fixture);
      expect(bytes.length, fixture.name).toBe(fixture.length);
      expect(createHash("sha256").update(bytes).digest("hex"), fixture.name).toBe(fixture.sha256);
    }
    // The request schema's default is "both" (@paperclipai/shared validators/access.js): an invite that names no join
    // type lets an agent join. The core's operator role, unpatched, holds agents:create.
    expect(grantsForHumanRole("operator").map((grant) => grant.permissionKey)).toContain("agents:create");
  });

  it("is a standing operator-setup patch, once, idempotent, in the section after the other operator-setup entries", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual([FILE]);
    expect(PATCHES.indexOf(entry)).toBe(PATCHES.indexOf(entryOf("operator-setup-cleanup")) + 1);
    expect(countMatches(CREATE, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(CREATE, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("every routes/access.js entry matches its count on the file's regions together, in PATCHES order", () => {
    let text = CREATE + ROUTES + JOIN;
    for (const patch of PATCHES.filter((p) => p.files.includes(FILE))) {
      const { text: next, count } = applyToText(text, patch);
      expect(count, patch.id).toBe(patch.expect);
      text = next;
    }
    expect(text.split(MARKER).length - 1).toBe(1);
  });

  it("an operator's invitation that lets an agent join (\"agent\", \"both\", or none named) is refused, and nothing is created", async () => {
    for (const body of [{ allowedJoinTypes: "agent" }, { allowedJoinTypes: "both" }, { allowedJoinTypes: "both", humanRole: "operator" }, {}]) {
      const run = build(patchedText());
      const { error, res } = await run.call(INVITE, "operator", body);
      const { inserted, activity, asked } = run;
      expect(error, JSON.stringify(body)).toMatchObject(REFUSAL);
      expect(error).toBeInstanceOf(HttpError);
      expect(res.body).toBeUndefined();
      expect(inserted).toEqual([]);
      expect(activity).toEqual([]);
      expect(asked).toEqual([{ actor: PEOPLE.operator, action: "agents:create", resource: { type: "company", companyId: C } }]);
    }
  });

  it("the OpenClaw invite prompt (an agent invitation) is refused to an operator, and nothing is created", async () => {
    const run = build(patchedText());
    const { error, res } = await run.call(OPENCLAW, "operator", { agentMessage: "join us" });
    expect(error).toMatchObject(REFUSAL);
    expect(res.body).toBeUndefined();
    expect(run.inserted).toEqual([]);
    expect(run.activity).toEqual([]);
  });

  it("without the entry the core lets an operator create an agent invitation on both routes (the hole)", async () => {
    for (const [route, body] of [[INVITE, { allowedJoinTypes: "agent" }], [INVITE, { allowedJoinTypes: "both" }], [OPENCLAW, {}]]) {
      const core = build(CREATE);
      const { error, res } = await core.call(route, "operator", body);
      expect(error, route).toBeUndefined();
      expect(res.statusCode).toBe(201);
      expect(core.inserted).toHaveLength(1);
      expect(core.inserted[0]).toMatchObject({ companyId: C, invitedByUserId: "u-op", allowedJoinTypes: body.allowedJoinTypes ?? "agent" });
    }
  });

  it("an operator's invitation of people (\"human\") is the core's, with no decision asked", async () => {
    for (const body of [{ allowedJoinTypes: "human" }, { allowedJoinTypes: "human", humanRole: "operator" }, { allowedJoinTypes: "human", humanRole: "viewer" }]) {
      const { patched, core } = await both(INVITE, "operator", body);
      expect(patched.error, JSON.stringify(body)).toBeUndefined();
      expect(patched.res.statusCode).toBe(201);
      expect(patched.res.body).toEqual(core.res.body);
      expect(patched.inserted).toEqual(core.inserted);
      expect(patched.activity).toEqual(core.activity);
      expect(patched.asked).toEqual([]);
    }
    // The core's own refusal of a role whose grants the operator lacks is unchanged too.
    const { patched, core } = await both(INVITE, "operator", { allowedJoinTypes: "human", humanRole: "admin" });
    expect(patched.error).toMatchObject({ status: 403, message: "Permission denied" });
    expect(patched.error).toEqual(core.error);
    expect(patched.inserted).toEqual([]);
  });

  it("an owner, admin, instance admin, the local board and an operator given agents:create invite agents as before", async () => {
    for (const who of ALLOWED_AS_BEFORE) {
      for (const [route, body] of [[INVITE, { allowedJoinTypes: "agent" }], [INVITE, { allowedJoinTypes: "both" }], [INVITE, { allowedJoinTypes: "human" }], [OPENCLAW, {}]]) {
        const label = `${who} ${route} ${JSON.stringify(body)}`;
        const { patched, core } = await both(route, who, body);
        expect(patched.error, label).toBeUndefined();
        expect(patched.res.statusCode, label).toBe(201);
        expect(patched.res.body, label).toEqual(core.res.body);
        expect(patched.inserted, label).toEqual(core.inserted);
        expect(patched.activity, label).toEqual(core.activity);
      }
    }
  });

  it("an agent creates invitations as before, with no decision asked", async () => {
    for (const [route, body] of [[INVITE, { allowedJoinTypes: "agent" }], [INVITE, { allowedJoinTypes: "both" }], [INVITE, {}], [OPENCLAW, {}]]) {
      const { patched, core } = await both(route, CEO, body);
      expect(patched.error, route).toBeUndefined();
      expect(patched.res.statusCode).toBe(201);
      expect(patched.res.body).toEqual(core.res.body);
      expect(patched.inserted).toEqual(core.inserted);
      expect(patched.asked).toEqual([]);
    }
  });

  it("the core's own checks come first: a person without users:invite is the core's refusal, with no decision asked", async () => {
    for (const route of [INVITE, OPENCLAW]) {
      const { patched, core } = await both(route, "viewer", { allowedJoinTypes: "agent" });
      expect(patched.error, route).toMatchObject({ status: 403, message: "Permission denied" });
      expect(patched.error).toEqual(core.error);
      expect(patched.asked).toEqual([]);
      expect(patched.inserted).toEqual([]);
    }
  });

  it("differs from the core only by the inserted check and the marker, at the start of createCompanyInviteForCompany", () => {
    const after = patchedText();
    const beforeLines = CREATE.split("\n");
    const added = [];
    let i = 0;
    for (const line of after.split("\n")) {
      if (i < beforeLines.length && line === beforeLines[i]) i++;
      else added.push(line);
    }
    expect(i).toBe(beforeLines.length);
    expect(added).toHaveLength(3);
    expect(added[0]).toContain(MARKER);
    // The function's first three lines are the insertion, then the core's first statement.
    const fn = after.slice(after.indexOf("    async function createCompanyInviteForCompany(input) {\n")).split("\n");
    expect(fn.slice(1, 4)).toEqual(added);
    expect(fn[1]).toBe(`        /* ${MARKER} (docs/groups.md) */`);
    expect(fn[4]).toMatch(/^ {8}const normalizedAgentMessage = /);
  });

  it("is checked by the Dockerfile: its one marker in routes/access.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/routes/access.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/routes/access.js");
  });
});
