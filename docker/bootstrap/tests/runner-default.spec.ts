import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { open, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adapterSettingsPath,
  applyRunnerDefault,
  NATIVE_RUNNER_ADAPTER,
  nativeRunnerChosen,
  runnerDoctorCheck,
  runnerRecordPath,
  runnerSwitchPath,
  runRunnerDefault,
  type RunnerFs,
} from "../src/commands/runner-default.js";

const NOW = new Date("2026-11-26T10:00:00Z");

let home: string;
let settings: string;
let record: string;
let lines: string[];
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "kyoube-runner-"));
  await mkdir(path.join(home, "kyoube"));
  settings = adapterSettingsPath(home);
  record = runnerRecordPath(home);
  lines = [];
});
afterEach(async () => { await chmod(home, 0o755).catch(() => {}); await rm(home, { recursive: true, force: true }); });

const exists = async (file: string) => lstat(file).then(() => true, () => false);
const run = (env: NodeJS.ProcessEnv = {}, fs?: RunnerFs) => runRunnerDefault(env, { home: async () => home, now: () => NOW, log: (line) => void lines.push(line), ...(fs ? { fs } : {}) });
/** The core's own format (adapter-plugin-store.js writeSettings): two-space JSON, no trailing newline. */
const coreText = (value: unknown) => JSON.stringify(value, null, 2);

