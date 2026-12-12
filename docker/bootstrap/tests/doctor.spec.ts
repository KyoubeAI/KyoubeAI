import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  LEGACY_ENV_KEYS, assistantConnectionsCheck, agentQuestionsCheck, boardKeyDoctorCheck, agentQuestionsDoctorCheck, agentRulesChecks, agentRulesDoctorChecks, claudeCredentialDetail, exposureWarning, formatCheck, harnessChecks, harnessesInUseCheck, legacyEnvCheck, legacyHomeLinkCheck, licenceCheck, licenceEnforcementCheck, projectFoldersCheck, projectFoldersDoctorCheck, pushTestEndpointCheck, refusedProjectFolder, refusedProjectFolderOnDisk, questionCountsText, SIGN_UP_CLOSED, signUpCheck, skillsCheck, skillVersionsCheck, systemPackagesCheck,
} from "../src/commands/doctor.js";
import { licenseStatus } from "@kyoube/license";
import type { BoardKeyApi } from "../src/board-key-renewal.js";
import { CoreApiError } from "../src/core-api.js";
import { writeBoardKey } from "../src/key-store.js";
import { summarizeQuestions } from "../src/agent-rules/questions-db.js";
import { HARNESSES, type HarnessStatus } from "../src/harnesses.js";
import { EMPTY_STATE, type AgentRulesState } from "../src/agent-rules/state.js";
import type { PassReport } from "../src/agent-rules/report.js";

const both = [{ slug: "kyoube-data", key: "plugin/kyoube-apps/kyoube-data", name: "Kyoube Data" }, { slug: "kyoube-apps", key: "plugin/kyoube-apps/kyoube-apps", name: "Kyoube Apps" }];

describe("skillsCheck", () => {
  it("passes when every company's library holds both Kyoube skills", () => {
    const check = skillsCheck([{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }], new Map([["c1", both], ["c2", both]]));
    expect(check).toMatchObject({ name: "skills", ok: true });
    expect(check.detail).toContain("2/2 companies");
  });

  it("fails and names the companies that are missing a Kyoube skill", () => {
    const check = skillsCheck([{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }], new Map([["c1", both], ["c2", [both[0]!]]]));
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("Beta");
    expect(check.detail).toContain("kyoube-apps");
    expect(check.detail).not.toContain("Acme");
  });

  it("passes with a note when there is no company yet", () => {
    const check = skillsCheck([], new Map());
    expect(check.ok).toBe(true);
    expect(check.detail).toContain("no company");
  });

  it("recognises a skill by its library key when the slug was changed", () => {
    const renamed = both.map((skill) => ({ ...skill, slug: "renamed-by-admin" }));
    expect(skillsCheck([{ id: "c1", name: "Acme" }], new Map([["c1", renamed]])).ok).toBe(true);
  });
});

describe("skillVersionsCheck", () => {
  const skill = (slug: string, sourceType: string, currentVersionId: string | null) => ({ id: slug, slug, key: `k/${slug}`, name: slug, sourceType, currentVersionId, sourceLocator: null });

  it("passes when every skill that needs a saved version has one", () => {
    const check = skillVersionsCheck([{ id: "c1", name: "Acme" }], new Map([["c1", [skill("kyoube-data", "catalog", "v1"), skill("brand-voice", "local_path", null)]]]));
    expect(check).toEqual({ name: "skill versions", ok: true, detail: "every skill that agents can be given has a saved version" });
  });

  it("fails and names the skills agents run without, by company", () => {
    const check = skillVersionsCheck(
      [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }],
      new Map([
        ["c1", [skill("kyoube-data", "catalog", null), skill("humanizer", "github", null), skill("brand-voice", "local_path", null)]],
        ["c2", [skill("kyoube-data", "catalog", "v1")]],
      ]),
    );
    expect(check).toEqual({
      name: "skill versions",
      ok: false,
      detail: "no saved version, so agents run without them: Acme (kyoube-data, humanizer). Run kyoube ensure-plugins, which saves one",
    });
  });
});

describe("exposureWarning", () => {
  it("only warns for public exposure without https", () => {
    expect(exposureWarning({}, "http://localhost:3100")).toBeNull();
    expect(exposureWarning({ PAPERCLIP_DEPLOYMENT_EXPOSURE: "public" }, "https://ai.example.com")).toBeNull();
    expect(exposureWarning({ PAPERCLIP_DEPLOYMENT_EXPOSURE: "public" }, "http://ai.example.com")).toContain("https");
  });

  it("treats an explicit private exposure the same as the default", () => {
    expect(exposureWarning({ PAPERCLIP_DEPLOYMENT_EXPOSURE: "private" }, "http://localhost:3100")).toBeNull();
  });

  it("names the offending public URL value in the warning", () => {
    const warning = exposureWarning({ PAPERCLIP_DEPLOYMENT_EXPOSURE: "public" }, "http://ai.example.com");
    expect(warning).toContain("http://ai.example.com");
  });
});

describe("signUpCheck", () => {
  it("is OK on a private instance with sign-up open, and says only that it is private", () => {
    for (const env of [{}, { PAPERCLIP_AUTH_DISABLE_SIGN_UP: "false" }]) {
      const check = signUpCheck(env);
      expect(check).toMatchObject({ name: "sign-up", ok: true, detail: "private instance" });
      expect(check.warn).toBeFalsy();
    }
  });
  it("reports closed sign-up on a private instance, with how to let an invitee in", () => {
    const check = signUpCheck({ PAPERCLIP_AUTH_DISABLE_SIGN_UP: "true" });
    expect(check).toMatchObject({ name: "sign-up", ok: true, detail: SIGN_UP_CLOSED });
    expect(check.warn).toBeFalsy();
    expect(check.detail).toMatch(/^closed /);
    expect(check.detail).toContain("KYOUBE_AUTH_DISABLE_SIGN_UP=false");
    expect(check.detail).toContain("docker compose up -d");
  });
  it("is OK on a public instance with sign-up off, with the same hint", () => {
    const check = signUpCheck({ PAPERCLIP_DEPLOYMENT_EXPOSURE: "public", PAPERCLIP_AUTH_DISABLE_SIGN_UP: "true" });
    expect(check).toMatchObject({ ok: true, detail: SIGN_UP_CLOSED });
    expect(check.warn).toBeFalsy();
  });
  it("warns on a public instance with sign-up open, and says how to close it and let people in", () => {
    const check = signUpCheck({ PAPERCLIP_DEPLOYMENT_EXPOSURE: "public", PAPERCLIP_AUTH_DISABLE_SIGN_UP: "false" });
    expect(check).toMatchObject({ name: "sign-up", ok: true, warn: true });
    expect(check.detail).toContain("KYOUBE_AUTH_DISABLE_SIGN_UP=true");
    expect(check.detail).toContain("invite");
    expect(check.detail).toContain("Cloudflare Access");
    expect(check.detail).toContain("docker compose up -d");
  });
  it("treats an unset switch on a public instance as open", () => {
    expect(signUpCheck({ PAPERCLIP_DEPLOYMENT_EXPOSURE: "public" }).warn).toBe(true);
  });
});

