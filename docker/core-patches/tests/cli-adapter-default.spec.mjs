import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCKERFILE = path.join(HERE, "..", "..", "Dockerfile");

// Core 2026.1207.0 (ghcr.io/paperclipai/paperclip:2026.1207.0), byte-exact, nothing edited:
// - server/dist/services/agent-runner-selection.js from `function runnerAdaptersAvailable(` to the newline
//   after agentRunnerAvailability's closing brace (:27-64), the function every new agent's runner comes from;
// - packages/shared/dist/agent-runner.js, whole: the core's runner profiles and platform rules, which the
//   slice above calls (the server loads the same functions from packages/shared/src/agent-runner.ts
//   through tsx; the dist file is their compiled form, with no imports of its own).
// Regenerated with
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1207.0 -c 'dd if=/app/server/dist/services/agent-runner-selection.js bs=1 skip=2489 count=2959 status=none' > tests/fixtures/agent-runner-selection-2026.1207.0.js
//   docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:2026.1207.0 -c 'cat /app/packages/shared/dist/agent-runner.js' > tests/fixtures/agent-runner-shared-2026.1207.0.js
// The first test checks their sha256, so a hand edit is noticed.
const FIXTURES = {
  selection: { name: "agent-runner-selection-2026.1207.0.js", length: 2959, sha256: "113d74de41375091acb2850550edac483bdcbd43045e8b0f63df3c2f529e5878" },
  shared: { name: "agent-runner-shared-2026.1207.0.js", length: 3909, sha256: "5cd0809b833424ed03f123bd643ae8b99b2d74317c5828ea6ae94099864ea8f9" },
};
const SELECTION = await readFile(path.join(HERE, "fixtures", FIXTURES.selection.name), "utf8");
const SHARED_TEXT = await readFile(path.join(HERE, "fixtures", FIXTURES.shared.name), "utf8");

const ID = "new-agents-default-to-cli-adapters";
const FEATURE = "KyoubeAI agent runner: new agents use the CLI adapters";
const FILE = "server/dist/services/agent-runner-selection.js";
const MARKER = "kyoube-cli-adapter-default";
const INSERT = `/* ${MARKER} (docs/operations.md) */ false && `;
const entry = PATCHES.find((patch) => patch.id === ID);
const patchedText = () => applyToText(SELECTION, entry).text;

// The shared module's own functions, run as the core runs them.
const SHARED = new Function(`${SHARED_TEXT.replace(/^export /gm, "")}\nreturn { paperclipRunnerProfileForHarness, paperclipRunnerSupportsPlatform };`)();
// The adapters the core registers that the slice asks about (routes/adapters.js lists them all).
const ADAPTERS = ["claude_local", "codex_local", "pi_local", "opencode_local", "grok_local", "cursor", "cursor_cloud", "kimi_local", "gemini_local", "hermes_local", "paperclip_runner"];
// packages/shared/dist/environment-support.js:33-46, as the core decides it.
const REMOTE_MANAGED = new Set(["claude_local", "codex_local", "paperclip_runner", "cursor", "gemini_local", "grok_local", "kimi_local", "opencode_local", "pi_local"]);
const driversFor = (type) => (type === "paperclip_runner" ? ["local", "ssh", "sandbox", "plugin"] : REMOTE_MANAGED.has(type) ? ["local", "ssh", "sandbox"] : ["local"]);

const linux = (architecture) => ({ driver: "local", platform: "linux", architecture, libc: "glibc", glibcVersion: "2.41" });
const LINUX_ARM64 = linux("arm64");
const LINUX_X64 = linux("x64");

/** `text`'s agentRunnerAvailability against stand-ins for the registry, on a controller at `local`. */
function availability(text, { local = LINUX_ARM64 } = {}) {
  const scope = {
    paperclipRunnerProfileForHarness: SHARED.paperclipRunnerProfileForHarness,
    paperclipRunnerSupportsPlatform: SHARED.paperclipRunnerSupportsPlatform,
    findActiveServerAdapter: (type) => (ADAPTERS.includes(type) ? { type } : undefined),
    hasActiveAdapterOverride: () => false,
    isEnvironmentDriverSupportedForAdapter: (type, driver) => driversFor(type).includes(driver),
    localAgentRunnerTarget: () => ({ ...local }),
    localDisabledTypes: () => [],
  };
  const body = `${text.replace("export function agentRunnerAvailability(", "function agentRunnerAvailability(")}\nreturn agentRunnerAvailability;`;
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}