describe("the native runner default", () => {
  it("on a fresh install writes the core's file with only the runner disabled, and records that it did", async () => {
    expect(await run()).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(coreText({ disabledTypes: [NATIVE_RUNNER_ADAPTER] }));
    expect(JSON.parse(await readFile(record, "utf8"))).toEqual({ version: 1, appliedAt: NOW.toISOString(), adapterType: "paperclip_runner", added: true });
    expect((await stat(settings)).mode & 0o777).toBe(0o644);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^kyoube: agent runner: turned the core's native runner off/);
    expect(await readdir(home)).toEqual(expect.not.arrayContaining([expect.stringMatching(/\.tmp$/)]));
  });

  it("merges into an admin's existing file once, keeping the other disabled types, unknown keys and the file's mode", async () => {
    await writeFile(settings, coreText({ disabledTypes: ["hermes_local", "cursor"], note: { by: "admin" }, extra: 1 }), { mode: 0o600 });
    expect(await run()).toBe(0);
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ disabledTypes: ["hermes_local", "cursor", "paperclip_runner"], note: { by: "admin" }, extra: 1 });
    expect((await stat(settings)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(record, "utf8")).added).toBe(true);
  });

  it("adds the list to a file that has other keys but no disabledTypes", async () => {
    await writeFile(settings, coreText({ other: true }));
    expect(await run()).toBe(0);
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ other: true, disabledTypes: ["paperclip_runner"] });
  });

  it("leaves a file that already turns the runner off as it is, and records the default as applied", async () => {
    const text = `${coreText({ disabledTypes: ["paperclip_runner", "hermes_local"] })}\n`;
    await writeFile(settings, text);
    expect(await run()).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(text);
    expect(JSON.parse(await readFile(record, "utf8")).added).toBe(false);
  });

  it("never touches the setting again once recorded, so an admin who turned the runner on keeps it on", async () => {
    expect(await run()).toBe(0);
    // The admin turns it on under Adapters: the core removes it from the list.
    const turnedOn = coreText({ disabledTypes: [] });
    await writeFile(settings, turnedOn);
    lines = [];
    expect(await run()).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(turnedOn);
    expect(lines).toEqual([]);
  });

  it("is idempotent: a second start changes nothing and says nothing", async () => {
    expect(await run()).toBe(0);
    const [text, recordText] = [await readFile(settings, "utf8"), await readFile(record, "utf8")];
    lines = [];
    expect(await run()).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(text);
    expect(await readFile(record, "utf8")).toBe(recordText);
    expect(lines).toEqual([]);
  });

  it("with KYOUBE_NATIVE_RUNNER=on leaves the core's file alone and records no default, so removing the switch later applies the default then", async () => {
    expect(await run({ KYOUBE_NATIVE_RUNNER: " ON " })).toBe(0);
    expect(await exists(settings)).toBe(false);
    expect(await exists(record)).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("KYOUBE_NATIVE_RUNNER=on");
    lines = [];
    expect(await run({})).toBe(0);
    expect(JSON.parse(await readFile(settings, "utf8")).disabledTypes).toEqual(["paperclip_runner"]);
  });

  it("with KYOUBE_NATIVE_RUNNER=on notes the switch on the home volume, and takes the note away at the first start without it", async () => {
    expect(await run({ KYOUBE_NATIVE_RUNNER: "on" })).toBe(0);
    expect(JSON.parse(await readFile(runnerSwitchPath(home), "utf8"))).toEqual({ version: 1, nativeRunner: "on", at: NOW.toISOString() });
    expect((await stat(runnerSwitchPath(home))).mode & 0o777).toBe(0o600);
    // A second start with the switch keeps the note and says what it said before.
    lines = [];
    expect(await run({ KYOUBE_NATIVE_RUNNER: "on" })).toBe(0);
    expect(lines).toHaveLength(1);
    expect(await exists(runnerSwitchPath(home))).toBe(true);
    lines = [];
    expect(await run({})).toBe(0);
    expect(await exists(runnerSwitchPath(home))).toBe(false);
    expect(JSON.parse(await readFile(record, "utf8")).added).toBe(true);
    expect(lines).toHaveLength(1);
  });

  it("when the switch cannot be noted, says so and still exits 0 without touching the core's file", async () => {
    const fs: RunnerFs = {
      mkdir: async () => undefined,
      open: async (file, flags, mode) => {
        if (flags === "w") throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
        return open(file, flags, mode);
      },
      rename,
    };
    expect(await run({ KYOUBE_NATIVE_RUNNER: "on" }, fs)).toBe(0);
    expect(await exists(settings)).toBe(false);
    expect(await exists(runnerSwitchPath(home))).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("KYOUBE_NATIVE_RUNNER=on");
    expect(lines[0]).toMatch(/could not note the switch for kyoube doctor \(EACCES/);
  });

  it("reads the switch the way the other settings are read: only on turns the default off", () => {
    expect(nativeRunnerChosen({ KYOUBE_NATIVE_RUNNER: "on" })).toBe(true);
    expect(nativeRunnerChosen({ KYOUBE_NATIVE_RUNNER: " On " })).toBe(true);
    for (const value of [undefined, "", "off", "yes", "true", "1"]) expect(nativeRunnerChosen({ KYOUBE_NATIVE_RUNNER: value })).toBe(false);
  });

  for (const [name, text] of [
    ["not JSON", "{ disabledTypes: [paperclip_runner"],
    ["empty", ""],
    ["a JSON array", "[]"],
    ["JSON null", "null"],
    ["a disabledTypes that is not a list", coreText({ disabledTypes: "paperclip_runner" })],
    ["a disabledTypes with a non-string entry", coreText({ disabledTypes: ["hermes_local", 3] })],
  ] as const) {
    it(`leaves a malformed file (${name}) untouched, says so once, records nothing and lets the server start`, async () => {
      await writeFile(settings, text);
      expect(await run()).toBe(0);
      expect(await readFile(settings, "utf8")).toBe(text);
      expect(await exists(record)).toBe(false);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^kyoube: agent runner: could not turn the core's native runner off .*adapter-settings\.json/);
    });
  }

  it("leaves a symbolic link in the file's place alone instead of writing through or over it", async () => {
    const target = path.join(home, "elsewhere.json");
    await writeFile(target, coreText({ disabledTypes: [] }));
    await symlink(target, settings);
    expect(await run()).toBe(0);
    expect((await lstat(settings)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe(coreText({ disabledTypes: [] }));
    expect(await exists(record)).toBe(false);
    expect(lines[0]).toMatch(/could not turn the core's native runner off/);
  });

  it("when the directory cannot be written, warns once, records nothing, leaves no temporary file and exits 0", async () => {
    const fs: RunnerFs = {
      mkdir: async () => undefined,
      open: async (file, flags, mode) => {
        if (flags === "w") throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
        return open(file, flags, mode);
      },
      rename,
    };
    expect(await run({}, fs)).toBe(0);
    expect(await exists(settings)).toBe(false);
    expect(await exists(record)).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/could not turn the core's native runner off \(EACCES/);
    expect((await readdir(home)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("on a real read-only home also warns and exits 0", async () => {
    await chmod(home, 0o555);
    expect(await run()).toBe(0);
    expect(await exists(settings)).toBe(false);
    expect(lines[0]).toMatch(/could not turn the core's native runner off/);
  });

  it("removes its temporary file when the rename fails, and changes nothing", async () => {
    const original = coreText({ disabledTypes: ["hermes_local"] });
    await writeFile(settings, original);
    const fs: RunnerFs = { mkdir: async () => undefined, open, rename: async () => { throw new Error("rename failed"); } };
    expect(await run({}, fs)).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(original);
    expect(await exists(record)).toBe(false);
    expect((await readdir(home)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("when only the record cannot be written, the next start finds the runner off and records it without adding it twice", async () => {
    let failRecord = true;
    const fs: RunnerFs = {
      mkdir: async () => undefined,
      open: async (file, flags, mode) => {
        if (failRecord && flags === "w" && file.startsWith(`${record}.`)) throw new Error("disk full");
        return open(file, flags, mode);
      },
      rename,
    };
    expect(await run({}, fs)).toBe(0);
    expect(await exists(record)).toBe(false);
    // The runner is off; the line says so, and that it is not recorded, not that it could not be turned off.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("turned the core's native runner off (KyoubeAI's default), but could not record it (disk full)");
    expect(lines[0]).not.toContain("could not turn");
    failRecord = false;
    expect(await run({}, fs)).toBe(0);
    expect(JSON.parse(await readFile(settings, "utf8")).disabledTypes).toEqual(["paperclip_runner"]);
    expect(JSON.parse(await readFile(record, "utf8")).added).toBe(false);
  });

  it("when the runner was already off and only the record cannot be written, says that", async () => {
    await writeFile(settings, coreText({ disabledTypes: ["paperclip_runner"] }));
    const fs: RunnerFs = {
      mkdir: async () => undefined,
      open: async (file, flags, mode) => {
        if (flags === "w" && file.startsWith(`${record}.`)) throw new Error("disk full");
        return open(file, flags, mode);
      },
      rename,
    };
    expect(await run({}, fs)).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("the core's native runner is already off, but KyoubeAI could not record its default as applied (disk full)");
    expect(await applyRunnerDefault(home, {}, NOW, fs)).toEqual({ status: "applied", added: false, recordError: "disk full" });
  });

  it("says when the home cannot be found, and still exits 0", async () => {
    expect(await runRunnerDefault({}, { home: async () => { throw new Error("config.json not found"); }, now: () => NOW, log: (line) => void lines.push(line) })).toBe(0);
    expect(lines).toEqual([expect.stringContaining("config.json not found")]);
  });

  it("applyRunnerDefault reports what it did", async () => {
    expect(await applyRunnerDefault(home, {}, NOW)).toEqual({ status: "applied", added: true });
    expect(await applyRunnerDefault(home, {}, NOW)).toEqual({ status: "recorded" });
    expect(await applyRunnerDefault(home, { KYOUBE_NATIVE_RUNNER: "on" }, NOW)).toEqual({ status: "switch-on" });
  });
});

describe("kyoube doctor: agent runner", () => {
  it("says new agents use the CLI adapters when KyoubeAI's default is in place", async () => {
    await run();
    expect(await runnerDoctorCheck(home)).toEqual({ name: "agent runner", ok: true, detail: "new agents use the CLI adapters (native runner off, KyoubeAI's default)" });
  });

  it("says the native runner is on when an admin turned it on after the default", async () => {
    await run();
    await writeFile(settings, coreText({ disabledTypes: [] }));
    expect(await runnerDoctorCheck(home)).toEqual({ name: "agent runner", ok: true, detail: "native runner on (chosen by an admin under Adapters)" });
  });

  it("says the native runner is on by KYOUBE_NATIVE_RUNNER=on", async () => {
    await run({ KYOUBE_NATIVE_RUNNER: "on" });
    expect(await runnerDoctorCheck(home)).toEqual({ name: "agent runner", ok: true, detail: "native runner on (KYOUBE_NATIVE_RUNNER=on)" });
  });

  it("says the same from a shell that does not have the switch in its environment, as the Terminal's does not", async () => {
    // The Terminal gives its shell a closed environment (plugins/kyoube-terminal/src/spawn-env.ts), so
    // doctor run there sees no KYOUBE_NATIVE_RUNNER while `docker compose exec` sees the container's.
    await run({ KYOUBE_NATIVE_RUNNER: "on" });
    const fromTerminal = await runnerDoctorCheck(home);
    expect(fromTerminal).toEqual({ name: "agent runner", ok: true, detail: "native runner on (KYOUBE_NATIVE_RUNNER=on)" });
  });

  it("after the switch is taken out, says the default is in place, from either shell", async () => {
    await run({ KYOUBE_NATIVE_RUNNER: "on" });
    await run({});
    expect(await runnerDoctorCheck(home)).toEqual({ name: "agent runner", ok: true, detail: "new agents use the CLI adapters (native runner off, KyoubeAI's default)" });
  });

  it("says new agents use the CLI adapters when an admin turned the runner off themselves", async () => {
    await writeFile(settings, coreText({ disabledTypes: ["paperclip_runner"] }));
    expect(await runnerDoctorCheck(home)).toEqual({ name: "agent runner", ok: true, detail: "new agents use the CLI adapters (native runner off by an admin)" });
  });

  it("warns, with what to do, when the default should have been applied and is not", async () => {
    const check = await runnerDoctorCheck(home);
    expect(check).toMatchObject({ name: "agent runner", ok: true, warn: true });
    expect(check.detail).toContain("KyoubeAI's default (native runner off) is not applied");
    expect(check.detail).toContain("docker compose restart app");
  });

  it("warns when the core's file cannot be read", async () => {
    await writeFile(settings, "{ not json");
    const check = await runnerDoctorCheck(home);
    expect(check).toMatchObject({ name: "agent runner", ok: true, warn: true });
    expect(check.detail).toContain("adapter-settings.json");
    expect(check.detail).toContain("KyoubeAI could not apply its default; the core may treat every adapter as on");
  });

  // The core follows a symbolic link and accepts a list with an entry that is not a string
  // (adapter-plugin-store.js readSettings), so for these it does not treat every adapter as on.
  for (const [name, make] of [
    ["a symbolic link", async () => { const target = path.join(home, "elsewhere.json"); await writeFile(target, coreText({ disabledTypes: ["paperclip_runner"] })); await symlink(target, settings); }],
    ["a list with an entry that is not a string", async () => writeFile(settings, coreText({ disabledTypes: ["paperclip_runner", 7] }))],
  ] as const) {
    it(`for ${name}, warns that the core may treat every adapter as on, not that it does`, async () => {
      await make();
      const check = await runnerDoctorCheck(home);
      expect(check).toMatchObject({ name: "agent runner", ok: true, warn: true });
      expect(check.detail).toContain("KyoubeAI could not apply its default; the core may treat every adapter as on");
      expect(check.detail).not.toContain("the core then treats every adapter as on");
    });
  }
});
