import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { open, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adapterSettingsPath,
  applyRunnerDefault,
  NATIVE_RUNNER_ADAPTER,
  runnerDoctorCheck,
  runnerOffRecordPath,
  runnerOnRecordPath,
  runRunnerDefault,
  type RunnerFs,
} from "../src/commands/runner-default.js";

const NOW = new Date("2026-12-12T10:00:00Z");

let home: string;
let settings: string;
let offRecord: string;
let onRecord: string;
let lines: string[];
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "kyoube-runner-"));
  await mkdir(path.join(home, "kyoube"));
  settings = adapterSettingsPath(home);
  offRecord = runnerOffRecordPath(home);
  onRecord = runnerOnRecordPath(home);
  lines = [];
});
afterEach(async () => { await chmod(home, 0o755).catch(() => {}); await rm(home, { recursive: true, force: true }); });

const exists = async (file: string) => lstat(file).then(() => true, () => false);
const run = (env: NodeJS.ProcessEnv = {}, fs?: RunnerFs) => runRunnerDefault(env, { home: async () => home, now: () => NOW, log: (line) => void lines.push(line), ...(fs ? { fs } : {}) });
/** The core's own format (adapter-plugin-store.js writeSettings): two-space JSON, no trailing newline. */
const coreText = (value: unknown) => JSON.stringify(value, null, 2);
/** What KyoubeAI 1.19 to 1.22 left on the home volume once it had turned the runner off. */
const OFF_RECORD_TEXT = `${JSON.stringify({ version: 1, appliedAt: "2026-11-26T10:00:00.000Z", adapterType: "paperclip_runner", added: true }, null, 2)}\n`;
async function asOn122(settingsValue: unknown = { disabledTypes: ["paperclip_runner"] }) {
  await writeFile(offRecord, OFF_RECORD_TEXT, { mode: 0o600 });
  await writeFile(settings, coreText(settingsValue));
}
const disabled = async () => JSON.parse(await readFile(settings, "utf8")).disabledTypes as string[];
const failingWrites = (match: (file: string) => boolean, error = "EACCES: permission denied"): RunnerFs => ({
  mkdir: async () => undefined,
  open: async (file, flags, mode) => {
    if (flags === "w" && match(file)) throw Object.assign(new Error(`${error}, open '${file}'`), { code: "EACCES" });
    return open(file, flags, mode);
  },
  rename,
});