describe("legacyEnvCheck", () => {
  it("reports none when compose passed no legacy keys", () => {
    expect(legacyEnvCheck({})).toEqual({ name: "legacy env", ok: true, detail: "none" });
    expect(legacyEnvCheck({ KYOUBE_LEGACY_ENV_KEYS: "  " }).detail).toBe("none");
  });

  it("names each legacy key and its replacement", () => {
    const check = legacyEnvCheck({ KYOUBE_LEGACY_ENV_KEYS: "PAPERCLIP_PUBLIC_URL PAPERCLIP_VERSION" });
    expect(check.ok).toBe(true);
    expect(check.detail).toContain("PAPERCLIP_PUBLIC_URL -> KYOUBE_PUBLIC_URL");
    expect(check.detail).toContain("PAPERCLIP_VERSION -> KYOUBE_CORE_VERSION");
    expect(check.detail).toContain("migrate-from-0.1.sh");
  });

  it("maps the three keys the compose file still accepts", () => {
    expect(LEGACY_ENV_KEYS).toEqual({
      PAPERCLIP_PUBLIC_URL: "KYOUBE_PUBLIC_URL",
      PAPERCLIP_DEPLOYMENT_EXPOSURE: "KYOUBE_DEPLOYMENT_EXPOSURE",
      PAPERCLIP_VERSION: "KYOUBE_CORE_VERSION",
    });
  });
});

describe("legacyHomeLinkCheck", () => {
  it("is quiet without the migration marker", async () => {
    expect(await legacyHomeLinkCheck("/kyoubeai", async () => false)).toEqual({ name: "legacy home link", ok: true, detail: "none" });
  });

  it("explains the compatibility link while the marker exists", async () => {
    const seen: string[] = [];
    const check = await legacyHomeLinkCheck("/kyoubeai", async (file) => { seen.push(file); return true; });
    expect(seen).toEqual(["/kyoubeai/.migrated-from-paperclip-home"]);
    expect(check.ok).toBe(true);
    expect(check.detail).toContain("/paperclip -> /kyoubeai");
    expect(check.detail).toContain("--check");
  });
});

function status(name: string, binPath: string | null, version: string | null = "1.0"): HarnessStatus {
  const spec = HARNESSES.find((entry) => entry.name === name)!;
  return {
    spec,
    path: binPath,
    origin: binPath === null ? null : binPath.startsWith("/kyoubeai/") ? "yours" : "core image",
    version: binPath === null ? null : version,
  };
}

describe("harnessChecks", () => {
  it("prints one ok line per installed harness", () => {
    const checks = harnessChecks([status("claude", "/usr/local/bin/claude"), status("pi", null), status("hermes", "/kyoubeai/.local/bin/hermes", null)]);
    expect(checks).toEqual([
      { name: "claude cli", ok: true, detail: "1.0 — core image (/usr/local/bin/claude)" },
      { name: "hermes cli", ok: true, detail: "does not run — reinstall: kyoube harness install hermes — yours (/kyoubeai/.local/bin/hermes)" },
    ]);
  });

  it("says how to install one when there is none", () => {
    expect(harnessChecks([status("claude", null)])).toEqual([
      { name: "harnesses", ok: true, detail: "none installed — see README → Harnesses (kyoube harness install <name>)" },
    ]);
  });
});

describe("harnessesInUseCheck", () => {
  const statuses = [status("claude", "/usr/local/bin/claude"), status("pi", null), status("hermes", null)];

  it("passes when every harness agents use is installed", () => {
    expect(harnessesInUseCheck(statuses, new Map([["claude_local", 2], ["process", 1]]))).toEqual({
      name: "harnesses in use", ok: true, detail: "claude_local (2), process (1)",
    });
  });

  it("fails and names the install command for a missing harness", () => {
    const check = harnessesInUseCheck(statuses, new Map([["pi_local", 6], ["hermes_local", 1]]));
    expect(check.ok).toBe(false);
    expect(check.detail).toBe("hermes_local (1), pi_local (6) — not installed: pi, hermes (kyoube harness install pi; kyoube harness install hermes)");
  });

  it("is quiet with no agents", () => {
    expect(harnessesInUseCheck(statuses, new Map())).toEqual({ name: "harnesses in use", ok: true, detail: "no agents yet" });
  });

  it("fails when an installed harness does not run", () => {
    const broken = [status("claude", "/usr/local/bin/claude"), status("pi", "/kyoubeai/.local/bin/pi"), status("hermes", "/kyoubeai/.local/bin/hermes", null)];
    expect(harnessesInUseCheck(broken, new Map([["hermes_local", 1], ["pi_local", 2]]))).toEqual({
      name: "harnesses in use", ok: false, detail: "hermes_local (1), pi_local (2) — does not run: hermes (kyoube harness install hermes)",
    });
  });

  it("does not fail for a broken harness no agent uses", () => {
    const broken = [status("claude", "/usr/local/bin/claude"), status("hermes", "/kyoubeai/.local/bin/hermes", null)];
    expect(harnessesInUseCheck(broken, new Map([["claude_local", 1]]))).toEqual({ name: "harnesses in use", ok: true, detail: "claude_local (1)" });
  });

  it("names both the missing and the broken harnesses, missing first", () => {
    const mixed = [status("claude", "/usr/local/bin/claude"), status("pi", null), status("hermes", "/kyoubeai/.local/bin/hermes", null)];
    expect(harnessesInUseCheck(mixed, new Map([["pi_local", 6], ["hermes_local", 1]]))).toEqual({
      name: "harnesses in use",
      ok: false,
      detail: "hermes_local (1), pi_local (6) — not installed: pi (kyoube harness install pi) — does not run: hermes (kyoube harness install hermes)",
    });
  });
});

describe("systemPackagesCheck", () => {
  it("lists the kept packages", () => {
    expect(systemPackagesCheck("ffmpeg\ntree\n", "ok 2", "/kyoubeai/.kyoube/apt-restore.log")).toEqual({
      name: "system packages", ok: true, detail: "2 kept: ffmpeg, tree",
    });
  });

  it("explains how to keep one when there is none", () => {
    expect(systemPackagesCheck(null, null, "/log").detail).toBe("none kept (sudo apt install <package> keeps one across restarts and updates)");
  });

  it("fails when the reinstall at start failed, naming the log", () => {
    const check = systemPackagesCheck("gone-in-trixie\n", "failed 100", "/kyoubeai/.kyoube/apt-restore.log");
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("/kyoubeai/.kyoube/apt-restore.log");
    expect(check.detail).toContain("gone-in-trixie");
  });

  it("shortens a long list", () => {
    const list = Array.from({ length: 11 }, (_, i) => `pkg${i}`).join("\n");
    expect(systemPackagesCheck(list, "ok 0", "/log").detail).toBe("11 kept: pkg0, pkg1, pkg2, pkg3, pkg4, pkg5, pkg6, pkg7, … (3 more)");
  });
});

describe("claudeCredentialDetail", () => {
  it("reports when the unmanaged login's access token runs out", () => {
    const raw = JSON.stringify({ claudeAiOauth: { accessToken: "x", expiresAt: Date.UTC(2026, 9, 1, 12) } });
    expect(claudeCredentialDetail(raw, "/kyoubeai/.claude/.credentials.json")).toBe(
      "present (/kyoubeai/.claude/.credentials.json); access token until 2026-10-01T12:00:00.000Z, which Claude refreshes itself",
    );
  });

  it("says what the file is for when it is missing, and survives a broken file", () => {
    expect(claudeCredentialDetail(null, "/f")).toBe("not found (/f) — only agents without an AI connection use it");
    expect(claudeCredentialDetail("{", "/f")).toBe("present but unreadable (/f)");
  });
});

