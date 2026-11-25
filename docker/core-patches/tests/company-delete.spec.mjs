import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// Core 2026.1117.0 (ghcr.io/paperclipai/paperclip:2026.1117.0, /app/server/dist), byte-exact, nothing
// edited. The company routes are the whole file, shared with tests/visibility-import.spec.mjs; each other
// fixture is a slice, regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/<file> bs=1 skip=<offset> count=<length> status=none' > tests/fixtures/<name>
// The first test checks each one's sha256, so a hand edit is noticed.
const FIXTURES = {
  // routes/companies.js, the whole file: the delete route, :1183-1193.
  routes: { name: "visibility-import-routes-2026.1117.0.js", file: "routes/companies.js", offset: 0, length: 67593, sha256: "3301a605a97e931be6a8eb4924375f7bf28c7b3028ae4ceb67abbcf148e5c204" },
  // routes/authz.js: assertCompanyAccess, the core's first check on the route (:145-179).
  authz: { name: "company-delete-authz-2026.1117.0.js", file: "routes/authz.js", offset: 7469, length: 2021, sha256: "7b65e08ce1b27b3b3e3ac1418e740e3f0d098693f28a388c287b68b735562023" },
  // routes/company-skill-policy.js: assertCanAdministerPolicy (:39-56), the check the patch copies.
  skillPolicy: { name: "company-delete-skill-policy-2026.1117.0.js", file: "routes/company-skill-policy.js", offset: 1646, length: 844, sha256: "61107c4cab3eec22a7725ba747d755b863f1926c172750e05cb300ed26d7dbe8" },
  // routes/access.js: assertCompanyPermission (:2329-2346), which member and role changes ask.
  permission: { name: "company-delete-access-permission-2026.1117.0.js", file: "routes/access.js", offset: 99791, length: 750, sha256: "0d32acbc6f6904ff62b250475270b916b7e9c74c46076a8ff8b7764743b21f0e" },
  // routes/access.js: the head of PATCH …/members/:memberId/role-and-grants (:3515-3522), a role change.
  role: { name: "company-delete-access-role-2026.1117.0.js", file: "routes/access.js", offset: 152583, length: 568, sha256: "39d1a1e355c1b86233f169cbd21a2f253135881a7644f626a704c71fc2bc7048" },
  // services/company-member-roles.js: grantsForHumanRole (:14-67), each role's default grants.
  roles: { name: "company-delete-member-roles-2026.1117.0.js", file: "services/company-member-roles.js", offset: 318, length: 2974, sha256: "dddcd6dc9bf5eb941069450577c11e156d03247482cae83217bf9072c8212aca" },
};
const text = async ({ name }) => readFile(path.join(HERE, "fixtures", name), "utf8");
const ROUTES = await text(FIXTURES.routes);
const AUTHZ = await text(FIXTURES.authz);
const SKILL_POLICY = await text(FIXTURES.skillPolicy);
const PERMISSION = await text(FIXTURES.permission);
const ROLE = await text(FIXTURES.role);
const ROLES = await text(FIXTURES.roles);

const entry = PATCHES.find((patch) => patch.id === "company-delete-owner-only");
const MARKER = "kyoube-company-delete";
const C = "11111111-1111-4111-8111-111111111111";

