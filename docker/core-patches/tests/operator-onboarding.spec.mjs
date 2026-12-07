import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// The onboarding seed entry of "Operators do not set up agents" (patches.mjs).
//
// Core 2026.1117.0 (ghcr.io/paperclipai/paperclip:2026.1117.0, /app/server/dist), byte-exact, nothing edited:
// routes/onboarding-seed.js, the route registration from `router.post(` to its closing `});` (:33-55), regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1117.0 -c 'dd if=/app/server/dist/routes/onboarding-seed.js bs=1 skip=1750 count=1145 status=none' > tests/fixtures/operator-onboarding-route-2026.1117.0.js
// The first test checks its sha256, so a hand edit is noticed.
const FIXTURE = { name: "operator-onboarding-route-2026.1117.0.js", length: 1145, sha256: "2d2d5128bbb34069c635133602a6709323bcddc32d4dbdd93c8d99fc28f01ae9" };
const ROUTE = await readFile(path.join(HERE, "fixtures", FIXTURE.name), "utf8");

const STANDING = "KyoubeAI role boundaries: operators don't set up agents";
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

/** What the core's board decision answers for agents:create; the local board and instance admins pass by name. */
const PEOPLE = {
  owner: { type: "board", source: "session", userId: "u-owner", allowed: true },
  admin: { type: "board", source: "session", userId: "u-admin", allowed: true },
  instanceAdmin: { type: "board", source: "session", userId: "u-root", isInstanceAdmin: true, allowed: true },
  local: { type: "board", source: "local_implicit", userId: "local-board", allowed: true },
  operator: { type: "board", source: "session", userId: "u-op", allowed: false },
  agent: { type: "agent", agentId: "a1", companyId: C, allowed: false },
};