describe("the native runner default", () => {
  it("on a fresh install leaves the core's file alone, writes no record and says nothing", async () => {
    expect(await run()).toBe(0);
    expect(await exists(settings)).toBe(false);
    expect(await exists(onRecord)).toBe(false);
    expect(await exists(offRecord)).toBe(false);
    expect(lines).toEqual([]);
  });

  it("on a fresh install never turns the runner off, and leaves an admin's own off as it is", async () => {
    const text = coreText({ disabledTypes: ["paperclip_runner"] });
    await writeFile(settings, text);
    expect(await run()).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(text);
    expect(await exists(onRecord)).toBe(false);
    expect(lines).toEqual([]);
  });

  it("turns the runner back on once where KyoubeAI 1.19 to 1.22 turned it off, keeping the rest of the file and its mode, and records it", async () => {
    await asOn122({ disabledTypes: ["hermes_local", "paperclip_runner", "cursor"], note: { by: "admin" }, extra: 1 });
    await chmod(settings, 0o600);
    expect(await run()).toBe(0);
    // The core's own shape and format (setAdapterDisabled, writeSettings): the type out of the list, every other key kept in its place.
    expect(await readFile(settings, "utf8")).toBe(coreText({ disabledTypes: ["hermes_local", "cursor"], note: { by: "admin" }, extra: 1 }));
    expect((await stat(settings)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(onRecord, "utf8"))).toEqual({ version: 1, appliedAt: NOW.toISOString(), adapterType: "paperclip_runner", turnedOn: true });
    expect((await stat(onRecord)).mode & 0o777).toBe(0o600);
    // 1.19's record stays: a 1.22 started on this volume again then leaves the setting alone.
    expect(await readFile(offRecord, "utf8")).toBe(OFF_RECORD_TEXT);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^kyoube: agent runner: turned the core's native runner back on, which KyoubeAI 1\.19 to 1\.22 had turned off/);
    expect(lines[0]).toContain("new agents still use the CLI adapters");
    expect((await readdir(home)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect((await readdir(path.join(home, "kyoube"))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("writes the core's own file format when the runner was the only type in the list", async () => {
    await asOn122();
    expect(await run()).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(coreText({ disabledTypes: [] }));
    expect((await stat(settings)).mode & 0o777).toBe(0o644);
  });

  it("never touches the setting again once recorded, so an admin who turns the runner off afterwards keeps it off", async () => {
    await asOn122();
    expect(await run()).toBe(0);
    // The admin turns it off under Adapters: the core adds it to the list.
    const turnedOff = coreText({ disabledTypes: ["paperclip_runner"] });
    await writeFile(settings, turnedOff);
    lines = [];
    expect(await run()).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(turnedOff);
    expect(lines).toEqual([]);
  });

  it("where an admin had turned the runner on under 1.19 to 1.22, changes nothing, records it and says so once", async () => {
    const text = `${coreText({ disabledTypes: ["hermes_local"] })}\n`;
    await writeFile(offRecord, OFF_RECORD_TEXT);
    await writeFile(settings, text);
    expect(await run()).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(text);
    expect(JSON.parse(await readFile(onRecord, "utf8")).turnedOn).toBe(false);
    expect(lines).toEqual([expect.stringMatching(/^kyoube: agent runner: the core's native runner is already on/)]);
    // That admin's later off stands too.
    await writeFile(settings, coreText({ disabledTypes: ["hermes_local", "paperclip_runner"] }));
    lines = [];
    expect(await run()).toBe(0);
    expect(await disabled()).toEqual(["hermes_local", "paperclip_runner"]);
    expect(lines).toEqual([]);
  });

  it("with 1.19's record and no settings file, has nothing to turn on, creates no file and records that", async () => {
    await writeFile(offRecord, OFF_RECORD_TEXT);
    expect(await run()).toBe(0);
    expect(await exists(settings)).toBe(false);
    expect(JSON.parse(await readFile(onRecord, "utf8")).turnedOn).toBe(false);
  });

  it("is idempotent: a second start changes nothing and says nothing", async () => {
    await asOn122();
    expect(await run()).toBe(0);
    const [text, recordText] = [await readFile(settings, "utf8"), await readFile(onRecord, "utf8")];
    lines = [];
    expect(await run()).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(text);
    expect(await readFile(onRecord, "utf8")).toBe(recordText);
    expect(lines).toEqual([]);
  });

  it("does not read KYOUBE_NATIVE_RUNNER, which 1.23 retired: off never turns the runner off, on changes nothing", async () => {
    expect(await run({ KYOUBE_NATIVE_RUNNER: "off" })).toBe(0);
    expect(await exists(settings)).toBe(false);
    expect(lines).toEqual([]);
    await asOn122();
    expect(await run({ KYOUBE_NATIVE_RUNNER: "on" })).toBe(0);
    expect(await disabled()).toEqual([]);
    expect(JSON.parse(await readFile(onRecord, "utf8")).turnedOn).toBe(true);
  });

  for (const [name, text] of [
    ["not JSON", "{ disabledTypes: [paperclip_runner"],
    ["empty", ""],
    ["a JSON array", "[]"],
    ["JSON null", "null"],
    ["a disabledTypes that is not a list", coreText({ disabledTypes: "paperclip_runner" })],
    ["a disabledTypes with a non-string entry", coreText({ disabledTypes: ["paperclip_runner", 3] })],
  ] as const) {
    it(`leaves a malformed file (${name}) untouched, says so once, records nothing and lets the server start`, async () => {
      await writeFile(offRecord, OFF_RECORD_TEXT);
      await writeFile(settings, text);
      expect(await run()).toBe(0);
      expect(await readFile(settings, "utf8")).toBe(text);
      expect(await exists(onRecord)).toBe(false);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^kyoube: agent runner: could not turn the core's native runner back on .*adapter-settings\.json/);
    });
  }

  it("on a fresh install does not read the core's file at all, so a malformed one gives no line at start (doctor names it)", async () => {
    await writeFile(settings, "{ not json");
    expect(await run()).toBe(0);
    expect(lines).toEqual([]);
  });

  it("leaves a symbolic link in the file's place alone instead of writing through or over it", async () => {
    await writeFile(offRecord, OFF_RECORD_TEXT);
    const target = path.join(home, "elsewhere.json");
    await writeFile(target, coreText({ disabledTypes: ["paperclip_runner"] }));
    await symlink(target, settings);
    expect(await run()).toBe(0);
    expect((await lstat(settings)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe(coreText({ disabledTypes: ["paperclip_runner"] }));
    expect(await exists(onRecord)).toBe(false);
    expect(lines[0]).toMatch(/could not turn the core's native runner back on \(.*symbolic link/);
  });

  it("when the directory cannot be written, warns once, records nothing, leaves no temporary file and exits 0", async () => {
    await asOn122();
    const before = await readFile(settings, "utf8");
    expect(await run({}, failingWrites(() => true))).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(before);
    expect(await exists(onRecord)).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/could not turn the core's native runner back on \(EACCES/);
    expect((await readdir(home)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("on a real read-only home also warns and exits 0", async () => {
    await asOn122();
    await chmod(home, 0o555);
    expect(await run()).toBe(0);
    expect(await disabled()).toEqual(["paperclip_runner"]);
    expect(lines[0]).toMatch(/could not turn the core's native runner back on/);
  });

  it("removes its temporary file when the rename fails, and changes nothing", async () => {
    await asOn122({ disabledTypes: ["hermes_local", "paperclip_runner"] });
    const original = await readFile(settings, "utf8");
    const fs: RunnerFs = { mkdir: async () => undefined, open, rename: async () => { throw new Error("rename failed"); } };
    expect(await run({}, fs)).toBe(0);
    expect(await readFile(settings, "utf8")).toBe(original);
    expect(await exists(onRecord)).toBe(false);
    expect((await readdir(home)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("when only the record cannot be written, says so, and the next start finds the runner on and records it without changing the file", async () => {
    await asOn122();
    let failRecord = true;
    const fs = failingWrites((file) => failRecord && file.startsWith(`${onRecord}.`), "disk full");
    expect(await run({}, fs)).toBe(0);
    expect(await exists(onRecord)).toBe(false);
    expect(await disabled()).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("turned the core's native runner back on, but could not record it (disk full");
    expect(lines[0]).toContain("docker compose restart app");
    expect(lines[0]).not.toContain("could not turn");
    failRecord = false;
    lines = [];
    expect(await run({}, fs)).toBe(0);
    expect(await disabled()).toEqual([]);
    expect(JSON.parse(await readFile(onRecord, "utf8")).turnedOn).toBe(false);
  });

  it("when the runner was already on and only the record cannot be written, says that", async () => {
    await asOn122({ disabledTypes: [] });
    const fs = failingWrites((file) => file.startsWith(`${onRecord}.`), "disk full");
    expect(await run({}, fs)).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("the core's native runner is already on, but KyoubeAI could not record that (disk full");
    expect(await applyRunnerDefault(home, NOW, fs)).toEqual({ status: "applied", turnedOn: false, recordError: expect.stringContaining("disk full") });
  });

  it("says when the home cannot be found, and still exits 0", async () => {
    expect(await runRunnerDefault({}, { home: async () => { throw new Error("config.json not found"); }, now: () => NOW, log: (line) => void lines.push(line) })).toBe(0);
    expect(lines).toEqual([expect.stringContaining("config.json not found")]);
  });

  it("applyRunnerDefault reports what it did", async () => {
    expect(await applyRunnerDefault(home, NOW)).toEqual({ status: "untouched" });
    await asOn122();
    expect(await applyRunnerDefault(home, NOW)).toEqual({ status: "applied", turnedOn: true });
    expect(await applyRunnerDefault(home, NOW)).toEqual({ status: "recorded" });
    expect(NATIVE_RUNNER_ADAPTER).toBe("paperclip_runner");
  });
});

describe("kyoube doctor: agent runner", () => {
  const ON = { name: "agent runner", ok: true, detail: "native runner on; new agents use the CLI adapters" };
  const OFF_BY_ADMIN = { name: "agent runner", ok: true, detail: "native runner off (by an admin): upstream's Antigravity is unavailable" };

  it("on a fresh install says the runner is on and new agents use the CLI adapters", async () => {
    expect(await runnerDoctorCheck(home)).toEqual(ON);
    await run();
    expect(await runnerDoctorCheck(home)).toEqual(ON);
  });

  it("says the same once the start turned the runner back on", async () => {
    await asOn122();
    await run();
    expect(await runnerDoctorCheck(home)).toEqual(ON);
  });

  it("says an admin turned the runner off, after the start turned it on or on a fresh install", async () => {
    await asOn122();
    await run();
    await writeFile(settings, coreText({ disabledTypes: ["paperclip_runner"] }));
    expect(await runnerDoctorCheck(home)).toEqual(OFF_BY_ADMIN);
    await rm(offRecord);
    await rm(onRecord);
    expect(await runnerDoctorCheck(home)).toEqual(OFF_BY_ADMIN);
  });

  it("ignores the note a start with KYOUBE_NATIVE_RUNNER=on left under 1.19 to 1.22", async () => {
    await writeFile(path.join(home, "kyoube", "runner-switch.json"), `${JSON.stringify({ version: 1, nativeRunner: "on", at: NOW.toISOString() })}\n`);
    expect(await runnerDoctorCheck(home)).toEqual(ON);
  });

  it("warns, with what to do, when KyoubeAI's earlier default still holds the runner off", async () => {
    await asOn122();
    const check = await runnerDoctorCheck(home);
    expect(check).toMatchObject({ name: "agent runner", ok: true, warn: true });
    expect(check.detail).toContain("native runner off: KyoubeAI 1.19 to 1.22 turned it off");
    expect(check.detail).toContain("upstream's Antigravity is unavailable");
    expect(check.detail).toContain("docker compose restart app");
  });

  it("warns when the start turned the runner on but could not record it", async () => {
    await asOn122({ disabledTypes: [] });
    const check = await runnerDoctorCheck(home);
    expect(check).toMatchObject({ name: "agent runner", ok: true, warn: true });
    expect(check.detail).toContain("native runner on; new agents use the CLI adapters");
    expect(check.detail).toContain("could not record");
  });

  it("warns when the core's file cannot be read", async () => {
    await writeFile(settings, "{ not json");
    const check = await runnerDoctorCheck(home);
    expect(check).toMatchObject({ name: "agent runner", ok: true, warn: true });
    expect(check.detail).toContain("adapter-settings.json");
    expect(check.detail).toContain("the core may treat every adapter as on");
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
      expect(check.detail).toContain("the core may treat every adapter as on");
      expect(check.detail).not.toContain("the core then treats every adapter as on");
    });
  }
});