/** The statements of the delete route in `routes`, between its opening and its closing `});`. */
function deleteHandler(routes) {
  const open = '    router.delete("/:companyId", async (req, res) => {\n';
  const start = routes.indexOf(open);
  const end = routes.indexOf("\n    });\n    return router;\n}", start);
  if (start < 0 || end < 0) throw new Error("no delete route");
  return routes.slice(start + open.length, end);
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

/** The core's assertCompanyAccess from the slice, with what it calls in reach. */
const assertCompanyAccess = new Function(
  "assertAuthenticated", "forbidden", "throwOrShadowResponsibleUserCompanyAccessDeny",
  `${AUTHZ.replace(/^export /, "")}\nreturn assertCompanyAccess;`,
)(
  (req) => { if (req.actor.type === "none") throw new HttpError(401, "Unauthorized"); },
  forbidden,
  () => { throw new Error("not reached: no actor here acts for a responsible user"); },
);
/** The core's assertBoard (routes/authz.js:107-111): a non-board actor gets the board-only refusal. */
const assertBoard = (req) => { if (req.actor.type !== "board") throw forbidden("Board access required", { code: "board_access_required" }); };

/**
 * Runs the delete route's statements from `routes` for `actor`, with the core's checks above and stand-ins
 * for the rest: `canUser` answers the core's decision for a person's grant, and svc.remove records the delete.
 */
async function del(routes, actor, canUser = async () => false) {
  const removed = [];
  const answered = [];
  const access = { canUser: vi.fn(canUser) };
  const scope = {
    req: { actor, params: { companyId: C }, method: "DELETE" },
    res: { json: (value) => answered.push([200, value]), status: (code) => ({ json: (value) => answered.push([code, value]) }) },
    assertCompanyAccess,
    assertBoard,
    access,
    forbidden,
    svc: { remove: async (id) => { removed.push(id); return { id }; } },
  };
  const run = new Function(...Object.keys(scope), `return (async () => {\n${deleteHandler(routes)}\n})();`);
  let error = null;
  try {
    await run(...Object.values(scope));
  } catch (caught) {
    error = caught;
  }
  return { removed, answered, error, asked: access.canUser.mock.calls };
}

const PATCHED = () => applyToText(ROUTES, entry).text;
const person = (userId, membershipRole, extra = {}) => ({
  type: "board", source: "session", userId, isInstanceAdmin: false, companyIds: [C],
  memberships: [{ companyId: C, status: "active", membershipRole }], ...extra,
});
/** The core's decision as the role defaults give it: users:manage_permissions for the owner only. */
const defaults = { owner: "u-owner" };
const decision = async (companyId, userId, key) => companyId === C && key === "users:manage_permissions" && userId === defaults.owner;

describe("company-delete-owner-only", () => {
  it("runs on the core 2026.1117.0 files recorded above, unedited", async () => {
    for (const fixture of Object.values(FIXTURES)) {
      const bytes = await readFile(path.join(HERE, "fixtures", fixture.name));
      expect(bytes.length, fixture.name).toBe(fixture.length);
      expect(createHash("sha256").update(bytes).digest("hex"), fixture.name).toBe(fixture.sha256);
    }
  });

  it("is a standing KyoubeAI patch on the delete route alone: once, after assertBoard, before svc.remove, importing nothing, and a second apply matches nothing", () => {
    expect(entry.standing).toBe("KyoubeAI role boundaries: only company administrators delete a company");
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/routes/companies.js"]);
    expect(countMatches(ROUTES, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(ROUTES, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(deleteHandler(patched)).toBe(
      "        const companyId = req.params.companyId;\n" +
      "        assertCompanyAccess(req, companyId);\n" +
      "        assertBoard(req);\n" +
      `        /* ${MARKER} (SECURITY.md) */ if (!(req.actor.source === "local_implicit" || req.actor.isInstanceAdmin || await access.canUser(companyId, req.actor.userId, "users:manage_permissions"))) throw forbidden("Company deletion requires company administration authority", { code: "company_delete_admin_required", remediation: "Ask a company owner or an instance admin to delete the company." });\n` +
      "        const company = await svc.remove(companyId);\n" +
      "        if (!company) {\n" +
      '            res.status(404).json({ error: "Company not found" });\n' +
      "            return;\n" +
      "        }\n" +
      "        res.json({ ok: true });",
    );
    // Nothing else in the file changes: the archive route keeps the core's own checks.
    expect(patched.replace(/ *\/\* kyoube-company-delete[^\n]*\n/, "")).toBe(ROUTES);
    // What the check uses is in the route factory's scope: the core's access service and its 403.
    expect(ROUTES).toContain("    const access = accessService(db);\n");
    expect(ROUTES).toMatch(/^import \{ badRequest, conflict, forbidden, notFound, unprocessable \} from "\.\.\/errors\.js";$/m);
  });

  it("asks what the core asks before a person administers a company's policies and members, which by default only an owner passes", () => {
    // The skill policy's administration check, for a person: the local board or an instance admin, or the grant.
    expect(SKILL_POLICY).toContain('            if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin)\n                return;\n            if (await access.canUser(companyId, req.actor.userId, "users:manage_permissions"))\n                return;\n');
    // Changing a member's role asks the same grant, through access.canUser for a person.
    expect(ROLE).toContain('await assertCompanyPermission(req, companyId, "users:manage_permissions");');
    expect(PERMISSION).toContain("const allowed = await access.canUser(companyId, req.actor.userId, permissionKey);");
    // Of the four roles, only the owner gets the grant by default; an owner can give it to anyone.
    const grantsForHumanRole = new Function(`${ROLES.replace(/^export /, "")}\nreturn grantsForHumanRole;`)();
    const holders = ["owner", "admin", "operator", "viewer"].filter((role) => grantsForHumanRole(role).some((grant) => grant.permissionKey === "users:manage_permissions"));
    expect(holders).toEqual(["owner"]);
  });

  it("lets an owner delete the company, after asking the core's decision for the grant in that company", async () => {
    const { removed, answered, error, asked } = await del(PATCHED(), person("u-owner", "owner"), decision);
    expect(error).toBeNull();
    expect(removed).toEqual([C]);
    expect(answered).toEqual([[200, { ok: true }]]);
    expect(asked).toEqual([[C, "u-owner", "users:manage_permissions"]]);
  });

  it("refuses an operator, and an admin without the grant, with the core's 403 shape, and removes nothing; the core alone let them delete", async () => {
    for (const [userId, role] of [["u-operator", "operator"], ["u-admin", "admin"]]) {
      const before = await del(ROUTES, person(userId, role), decision);
      expect([before.error, before.removed], role).toEqual([null, [C]]);
      const { removed, answered, error, asked } = await del(PATCHED(), person(userId, role), decision);
      expect(error, role).toBeInstanceOf(HttpError);
      expect({ status: error.status, message: error.message, details: error.details }, role).toEqual({
        status: 403,
        message: "Company deletion requires company administration authority",
        details: { code: "company_delete_admin_required", remediation: "Ask a company owner or an instance admin to delete the company." },
      });
      expect([removed, answered], role).toEqual([[], []]);
      expect(asked, role).toEqual([[C, userId, "users:manage_permissions"]]);
    }
  });

  it("lets a person an owner gave the grant delete, as the core lets them manage members", async () => {
    const { removed, error } = await del(PATCHED(), person("u-operator", "operator"), async (_c, userId) => userId === "u-operator");
    expect([error, removed]).toEqual([null, [C]]);
  });

  it("refuses a viewer exactly as the core does, before the grant is asked", async () => {
    const viewer = person("u-viewer", "viewer");
    const before = await del(ROUTES, viewer, decision);
    const after = await del(PATCHED(), viewer, decision);
    expect(after.error.message).toBe("Viewer access is read-only");
    expect(after.error.status).toBe(403);
    expect([after.error.message, after.removed, after.asked]).toEqual([before.error.message, [], []]);
  });

  it("lets an instance admin who is a member of the company, in any role, and the local board delete without asking the grant", async () => {
    // The core builds a person's companyIds and memberships from the same active memberships, for a
    // session (middleware/auth.js:78-86, :205-219) and a board key (services/board-auth.js:55-85) alike;
    // assertCompanyAccess skips the role check for an instance admin, a viewer's included.
    for (const actor of [
      ...["owner", "admin", "operator", "viewer"].map((role) => person("u-admin-instance", role, { isInstanceAdmin: true })),
      // The core's local actor (middleware/auth.js:147-156): no companies, passed by its source.
      { type: "board", source: "local_implicit", userId: "local-board", userName: "Local Board", userEmail: null, isInstanceAdmin: true },
    ]) {
      const label = `${actor.source} ${actor.memberships?.[0]?.membershipRole ?? ""}`;
      const { removed, answered, error, asked } = await del(PATCHED(), actor, decision);
      expect([error, removed, answered, asked], label).toEqual([null, [C], [[200, { ok: true }]], []]);
    }
  });

  it("refuses an instance admin who is no member of the company before the patch, as the core does, and removes nothing", async () => {
    const outsider = { type: "board", source: "session", userId: "u-admin-instance", isInstanceAdmin: true, companyIds: [], memberships: [] };
    const before = await del(ROUTES, outsider, decision);
    const after = await del(PATCHED(), outsider, decision);
    expect({ status: after.error.status, message: after.error.message }).toEqual({ status: 403, message: "User does not have access to this company" });
    expect([after.error.message, after.removed, after.answered, after.asked]).toEqual([before.error.message, [], [], []]);
  });

  it("leaves an agent as the core has it: the board-only refusal, nothing removed, no grant asked", async () => {
    for (const agent of [{ type: "agent", agentId: "a1", companyId: C }, { type: "agent", agentId: "a2", companyId: "22222222-2222-4222-8222-222222222222" }]) {
      const before = await del(ROUTES, agent, decision);
      const after = await del(PATCHED(), agent, decision);
      expect([after.error.status, after.error.message, after.removed, after.asked]).toEqual([before.error.status, before.error.message, [], []]);
    }
  });

  it("still parses, and the Dockerfile counts its one marker in routes/companies.js and checks the file parses", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-company-delete-"));
    try {
      const at = path.join(dir, "companies.mjs");
      await writeFile(at, PATCHED());
      await promisify(execFile)(process.execPath, ["--check", at]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`RUN test "$(grep -c '${MARKER}' /app/server/dist/routes/companies.js)" -eq 1 \\\n && cd /app/server && node --check dist/routes/companies.js`);
  });
});
