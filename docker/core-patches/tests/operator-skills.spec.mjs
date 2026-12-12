import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// The company skills entries of "Operators do not set up agents" (patches.mjs), one `describe` per entry.
//
// Core 2026.1117.0 (ghcr.io/paperclipai/paperclip:2026.1117.0, /app/server/dist), byte-exact, nothing edited:
// routes/company-skills.js, assertCanMutateCompanySkills from the newline before it to the newline after its
// closing brace (:155-195), regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/routes/company-skills.js bs=1 skip=8264 count=1917 status=none' > tests/fixtures/operator-skills-route-2026.1117.0.js
// The first test checks its sha256, so a hand edit is noticed.
const FIXTURE = { name: "operator-skills-route-2026.1117.0.js", length: 1917, sha256: "624dfaf0124414116e7eb4ba1708089300f5a65539cfd9561be6c3d5d428592d" };
const ROUTE = await readFile(path.join(HERE, "fixtures", FIXTURE.name), "utf8");

const STANDING = "KyoubeAI role boundaries: operators don't set up agents";
const entryOf = (id) => PATCHES.find((patch) => patch.id === id);
const REMEDIATION = "Ask an owner or admin of the company.";
const C = "11111111-1111-4111-8111-111111111111";
const OTHER = "44444444-4444-4444-8444-444444444444";

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
const forbidden = (message = "Forbidden", details) => new HttpError(403, message, details);
const unauthorized = (message = "Unauthorized") => new HttpError(401, message);

/** The people the core's board decision treats differently; `grants` is what hasPermission finds for them. */
const PEOPLE = {
  owner: { type: "board", source: "session", userId: "u-owner", grants: ["skills:create"] },
  admin: { type: "board", source: "session", userId: "u-admin", grants: ["skills:create"] },
  instanceAdmin: { type: "board", source: "session", userId: "u-root", isInstanceAdmin: true, grants: [] },
  local: { type: "board", source: "local_implicit", userId: "local-board", grants: [] },
  operator: { type: "board", source: "session", userId: "u-op", grants: [] },
  operatorSkills: { type: "board", source: "session", userId: "u-op2", grants: ["skills:create"] },
  agent: { type: "agent", agentId: "a1", companyId: C },
};
const REFUSED_ACTIONS = ["skills.create", "skills.edit", "skills.import", "skills.install", "skills.remove", "skills.reset", "skills.update"];

