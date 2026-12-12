import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { readConfig, resolveConfigPath } from "../config.js";
import type { Check } from "./doctor.js";

/**
 * KyoubeAI's default for the core's native agent runner (docs/operations.md, "New agents use the CLI
 * adapters"): on, with new agents on the CLI adapters.
 *
 * Since 1.23 (core 2026.1207.0) the runner adapter (`paperclip_runner`) stays on: upstream's Antigravity
 * and the core's other runner-only harnesses run on it. New agents still default to their CLI adapters
 * (`claude_local`, `codex_local` and the like), which the standing core patch
 * `new-agents-default-to-cli-adapters` (docker/core-patches) decides, not this file.
 *
 * KyoubeAI 1.19 to 1.22 turned the runner adapter off once with the core's own setting, `disabledTypes`
 * in `$PAPERCLIP_HOME/adapter-settings.json` (the file the Adapters page writes), and recorded that in
 * /kyoubeai/kyoube/runner-default.json. At the first start of 1.23 this takes the runner out of that list
 * once, where that record exists and the runner is still in it, and records that the step ran in
 * /kyoubeai/kyoube/runner-on.json, so it never runs again: an admin who turns the runner off afterwards
 * keeps it off. A fresh instance has no record of 1.19's and is left as the core sets it, the runner
 * on. The core reads that file once per process and keeps it in memory (adapter-plugin-store.js
 * `readSettings`), so this runs before the server starts, from docker/entrypoint.sh.
 * `KYOUBE_NATIVE_RUNNER`, which kept 1.19 to 1.22 from turning the runner off, is retired and not read.
 * Nothing here can stop the server from starting.
 */
export const NATIVE_RUNNER_ADAPTER = "paperclip_runner";
const NAME = "agent runner";

/** The core's own adapter settings file (adapter-plugin-store.js `adapterSettingsPath`). */
export function adapterSettingsPath(home: string): string {
  return path.posix.join(home, "adapter-settings.json");
}

/** KyoubeAI 1.19 to 1.22's record that it turned the runner off, next to the layout record. Read, never written. */
export function runnerOffRecordPath(home: string): string {
  return path.posix.join(home, "kyoube", "runner-default.json");
}

/** The record that a start of 1.23 or later has taken 1.19's off back, so it is never taken back again. */
export function runnerOnRecordPath(home: string): string {
  return path.posix.join(home, "kyoube", "runner-on.json");
}

interface AdapterSettings {
  value: Record<string, unknown>;
  disabledTypes: string[];
  mode: number;
}

/**
 * The core's file, or null when there is none. It throws for anything KyoubeAI cannot read and write
 * back as written (the core may then treat every adapter as on: it does for a file it cannot parse,
 * while it follows a symbolic link and accepts a list with an entry that is not a string), and for
 * anything that is not a regular file: such a file is left for a person to look at, never rewritten.
 */
async function readAdapterSettings(file: string): Promise<AdapterSettings | null> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new Error(`${file} is a symbolic link`);
    throw error;
  }
  let raw: string;
  let mode: number;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${file} is not a regular file`);
    mode = info.mode & 0o777;
    raw = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object`);
  const value = parsed as Record<string, unknown>;
  const types = value.disabledTypes;
  if (types !== undefined && !(Array.isArray(types) && types.every((type) => typeof type === "string"))) {
    throw new Error(`${file} has a disabledTypes that is not a list of adapter types`);
  }
  return { value, disabledTypes: (types as string[] | undefined) ?? [], mode };
}

interface FileHandleLike { writeFile(data: string): Promise<void>; chmod(mode: number): Promise<void>; sync(): Promise<void>; close(): Promise<void> }

/** The file system calls the writes make; a seam for tests. */
export interface RunnerFs {
  mkdir: (dir: string, options: { recursive: true }) => Promise<unknown>;
  open: (file: string, flags: string, mode?: number) => Promise<FileHandleLike>;
  rename: (from: string, to: string) => Promise<void>;
}

const realFs: RunnerFs = { mkdir, open, rename };

/**
 * Written to a temporary file in the same directory, synced, renamed into place: the core never reads
 * half a file. Syncing the directory afterwards is a durability nicety some file systems refuse.
 */
