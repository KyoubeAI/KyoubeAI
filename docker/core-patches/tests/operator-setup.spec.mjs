import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { AGENT_SETUP_KEYS, ONCE_NAME, OPERATOR_KEYS, removeOperatorAgentSetupOnce } from "../operator-setup.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// The operator-setup entries (patches.mjs, "Operators do not set up agents"), one `describe` per entry.
//
// Core 2026.1117.0 (ghcr.io/paperclipai/paperclip:2026.1117.0, /app/server/dist), byte-exact, nothing
// edited. Each first test checks the fixture's length and sha256, so a hand edit is noticed.
//   roles:  services/company-member-roles.js, grantsForHumanRole (:14-67); the fixture
//           company-delete-member-roles-2026.1117.0.js, which tests/company-delete.spec.mjs also uses:
//           docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/services/company-member-roles.js bs=1 skip=318 count=2974 status=none'
//   invite: services/invite-grants.js, humanJoinGrantsFromDefaults (:44-51), from `export function` to its closing brace and newline:
//           docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/services/invite-grants.js bs=1 skip=1818 count=401 status=none' > tests/fixtures/operator-invite-grants-2026.1117.0.js
//   role:   services/access.js, updateMember (:784-842), from `async function` to its closing brace and newline (the file imports `and`, `eq`, `notInArray`, `principalPermissionGrants` and `ensureHumanRoleDefaultGrants`, so the entry adds no import):
//           docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/services/access.js bs=1 skip=44968 count=3237 status=none' > tests/fixtures/operator-update-member-2026.1117.0.js
//   cleanup: services/principal-access-compatibility.js, backfillPrincipalAccessCompatibility's first three lines (:54-56), from `export async function` to the newline after `await db`:
//           docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/services/principal-access-compatibility.js bs=1 skip=2593 count=132 status=none' > tests/fixtures/operator-cleanup-backfill-2026.1117.0.js
const FIXTURES = {
  roles: { name: "company-delete-member-roles-2026.1117.0.js", length: 2974, sha256: "dddcd6dc9bf5eb941069450577c11e156d03247482cae83217bf9072c8212aca" },
  invite: { name: "operator-invite-grants-2026.1117.0.js", length: 401, sha256: "88fc3e6b7ec01679d8f37c3eb8e6827079bbca93b1305ca8974f53ff1fb758dc" },
  role: { name: "operator-update-member-2026.1117.0.js", length: 3237, sha256: "a78bbabf865d6969f0312bbbce93ac79f24f5dc6522cb7601f65734666bfeffb" },
  cleanup: { name: "operator-cleanup-backfill-2026.1117.0.js", length: 132, sha256: "157fd3985f49ea419aa333ae3ab4934cf5708a93b4da7bfe97e47b43b47e1cbc" },
};
const bytesOf = ({ name }) => readFile(path.join(HERE, "fixtures", name));
const ROLES = (await bytesOf(FIXTURES.roles)).toString("utf8");
const INVITE = (await bytesOf(FIXTURES.invite)).toString("utf8");
const UPDATE_MEMBER = (await bytesOf(FIXTURES.role)).toString("utf8");
const BACKFILL = (await bytesOf(FIXTURES.cleanup)).toString("utf8");

const STANDING = "KyoubeAI role boundaries: operators don't set up agents";
const entryOf = (id) => PATCHES.find((patch) => patch.id === id);
const grantOf = (permissionKey) => ({ permissionKey, scope: null });

/** The fixture's functions, run as the core runs them, with `stand-ins` for what they call. */
function load(text, names, standIns = {}) {
  const body = text.replace(/^export /gm, "");
  return new Function(...Object.keys(standIns), `${body}\nreturn { ${names.join(", ")} };`)(...Object.values(standIns));
}
const rolesOf = (text) => load(text, ["grantsForHumanRole"]).grantsForHumanRole;
const inviteOf = (text) =>
  load(text, ["humanJoinGrantsFromDefaults"], {
    grantsForHumanRole: rolesOf(ROLES),
    // The core's grantsFromDefaults (services/invite-grants.js) for a stored list: its grants, copied.
    grantsFromDefaults: (payload) => (payload?.human?.grants ?? []).map((grant) => ({ ...grant })),
  }).humanJoinGrantsFromDefaults;