const BOTH = { supportedRunners: ["paperclip", "legacy"] };
// Every harness the core may ask about, on every kind of target it builds (resolveAgentRunnerTargetForCompany).
const HARNESSES = [...ADAPTERS, "antigravity_runtime", "acpx:copilot"];
const TARGETS = {
  "local linux arm64": LINUX_ARM64,
  "local linux x64": LINUX_X64,
  "local linux musl": { driver: "local", platform: "linux", architecture: "x64", libc: "musl" },
  "local darwin arm64": { driver: "local", platform: "darwin", architecture: "arm64" },
  "ssh linux x64": { driver: "ssh", platform: "linux", architecture: "x64", libc: "glibc", glibcVersion: "2.39" },
  "ssh darwin arm64": { driver: "ssh", platform: "darwin", architecture: "arm64" },
  "ssh, not probed": { driver: "ssh" },
  "qualified sandbox": { driver: "sandbox", platform: "linux", architecture: "x64", libc: "glibc", glibcVersion: "2.40" },
  "unqualified sandbox": { driver: "sandbox" },
  "managed cloud image": { driver: "sandbox", managedCloudImage: true },
  "runner tasks": { driver: "plugin", runnerTasks: true },
  "runner tasks for named adapters": { driver: "plugin", runnerTasks: true, supportedAdapters: ["claude_local", "codex_local"] },
  "kubernetes": { driver: "local", platform: "linux", architecture: "x64", libc: "glibc", glibcVersion: "2.41", executionMode: "kubernetes" },
  "unavailable": { driver: "unavailable" },
};
const DISABLED = { "runner on": [], "runner off": ["paperclip_runner"], "claude off": ["claude_local"] };

