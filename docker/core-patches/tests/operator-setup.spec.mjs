import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { AGENT_SETUP_KEYS, OPERATOR_KEYS } from "../operator-setup.mjs";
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
const FIXTURES = {
  roles: { name: "company-delete-member-roles-2026.1117.0.js", length: 2974, sha256: "dddcd6dc9bf5eb941069450577c11e156d03247482cae83217bf9072c8212aca" },
  invite: { name: "operator-invite-grants-2026.1117.0.js", length: 401, sha256: "88fc3e6b7ec01679d8f37c3eb8e6827079bbca93b1305ca8974f53ff1fb758dc" },
};
const bytesOf = ({ name }) => readFile(path.join(HERE, "fixtures", name));
const ROLES = (await bytesOf(FIXTURES.roles)).toString("utf8");
const INVITE = (await bytesOf(FIXTURES.invite)).toString("utf8");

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