describe("agentRulesChecks", () => {
  const NOW = Date.parse("2026-10-01T10:00:00Z");
  const pass = (overrides: Partial<PassReport> = {}): PassReport => ({
    at: "2026-10-01T09:59:00.000Z",
    mode: "apply",
    failures: [],
    companies: [{
      companyId: "c1", name: "Acme", governance: "already", rulesUpdated: [], writes: 0, failures: [],
      skipped: [{ agent: "Bot", reason: "it still uses the legacy prompt template" }],
      guard: { managers: ["m"], updated: [], skipped: [], failures: [], selfTest: { status: "pass", detail: "ok" } },
    }],
    ...overrides,
  });
  const state = (lastPass: PassReport | null): AgentRulesState => ({ ...EMPTY_STATE, lastPass });

  it("is ok when switched off, and says the loop still syncs user groups (R15)", () => {
    expect(agentRulesChecks({ KYOUBE_AGENT_RULES: "off" }, state(null), NOW)).toEqual([{ name: "agent rules", ok: true, detail: "off (KYOUBE_AGENT_RULES=off); the loop still syncs user groups" }, { name: "user groups", ok: false, detail: expect.stringContaining("no group sync yet") }]);
  });

  it("with the rules off, reports the last group-only sync: ok, stale, failed, and its skipped agents", () => {
    const groupsPass = (overrides: Partial<PassReport> = {}): PassReport => ({
      at: "2026-10-01T09:59:00.000Z", mode: "groups", failures: [],
      companies: [{ companyId: "c1", name: "Acme", governance: "already", guard: null, rulesUpdated: [], writes: 0, failures: [], skipped: [] }],
      ...overrides,
    });
    const off = { KYOUBE_AGENT_RULES: "off" };
    const withGroups = (lastGroupsPass: PassReport): AgentRulesState => ({ ...EMPTY_STATE, lastGroupsPass });
    expect(agentRulesChecks(off, withGroups(groupsPass()), NOW)).toEqual([{ name: "agent rules", ok: true, detail: "off (KYOUBE_AGENT_RULES=off); the loop still syncs user groups" }, { name: "user groups", ok: true, detail: "synced in 1 company as of 2026-10-01T09:59:00.000Z" }]);
    expect(agentRulesChecks(off, withGroups(groupsPass({ at: "2026-10-01T09:50:00.000Z" })), NOW)[1]).toMatchObject({ name: "user groups", ok: false, detail: expect.stringContaining("more than 5 minutes ago") });
    const failing = groupsPass();
    failing.companies[0]!.failures = [{ step: "groups", error: "the board key's user must be an owner or admin of \"Acme\"" }];
    failing.companies[0]!.skipped = [{ agent: "Bot", reason: "its authorization policy has keys KyoubeAI does not change" }];
    expect(agentRulesChecks(off, withGroups(failing), NOW).slice(1)).toEqual([
      { name: "user groups", ok: false, detail: "Acme: groups failed: the board key's user must be an owner or admin of \"Acme\"" },
      { name: "user groups skipped", ok: true, detail: "Acme / Bot: its authorization policy has keys KyoubeAI does not change" },
    ]);
    // With the rules on, a group-only pass left from an earlier "off" is not shown.
    expect(agentRulesChecks({}, { ...withGroups(failing), lastPass: pass() }, NOW).map((check) => check.name)).toEqual(["agent rules", "agent rules skipped"]);
  });

  it("fails before the first pass", () => {
    expect(agentRulesChecks({}, state(null), NOW)[0]).toMatchObject({ name: "agent rules", ok: false });
  });

  it("is ok for a fresh, clean pass and lists skipped agents on their own line", () => {
    const [main, skipped] = agentRulesChecks({}, state(pass()), NOW);
    expect(main).toEqual({ name: "agent rules", ok: true, detail: "in force in 1 company (self-test passed in 1) as of 2026-10-01T09:59:00.000Z" });
    expect(skipped).toEqual({ name: "agent rules skipped", ok: true, detail: "Acme / Bot: it still uses the legacy prompt template" });
  });

  it("fails on a stale pass", () => {
    expect(agentRulesChecks({}, state(pass({ at: "2026-10-01T09:50:00.000Z" })), NOW)[0]?.detail).toContain("more than 5 minutes ago");
  });

  it("fails on a recorded failure and names the first", () => {
    const failing = pass();
    failing.companies[0]!.failures = [{ step: "guard", error: "the core no longer accepts POST /x (404): gone" }, { step: "rules", agent: "Coder", error: "nope" }];
    expect(agentRulesChecks({}, state(failing), NOW)[0]).toEqual({ name: "agent rules", ok: false, detail: "Acme: guard failed: the core no longer accepts POST /x (404): gone (and 1 more)" });
  });

  it("fails after off while the switch is still on", () => {
    expect(agentRulesChecks({}, state(pass({ mode: "revert" })), NOW)[0]?.detail).toContain("removed at");
  });

  it("names, on a line of its own, each company whose only Kyoube tools connections are archived, with the rules on or off", () => {
    const company = (companyId: string, name: string, tools: NonNullable<PassReport["companies"][number]["tools"]>) => ({
      companyId, name, governance: "already" as const, guard: null, rulesUpdated: [], writes: 0, failures: [], skipped: [], tools,
    });
    const companies = [company("c1", "Acme", "removed"), company("c2", "Beta", "present"), company("c3", "Gamma", "removed"), company("c4", "Delta", "restored")];
    const line = { name: "kyoube tools", ok: true, detail: 'removed in "Acme", "Gamma": agents there have no Kyoube tools until an owner or admin connects Kyoube Data & Apps there again' };
    expect(agentRulesChecks({}, state(pass({ companies })), NOW).at(-1)).toEqual(line);
    expect(agentRulesChecks({ KYOUBE_AGENT_RULES: "off" }, { ...EMPTY_STATE, lastGroupsPass: pass({ mode: "groups", companies }) }, NOW).at(-1)).toEqual(line);
    // Only the pass that is running counts: an "off" left over from before is not shown with the rules on.
    expect(agentRulesChecks({}, { ...EMPTY_STATE, lastPass: pass(), lastGroupsPass: pass({ mode: "groups", companies }) }, NOW).map((check) => check.name)).toEqual(["agent rules", "agent rules skipped"]);
    expect(agentRulesChecks({}, state(pass({ companies: [company("c2", "Beta", "present")] })), NOW).map((check) => check.name)).toEqual(["agent rules", "agent rules skipped"]);
  });
});