describe("onboarding-seed-agent-setup", () => {
  const entry = PATCHES.find((patch) => patch.id === "onboarding-seed-agent-setup");
  const FILE = "server/dist/routes/onboarding-seed.js";
  const MARKER = "kyoube-operator-setup:onboarding";
  const MESSAGE = "The onboarding seed's agent requires permission to create agents";
  const patchedText = () => applyToText(ROUTE, entry).text;

  /** Registers `text`'s route against stand-ins and posts `body` as `who`; the dynamic imports resolve to stand-ins. */
  async function post(text, who, body, { companyId = C } = {}) {
    const decided = [];
    const applied = [];
    const accessService = vi.fn(() => ({
      decide: async (input) => {
        decided.push(input);
        return { allowed: input.actor.allowed === true };
      },
    }));
    const source = text
      .replaceAll('import("../services/index.js")', "Promise.resolve({ accessService })")
      .replaceAll('import("../errors.js")', "Promise.resolve({ forbidden })");
    const routes = {};
    const router = { post: (route, _validate, handler) => (routes[route] = handler) };
    const svc = { apply: vi.fn(async (...args) => (applied.push(args), { revision: 1, changed: true, goalId: "g", agentId: "a", issueId: "i" })) };
    const getActorInfo = (req) => ({ actorType: req.actor.type });
    const reply = { statusCode: null, body: null };
    const res = { status: (code) => ((reply.statusCode = code), { json: (value) => (reply.body = value) }) };
    new Function("router", "validate", "applyOnboardingSeedSchema", "svc", "assertCompanyAccess", "getActorInfo", "db", "accessService", "forbidden", `${source}`)(
      router,
      (schema) => schema,
      {},
      svc,
      () => {},
      getActorInfo,
      {},
      accessService,
      forbidden,
    );
    let error = null;
    try {
      await routes["/companies/:companyId/onboarding-seed"]({ params: { companyId }, actor: typeof who === "string" ? PEOPLE[who] : who, body }, res);
    } catch (caught) {
      error = caught;
    }
    return { error, decided, applied, reply, accessService };
  }

  it("runs on the core 2026.1117.0 text recorded above, unedited", () => {
    expect(Buffer.byteLength(ROUTE)).toBe(FIXTURE.length);
    expect(createHash("sha256").update(ROUTE).digest("hex")).toBe(FIXTURE.sha256);
  });

  it("is a standing operator-setup patch, once, idempotent", () => {
    expect(entry).toBeDefined();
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

  it("imports the core's access service and errors by the text the stand-ins replace", () => {
    const patched = patchedText();
    expect(patched.split('(await import("../services/index.js")).accessService(db)').length - 1).toBe(1);
    expect(patched.split('await import("../errors.js")').length - 1).toBe(1);
  });

  it("sits after the company access check and before the service runs", () => {
    const patched = patchedText();
    expect(patched.indexOf(MARKER)).toBeGreaterThan(patched.indexOf("assertCompanyAccess(req, companyId)"));
    expect(patched.indexOf(MARKER)).toBeLessThan(patched.indexOf("svc.apply("));
  });

  it("refuses an operator's seed that names an agent, before the service runs, with the code and remediation", async () => {
    const { error, applied, decided } = await post(patchedText(), "operator", { agent: { name: "Ada" } });
    expect(error).toMatchObject({ status: 403, message: MESSAGE, details: { code: "onboarding_agent_create_required", remediation: REMEDIATION } });
    expect(applied).toEqual([]);
    expect(decided).toEqual([{ actor: PEOPLE.operator, action: "agents:create", resource: { type: "company", companyId: C } }]);
  });

  it("decides for the target company", async () => {
    const { decided } = await post(patchedText(), "operator", { agent: { name: "Ada" } }, { companyId: OTHER });
    expect(decided[0].resource.companyId).toBe(OTHER);
  });

  it("lets an operator's seed through when it names no agent, or only a blank name, and asks nothing", async () => {
    for (const body of [{}, { goal: { title: "g" } }, { agent: {} }, { agent: { name: "" } }, { agent: { name: "   " } }, { agent: { title: "CEO" } }]) {
      const { error, applied, decided, accessService } = await post(patchedText(), "operator", body);
      expect(error, JSON.stringify(body)).toBeNull();
      expect(applied, JSON.stringify(body)).toHaveLength(1);
      expect(decided).toEqual([]);
      expect(accessService).not.toHaveBeenCalled();
    }
  });

  it("an owner, admin, instance admin and the local board get their seed with an agent applied", async () => {
    for (const who of ["owner", "admin", "instanceAdmin", "local"]) {
      const { error, applied, reply } = await post(patchedText(), who, { agent: { name: "Ada" } });
      expect(error, who).toBeNull();
      expect(applied, who).toHaveLength(1);
      expect(reply.statusCode, who).toBe(200);
    }
  });

  it("an agent actor goes through the core's path unchanged", async () => {
    const patched = await post(patchedText(), "agent", { agent: { name: "Ada" } });
    const core = await post(ROUTE, "agent", { agent: { name: "Ada" } });
    expect(patched.error).toBeNull();
    expect(patched.decided).toEqual([]);
    expect(patched.applied).toEqual(core.applied);
    expect(patched.reply).toEqual(core.reply);
  });

  it("matches the core for every case the entry does not refuse", async () => {
    for (const [who, body] of [["operator", {}], ["operator", { agent: { name: " " } }], ["owner", { agent: { name: "Ada" } }], ["local", {}]]) {
      const patched = await post(patchedText(), who, body);
      const core = await post(ROUTE, who, body);
      expect(patched.error).toEqual(core.error);
      expect(patched.applied).toEqual(core.applied);
      expect(patched.reply).toEqual(core.reply);
    }
  });

  it("without the entry the core applies an operator's seed with an agent (the hole the entry closes)", async () => {
    const { error, applied } = await post(ROUTE, "operator", { agent: { name: "Ada" } });
    expect(error).toBeNull();
    expect(applied).toHaveLength(1);
  });

  it("differs from the core's text only by the inserted check and the marker", () => {
    const after = patchedText();
    const start = after.lastIndexOf("\n", after.indexOf(`/* ${MARKER}`)) + 1;
    const end = after.lastIndexOf("\n", after.indexOf("// The audit entry")) + 1;
    expect(after.slice(0, start) + after.slice(end)).toBe(ROUTE);
  });

  it("is checked by the Dockerfile: its one marker in routes/onboarding-seed.js, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`test "$(grep -c '${MARKER}' /app/server/dist/routes/onboarding-seed.js)" -eq 1`);
    expect(dockerfile).toContain("node --check dist/routes/onboarding-seed.js");
  });
});