const keys = (grants) => grants.map((grant) => grant.permissionKey);

describe("AGENT_SETUP_KEYS and OPERATOR_KEYS", () => {
  it("are the spec's lists, in order, and frozen", () => {
    expect(AGENT_SETUP_KEYS).toEqual(["agents:create", "agents:configure", "skills:create", "environments:manage", "tools:admin", "tools:manage_connections", "tools:manage_profiles", "tools:manage_runtime"]);
    expect(OPERATOR_KEYS).toEqual(["users:invite", "tasks:assign", "tools:use", "tools:view_audit", "audit:view_agent_actions", "commentary:view"]);
    expect(Object.isFrozen(AGENT_SETUP_KEYS)).toBe(true);
    expect(Object.isFrozen(OPERATOR_KEYS)).toBe(true);
  });

  it("are the core's fourteen operator grants, split in two", () => {
    expect([...keys(rolesOf(ROLES)("operator"))].sort()).toEqual([...AGENT_SETUP_KEYS, ...OPERATOR_KEYS].sort());
  });
});

describe("operator-defaults-no-agent-setup", () => {
  const entry = entryOf("operator-defaults-no-agent-setup");
  const MARKER = "kyoube-operator-setup:defaults";

  it("runs on the core 2026.1117.0 text recorded above, unedited", async () => {
    const bytes = await bytesOf(FIXTURES.roles);
    expect(bytes.length).toBe(FIXTURES.roles.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURES.roles.sha256);
  });

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/services/company-member-roles.js"]);
    expect(countMatches(ROLES, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(ROLES, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("gives operators the six, in the core's order", () => {
    const { text: patched } = applyToText(ROLES, entry);
    expect(keys(rolesOf(patched)("operator"))).toEqual(["users:invite", "tasks:assign", "tools:use", "tools:view_audit", "audit:view_agent_actions", "commentary:view"]);
    expect(rolesOf(patched)("operator")).toEqual(OPERATOR_KEYS.map(grantOf));
  });

  it("leaves the owner's, the admin's and the viewer's grants as they were", () => {
    const { text: patched } = applyToText(ROLES, entry);
    for (const role of ["owner", "admin", "viewer"]) expect(rolesOf(patched)(role), role).toEqual(rolesOf(ROLES)(role));
    expect(rolesOf(patched)("unknown")).toBeUndefined();
  });

  it("differs only by the removed lines and the marker", () => {
    const { text: patched } = applyToText(ROLES, entry);
    const removed = AGENT_SETUP_KEYS.map((key) => `                { permissionKey: "${key}", scope: null },`);
    const lines = ROLES.split("\n");
    // The eight lines occur in the operator case and, for most of them, in the owner's and admin's; drop them from the operator case only.
    const start = lines.indexOf('        case "operator":');
    const end = lines.indexOf("            ];", start);
    const expected = [
      ...lines.slice(0, start + 1),
      `            /* ${MARKER} (docs/groups.md) */`,
      ...lines.slice(start + 1, end + 1).filter((line) => !removed.includes(line)),
      ...lines.slice(end + 1),
    ];
    expect(patched.split("\n")).toEqual(expected);
  });

  it("is checked by the Dockerfile: its one marker in services/company-member-roles.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/services/company-member-roles.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/services/company-member-roles.js");
  });
});

describe("operator-invite-no-agent-setup", () => {
  const entry = entryOf("operator-invite-no-agent-setup");
  const MARKER = "kyoube-operator-setup:invite";
  const FOURTEEN = [...AGENT_SETUP_KEYS, ...OPERATOR_KEYS].map(grantOf);
  const TWELVE = FOURTEEN.filter((grant) => !["tools:view_audit", "audit:view_agent_actions"].includes(grant.permissionKey)).concat(grantOf("joins:approve"));
  const patchedInvite = () => inviteOf(applyToText(INVITE, entry).text);

  it("runs on the core 2026.1117.0 text recorded above, unedited", async () => {
    const bytes = await bytesOf(FIXTURES.invite);
    expect(bytes.length).toBe(FIXTURES.invite.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURES.invite.sha256);
  });

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/services/invite-grants.js"]);
    expect(countMatches(INVITE, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(INVITE, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("differs only by the marker line and the filter", () => {
    const { text: patched } = applyToText(INVITE, entry);
    const lines = patched.split("\n");
    expect(lines.filter((line) => !line.includes("kyoube-operator-setup")).map((line) => line.replace(/\.filter\(.*\);$/, ";"))).toEqual(INVITE.split("\n"));
  });

  it("gives an operator invited before the update the six, nothing else", () => {
    const patched = patchedInvite();
    expect(inviteOf(INVITE)({ human: { grants: FOURTEEN } }, "operator")).toEqual(FOURTEEN);
    expect(patched({ human: { grants: FOURTEEN } }, "operator")).toEqual(OPERATOR_KEYS.map(grantOf));
    expect(keys(patched({ human: { grants: FOURTEEN } }, "member"))).toEqual([...OPERATOR_KEYS]);
    expect(keys(patched({ human: { grants: FOURTEEN } }, null))).toEqual([...OPERATOR_KEYS]);
  });

  it("leaves an owner's, an admin's and a viewer's invitation as it was", () => {
    const patched = patchedInvite();
    expect(patched({ human: { grants: TWELVE } }, "admin")).toEqual(inviteOf(INVITE)({ human: { grants: TWELVE } }, "admin"));
    expect(keys(patched({ human: { grants: TWELVE } }, "admin"))).toContain("agents:create");
    expect(keys(patched({ human: { grants: TWELVE } }, "owner"))).toContain("agents:configure");
    expect(patched({ human: { grants: [grantOf("commentary:view")] } }, "viewer")).toEqual([grantOf("commentary:view")]);
  });

  it("keeps the rest of an operator's invitation, and still adds commentary:view", () => {
    const patched = patchedInvite();
    expect(keys(patched({ human: { grants: [grantOf("agents:create"), grantOf("tasks:assign")] } }, "operator"))).toEqual(["tasks:assign", "commentary:view"]);
  });

  it("gives an empty or all-setup invitation the role's defaults, as the core does for an empty one", () => {
    const patched = patchedInvite();
    expect(patched({}, "operator")).toEqual(rolesOf(ROLES)("operator"));
    expect(patched({ human: { grants: [] } }, "viewer")).toEqual(rolesOf(ROLES)("viewer"));
    expect(patched({ human: { grants: [grantOf("agents:create")] } }, "operator")).toEqual(rolesOf(ROLES)("operator"));
  });

  it("is checked by the Dockerfile: its one marker in services/invite-grants.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/services/invite-grants.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/services/invite-grants.js");
    expect(dockerfile).toMatch(/COPY [^\n]*docker\/core-patches\/operator-setup\.mjs [^\n]*\/opt\/kyoube\/core-patches\//);
  });
});

describe("operator-role-change-grants", () => {
  const entry = entryOf("operator-role-change-grants");
  const MARKER = "kyoube-operator-setup:role";
  const COMPANY = "company-1";
  const PRINCIPAL = "user-7";

  it("runs on the core 2026.1117.0 text recorded above, unedited", async () => {
    const bytes = await bytesOf(FIXTURES.role);
    expect(bytes.length).toBe(FIXTURES.role.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURES.role.sha256);
  });

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/services/access.js"]);
    expect(countMatches(UPDATE_MEMBER, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(UPDATE_MEMBER, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  /**
   * Runs updateMember (core text or patched) for a membership `existing` and `data`, with a recording
   * stand-in transaction. Conditions are recorded as plain trees: eq(column, value) is `{ eq: [column, value] }`.
   */
  async function run(text, existing, data) {
    const calls = [];
    const row = { id: "m1", companyId: COMPANY, principalType: "user", principalId: PRINCIPAL, status: "active", membershipRole: "operator", ...existing };
    const thenable = (rows) => ({ then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject) });
    const tx = {
      execute: async () => {},
      select: () => ({ from: () => ({ where: () => ({ for: () => thenable([row]), ...thenable([row, row]) }) }) }),
      delete: (table) => ({ where: async (condition) => void calls.push({ delete: table, where: condition }) }),
      update: () => ({
        set: (values) => ({ where: () => ({ returning: () => thenable([{ ...row, ...values }]) }) }),
      }),
    };
    const column = (table) => new Proxy({}, { get: (_, name) => `${table}.${String(name)}` });
    const standIns = {
      memberAccessTransaction: (operation) => operation(tx),
      companyMemberships: column("companyMemberships"),
      principalPermissionGrants: column("principalPermissionGrants"),
      and: (...conditions) => ({ and: conditions }),
      eq: (left, right) => ({ eq: [left, right] }),
      notInArray: (left, values) => ({ notInArray: [left, values] }),
      sql: () => "sql",
      notifyMuseContactVerification: async () => {},
      notifyChatCompanyAuthorityChange: async () => {},
      sweepMemberConnectionAccess: async () => {},
      conflict: (message) => new Error(message),
      ensureHumanRoleDefaultGrants: async (db, input) => void calls.push({ ensure: input, db }),
    };
    const { updateMember } = load(text.replace(/^ {4}/gm, ""), ["updateMember"], standIns);
    const result = await updateMember(COMPANY, "m1", data);
    return { calls, result, tx, row };
  }
  const patchedText = () => applyToText(UPDATE_MEMBER, entry).text;
  const deleteCondition = {
    and: [
      { eq: ["principalPermissionGrants.companyId", COMPANY] },
      { eq: ["principalPermissionGrants.principalType", "user"] },
      { eq: ["principalPermissionGrants.principalId", PRINCIPAL] },
      { notInArray: ["principalPermissionGrants.permissionKey", [...OPERATOR_KEYS]] },
    ],
  };

  it("an admin made an operator loses every permission the operator role lacks", async () => {
    const { calls } = await run(patchedText(), { membershipRole: "admin" }, { membershipRole: "operator" });
    expect(calls).toHaveLength(1);
    expect(calls[0].delete.id).toBe("principalPermissionGrants.id");
    expect(calls[0].where).toEqual(deleteCondition);
  });

  it("an owner, a member and a null role, made an operator or told apart from one, are handled as the core does", async () => {
    const owner = await run(patchedText(), { membershipRole: "owner" }, { membershipRole: "operator" });
    expect(owner.calls.map((call) => call.where)).toEqual([deleteCondition]);
    // member and null are operators already: changing them to operator, or an operator to member, is no change
    for (const [from, to] of [["member", "operator"], [null, "operator"], ["operator", "member"], ["operator", "operator"], ["unknown", "operator"]]) {
      const { calls } = await run(patchedText(), { membershipRole: from }, { membershipRole: to });
      expect(calls, `${from} -> ${to}`).toEqual([]);
    }
    // ...but an admin made a member is made an operator
    const { calls } = await run(patchedText(), { membershipRole: "admin" }, { membershipRole: "member" });
    expect(calls.map((call) => call.where)).toEqual([deleteCondition]);
  });

  it("an operator made an admin gets the admin's defaults now", async () => {
    for (const role of ["admin", "owner"]) {
      for (const from of ["operator", "member", null, "viewer"]) {
        const { calls, tx } = await run(patchedText(), { membershipRole: from }, { membershipRole: role });
        expect(calls, `${from} -> ${role}`).toEqual([{ ensure: { companyId: COMPANY, principalId: PRINCIPAL, membershipRole: role, grantedByUserId: null }, db: tx }]);
      }
    }
  });

  it("an admin made an owner, or an owner made an admin, is given that role's missing defaults and loses nothing; the same role changes nothing", async () => {
    for (const [from, to] of [["admin", "owner"], ["owner", "admin"]]) {
      const { calls } = await run(patchedText(), { membershipRole: from }, { membershipRole: to });
      expect(calls, `${from} -> ${to}`).toMatchObject([{ ensure: { membershipRole: to } }]);
    }
    expect((await run(patchedText(), { membershipRole: "admin" }, { membershipRole: "admin" })).calls).toEqual([]);
  });

  it("a member made an operator, or a status-only change, or an agent's membership, changes no grants", async () => {
    expect((await run(patchedText(), { membershipRole: "member" }, { membershipRole: "operator" })).calls).toEqual([]);
    expect((await run(patchedText(), { membershipRole: "admin" }, { status: "suspended" })).calls).toEqual([]);
    expect((await run(patchedText(), { membershipRole: "admin" }, { membershipRole: undefined, status: "active" })).calls).toEqual([]);
    expect((await run(patchedText(), { principalType: "agent", membershipRole: "admin" }, { membershipRole: "operator" })).calls).toEqual([]);
    expect((await run(patchedText(), { principalType: "agent", membershipRole: "operator" }, { membershipRole: "admin" })).calls).toEqual([]);
  });

  it("a viewer made an operator loses nothing beyond the operator's keys", async () => {
    const { calls } = await run(patchedText(), { membershipRole: "viewer" }, { membershipRole: "operator" });
    expect(calls.map((call) => call.where)).toEqual([deleteCondition]);
  });

  it("an operator made a viewer changes no grants here", async () => {
    expect((await run(patchedText(), { membershipRole: "operator" }, { membershipRole: "viewer" })).calls).toEqual([]);
  });

  it("the update itself, role, status and returned row, is the core's in every case", async () => {
    const cases = [
      [{ membershipRole: "admin" }, { membershipRole: "operator" }],
      [{ membershipRole: "operator" }, { membershipRole: "admin" }],
      [{ membershipRole: "operator" }, { membershipRole: "owner", status: "active" }],
      [{ membershipRole: "member" }, { membershipRole: "operator" }],
      [{ membershipRole: "admin" }, { status: "suspended" }],
      [{ principalType: "agent", membershipRole: "admin" }, { membershipRole: "operator" }],
    ];
    for (const [existing, data] of cases) {
      const core = await run(UPDATE_MEMBER, existing, data);
      const patched = await run(patchedText(), existing, data);
      const { updatedAt: _a, ...patchedRow } = patched.result;
      const { updatedAt: _b, ...coreRow } = core.result;
      expect(patchedRow, JSON.stringify([existing, data])).toEqual(coreRow);
    }
    expect((await run(patchedText(), { membershipRole: "admin" }, { membershipRole: "operator" })).result).toMatchObject({ membershipRole: "operator", status: "active" });
  });

  it("is checked by the Dockerfile: its one marker in services/access.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/services/access.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/services/access.js");
  });
});

// The one-time cleanup's statements: notices off for the transaction, then the spec's three; every value a constant.
// The delete keeps the operator role's six and removes every other key, as a role change to operator does.
const QUIET = "SET LOCAL client_min_messages = warning";
const CREATE_ONCE = "CREATE TABLE IF NOT EXISTS kyoube_once (name text PRIMARY KEY, done_at timestamptz NOT NULL DEFAULT now())";
const CLAIM_ONCE = "INSERT INTO kyoube_once (name) VALUES ('operator-agent-setup-1.21') ON CONFLICT (name) DO NOTHING RETURNING name";
const REMOVE_OUTSIDE_SIX =
  "DELETE FROM principal_permission_grants g USING company_memberships m WHERE g.principal_type = 'user' AND " +
  "g.permission_key NOT IN ('users:invite', 'tasks:assign', 'tools:use', 'tools:view_audit', 'audit:view_agent_actions', 'commentary:view') " +
  "AND m.company_id = g.company_id AND m.principal_type = 'user' AND m.principal_id = g.principal_id AND coalesce(m.membership_role, '') NOT IN ('owner', 'admin', 'viewer') " +
  "RETURNING g.company_id, g.principal_id";

/**
 * A stand-in for the core's drizzle database and its `sql`: records each statement's text and the
 * transaction around them. The claim returns a row unless `claimed` is false; the delete returns
 * `removed`; a statement starting with `failOn` throws.
 */
function recordingDb({ claimed = true, removed = [], failOn } = {}) {
  const log = [];
  const sql = { raw: (text) => ({ raw: text }) };
  const db = {
    async transaction(operation) {
      log.push("BEGIN");
      try {
        const result = await operation({
          execute: async (query) => {
            log.push(query.raw);
            if (failOn && query.raw.startsWith(failOn)) throw new Error(`${failOn} failed`);
            if (query.raw.startsWith("INSERT")) return claimed ? [{ name: ONCE_NAME }] : [];
            if (query.raw.startsWith("DELETE")) return removed;
            return [];
          },
        });
        log.push("COMMIT");
        return result;
      } catch (error) {
        log.push("ROLLBACK");
        throw error;
      }
    },
  };
  return { db, sql, log };
}

describe("removeOperatorAgentSetupOnce", () => {
  afterEach(() => vi.restoreAllMocks());
  const removed = [
    { company_id: "c1", principal_id: "u1" },
    { company_id: "c1", principal_id: "u1" },
    { company_id: "c1", principal_id: "u2" },
    { company_id: "c2", principal_id: "u1" },
  ];

  it("is recorded under the name operator-agent-setup-1.21", () => {
    expect(ONCE_NAME).toBe("operator-agent-setup-1.21");
  });

  it("quiets notices, creates the record table, claims the name and removes every permission outside the six, in one transaction, then logs the counts", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { db, sql, log } = recordingDb({ removed });
    expect(await removeOperatorAgentSetupOnce({ db, sql })).toEqual({ ran: true, rows: 4, people: 2, companies: 2 });
    expect(log).toEqual(["BEGIN", QUIET, CREATE_ONCE, CLAIM_ONCE, REMOVE_OUTSIDE_SIX, "COMMIT"]);
    expect(info.mock.calls).toEqual([["[kyoube] operators: removed 4 permissions outside the operator role from 2 people in 2 companies (once)"]]);
  });

  it("logs zero counts when no operator held a permission outside the six", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { db, sql } = recordingDb();
    expect(await removeOperatorAgentSetupOnce({ db, sql })).toEqual({ ran: true, rows: 0, people: 0, companies: 0 });
    expect(info.mock.calls).toEqual([["[kyoube] operators: removed 0 permissions outside the operator role from 0 people in 0 companies (once)"]]);
  });

  it("a later call, whose claim returns no row, deletes nothing and logs nothing", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { db, sql, log } = recordingDb({ claimed: false, removed });
    expect(await removeOperatorAgentSetupOnce({ db, sql })).toEqual({ ran: false, rows: 0, people: 0, companies: 0 });
    expect(log).toEqual(["BEGIN", QUIET, CREATE_ONCE, CLAIM_ONCE, "COMMIT"]);
    expect(info).not.toHaveBeenCalled();
  });

  it("the delete keeps exactly the six keys, removes every other, only for people, and leaves out owners, admins and viewers", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { db, sql, log } = recordingDb();
    await removeOperatorAgentSetupOnce({ db, sql });
    const remove = log.find((statement) => statement.startsWith("DELETE"));
    const kept = remove.match(/g\.permission_key NOT IN \(([^)]*)\)/)[1].split(", ").map((literal) => literal.replace(/^'(.*)'$/, "$1"));
    expect(kept).toEqual([...OPERATOR_KEYS]);
    expect(remove.match(/permission_key/g)).toHaveLength(1);
    for (const key of [...AGENT_SETUP_KEYS, "joins:approve", "users:manage_permissions"]) expect(remove).not.toContain(key);
    expect(remove).toContain("coalesce(m.membership_role, '') NOT IN ('owner', 'admin', 'viewer')");
    expect(remove.match(/principal_type = 'user'/g)).toHaveLength(2);
  });

  it("a failing statement is thrown, so the transaction rolls back, nothing is logged and the caller fails", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    for (const failOn of ["SET", "CREATE", "INSERT", "DELETE"]) {
      const { db, sql, log } = recordingDb({ failOn, removed });
      await expect(removeOperatorAgentSetupOnce({ db, sql }), failOn).rejects.toThrow(`${failOn} failed`);
      expect(log.at(-1), failOn).toBe("ROLLBACK");
      expect(log, failOn).not.toContain("COMMIT");
    }
    expect(info).not.toHaveBeenCalled();
  });
});

