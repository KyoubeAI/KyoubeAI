import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// The company import entries of "Operators do not set up agents" (patches.mjs), one `describe` per entry.
//
// Core 2026.1117.0 (ghcr.io/paperclipai/paperclip:2026.1117.0, /app/server/dist), byte-exact, nothing edited.
//   routes:      routes/companies.js, the whole file, the fixture tests/visibility-import.spec.mjs records
//                (67593 bytes); executeImportRequest is :505-540, called by the direct import (:588) and
//                the transfer apply (:906).
//   portability: services/company-portability.js, importBundle's create hook and the agent_safe refusal that
//                follows it (:4594-4607), from the newline before it:
//                docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/services/company-portability.js bs=1 skip=212133 count=566 status=none' > tests/fixtures/operator-import-portability-2026.1117.0.js
const FIXTURES = {
  routes: { name: "visibility-import-routes-2026.1117.0.js", length: 67593, sha256: "3301a605a97e931be6a8eb4924375f7bf28c7b3028ae4ceb67abbcf148e5c204" },
  portability: { name: "operator-import-portability-2026.1117.0.js", length: 566, sha256: "0c69e5228ece7a922e6fe29645a31bc498d71a6c7680c64d45a6d457c9855a84" },
};
const bytesOf = ({ name }) => readFile(path.join(HERE, "fixtures", name));
const ROUTES = (await bytesOf(FIXTURES.routes)).toString("utf8");
const PORTABILITY = (await bytesOf(FIXTURES.portability)).toString("utf8");

const STANDING = "KyoubeAI role boundaries: operators don't set up agents";
const entryOf = (id) => PATCHES.find((patch) => patch.id === id);
const REMEDIATION = "Ask an owner or admin of the company.";
const C = "11111111-1111-4111-8111-111111111111";

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
const forbidden = (message = "Forbidden", details) => new HttpError(403, message, details);
const unprocessable = (message) => new HttpError(422, message);

/** The people the core's board decision treats differently; an operator holds what `grants` lists. */
const PEOPLE = {
  owner: { type: "board", source: "session", userId: "u-owner", role: "owner", grants: [] },
  admin: { type: "board", source: "session", userId: "u-admin", role: "admin", grants: [] },
  instanceAdmin: { type: "board", source: "session", userId: "u-root", role: "operator", isInstanceAdmin: true, grants: [] },
  local: { type: "board", source: "local_implicit", userId: "local-board", role: null, grants: [] },
  operator: { type: "board", source: "session", userId: "u-op", role: "operator", grants: [] },
  operatorCreate: { type: "board", source: "session", userId: "u-op2", role: "operator", grants: ["agents:create"] },
  operatorConfigure: { type: "board", source: "session", userId: "u-op3", role: "operator", grants: ["agents:configure"] },
};
const decideFor = (actor, action) =>
  actor.source === "local_implicit" || actor.isInstanceAdmin || actor.role === "owner" || actor.role === "admin" || actor.grants.includes(action);

/** Applies every entry that targets `file`, in the order PATCHES lists them, as the build does. */
function patchedAll(text, file) {
  let out = text;
  for (const patch of PATCHES) if (patch.files.includes(file)) out = applyToText(out, patch).text;
  return out;
}

/** The statements of `text` from the line starting `from` up to (not including) the line starting `to`. */
function between(text, from, to) {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start + from.length);
  if (start < 0 || end < 0) throw new Error(`no ${from} … ${to}`);
  return text.slice(start, end);
}

