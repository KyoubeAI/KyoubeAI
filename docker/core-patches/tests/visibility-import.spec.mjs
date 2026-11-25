import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// server/dist/routes/companies.js of core 2026.1117.0, the whole file, verbatim
// (docker run --entrypoint cat ghcr.io/paperclipai/paperclip:2026.1117.0 /app/server/dist/routes/companies.js).
const COMPANIES_ROUTES_2026_1117_0 = await readFile(path.join(HERE, "fixtures", "visibility-import-routes-2026.1117.0.js"), "utf8");

const entry = PATCHES.find((patch) => patch.id === "visibility-import-check");

/** The statements of `text` from the line starting `from` up to (not including) the line starting `to`. */
function between(text, from, to) {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start + from.length);
  if (start < 0 || end < 0) throw new Error(`no ${from} … ${to}`);
  return text.slice(start, end);
}

/**
 * Runs the patched statements of POST /companies/import/preview (routes/companies.js:477-482) with
 * stand-ins for what is in scope there: the core's decision answers `answer` and records each question.
 */
async function runPreview(target, answer, actor = { type: "board", userId: "u1" }) {
  const patched = applyToText(COMPANIES_ROUTES_2026_1117_0, entry).text;
  const body = between(patched, "        assertBoard(req);\n        const body = companyPortabilityPreviewSchema.parse(await resolveImportPayload(req, res));", "    });\n    router.get(\"/import/jobs/:jobId\"");
  const asked = [];
  const previewed = [];
  const forbidden = (message, details) => Object.assign(new Error(message), { status: 403, details });
  const scope = {
    req: { actor, body: { target } },
    res: { json: (value) => previewed.push(["answered", value]) },
    assertBoard: () => {},
    resolveImportPayload: async (req) => req.body,
    companyPortabilityPreviewSchema: { parse: (value) => value },
    assertImportTargetAccess: () => {},
    portability: { previewImport: async (value) => { previewed.push(["previewed", value.target]); return { plan: [] }; } },
    access: { decide: async (input) => { asked.push(input); return answer(input); } },
    forbidden,
    authorizationDeniedDetails: (decision) => ({ reason: decision.reason }),
  };
  const run = new Function(...Object.keys(scope), `return (async () => {\n${body}\n})();`);
  let error = null;
  try {
    await run(...Object.values(scope));
  } catch (caught) {
    error = caught;
  }
  return { asked, previewed, error };
}

describe("visibility-import-check", () => {
  it("anchors on the three places the core checks an import's target, is standing, imports nothing, and a second apply matches nothing", () => {
    expect(entry.standing).toContain("work-object visibility");
    expect(entry.upstream).toBeUndefined();
    expect(entry.expect).toBe(3);
    expect(entry.files).toEqual(["server/dist/routes/companies.js"]);
    expect(countMatches(COMPANIES_ROUTES_2026_1117_0, entry.pattern)).toBe(3);
    const { text, count } = applyToText(COMPANIES_ROUTES_2026_1117_0, entry);
    expect(count).toBe(3);
    expect(text.split("kyoube-visibility").length - 1).toBe(3);
    expect(text).not.toContain("/opt/kyoube");
    // Each call is the core's own check followed by the decision, inside an async function.
    for (const name of ["body", "body", "importBody"]) expect(text).toContain(`assertImportTargetAccess(req, ${name}.target); /* kyoube-visibility (docs/groups.md) */ if (req.actor.type === "board" && ${name}.target.mode !== "new_company")`);
    expect(countMatches(text, entry.pattern)).toBe(0);
    // The core's own function is unchanged: membership for an existing company, instance admin for a new one.
    expect(text).toContain("    function assertImportTargetAccess(req, target) {\n        if (target.mode === \"new_company\") {\n            assertInstanceAdmin(req);\n            return;\n        }\n        assertCompanyAccess(req, target.companyId);\n    }");
  });

  it("refuses a restricted person's import preview into their company with the decision's own explanation, before anything is read", async () => {
    for (const reason of ["deny_kyoube_visibility", "deny_kyoube_visibility_unavailable"]) {
      const { asked, previewed, error } = await runPreview({ mode: "existing_company", companyId: "c1" }, () => ({ allowed: false, reason, explanation: "need-to-know" }));
      expect(error).toMatchObject({ message: "need-to-know", status: 403, details: { reason } });
      expect(previewed).toEqual([]);
      expect(asked).toEqual([{ actor: { type: "board", userId: "u1" }, action: "company_scope:read", resource: { type: "company", companyId: "c1" } }]);
    }
  });

  it("goes on as the core does for everyone else: an allow, any other denial, a new company, and an actor that is not a person", async () => {
    for (const answer of [() => ({ allowed: true, reason: "allow_company_member" }), () => ({ allowed: false, reason: "deny_missing_grant", explanation: "x" })]) {
      const { previewed, error } = await runPreview({ mode: "existing_company", companyId: "c1" }, answer);
      expect(error).toBeNull();
      expect(previewed).toEqual([["previewed", { mode: "existing_company", companyId: "c1" }], ["answered", { plan: [] }]]);
    }
    const refuse = () => ({ allowed: false, reason: "deny_kyoube_visibility", explanation: "no" });
    const fresh = await runPreview({ mode: "new_company", newCompanyName: "N" }, refuse);
    expect([fresh.error, fresh.asked]).toEqual([null, []]);
    const agent = await runPreview({ mode: "existing_company", companyId: "c1" }, refuse, { type: "agent", agentId: "a1" });
    expect([agent.error, agent.asked]).toEqual([null, []]);
  });

  it("still parses, and the Dockerfile counts its three markers and checks routes/companies.js parses", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "core-patches-import-"));
    try {
      const at = path.join(dir, "companies.mjs");
      await writeFile(at, applyToText(COMPANIES_ROUTES_2026_1117_0, entry).text);
      await promisify(execFile)(process.execPath, ["--check", at]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain("test \"$(grep -c 'kyoube-visibility' /app/server/dist/routes/companies.js)\" -eq 3");
    expect(dockerfile).toContain("node --check dist/routes/companies.js");
  });
});