describe("agentRulesDoctorChecks", () => {
  const NOW = Date.parse("2026-10-01T10:00:00Z");
  const statePath = "/some/state/path.json";
  const lastPass = (mode: PassReport["mode"]): PassReport => ({ at: "2026-10-01T09:59:00.000Z", mode, failures: [], companies: [] });

  it("with a read that rejects with EACCES, resolves to exactly one FAIL line", async () => {
    const read = async () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); };
    const result = await agentRulesDoctorChecks({}, statePath, NOW, read);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ name: "agent rules", ok: false });
    expect(result[0]!.detail).toContain("cannot read");
    expect(result[0]!.detail).toContain("EACCES");
  });

  it("with KYOUBE_AGENT_RULES: off and a read that throws, returns the ok off line and an unreadable group sync", async () => {
    const read = async () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); };
    const result = await agentRulesDoctorChecks({ KYOUBE_AGENT_RULES: "off" }, statePath, NOW, read);
    expect(result).toEqual([{ name: "agent rules", ok: true, detail: "off (KYOUBE_AGENT_RULES=off); the loop still syncs user groups" }, { name: "user groups", ok: false, detail: "cannot read /some/state/path.json: EACCES: permission denied" }]);
  });

  it("with KYOUBE_AGENT_RULES: off while the last pass applied the rules, fails and says how to take them out", async () => {
    const read = async () => ({ ...EMPTY_STATE, lastPass: lastPass("apply") });
    const result = await agentRulesDoctorChecks({ KYOUBE_AGENT_RULES: "off" }, statePath, NOW, read);
    expect(result).toEqual([{ name: "agent rules", ok: false, detail: "off (KYOUBE_AGENT_RULES=off), but the rules are still applied: run kyoube agent-rules off" }, { name: "user groups", ok: false, detail: expect.stringContaining("no group sync yet") }]);
  });

  it("with KYOUBE_AGENT_RULES: off after kyoube agent-rules off, returns the ok off line", async () => {
    const read = async () => ({ ...EMPTY_STATE, lastPass: lastPass("revert"), lastGroupsPass: lastPass("groups") });
    const result = await agentRulesDoctorChecks({ KYOUBE_AGENT_RULES: "off" }, statePath, NOW, read);
    expect(result).toEqual([{ name: "agent rules", ok: true, detail: "off (KYOUBE_AGENT_RULES=off); the loop still syncs user groups" }, { name: "user groups", ok: true, detail: "synced in 0 companies as of 2026-10-01T09:59:00.000Z" }]);
  });

  it("with a read that resolves a state whose lastPass is {}, returns one FAIL line instead of throwing", async () => {
    const read = async () => ({ ...EMPTY_STATE, lastPass: {} as any });
    const result = await agentRulesDoctorChecks({}, statePath, NOW, read);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ name: "agent rules", ok: false });
  });

  it("with the default read on a directory path (EISDIR), returns the FAIL line", async () => {
    const tmpdir = await mkdtemp(path.join(os.tmpdir(), "kyoube-doctor-test-"));
    try {
      const result = await agentRulesDoctorChecks({}, tmpdir, NOW);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ name: "agent rules", ok: false });
      expect(result[0]!.detail).toContain("cannot read");
      expect(result[0]!.detail).toContain("EISDIR");
    } finally {
      // Cleanup is best-effort; test framework will clean tmpdir
    }
  });
});

describe("formatCheck", () => {
  it("prints ok, WARN or FAIL", () => {
    expect(formatCheck({ name: "x", ok: true, detail: "d" })).toBe(`ok   ${"x".padEnd(20)} d`);
    expect(formatCheck({ name: "x", ok: true, warn: true, detail: "d" })).toBe(`WARN ${"x".padEnd(20)} d`);
    expect(formatCheck({ name: "x", ok: false, detail: "d" })).toBe(`FAIL ${"x".padEnd(20)} d`);
  });
});

describe("licenceEnforcementCheck", () => {
  const opts = (module: unknown, text: string | null) => ({
    modulePath: "/opt/kyoube/license/enforce.mjs",
    authModulePath: "/app/server/dist/auth/better-auth.js",
    importModule: async () => { if (module instanceof Error) throw module; return module; },
    readText: async () => text,
  });
  it("is ok when the module loads and the hook is in the served auth module", async () => {
    expect(await licenceEnforcementCheck(opts({ checkSeat: () => {} }, "x /* kyoube-license-seat-limit */ y"))).toEqual({ name: "licence enforcement", ok: true, detail: "active (the sign-up hook calls /opt/kyoube/license/enforce.mjs)" });
  });
  it("fails when the module can't load or has no checkSeat", async () => {
    expect((await licenceEnforcementCheck(opts(new Error("ENOENT"), "kyoube-license-seat-limit"))).ok).toBe(false);
    expect((await licenceEnforcementCheck(opts({}, "kyoube-license-seat-limit"))).detail).toContain("has no checkSeat");
  });
  it("fails when the hook isn't in the served auth module", async () => {
    const check = await licenceEnforcementCheck(opts({ checkSeat: () => {} }, "export {}"));
    expect(check).toMatchObject({ ok: false });
    expect(check.detail).toContain("/app/server/dist/auth/better-auth.js has no licensing hook");
  });
  it("fails when the served auth module has more than one databaseHooks block", async () => {
    const check = await licenceEnforcementCheck(opts({ checkSeat: () => {} }, "databaseHooks: {} /* kyoube-license-seat-limit */ databaseHooks: {}"));
    expect(check).toMatchObject({ ok: false });
    expect(check.detail).toContain("has more than one databaseHooks block: a core change may override the licensing hook");
  });
});

describe("licenceCheck", () => {
  const status = (key: string | null, count: number) => licenseStatus({ key, instanceId: null, userCount: count, now: new Date("2026-10-03T00:00:00Z"), trustedKeys: {} });
  it("is a plain ok within the limit", () => {
    expect(licenceCheck(status(null, 2), null)).toEqual({ name: "licence", ok: true, detail: "Free: 2 of 5 users" });
  });
  it("warns at the limit and when the stored key isn't valid, without failing", () => {
    expect(licenceCheck(status(null, 5), null)).toMatchObject({ ok: true, warn: true, detail: "Free: 5 of 5 users — at the user limit: the next sign-up is refused" });
    expect(licenceCheck(status("KYB1.bad.key", 1), null)).toMatchObject({ ok: true, warn: true });
    expect(licenceCheck(status("KYB1.bad.key", 1), null).detail).toContain("doesn't look like a KyoubeAI licence key");
  });
  it("names the snapshot when the count came from it", () => {
    expect(licenceCheck(status(null, 2), "2026-10-03T00:00:00.000Z").detail).toBe("Free: 2 of 5 users (count from the user snapshot of 2026-10-03T00:00:00.000Z)");
  });
});

/** The case table the Files plugin's rule (plugins/kyoube-files/src/workspace-roots.ts) is held to: doctor's copy must agree with it. */
interface RootCase { path: string; companyId: string; projectId: string; home: string; refused: boolean; why: string }
const rootCases = JSON.parse(readFileSync(new URL("../../../packages/plugin-kit/tests/fixtures/workspace-root-cases.json", import.meta.url), "utf8")) as RootCase[];