describe(ID, () => {
  it("runs on the core 2026.1207.0 texts recorded above, unedited", () => {
    expect(Buffer.byteLength(SELECTION)).toBe(FIXTURES.selection.length);
    expect(createHash("sha256").update(SELECTION).digest("hex")).toBe(FIXTURES.selection.sha256);
    expect(Buffer.byteLength(SHARED_TEXT)).toBe(FIXTURES.shared.length);
    expect(createHash("sha256").update(SHARED_TEXT).digest("hex")).toBe(FIXTURES.shared.sha256);
  });

  it("is a standing agent-runner patch, once, idempotent", () => {
    expect(entry).toBeDefined();
    expect(entry.standing).toBe(FEATURE);
    expect(entry.upstream).toBeUndefined();
    expect(entry.upstreamFix).toBeUndefined();
    expect(entry.expect).toBe(1);
    expect(entry.files).toEqual([FILE]);
    expect(PATCHES.filter((patch) => patch.files.includes(FILE))).toEqual([entry]);
    expect(countMatches(SELECTION, entry.pattern)).toBe(1);
    const { text: patched, count } = applyToText(SELECTION, entry);
    expect(count).toBe(1);
    expect(patched.split(MARKER).length - 1).toBe(1);
    expect(patched).not.toContain("/opt/kyoube");
    expect(countMatches(patched, entry.pattern)).toBe(0);
    expect(applyToText(patched, entry)).toMatchObject({ text: patched, count: 0 });
  });

  it("differs from the core's text only by the inserted text, in the general path's default", () => {
    const patched = patchedText();
    expect(patched.split(INSERT).length - 1).toBe(1);
    expect(patched.replace(INSERT, "")).toBe(SELECTION);
    expect(patched).toContain(`    const automatic = ${INSERT}supported && !(harness === "claude_local"`);
  });

  it("a new Claude or Codex agent defaults to its CLI adapter on Linux glibc arm64 and x64 with the runner on, and the runner is still offered", () => {
    for (const [name, target] of [["arm64", LINUX_ARM64], ["x64", LINUX_X64]]) {
      const patched = availability(patchedText(), { local: target });
      for (const harness of ["claude_local", "codex_local"]) {
        // Called as resolveAgentRunner calls it, with the company's target and the instance's disabled list,
        // and as the agent page and the new-agent form read it through GET /api/companies/:id/adapters.
        expect(patched(harness, target, []), `${harness} ${name}`).toEqual({ ...BOTH, defaultRunner: "legacy" });
        // With no target the core uses the controller's own (localAgentRunnerTarget).
        expect(patched(harness, undefined, []), `${harness} ${name}, the controller's target`).toEqual({ ...BOTH, defaultRunner: "legacy" });
      }
    }
  });

  it("so does a new Pi, OpenCode or Grok agent on x64, where the core offers them the runner; on arm64 the core offers it none", () => {
    const x64 = availability(patchedText(), { local: LINUX_X64 });
    const arm64 = availability(patchedText(), { local: LINUX_ARM64 });
    for (const harness of ["pi_local", "opencode_local", "grok_local"]) {
      expect(x64(harness, LINUX_X64, []), `${harness} x64`).toEqual({ ...BOTH, defaultRunner: "legacy" });
      expect(arm64(harness, LINUX_ARM64, []), `${harness} arm64`).toEqual({ supportedRunners: ["legacy"], defaultRunner: "legacy" });
    }
  });

  it("without the entry the core puts all of them on its native runner (the hole the entry closes)", () => {
    const x64 = availability(SELECTION, { local: LINUX_X64 });
    const arm64 = availability(SELECTION, { local: LINUX_ARM64 });
    for (const harness of ["claude_local", "codex_local", "pi_local", "opencode_local", "grok_local"]) {
      expect(x64(harness, LINUX_X64, []), `${harness} x64`).toEqual({ ...BOTH, defaultRunner: "paperclip" });
    }
    for (const harness of ["claude_local", "codex_local"]) {
      expect(arm64(harness, LINUX_ARM64, []), `${harness} arm64`).toEqual({ ...BOTH, defaultRunner: "paperclip" });
    }
  });

  it("leaves supportedRunners as the core computes it everywhere, and changes the default only where the core offers the CLI adapter on a target that is not a runner-task or managed-cloud one", () => {
    const changed = [];
    for (const local of [LINUX_ARM64, LINUX_X64]) {
      const core = availability(SELECTION, { local });
      const patched = availability(patchedText(), { local });
      for (const harness of HARNESSES) {
        for (const [targetName, target] of Object.entries(TARGETS)) {
          for (const [disabledName, disabled] of Object.entries(DISABLED)) {
            const label = `${harness} on ${targetName} (${local.architecture} controller), ${disabledName}`;
            const before = core(harness, target, disabled);
            const after = patched(harness, target, disabled);
            expect(after.supportedRunners, label).toEqual(before.supportedRunners);
            const left = target.runnerTasks || target.managedCloudImage || !before.supportedRunners.includes("legacy");
            expect(after.defaultRunner, label).toBe(left ? before.defaultRunner : "legacy");
            if (after.defaultRunner !== before.defaultRunner) changed.push(label);
          }
        }
      }
    }
    // Only the CLI harnesses the core gives a runner profile, and only while the runner adapter and theirs are on.
    expect(changed.length).toBeGreaterThan(0);
    for (const label of changed) {
      expect(label).toMatch(/^(claude_local|codex_local|pi_local|opencode_local|grok_local) on /);
      expect(label).not.toMatch(/runner off|managed cloud image|runner tasks/);
      expect(label).not.toMatch(/^claude_local .*claude off$/);
    }
  });

  it("a runner-only harness such as upstream's Antigravity, Cursor Cloud, and runner-task and managed-cloud targets answer as in the core", () => {
    const core = availability(SELECTION, { local: LINUX_ARM64 });
    const patched = availability(patchedText(), { local: LINUX_ARM64 });
    for (const harness of ["paperclip_runner", "antigravity_runtime", "acpx:copilot", "kimi_local", "cursor_cloud"]) {
      for (const [targetName, target] of Object.entries(TARGETS)) {
        expect(patched(harness, target, []), `${harness} on ${targetName}`).toEqual(core(harness, target, []));
      }
    }
    for (const target of [TARGETS["managed cloud image"], TARGETS["runner tasks"], TARGETS["runner tasks for named adapters"]]) {
      for (const harness of ["claude_local", "codex_local"]) {
        expect(patched(harness, target, []), `${harness} on ${JSON.stringify(target)}`).toEqual(core(harness, target, []));
      }
    }
    // The core's managed-cloud answer still defaults to its runner.
    expect(patched("claude_local", TARGETS["managed cloud image"], [])).toEqual({ ...BOTH, defaultRunner: "paperclip" });
  });

  it("with the runner adapter off the answer is the core's: the CLI adapter only", () => {
    const patched = availability(patchedText(), { local: LINUX_X64 });
    for (const harness of ["claude_local", "codex_local", "pi_local", "opencode_local", "grok_local"]) {
      expect(patched(harness, LINUX_X64, ["paperclip_runner"]), harness).toEqual({ supportedRunners: ["legacy"], defaultRunner: "legacy" });
    }
  });

  it("is checked by the Dockerfile: its one marker in the served file, which still parses", async () => {
    const dockerfile = await readFile(DOCKERFILE, "utf8");
    expect(dockerfile).toContain(`RUN test "$(grep -c '${MARKER}' /app/${FILE})" -eq 1 \\\n && cd /app/server && node --check dist/services/agent-runner-selection.js`);
  });
});