describe("skill-changes-need-skills-create", () => {
  const entry = entryOf("skill-changes-need-skills-create");
  const FILE = "server/dist/routes/company-skills.js";
  const MARKER = "kyoube-operator-setup:skills";
  const MESSAGE = "Changing company skills requires permission to create skills";
  const patchedText = () => applyToText(ROUTE, entry).text;

  /** Runs `text`'s assertCanMutateCompanySkills against stand-ins; the platform decision's answer is `platform`. */
  async function run(text, who, action, { companyId = C, platform = { allowed: true } } = {}) {
    const asked = [];
    const policy = vi.fn(async () => ({ allowed: true }));
    const scope = {
      unauthorized,
      forbidden,
      assertCompanyAccess: () => {},
      accessService: () => ({
        decide: async () => platform,
        hasPermission: async (company, principalType, principalId, key) => {
          asked.push({ company, principalType, principalId, key });
          const person = Object.values(PEOPLE).find((candidate) => candidate.userId === principalId);
          return Boolean(person?.grants.includes(key));
        },
      }),
      companySkillPolicyService: () => ({ evaluate: policy }),
      skillPolicyPrincipal: async () => ({}),
      toSkillPolicyDenialResponse: () => ({ code: "policy" }),
      db: {},
    };
    const assertCan = new Function(...Object.keys(scope), `return (${text.trim()});`)(...Object.values(scope));
    let error = null;
    try {
      await assertCan({ actor: typeof who === "string" ? PEOPLE[who] : who }, companyId, action, {});
    } catch (caught) {
      error = caught;
    }
    return { error, asked, policy };
  }

  it("runs on the core 2026.1117.0 text recorded above, unedited", () => {
    expect(Buffer.byteLength(ROUTE)).toBe(FIXTURE.length);
    expect(createHash("sha256").update(ROUTE).digest("hex")).toBe(FIXTURE.sha256);
  });

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual([FILE]);
    expect(PATCHES.filter((patch) => patch.files.includes(FILE))).toEqual([entry]);
    expect(countMatches(ROUTE, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(ROUTE, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("sits after the core's own platform decision and before the company policy", () => {
    const patched = patchedText();
    const at = (needle) => patched.indexOf(needle);
    expect(at('"skill_actor_restricted"')).toBeGreaterThan(-1);
    expect(at(MARKER)).toBeGreaterThan(at('"skill_actor_restricted"'));
    expect(at(MARKER)).toBeLessThan(at("const resolvedResource"));
    expect(at("const resolvedResource")).toBeLessThan(at("evaluate({"));
  });

  it("refuses an operator for each of the seven actions, with the code and remediation, before the company policy", async () => {
    for (const action of REFUSED_ACTIONS) {
      const { error, policy, asked } = await run(patchedText(), "operator", action);
      expect(error, action).toMatchObject({ status: 403, message: MESSAGE, details: { code: "skill_change_skills_create_required", remediation: REMEDIATION } });
      expect(policy, action).not.toHaveBeenCalled();
      expect(asked, action).toEqual([{ company: C, principalType: "user", principalId: "u-op", key: "skills:create" }]);
    }
  });

  it("lets an operator test a skill, and asks nothing for it", async () => {
    const { error, policy, asked } = await run(patchedText(), "operator", "skills.test");
    expect(error).toBeNull();
    expect(policy).toHaveBeenCalledTimes(1);
    expect(asked).toEqual([]);
  });

  it("an owner, admin, instance admin and the local board pass every action; so does a person holding skills:create", async () => {
    for (const who of ["owner", "admin", "instanceAdmin", "local", "operatorSkills"]) {
      for (const action of [...REFUSED_ACTIONS, "skills.test"]) {
        const { error, policy } = await run(patchedText(), who, action);
        expect(error, `${who} ${action}`).toBeNull();
        expect(policy, `${who} ${action}`).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("an instance admin and the local board are not asked for the grant", async () => {
    for (const who of ["instanceAdmin", "local"]) {
      expect((await run(patchedText(), who, "skills.create")).asked, who).toEqual([]);
    }
  });

  it("asks for the target company", async () => {
    const { asked } = await run(patchedText(), "operator", "skills.edit", { companyId: OTHER });
    expect(asked[0].company).toBe(OTHER);
  });

  it("an agent goes through the core's path unchanged, and the core's own refusals keep their codes", async () => {
    for (const action of [...REFUSED_ACTIONS, "skills.test"]) {
      const patched = await run(patchedText(), "agent", action);
      const core = await run(ROUTE, "agent", action);
      expect(patched.error).toBeNull();
      expect(patched.asked).toEqual([]);
      expect(patched.error).toEqual(core.error);
    }
    const other = { ...PEOPLE.agent, companyId: OTHER };
    expect((await run(patchedText(), other, "skills.create")).error.details.code).toBe("skill_company_boundary_denied");
    const denied = { allowed: false, reason: "deny_company_boundary", explanation: "no" };
    expect((await run(patchedText(), "operator", "skills.create", { platform: denied })).error.details.code).toBe("skill_company_boundary_denied");
    const restricted = { allowed: false, reason: "deny_other", explanation: "no" };
    expect((await run(patchedText(), "operator", "skills.create", { platform: restricted })).error.details.code).toBe("skill_actor_restricted");
    expect((await run(patchedText(), { type: "none" }, "skills.create")).error.status).toBe(401);
  });

  it("without the entry the core lets an operator change skills (the hole the entry closes)", async () => {
    for (const action of REFUSED_ACTIONS) expect((await run(ROUTE, "operator", action)).error, action).toBeNull();
  });

  it("differs from the core's text only by the inserted check and the marker", () => {
    const after = patchedText();
    const start = after.lastIndexOf("\n", after.indexOf(`/* ${MARKER}`)) + 1;
    const end = after.indexOf("const resolvedResource");
    const end0 = after.lastIndexOf("\n", end) + 1;
    expect(after.slice(0, start) + after.slice(end0)).toBe(ROUTE);
  });

  it("is checked by the Dockerfile: its one marker in routes/company-skills.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/routes/company-skills.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/routes/company-skills.js");
  });
});

// Core 2026.1207.0 (ghcr.io/paperclipai/paperclip:2026.1207.0, /app/server/dist), byte-exact, nothing edited:
// routes/mcp-skills.js, mcpSkillsRoutes from `function` (after `export `) to the newline after its closing
// brace, regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1207.0 -c 'dd if=/app/server/dist/routes/mcp-skills.js bs=1 skip=1078 count=5615 status=none' > tests/fixtures/operator-mcp-skills-routes-2026.1207.0.js
const MCP_FIXTURE = { name: "operator-mcp-skills-routes-2026.1207.0.js", length: 5615, sha256: "ac278defd1a2c534da540f06c42cded8c4b86553a3e2b81fd7f92dfa86db1671" };
const MCP_ROUTES = await readFile(path.join(HERE, "fixtures", MCP_FIXTURE.name), "utf8");

describe("mcp-skill-review-needs-skills-create", () => {
  const entry = entryOf("mcp-skill-review-needs-skills-create");
  const FILE = "server/dist/routes/mcp-skills.js";
  const MARKER = "kyoube-operator-setup:mcp-skills";
  // The refusal skill-changes-need-skills-create gives, word for word.
  const MESSAGE = "Changing company skills requires permission to create skills";
  const SKILL = "22222222-2222-4222-8222-222222222222";
  const ROUTE_PATHS = {
    approve: "/companies/:companyId/mcp-skills/:skillId/approve",
    decline: "/companies/:companyId/mcp-skills/:skillId/decline",
  };
  const patchedText = () => applyToText(MCP_ROUTES, entry).text;

  /**
   * Builds `text`'s router against stand-ins and calls the approve or decline handler as `who`; the platform
   * decision answers `platform` and the company skill policy `policyAnswer`.
   */
  async function run(text, who, route, { companyId = C, platform = { allowed: false, reason: "deny_no_grant", explanation: "Missing permission: skills:create or skills:suggest-changes." }, policyAnswer = { allowed: true } } = {}) {
    const asked = [];
    const handlers = new Map();
    const record = (method) => (routePath, ...stack) => handlers.set(`${method} ${routePath}`, stack.at(-1));
    const policy = vi.fn(async () => policyAnswer);
    const skills = {
      list: vi.fn(),
      get: vi.fn(async (company, id) => ({ id, companyId: company, connectionId: "conn-1" })),
      approve: vi.fn(async (company, id) => ({ id, status: "approved" })),
      decline: vi.fn(async (company, id) => ({ id, status: "declined" })),
    };
    const scope = {
      Router: () => ({ get: record("GET"), post: record("POST") }),
      validate: () => () => {},
      approveCompanyMcpSkillSchema: {},
      mcpSkillFileQuerySchema: {},
      uuidSchema: { safeParse: (value) => ({ success: /^[0-9a-f-]{36}$/.test(String(value)) }) },
      sendGatewayError: () => false,
      ToolGatewayHttpError: class extends Error {},
      assertBoard: (req) => {
        if (req.actor.type !== "board") throw forbidden("Board access required");
      },
      assertCompanyAccess: () => {},
      forbidden,
      accessService: () => ({
        decide: async () => platform,
        hasPermission: async (company, principalType, principalId, key) => {
          asked.push({ company, principalType, principalId, key });
          const person = Object.values(PEOPLE).find((candidate) => candidate.userId === principalId);
          return Boolean(person?.grants.includes(key));
        },
      }),
      companySkillPolicyService: () => ({ evaluate: policy }),
      mcpSkillsService: () => skills,
      toCompanyMcpSkill: (row) => row,
    };
    const routes = new Function(...Object.keys(scope), `return (${text.trim()});`)(...Object.values(scope));
    routes({}, {});
    const handler = handlers.get(`POST ${ROUTE_PATHS[route]}`);
    const res = { json: vi.fn(), status: vi.fn(() => res), setHeader: vi.fn() };
    let error = null;
    try {
      await handler({ actor: typeof who === "string" ? PEOPLE[who] : who, params: { companyId, skillId: SKILL }, body: { manifestDigest: "d1" } }, res);
    } catch (caught) {
      error = caught;
    }
    return { error, asked, policy, skills, res };
  }

  it("runs on the core 2026.1207.0 text recorded above, unedited", () => {
    expect(Buffer.byteLength(MCP_ROUTES)).toBe(MCP_FIXTURE.length);
    expect(createHash("sha256").update(MCP_ROUTES).digest("hex")).toBe(MCP_FIXTURE.sha256);
  });

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual([FILE]);
    expect(PATCHES.filter((patch) => patch.files.includes(FILE))).toEqual([entry]);
    expect(countMatches(MCP_ROUTES, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(MCP_ROUTES, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("sits in assertCanReview, after the core's own platform decision and before the company policy", () => {
    const patched = patchedText();
    const at = (needle) => patched.indexOf(needle);
    expect(at("async function assertCanReview(")).toBeGreaterThan(-1);
    expect(at('"skill_actor_restricted"')).toBeGreaterThan(at("async function assertCanReview("));
    expect(at(MARKER)).toBeGreaterThan(at('"skill_actor_restricted"'));
    expect(at(MARKER)).toBeLessThan(at("companySkillPolicyService(db).evaluate({"));
    // Both review routes call it before they change the skill.
    for (const [route, routePath] of Object.entries(ROUTE_PATHS)) {
      const handler = patched.slice(at(routePath));
      expect(handler.indexOf("await assertCanReview("), route).toBeGreaterThan(-1);
      expect(handler.indexOf("await assertCanReview("), route).toBeLessThan(handler.indexOf(`await skills.${route}(`));
    }
  });

  it("refuses an operator approving or declining a connected app's skill, with the skills refusal's status, wording, code and remediation, before the policy and the change", async () => {
    for (const route of ["approve", "decline"]) {
      const { error, policy, skills, asked } = await run(patchedText(), "operator", route);
      expect(error, route).toMatchObject({ status: 403, message: MESSAGE, details: { code: "skill_change_skills_create_required", remediation: REMEDIATION } });
      expect(policy, route).not.toHaveBeenCalled();
      expect(skills.approve, route).not.toHaveBeenCalled();
      expect(skills.decline, route).not.toHaveBeenCalled();
      expect(asked, route).toEqual([{ company: C, principalType: "user", principalId: "u-op", key: "skills:create" }]);
    }
  });

  it("an owner, admin, instance admin and the local board approve and decline; so does a person holding skills:create", async () => {
    for (const who of ["owner", "admin", "instanceAdmin", "local", "operatorSkills"]) {
      for (const route of ["approve", "decline"]) {
        // The core lets an owner or admin through its platform decision (allow_direct_change); the others as it decides.
        const platform = ["owner", "admin", "operatorSkills"].includes(who) ? { allowed: true, reason: "allow_direct_change" } : undefined;
        const { error, policy, skills, res } = await run(patchedText(), who, route, platform ? { platform } : {});
        expect(error, `${who} ${route}`).toBeNull();
        expect(policy, `${who} ${route}`).toHaveBeenCalledTimes(1);
        expect(skills[route], `${who} ${route}`).toHaveBeenCalledTimes(1);
        expect(res.json, `${who} ${route}`).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("an instance admin and the local board are not asked for the grant", async () => {
    for (const who of ["instanceAdmin", "local"]) {
      for (const route of ["approve", "decline"]) expect((await run(patchedText(), who, route)).asked, `${who} ${route}`).toEqual([]);
    }
  });

  it("asks for the target company", async () => {
    const { asked } = await run(patchedText(), "operator", "decline", { companyId: OTHER });
    expect(asked[0].company).toBe(OTHER);
  });

  it("the core's own refusals keep their codes: the platform's restriction, the company policy and an agent", async () => {
    const restricted = { allowed: false, reason: "deny_other", explanation: "no" };
    expect((await run(patchedText(), "operator", "approve", { platform: restricted })).error.details.code).toBe("skill_actor_restricted");
    expect((await run(patchedText(), "owner", "approve", { platform: restricted })).error.details.code).toBe("skill_actor_restricted");
    const denied = { allowed: false, reason: "deny_rule" };
    expect((await run(patchedText(), "owner", "approve", { platform: { allowed: true }, policyAnswer: denied })).error.details.code).toBe("skill_policy_denied");
    for (const route of ["approve", "decline"]) {
      const patched = await run(patchedText(), "agent", route);
      const core = await run(MCP_ROUTES, "agent", route);
      expect(patched.error, route).toEqual(core.error);
      expect(patched.error.message, route).toBe("Board access required");
      expect(patched.asked, route).toEqual([]);
    }
  });

  it("without the entry the core lets an operator approve and decline a connected app's skill (the hole the entry closes)", async () => {
    for (const route of ["approve", "decline"]) {
      const { error, skills } = await run(MCP_ROUTES, "operator", route);
      expect(error, route).toBeNull();
      expect(skills[route], route).toHaveBeenCalledTimes(1);
    }
  });

  it("differs from the core's text only by the inserted check and the marker", () => {
    const after = patchedText();
    const start = after.lastIndexOf("\n", after.indexOf(`/* ${MARKER}`)) + 1;
    const end = after.indexOf("const decision = await companySkillPolicyService(db).evaluate({");
    const end0 = after.lastIndexOf("\n", end) + 1;
    expect(after.slice(0, start) + after.slice(end0)).toBe(MCP_ROUTES);
  });

  it("is checked by the Dockerfile: its one marker in routes/mcp-skills.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/routes/mcp-skills.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/routes/mcp-skills.js");
  });
});