describe("refusedProjectFolder", () => {
  it.each(rootCases)("'$path' for project '$projectId' of company '$companyId' in $home: refused=$refused ($why)", (rootCase) => {
    expect(refusedProjectFolder(rootCase.path, rootCase.home, rootCase.companyId, rootCase.projectId)).toBe(rootCase.refused);
  });

  it("follows links, as the plugin does, and refuses a link followed by ..", async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "kyoube-doctor-roots-")));
    try {
      const company = "6f1c0a2e-5b7d-4c3e-9a1f-2b3c4d5e6f70";
      const project = "8a7b6c5d-4e3f-4a2b-9c1d-0e1f2a3b4c5d";
      const home = path.join(base, "home");
      const projects = path.join(home, "instances", "default", "projects", company);
      await mkdir(path.join(home, "instances", "default", "secrets"), { recursive: true });
      await mkdir(path.join(projects, project, "_default"), { recursive: true });
      await mkdir(path.join(base, "srv"), { recursive: true });
      await mkdir(path.join(base, "run"), { recursive: true });
      await mkdir(path.join(base, "var"), { recursive: true });
      // As in the image, where /var/run is a link to /run.
      await symlink("../run", path.join(base, "var", "run"));
      await symlink(path.join(home, "instances", "default", "secrets"), path.join(base, "srv", "keys"));
      await symlink(path.join(home, "instances", "default", "secrets"), path.join(projects, project, "_default", "keys"));
      await symlink(home, path.join(base, "home-link"));
      expect(await realpath(`${base}/var/run/../home/instances/default/secrets`)).toBe(path.join(home, "instances", "default", "secrets"));
      expect(await refusedProjectFolderOnDisk(`${base}/var/run/../home/instances/default/secrets`, home, company, project)).toBe(true);
      expect(await refusedProjectFolderOnDisk(path.join(base, "srv", "keys"), home, company, project)).toBe(true);
      expect(await refusedProjectFolderOnDisk(path.join(projects, project, "_default", "keys"), home, company, project)).toBe(true);
      expect(await refusedProjectFolderOnDisk(path.join(base, "home-link", ".claude"), home, company, project)).toBe(true);
      // The image's /opt is a real folder, as the test machine's is; /opt/kyoube need not exist here.
      if (existsSync("/opt") && realpathSync("/opt") === "/opt") {
        await symlink("/opt", path.join(base, "opt-link"));
        expect(await refusedProjectFolderOnDisk(path.join(base, "opt-link", "kyoube", "visibility"), home, company, project)).toBe(true);
        expect(await refusedProjectFolderOnDisk(path.join(base, "opt-link", "other"), home, company, project)).toBe(false);
      }
      expect(await refusedProjectFolderOnDisk(path.join(projects, project, "_default"), home, company, project)).toBe(false);
      expect(await refusedProjectFolderOnDisk(path.join(base, "srv"), home, company, project)).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("warns for a folder behind more links than the system follows in one go, as the plugin refuses it", async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "kyoube-doctor-eloop-")));
    try {
      const company = "6f1c0a2e-5b7d-4c3e-9a1f-2b3c4d5e6f70";
      const project = "8a7b6c5d-4e3f-4a2b-9c1d-0e1f2a3b4c5d";
      const home = path.join(base, "home");
      const secrets = path.join(home, "instances", "default", "secrets");
      const repo = path.join(home, "instances", "default", "projects", company, project, "some-repo");
      await mkdir(secrets, { recursive: true });
      // a -> l1 -> ... -> l29 -> d (30 links), d/b -> m1 -> ... -> m14 -> the secrets folder (15 links).
      await mkdir(path.join(repo, "d"), { recursive: true });
      const first = ["a", ...Array.from({ length: 29 }, (_, i) => `l${i + 1}`)];
      for (const [i, name] of first.entries()) await symlink(first[i + 1] ?? "d", path.join(repo, name));
      const second = ["b", ...Array.from({ length: 14 }, (_, i) => `m${i + 1}`)];
      for (const [i, name] of second.entries()) await symlink(second[i + 1] ?? path.relative(path.join(repo, "d"), secrets), path.join(repo, "d", name));
      const folder = path.join(repo, "a", "b");
      await expect(realpath(folder)).rejects.toMatchObject({ code: "ELOOP" });
      expect(await refusedProjectFolderOnDisk(folder, home, company, project)).toBe(true);
      const client = {
        listCompanies: async () => [{ id: company, name: "Acme" }],
        listProjectFolders: async () => [{ projectId: project, projectName: "Site", workspaceName: "main", cwd: folder }],
      };
      expect(await projectFoldersDoctorCheck(home, client)).toMatchObject({ name: "project folders", warn: true, detail: expect.stringContaining(`Acme / Site (${folder})`) });
      // A link that leads nowhere, and a folder under a file, cannot be resolved either.
      await symlink(path.join(base, "nowhere"), path.join(base, "dangling"));
      expect(await refusedProjectFolderOnDisk(path.join(base, "dangling"), home, company, project)).toBe(true);
      await writeFile(path.join(base, "file.txt"), "x");
      expect(await refusedProjectFolderOnDisk(path.join(base, "file.txt", "x"), home, company, project)).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("projectFoldersCheck", () => {
  const folder = (cwd: string, projectName = "Site") => ({ company: "Acme", projectId: "p1", projectName, workspaceName: "main", cwd });

  it("warns for each project folder the Files tab refuses, naming the project and the folder", () => {
    const check = projectFoldersCheck(2, [folder("/kyoubeai/instances/default/secrets", "Leaky")]);
    expect(check).toMatchObject({ name: "project folders", ok: true, warn: true });
    expect(check.detail).toContain("Acme / Leaky (/kyoubeai/instances/default/secrets)");
    expect(check.detail).toContain("the Files tab will not open");
    expect(formatCheck(check)).toMatch(/^WARN/);
  });

  it("passes when none is refused", () => {
    expect(projectFoldersCheck(5, [])).toEqual({ name: "project folders", ok: true, detail: "5 configured, none on KyoubeAI's own or the system's folders" });
  });

  it("names the first three and counts the rest", () => {
    const check = projectFoldersCheck(9, ["A", "B", "C", "D", "E"].map((name) => folder("/kyoubeai", name)));
    expect(check.detail).toContain("Acme / C (/kyoubeai)");
    expect(check.detail).not.toContain("Acme / D");
    expect(check.detail).toContain("and 2 more");
  });
});

describe("projectFoldersDoctorCheck", () => {
  const own = (company: string) => `/kyoubeai/instances/default/projects/${company}/p1/_default`;

  it("reads every company's project folders from the core and judges each for its own project", async () => {
    const client = {
      listCompanies: async () => [{ id: "c1", name: "Acme" }, { id: "c2", name: "Beta" }],
      listProjectFolders: async (companyId: string) => companyId === "c1"
        ? [{ projectId: "p1", projectName: "Site", workspaceName: "main", cwd: own("c1") }, { projectId: "p2", projectName: "Blog", workspaceName: "main", cwd: own("c1") }]
        : [{ projectId: "p9", projectName: "Ops", workspaceName: "main", cwd: own("c1") }, { projectId: "p8", projectName: "Notes", workspaceName: "main", cwd: "/kyoubeai/.hermes" }],
    };
    const check = await projectFoldersDoctorCheck("/kyoubeai", client);
    expect(check).toMatchObject({ name: "project folders", warn: true });
    expect(check.detail).toContain(`Acme / Blog (${own("c1")})`);
    expect(check.detail).toContain(`Beta / Ops (${own("c1")})`);
    expect(check.detail).toContain("Beta / Notes (/kyoubeai/.hermes)");
    expect(check.detail).not.toContain("Acme / Site");
  });

  it("passes for a company's own managed folders", async () => {
    const client = { listCompanies: async () => [{ id: "c1", name: "Acme" }], listProjectFolders: async () => [{ projectId: "p1", projectName: "Site", workspaceName: "main", cwd: own("c1") }] };
    expect(await projectFoldersDoctorCheck("/kyoubeai", client)).toEqual({ name: "project folders", ok: true, detail: "1 configured, none on KyoubeAI's own or the system's folders" });
  });

  it("warns, without failing doctor, when the core cannot be asked", async () => {
    const client = { listCompanies: async () => { throw new Error("core down"); }, listProjectFolders: async () => [] };
    expect(await projectFoldersDoctorCheck("/kyoubeai", client)).toEqual({ name: "project folders", ok: true, warn: true, detail: "could not list them: core down" });
  });
});

describe("pushTestEndpointCheck", () => {
  it("says nothing when the smoke test's file is absent", async () => {
    expect(await pushTestEndpointCheck("/kyoubeai", {}, async () => false)).toBeNull();
  });

  it("warns on a private instance and fails a public one", async () => {
    const seen: string[] = [];
    const exists = async (file: string) => { seen.push(file); return true; };
    expect(await pushTestEndpointCheck("/kyoubeai", {}, exists)).toMatchObject({ name: "push test endpoint", ok: true, warn: true });
    expect(await pushTestEndpointCheck("/kyoubeai", { PAPERCLIP_DEPLOYMENT_EXPOSURE: "public" }, exists)).toMatchObject({ name: "push test endpoint", ok: false });
    expect(seen[0]).toBe("/kyoubeai/kyoube/push-test-endpoint");
  });
});

describe("agent questions", () => {
  // taskTotal is every agent-to-agent question on the task, from any agent and of any age; the company id defaults to its name.
  const row = (companyName: string, issueId: string, agentId: string, agentName: string | null, recent: number, taskTotal = recent, companyId = companyName) => ({ companyId, companyName, issueId, agentId, agentName, recent, taskTotal });

  it("sums the last 7 days per company: questions, askers, the top asker and tasks at the limit", () => {
    expect(summarizeQuestions([
      row("Acme", "i1", "a1", "Writer", 2, 3),
      row("Acme", "i2", "a1", "Writer", 1),
      row("Acme", "i3", "a2", "Coder", 1),
      row("Beta", "i9", "b1", null, 1),
    ])).toEqual([
      { company: "Acme", asked: 4, askers: 2, top: { name: "Writer", asked: 3 }, tasksAtLimit: 1 },
      { company: "Beta", asked: 1, askers: 1, top: { name: "b1", asked: 1 }, tasksAtLimit: 0 },
    ]);
    expect(summarizeQuestions([])).toEqual([]);
  });

  it("counts a task once toward the limit, however many agents asked on it", () => {
    expect(summarizeQuestions([row("Acme", "i1", "a1", "Writer", 1, 3), row("Acme", "i1", "m1", "Manager", 1, 3)])[0]).toMatchObject({ asked: 2, askers: 2, tasksAtLimit: 1 });
  });

  it("counts a task at the limit when other agents' older questions bring it there", () => {
    // The only row in the last 7 days is one question; two older ones (by another agent) already used the task's 3.
    expect(summarizeQuestions([row("Acme", "i1", "b1", "Reviewer", 1, 3)])).toEqual([
      { company: "Acme", asked: 1, askers: 1, top: { name: "Reviewer", asked: 1 }, tasksAtLimit: 1 },
    ]);
    expect(summarizeQuestions([row("Acme", "i1", "b1", "Reviewer", 1, 2)])[0]?.tasksAtLimit).toBe(0);
  });

  it("keeps two companies with the same name apart, sorted by name then id", () => {
    expect(summarizeQuestions([
      row("Acme", "i2", "z1", "Zed", 2, 2, "c2"),
      row("Acme", "i1", "a1", "Writer", 1, 3, "c1"),
      row("Aardvark", "i3", "q1", "Q", 1, 1, "c3"),
    ])).toEqual([
      { company: "Aardvark", asked: 1, askers: 1, top: { name: "Q", asked: 1 }, tasksAtLimit: 0 },
      { company: "Acme", asked: 1, askers: 1, top: { name: "Writer", asked: 1 }, tasksAtLimit: 1 },
      { company: "Acme", asked: 2, askers: 1, top: { name: "Zed", asked: 2 }, tasksAtLimit: 0 },
    ]);
  });

  it("says the counts in one line", () => {
    expect(questionCountsText(null)).toBe("counts unavailable (the core database cannot be read)");
    expect(questionCountsText([])).toBe("no questions between agents in the last 7 days");
    expect(questionCountsText([{ company: "Acme", asked: 3, askers: 1, top: { name: "Writer", asked: 3 }, tasksAtLimit: 1 }]))
      .toBe("last 7 days: Acme 3 questions by 1 agent (most: Writer, 3), 1 task at the limit");
    expect(questionCountsText([{ company: "Acme", asked: 1, askers: 1, top: { name: "W", asked: 1 }, tasksAtLimit: 0 }, { company: "Beta", asked: 5, askers: 2, top: { name: "X", asked: 4 }, tasksAtLimit: 2 }]))
      .toBe("last 7 days: Acme 1 question by 1 agent (most: W, 1); Beta 5 questions by 2 agents (most: X, 4), 2 tasks at the limit");
  });

  const okModule = async () => ({ applyAskLevel: () => {} });
  const patched = async () => "x /* kyoube-ask-level (docs/agent-rules.md) */ y";

  it("is ok when the patch and the module are both there, with the counts", async () => {
    expect(await agentQuestionsCheck({ env: {}, summaries: [], importModule: okModule, readText: patched }))
      .toEqual({ name: "agent questions", ok: true, detail: "active; no questions between agents in the last 7 days" });
  });

  it("fails when the module does not load or has no applyAskLevel", async () => {
    const broken = await agentQuestionsCheck({ env: {}, summaries: [], importModule: async () => { throw new Error("ENOENT"); }, readText: patched });
    expect(broken).toMatchObject({ ok: false });
    expect(broken.detail).toMatch(/does not load \(ENOENT\): every question from an agent to an agent is refused/);
    expect(await agentQuestionsCheck({ env: {}, summaries: [], importModule: async () => ({}), readText: patched })).toMatchObject({ ok: false, detail: expect.stringMatching(/has no applyAskLevel/) });
  });

  it("fails when the core patch did not apply", async () => {
    expect(await agentQuestionsCheck({ env: {}, summaries: [], importModule: okModule, readText: async () => "plain" }))
      .toMatchObject({ ok: false, detail: expect.stringMatching(/the core patch did not apply, so agents' questions to agents stay people-only/) });
  });

  it("says off when the rules are off", async () => {
    expect(await agentQuestionsCheck({ env: { KYOUBE_AGENT_RULES: "off" }, summaries: null, importModule: okModule, readText: patched }))
      .toEqual({ name: "agent questions", ok: true, detail: "off (KYOUBE_AGENT_RULES=off): agents' questions follow the core's own rules" });
  });

  it("is still ok when the counts cannot be read", async () => {
    expect(await agentQuestionsCheck({ env: {}, summaries: null, importModule: okModule, readText: patched }))
      .toEqual({ name: "agent questions", ok: true, detail: "active; counts unavailable (the core database cannot be read)" });
  });

  describe("agentQuestionsDoctorCheck", () => {
    const deps = (read: (url: string) => Promise<never[]>) => ({ read, importModule: okModule, readText: patched });

    it("reads the counts from the core database URL and shows them", async () => {
      const urls: string[] = [];
      const check = await agentQuestionsDoctorCheck({ DATABASE_URL: "postgres://core/db" }, deps(async (url) => { urls.push(url); return []; }));
      expect(check).toEqual({ name: "agent questions", ok: true, detail: "active; no questions between agents in the last 7 days" });
      expect(urls).toEqual(["postgres://core/db"]);
    });

    it("stays ok, with the counts unavailable, when the database cannot be read", async () => {
      let calls = 0;
      const check = await agentQuestionsDoctorCheck({ DATABASE_URL: "postgres://core/db" }, deps(async () => { calls += 1; throw new Error("connect ECONNREFUSED"); }));
      expect(calls).toBe(1);
      expect(check).toEqual({ name: "agent questions", ok: true, detail: "active; counts unavailable (the core database cannot be read)" });
    });

    it("stays ok, with the counts unavailable, when DATABASE_URL is not set", async () => {
      let calls = 0;
      const check = await agentQuestionsDoctorCheck({}, deps(async () => { calls += 1; return []; }));
      expect(calls).toBe(0);
      expect(check).toEqual({ name: "agent questions", ok: true, detail: "active; counts unavailable (the core database cannot be read)" });
    });

    it("does not read the database when the rules are off, however the switch is written", async () => {
      let calls = 0;
      const check = await agentQuestionsDoctorCheck({ KYOUBE_AGENT_RULES: " OFF ", DATABASE_URL: "postgres://core/db" }, deps(async () => { calls += 1; return []; }));
      expect(calls).toBe(0);
      expect(check).toEqual({ name: "agent questions", ok: true, detail: "off (KYOUBE_AGENT_RULES=off): agents' questions follow the core's own rules" });
    });

    it("still fails when the patch is missing, whatever the counts", async () => {
      const check = await agentQuestionsDoctorCheck({ DATABASE_URL: "postgres://core/db" }, { read: async () => [], importModule: okModule, readText: async () => "plain" });
      expect(check).toMatchObject({ name: "agent questions", ok: false });
    });
  });
});

describe("boardKeyDoctorCheck", () => {
  const NOW = new Date("2026-10-21T10:00:00Z");

  async function keyFile(withKey: boolean) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "kyoube-doctor-key-"));
    const keyPath = path.join(dir, "board-key.json");
    if (withKey) await writeBoardKey(keyPath, { token: "stored", userId: "u1", createdAt: "2026-09-12T16:11:31.375Z" });
    return keyPath;
  }

  function core(expiresAt: string | null | Error): BoardKeyApi {
    const fail = async () => { if (expiresAt instanceof Error) throw expiresAt; };
    return {
      whoAmI: async () => { await fail(); return { userId: "u1", keyId: "k1" }; },
      listKeys: async () => [{ id: "k1", expiresAt: expiresAt instanceof Error ? null : expiresAt }],
      createKey: async () => { throw new Error("doctor never mints"); },
      revokeKey: async () => { throw new Error("doctor never revokes"); },
    };
  }

  const check = async (env: NodeJS.ProcessEnv, withKey: boolean, expiresAt: string | null | Error) =>
    boardKeyDoctorCheck({ env, keyPath: await keyFile(withKey), apiBase: "http://app:3100", api: core(expiresAt), now: NOW });
  const refused = new CoreApiError(401, null, "Agent token did not verify; obtain fresh credentials and retry");

  it("says when the stored key expires, and that it is renewed", async () => {
    expect(await check({}, true, "2026-11-10T10:00:00.000Z")).toEqual({ name: "board key", ok: true, detail: "stored (user u1), expires 2026-11-10, renewed automatically a week before" });
    expect(await check({}, true, null)).toEqual({ name: "board key", ok: true, detail: "stored (user u1), never expires" });
  });

  it("gives the loop its hour to renew, then warns that renewal is not happening", async () => {
    expect(await check({}, true, "2026-10-27T22:00:00.000Z")).toEqual({ name: "board key", ok: true, detail: "stored (user u1), expires 2026-10-27, renewed automatically a week before" });
    expect(await check({}, true, "2026-10-26T10:00:00.000Z")).toEqual({
      name: "board key",
      ok: true,
      warn: true,
      detail: "stored (user u1), expires 2026-10-26 and was not renewed: the app log says why (kyoube: could not renew the board key)",
    });
  });

  it("fails a key the core no longer takes, with the fix", async () => {
    expect(await check({}, true, refused)).toEqual({
      name: "board key",
      ok: false,
      detail: "stored (user u1), but the core no longer takes it (stored 2026-09-12; a key from kyoube setup lasts 30 days. Run kyoube setup and approve its link as an instance admin; docs/operations.md)",
    });
    expect(await check({ KYOUBE_BOARD_API_KEY: "env" }, false, refused)).toEqual({
      name: "board key",
      ok: false,
      detail: "from environment, but the core no longer takes it (replace KYOUBE_BOARD_API_KEY; docs/operations.md)",
    });
  });

  it("leaves a key from the environment to the operator, warning a week before it expires", async () => {
    expect(await check({ KYOUBE_BOARD_API_KEY: "env" }, true, "2026-11-10T10:00:00.000Z")).toEqual({ name: "board key", ok: true, detail: "from environment, expires 2026-11-10" });
    expect(await check({ KYOUBE_BOARD_API_KEY: "env" }, true, "2026-10-26T10:00:00.000Z")).toMatchObject({ ok: true, warn: true, detail: expect.stringContaining("replace KYOUBE_BOARD_API_KEY before then") });
  });

  it("reports a missing key, and only warns when the core cannot say when a key expires", async () => {
    expect(await check({}, false, null)).toEqual({ name: "board key", ok: false, detail: "missing — run kyoube setup" });
    expect(await check({}, true, new Error("connect ECONNREFUSED"))).toEqual({ name: "board key", ok: true, warn: true, detail: "stored (user u1); could not read when it expires: connect ECONNREFUSED" });
  });
});

describe("assistantConnectionsCheck", () => {
  const link = (url: string) => `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=KyoubeAI&connectorUrl=${encodeURIComponent(`${url}/mcp/kyoubeai`)}`;
  const reply = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
  const run = (
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
    over: Partial<{ publicUrl: string; boardKey: string | null; companyId: string | null }> = {},
  ) => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return handler(String(input), init);
    }) as typeof fetch;
    // The bare origin, as runDoctor passes config.paperclipApiUrl.
    return assistantConnectionsCheck({ publicUrl: "https://kyoube.example.com", apiBase: "http://127.0.0.1:3100", boardKey: "key", companyId: "c1", fetchImpl, ...over }).then((check) => ({ check, calls }));
  };
  const metadata = { resource: "https://kyoube.example.com/mcp/kyoubeai", authorization_servers: ["https://kyoube.example.com"] };
  const on = (url: string) => (url.includes("/.well-known/") ? reply(200, metadata) : reply(200, { version: 1, tools: url.includes("/kyoube.files/") ? [] : [{}, {}, {}] }));
  // The SPA fallback: what the core answers when it mounted no MCP routes (a public URL that is neither https nor loopback).
  const page = () => new Response("<!doctype html><html></html>", { status: 200, headers: { "Content-Type": "text/html" } });
  // Core 2026.1207.0 answers the experimental settings with enablePublicMcp always true (a stored false is
  // ignored); the doctor reads only that the endpoint answers, so a body with or without the field is the same.
  const spaWithSettings = (body: unknown, status = 200) => (url: string) =>
    url.includes("/.well-known/") ? page() : url.endsWith("/api/instance/settings/experimental") ? reply(status, body) : reply(404);

  it("does not take a 503 for assistant connections being off, since the core has no off switch", async () => {
    const { check, calls } = await run(() => reply(503, { error: "temporarily_unavailable" }));
    expect(check).toEqual({ name: "assistant connections", ok: false, detail: "could not read the MCP sign-in metadata (503) (docs/mcp.md)" });
    expect(calls[0]!.url).toBe("http://127.0.0.1:3100/.well-known/oauth-protected-resource/mcp/kyoubeai");
  });

  it("fails when it is on but the public URL is not https", async () => {
    const { check } = await run(on, { publicUrl: "http://kyoube.lan" });
    expect(check).toEqual({ name: "assistant connections", ok: false, detail: "on, but KYOUBE_PUBLIC_URL is not https:// — assistants cannot sign in (docs/mcp.md)" });
  });

  it("accepts localhost public URLs on any port", async () => {
    for (const publicUrl of ["http://localhost:3100", "http://127.0.0.1", "http://[::1]:3100"]) {
      const { check } = await run(on, { publicUrl });
      expect(check.ok, publicUrl).toBe(true);
    }
  });

  it("fails on a plain-http LAN address (the core mounts no MCP routes there) once the core answers, whatever the settings say about enablePublicMcp", async () => {
    const notHttps = { name: "assistant connections", ok: false, detail: "on, but KYOUBE_PUBLIC_URL is not https:// — assistants cannot sign in (docs/mcp.md)" };
    // 1207's answer (always true), an answer without the field, and a stored false the core now ignores.
    for (const body of [{ enablePublicMcp: true }, {}, { enablePublicMcp: false }]) {
      const { check, calls } = await run(spaWithSettings(body), { publicUrl: "http://192.168.1.10:3100" });
      expect(check, JSON.stringify(body)).toEqual(notHttps);
      expect(calls[1]!.url).toBe("http://127.0.0.1:3100/api/instance/settings/experimental");
      expect((calls[1]!.init?.headers as Record<string, string>).Authorization).toBe("Bearer key");
    }
    // The body is not read, so one that is not JSON is the same.
    const notJson = (url: string) => (url.includes("/.well-known/") ? page() : url.endsWith("/api/instance/settings/experimental") ? new Response("ok", { status: 200 }) : reply(404));
    expect((await run(notJson, { publicUrl: "http://192.168.1.10:3100" })).check).toEqual(notHttps);
  });

  it("cannot tell on a plain-http LAN address when the core does not answer the settings", async () => {
    expect((await run(spaWithSettings({ enablePublicMcp: true }, 403), { publicUrl: "http://192.168.1.10:3100" })).check).toEqual({
      name: "assistant connections", ok: false, detail: "could not read the MCP sign-in metadata (settings 403) (docs/mcp.md)",
    });
    expect((await run((url) => { if (url.includes("/.well-known/")) return page(); throw new Error("connect ECONNREFUSED"); }, { publicUrl: "http://192.168.1.10:3100" })).check.detail)
      .toBe("could not read the MCP sign-in metadata (settings: connect ECONNREFUSED) (docs/mcp.md)");
    expect((await run(spaWithSettings({ enablePublicMcp: true }), { publicUrl: "http://192.168.1.10:3100", boardKey: null })).check.detail).toBe("could not read the MCP sign-in metadata (no board key) (docs/mcp.md)");
  });

  it("does not take a page for the sign-in metadata at an https address", async () => {
    const { check, calls } = await run(spaWithSettings({ enablePublicMcp: true }));
    expect(check).toEqual({ name: "assistant connections", ok: false, detail: "could not read the MCP sign-in metadata (200, not the metadata) (docs/mcp.md)" });
    expect(calls).toHaveLength(1);
    expect((await run((url) => (url.includes("/.well-known/") ? reply(200, { hello: 1 }) : reply(404)))).check.detail).toBe("could not read the MCP sign-in metadata (200, not the metadata) (docs/mcp.md)");
  });

  it("gives the Claude Code command, not the Add to Claude link, for a localhost address", async () => {
    const { check } = await run(on, { publicUrl: "http://localhost:3100/" });
    expect(check).toEqual({
      name: "assistant connections",
      ok: true,
      detail: "on at http://localhost:3100/mcp/kyoubeai, 3 KyoubeAI tools — Claude Code: claude mcp add --transport http kyoubeai http://localhost:3100/mcp/kyoubeai",
    });
  });

  it("reports the address, the tool count and the Add to Claude link", async () => {
    const { check, calls } = await run(on, { publicUrl: "https://kyoube.example.com/" });
    expect(check).toEqual({
      name: "assistant connections",
      ok: true,
      detail: `on at https://kyoube.example.com/mcp/kyoubeai, 3 KyoubeAI tools — Add to Claude: ${link("https://kyoube.example.com")}`,
    });
    expect(calls[1]!.url).toBe("http://127.0.0.1:3100/api/plugins/kyoube.apps/api/mcp/tools?companyId=c1");
    expect((calls[1]!.init?.headers as Record<string, string>).Authorization).toBe("Bearer key");
  });

  const tools = (n: number) => reply(200, { version: 1, tools: Array.from({ length: n }, () => ({})) });

  it("counts the file tools with the app tools", async () => {
    const { check, calls } = await run((url) => (url.includes("/.well-known/") ? reply(200, metadata) : url.includes("/kyoube.files/") ? tools(8) : tools(29)));
    expect(check.ok).toBe(true);
    expect(check.warn).toBeUndefined();
    expect(check.detail).toContain("37 KyoubeAI tools —");
    expect(calls[2]!.url).toBe("http://127.0.0.1:3100/api/plugins/kyoube.files/api/mcp/tools?companyId=c1");
    expect((calls[2]!.init?.headers as Record<string, string>).Authorization).toBe("Bearer key");
  });

  it("warns, with the app count, when kyoube.files is not answering", async () => {
    for (const files of [() => reply(500), () => reply(200, { tools: "no" }), () => { throw new Error("down"); }]) {
      const { check } = await run((url) => (url.includes("/.well-known/") ? reply(200, metadata) : url.includes("/kyoube.files/") ? files() : tools(29)));
      expect(check.ok).toBe(true);
      expect(check.warn).toBe(true);
      expect(check.detail).toContain("29 KyoubeAI tools; files tools missing (kyoube.files not answering) —");
    }
  });

  it("fails without fetching the file tools when kyoube.apps is not answering", async () => {
    const { check, calls } = await run((url) => (url.includes("/.well-known/") ? reply(200, metadata) : reply(500)));
    expect(check.ok).toBe(false);
    expect(calls.some((c) => c.url.includes("kyoube.files"))).toBe(false);
  });

  it("fails when the catalogue cannot be fetched", async () => {
    const detail = "on, but the table and app tools are unavailable — see Settings → System plugins → Kyoube Data & Apps → Status → Recent Logs";
    expect((await run((url) => (url.includes("/.well-known/") ? reply(200, metadata) : reply(403)))).check).toEqual({ name: "assistant connections", ok: false, detail });
    expect((await run((url) => { if (url.includes("/.well-known/")) return reply(200, metadata); throw new Error("boom"); })).check.detail).toBe(detail);
    expect((await run(on, { boardKey: null })).check.detail).toBe(detail);
  });

  it("stays ok when there is no company yet", async () => {
    const { check, calls } = await run(on, { companyId: null });
    expect(check).toEqual({ name: "assistant connections", ok: true, detail: "on at https://kyoube.example.com/mcp/kyoubeai — no company yet" });
    expect(calls).toHaveLength(1);
  });

  it("fails when the sign-in metadata cannot be read", async () => {
    expect((await run(() => reply(500))).check).toEqual({ name: "assistant connections", ok: false, detail: "could not read the MCP sign-in metadata (500) (docs/mcp.md)" });
    expect((await run(() => { throw new Error("connect ECONNREFUSED"); })).check.detail).toBe("could not read the MCP sign-in metadata (connect ECONNREFUSED) (docs/mcp.md)");
  });
});