describe("import-agent-setup", () => {
  const entry = entryOf("import-agent-setup");
  const FILE = "server/dist/routes/companies.js";
  const MARKER = "kyoube-operator-setup:import";
  const CREATE = "Importing agents requires permission to create agents";
  const UPDATE = "Replacing agents by import requires permission to configure agents";
  const patchedText = () => patchedAll(ROUTES, FILE);

  /**
   * Runs the patched executeImportRequest's operation (routes/companies.js:505-540: everything up to the
   * async-job branch), with the patched importBundle hook statements standing in for the service: the
   * plan's agent entries decide which hook runs, as the service does.
   */
  async function run(text, who, target, agentActions, { portabilityText = patchedAll(PORTABILITY, "server/dist/services/company-portability.js") } = {}) {
    const asked = [];
    const imported = [];
    const decide = vi.fn(async (input) => {
      asked.push({ action: input.action, companyId: input.resource.companyId });
      return { allowed: decideFor(input.actor, input.action), explanation: `denied ${input.action}`, reason: "deny" };
    });
    const body = between(text, "    async function executeImportRequest(", "        if (wantsAsyncImport(req)) {");
    // The service: the plan, then the fixture's hook statements, then the import itself.
    const portability = {
      importBundle: async (input, userId, options) => {
        const plan = { preview: { plan: { agentPlans: agentActions.map((action) => ({ action })), companyAction: "create", projectPlans: [] } } };
        const mode = options?.mode;
        await new Function("options", "plan", "mode", "unprocessable", `return (async () => {\n${portabilityText}\n})();`)(options, plan, mode, unprocessable);
        imported.push({ input, userId, options });
        return { company: { id: C } };
      },
    };
    const scope = {
      getActorInfo: () => ({}),
      companyPortabilityImportSchema: { parse: (value) => value },
      assertImportTargetAccess: () => {},
      importedCompanyActivityContext: () => ({}),
      portability,
      logImportedCompanyActivity: async () => {},
      logger: { warn: () => {} },
      errorMessage: (error) => error.message,
      db: {},
      access: { decide },
      forbidden,
      authorizationDeniedDetails: () => ({}),
    };
    const make = new Function(...Object.keys(scope), `return (${body.trim().replace(/^async function executeImportRequest/, "async function")}        return operation();\n    });`);
    const execute = make(...Object.values(scope));
    let error = null;
    let result = null;
    try {
      result = await execute({ actor: typeof who === "string" ? PEOPLE[who] : who }, {}, { target }, undefined);
    } catch (caught) {
      error = caught;
    }
    // visibility-import-check's own company_scope:read question is not this entry's.
    return { error, result, asked: asked.filter((entry) => entry.action.startsWith("agents:")), imported };
  }
  const EXISTING = { mode: "existing_company", companyId: C };
  const NEW = { mode: "new_company", newCompanyName: "Acme" };

  it("runs on the core 2026.1117.0 texts recorded above, unedited", async () => {
    for (const fixture of [FIXTURES.routes, FIXTURES.portability]) {
      const bytes = await bytesOf(fixture);
      expect(bytes.length, fixture.name).toBe(fixture.length);
      expect(createHash("sha256").update(bytes).digest("hex"), fixture.name).toBe(fixture.sha256);
    }
  });

  it("is a standing operator-setup patch, once, idempotent, and untouched by the other entries on the file", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual([FILE]);
    // Its anchor is disjoint from the other entries' (company-delete-owner-only, visibility-import-check): it matches
    // the core's text and the text they leave.
    expect(countMatches(ROUTES, entry.pattern)).toBe(1);
    const before = applyToText(applyToText(ROUTES, entryOf("visibility-import-check")).text, entryOf("company-delete-owner-only")).text;
    expect(countMatches(before, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(before, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("both the direct import and the transfer apply reach executeImportRequest, which carries the hooks", () => {
    expect(ROUTES.split("await executeImportRequest(req, res, rawImportBody").length - 1).toBe(2);
    const patched = patchedText();
    const executeBody = between(patched, "    async function executeImportRequest(", "        if (wantsAsyncImport(req)) {");
    expect(executeBody).toContain(MARKER);
    expect(executeBody).toContain("assertCanCreateAgents");
    expect(executeBody).toContain("assertCanUpdateAgents");
    expect(patched.split("assertCanUpdateAgents").length - 1).toBe(1);
  });

  it("passes both hooks for a person, asking agents:create and agents:configure for the target company", async () => {
    const { error, imported, asked } = await run(patchedText(), "owner", EXISTING, ["create", "update"]);
    expect(error).toBeNull();
    expect(typeof imported[0].options.assertCanCreateAgents).toBe("function");
    expect(typeof imported[0].options.assertCanUpdateAgents).toBe("function");
    expect(imported[0].options.pauseAutomations).toBe(false);
    expect(asked).toEqual([
      { action: "agents:create", companyId: C },
      { action: "agents:configure", companyId: C },
    ]);
  });

  it("refuses an operator whose import creates an agent, with the code and remediation", async () => {
    const { error, imported } = await run(patchedText(), "operator", EXISTING, ["create"]);
    expect(error).toMatchObject({ status: 403, message: CREATE, details: { code: "import_agent_create_required", remediation: REMEDIATION } });
    expect(imported).toEqual([]);
  });

  it("refuses an operator whose import replaces an agent, with the code and remediation", async () => {
    const { error, imported } = await run(patchedText(), "operator", EXISTING, ["update"]);
    expect(error).toMatchObject({ status: 403, message: UPDATE, details: { code: "import_agent_configure_required", remediation: REMEDIATION } });
    expect(imported).toEqual([]);
  });

  it("an operator's import with only projects, tasks and skipped agents proceeds, with no hook asked", async () => {
    for (const actions of [[], ["skip"]]) {
      const { error, imported, asked } = await run(patchedText(), "operator", EXISTING, actions);
      expect(error).toBeNull();
      expect(imported).toHaveLength(1);
      expect(asked).toEqual([]);
    }
  });

  it("asks the grant each plan needs: agents:create alone does not replace agents, agents:configure alone does not create", async () => {
    expect((await run(patchedText(), "operatorCreate", EXISTING, ["create"])).error).toBeNull();
    expect((await run(patchedText(), "operatorCreate", EXISTING, ["update"])).error.details.code).toBe("import_agent_configure_required");
    expect((await run(patchedText(), "operatorConfigure", EXISTING, ["update"])).error).toBeNull();
    expect((await run(patchedText(), "operatorConfigure", EXISTING, ["create"])).error.details.code).toBe("import_agent_create_required");
  });

  it("an admin, owner, instance admin and the local board import as the core lets them, and differ from the unpatched core in nothing", async () => {
    for (const who of ["owner", "admin", "instanceAdmin", "local"]) {
      for (const actions of [["create"], ["update"], ["create", "update"], []]) {
        const patched = await run(patchedText(), who, EXISTING, actions);
        const core = await run(ROUTES, who, EXISTING, actions, { portabilityText: PORTABILITY });
        expect(patched.error, `${who} ${actions}`).toBeNull();
        expect(patched.result).toEqual(core.result);
        expect(patched.imported).toHaveLength(1);
      }
    }
  });

  it("without the entry the core lets an operator import agents (the hole the entry closes)", async () => {
    const core = await run(ROUTES, "operator", EXISTING, ["create", "update"], { portabilityText: PORTABILITY });
    expect(core.error).toBeNull();
    expect(core.imported).toHaveLength(1);
  });

  it("a new-company import (instance admin) is unchanged: no hook, no decision", async () => {
    const { error, imported, asked } = await run(patchedText(), "instanceAdmin", NEW, ["create"]);
    expect(error).toBeNull();
    expect(asked).toEqual([]);
    expect(imported[0].options.assertCanCreateAgents).toBeUndefined();
    expect(imported[0].options.assertCanUpdateAgents).toBeUndefined();
  });

  it("an agent caller gets no hook here (the agents' own import route has its own)", async () => {
    const { error, imported } = await run(patchedText(), { type: "agent", agentId: "a1" }, EXISTING, ["create"]);
    expect(error).toBeNull();
    expect(imported[0].options.assertCanCreateAgents).toBeUndefined();
  });

  it("differs from the earlier text only by the inserted option and the marker", () => {
    const before = applyToText(ROUTES, entryOf("visibility-import-check")).text;
    const after = applyToText(before, entry).text;
    const start = after.lastIndexOf("\n", after.indexOf("/* kyoube-operator-setup:import")) + 1;
    const end = after.indexOf("} : {}),\n", start) + "} : {}),\n".length;
    expect(after.slice(0, start) + after.slice(end)).toBe(before);
  });

  it("is checked by the Dockerfile: its one marker in routes/companies.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/routes/companies.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/routes/companies.js");
  });
});

describe("import-agent-update-hook", () => {
  const entry = entryOf("import-agent-update-hook");
  const FILE = "server/dist/services/company-portability.js";
  const MARKER = "kyoube-operator-setup:import-update";
  const patchedText = () => applyToText(PORTABILITY, entry).text;

  async function run(text, agentActions, options, mode) {
    const plan = { preview: { plan: { agentPlans: agentActions.map((action) => ({ action })), companyAction: "create", projectPlans: [] } } };
    let error = null;
    try {
      await new Function("options", "plan", "mode", "unprocessable", `return (async () => {\n${text}\n})();`)(options, plan, mode, unprocessable);
    } catch (caught) {
      error = caught;
    }
    return error;
  }

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry.standing).toBe(STANDING);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual([FILE]);
    expect(PATCHES.indexOf(entry)).toBeGreaterThan(PATCHES.indexOf(entryOf("import-agent-setup")));
    expect(PATCHES.filter((patch) => patch.files.includes(FILE))).toEqual([entry]);
    expect(countMatches(PORTABILITY, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(PORTABILITY, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("calls the hook, once, only when an agent plan entry is an update, right after the create hook", async () => {
    const update = vi.fn(async () => {});
    const create = vi.fn(async () => {});
    expect(await run(patchedText(), ["create", "skip"], { assertCanUpdateAgents: update, assertCanCreateAgents: create })).toBeNull();
    expect(update).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(await run(patchedText(), ["skip", "update", "update"], { assertCanUpdateAgents: update, assertCanCreateAgents: create })).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
    expect(await run(patchedText(), [], { assertCanUpdateAgents: update })).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
    const text = patchedText();
    expect(text.indexOf("options.assertCanCreateAgents()")).toBeLessThan(text.indexOf("options.assertCanUpdateAgents()"));
    expect(text.indexOf("options.assertCanUpdateAgents()")).toBeLessThan(text.indexOf('mode === "agent_safe"'));
  });

  it("a refusal from the hook stops the import before the agent_safe check", async () => {
    const refuse = async () => { throw forbidden("no"); };
    const error = await run(patchedText(), ["update"], { assertCanUpdateAgents: refuse }, "agent_safe");
    expect(error).toMatchObject({ status: 403, message: "no" });
  });

  it("without the option it behaves as the core, whatever the plan", async () => {
    for (const actions of [[], ["create"], ["update"]]) {
      for (const mode of [undefined, "agent_safe"]) {
        const patched = await run(patchedText(), actions, undefined, mode);
        const core = await run(PORTABILITY, actions, undefined, mode);
        expect(patched?.message).toBe(core?.message);
        expect(patched?.status).toBe(core?.status);
      }
    }
  });

  it("differs from the core only by the inserted hook and the marker", () => {
    expect(patchedText().replace(/ *\/\* kyoube-operator-setup:import-update[^\n]*\n[^\n]*\n[^\n]*\n[^\n]*\n/, "")).toBe(PORTABILITY);
  });

  it("is checked by the Dockerfile: its one marker in services/company-portability.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/services/company-portability.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/services/company-portability.js");
  });
});