describe("operator-setup-cleanup", () => {
  afterEach(() => vi.restoreAllMocks());
  const entry = entryOf("operator-setup-cleanup");
  const MARKER = "kyoube-operator-setup:cleanup";
  const MODULE = "/opt/kyoube/core-patches/operator-setup.mjs";
  const STATEMENT =
    `    /* ${MARKER} (docs/groups.md) */ await import("${MODULE}").then(async (kyoubeOperatorSetup) => ` +
    'kyoubeOperatorSetup.removeOperatorAgentSetupOnce({ db, sql: (await import("drizzle-orm")).sql }));';
  const AsyncFunction = (async () => {}).constructor;

  /**
   * The patched backfill's first statement, run as the core runs it, each `import(` answered from
   * `modules` (vitest refuses a real dynamic import() inside an AsyncFunction). A module given as an
   * Error fails to load.
   */
  function patchedStatement(modules) {
    const statement = applyToText(BACKFILL, entry).text.split("\n").find((line) => line.includes(MARKER));
    const run = new AsyncFunction("db", "kyoubeImport", statement.replaceAll("import(", "kyoubeImport("));
    const kyoubeImport = async (specifier) => {
      if (!(specifier in modules)) throw new Error(`Cannot find module '${specifier}'`);
      if (modules[specifier] instanceof Error) throw modules[specifier];
      return modules[specifier];
    };
    return (db) => run(db, kyoubeImport);
  }

  it("runs on the core 2026.1117.0 text recorded above, unedited", async () => {
    const bytes = await bytesOf(FIXTURES.cleanup);
    expect(bytes.length).toBe(FIXTURES.cleanup.length);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURES.cleanup.sha256);
  });

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual(["server/dist/services/principal-access-compatibility.js"]);
    expect(countMatches(BACKFILL, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(BACKFILL, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("makes the module's cleanup the backfill's first statement and changes nothing else", () => {
    const lines = BACKFILL.split("\n");
    expect(applyToText(BACKFILL, entry).text.split("\n")).toEqual([lines[0], STATEMENT, ...lines.slice(1)]);
  });

  it("calls the module with the core's db and drizzle's sql, and the backfill goes on only once it has finished", async () => {
    const db = { name: "the core's db" };
    const sql = { raw: (text) => text };
    let finished = false;
    const cleanup = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      finished = true;
    });
    await patchedStatement({ [MODULE]: { removeOperatorAgentSetupOnce: cleanup }, "drizzle-orm": { sql } })(db);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup.mock.calls[0]).toHaveLength(1);
    expect(Object.keys(cleanup.mock.calls[0][0])).toEqual(["db", "sql"]);
    expect(cleanup.mock.calls[0][0].db).toBe(db);
    expect(cleanup.mock.calls[0][0].sql).toBe(sql);
    expect(finished).toBe(true);
  });

  it("with this module, runs the cleanup's statements in one transaction on the core's db", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { db, sql, log } = recordingDb();
    await patchedStatement({ [MODULE]: { removeOperatorAgentSetupOnce }, "drizzle-orm": { sql } })(db);
    expect(log).toEqual(["BEGIN", QUIET, CREATE_ONCE, CLAIM_ONCE, REMOVE_OUTSIDE_SIX, "COMMIT"]);
  });

  it("a cleanup that fails, or a module that does not load, fails the backfill, and so the start", async () => {
    const failure = new Error("relation does not exist");
    const sql = { raw: (text) => text };
    await expect(patchedStatement({ [MODULE]: { removeOperatorAgentSetupOnce: async () => { throw failure; } }, "drizzle-orm": { sql } })({})).rejects.toBe(failure);
    await expect(patchedStatement({ [MODULE]: new Error("Cannot find module"), "drizzle-orm": { sql } })({})).rejects.toThrow("Cannot find module");
  });

  it("is checked by the Dockerfile: its one marker in services/principal-access-compatibility.js, which still parses, and the module loads", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/services/principal-access-compatibility.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/services/principal-access-compatibility.js");
    expect(dockerfile).toContain(`gosu node node --input-type=module -e 'const m = await import("${MODULE}"); if (typeof m.removeOperatorAgentSetupOnce !== "function") process.exit(1);`);
    expect(dockerfile).toMatch(/COPY [^\n]*docker\/core-patches\/operator-setup\.mjs [^\n]*\/opt\/kyoube\/core-patches\//);
  });
});