async function writeAtomically(file: string, text: string, mode: number, fs: RunnerFs): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const handle = await fs.open(temporary, "w", mode);
    try {
      await handle.writeFile(text);
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  try {
    const dirHandle = await fs.open(dir, "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // The file is in place; only its durability across a power loss is less certain.
  }
}

async function present(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export type RunnerDefaultOutcome =
  /** A start of 1.23 or later already took 1.19's off back (or found nothing to take back): nothing to do. */
  | { status: "recorded" }
  /** No record that KyoubeAI turned the runner off (a fresh instance, or one that kept it with KYOUBE_NATIVE_RUNNER=on). */
  | { status: "untouched" }
  /** `turnedOn`: the runner was in the list and is out of it now. `recordError`: the setting is in place, but the record that the step ran could not be written. */
  | { status: "applied"; turnedOn: boolean; recordError?: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Takes 1.19's off back once. The settings are written before the record, so a failure between the two
 * leaves the runner on and unrecorded (`recordError`), and the next start records it without writing the
 * settings again. Throws when it cannot read or write the core's settings; `runRunnerDefault` turns that
 * into one line.
 */
export async function applyRunnerDefault(home: string, now: Date, fs: RunnerFs = realFs): Promise<RunnerDefaultOutcome> {
  const recordFile = runnerOnRecordPath(home);
  if (await present(recordFile)) return { status: "recorded" };
  if (!(await present(runnerOffRecordPath(home)))) return { status: "untouched" };
  const file = adapterSettingsPath(home);
  const current = await readAdapterSettings(file);
  const turnedOn = current?.disabledTypes.includes(NATIVE_RUNNER_ADAPTER) ?? false;
  if (current && turnedOn) {
    // The core's own shape and format (adapter-plugin-store.js `setAdapterDisabled`, `writeSettings`):
    // every other key kept, the type taken out of the list, two-space JSON.
    const next = { ...current.value, disabledTypes: current.disabledTypes.filter((type) => type !== NATIVE_RUNNER_ADAPTER) };
    await writeAtomically(file, JSON.stringify(next, null, 2), current.mode, fs);
  }
  const record = { version: 1, appliedAt: now.toISOString(), adapterType: NATIVE_RUNNER_ADAPTER, turnedOn };
  try {
    await writeAtomically(recordFile, `${JSON.stringify(record, null, 2)}\n`, 0o600, fs);
  } catch (error) {
    return { status: "applied", turnedOn, recordError: message(error) };
  }
  return { status: "applied", turnedOn };
}

export interface RunnerDefaultDeps {
  /** /kyoubeai, from config.json's home (the core's PAPERCLIP_HOME). */
  home: () => Promise<string>;
  now: () => Date;
  log: (line: string) => void;
  fs?: RunnerFs;
}

function defaults(env: NodeJS.ProcessEnv): RunnerDefaultDeps {
  return {
    home: async () => (await readConfig(resolveConfigPath(env))).home,
    now: () => new Date(),
    log: (line) => console.log(line),
  };
}

/** `kyoube runner-default` (internal): run by docker/entrypoint.sh before the server. Always exits 0. */
export async function runRunnerDefault(env: NodeJS.ProcessEnv, overrides: Partial<RunnerDefaultDeps> = {}): Promise<number> {
  const deps = { ...defaults(env), ...overrides };
  try {
    const outcome = await applyRunnerDefault(await deps.home(), deps.now(), deps.fs);
    if (outcome.status !== "applied") return 0;
    if (outcome.recordError !== undefined) {
      // Until the record exists, doctor warns, and the next start takes the runner out of the list again,
      // over an admin who turned it off in between.
      deps.log(`kyoube: agent runner: ${outcome.turnedOn
        ? "turned the core's native runner back on, but could not record it"
        : "the core's native runner is already on, but KyoubeAI could not record that"} (${outcome.recordError}). Until it is recorded, \`kyoube doctor\` warns, and each start turns the runner on again if an admin has turned it off; fix what the error names, then docker compose restart app`);
    } else {
      deps.log(outcome.turnedOn
        ? "kyoube: agent runner: turned the core's native runner back on, which KyoubeAI 1.19 to 1.22 had turned off: upstream's Antigravity and the core's other runner harnesses are offered, and new agents still use the CLI adapters. An admin can turn it off under Adapters; KyoubeAI does not change it again"
        : "kyoube: agent runner: the core's native runner is already on (an admin turned it on); KyoubeAI recorded that it has nothing to turn on");
    }
  } catch (error) {
    deps.log(`kyoube: agent runner: could not turn the core's native runner back on (${message(error)}); the server starts with the core's adapter settings as they are, so a runner KyoubeAI 1.19 to 1.22 turned off stays off and upstream's Antigravity is unavailable. \`kyoube doctor\` shows this until it is fixed; an admin can also turn the runner on under Adapters`);
  }
  return 0;
}

/**
 * `kyoube doctor`'s line, read from the files alone, without the server or the environment, so a
 * Terminal shell, whose environment is closed (plugins/kyoube-terminal/src/spawn-env.ts), says what
 * `docker compose exec` says. New agents use the CLI adapters whatever it reads: the standing core patch
 * decides that, and the build fails without it.
 */
export async function runnerDoctorCheck(home: string): Promise<Check> {
  const file = adapterSettingsPath(home);
  let off: boolean;
  let offRecorded: boolean;
  let onRecorded: boolean;
  try {
    off = (await readAdapterSettings(file))?.disabledTypes.includes(NATIVE_RUNNER_ADAPTER) ?? false;
    offRecorded = await present(runnerOffRecordPath(home));
    onRecorded = await present(runnerOnRecordPath(home));
  } catch (error) {
    return {
      name: NAME, ok: true, warn: true,
      detail: `cannot read the core's adapter settings (${message(error)}), so KyoubeAI cannot tell whether the native runner is on; the core may treat every adapter as on. Fix or remove ${file}, then docker compose restart app`,
    };
  }
  if (offRecorded && !onRecorded) {
    return {
      name: NAME, ok: true, warn: true,
      detail: off
        ? "native runner off: KyoubeAI 1.19 to 1.22 turned it off, and the start could not turn it back on, so upstream's Antigravity is unavailable (new agents use the CLI adapters). Read the `kyoube: agent runner` line in docker compose logs app, fix what it names, then docker compose restart app (or turn the runner on under Adapters)"
        : "native runner on; new agents use the CLI adapters. KyoubeAI could not record that it has dealt with 1.19 to 1.22's off, so each start turns the runner on again if an admin turns it off. Read the `kyoube: agent runner` line in docker compose logs app, fix what it names, then docker compose restart app",
    };
  }
  if (off) return { name: NAME, ok: true, detail: "native runner off (by an admin): upstream's Antigravity is unavailable" };
  return { name: NAME, ok: true, detail: "native runner on; new agents use the CLI adapters" };
}
