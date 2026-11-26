import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { readConfig, resolveConfigPath } from "../config.js";
import type { Check } from "./doctor.js";

/**
 * KyoubeAI's default for the core's native agent runner (docs/operations.md, "New agents use the CLI
 * adapters"): off, applied once.
 *
 * Core 2026.1117.0 creates a new Claude or Codex agent on its native runner (`paperclip_runner`)
 * whenever its boot-time platform probe succeeded, and on the CLI adapter (`claude_local`,
 * `codex_local`) when it did not: a one-second race at start (server/dist/lib/agent-runner-platform.js).
 * In this image a runner agent cannot pass its verification, and the Terminal's sign-in does not reach
 * it, so KyoubeAI turns the runner adapter off with the core's own setting: `disabledTypes` in
 * `$PAPERCLIP_HOME/adapter-settings.json`, the file the Adapters page writes. The core reads that file
 * once per process and keeps it in memory (adapter-plugin-store.js `readSettings`), so this runs
 * before the server starts, from docker/entrypoint.sh.
 *
 * Once applied, a record under /kyoubeai/kyoube/ says so and the setting is never touched again: an
 * admin who turns the runner on under Adapters keeps it on. `KYOUBE_NATIVE_RUNNER=on` leaves the
 * file alone and writes no such record; it is noted in a file of its own instead, for `kyoube doctor`
 * (a Terminal shell does not have the container's environment), and that note goes at the first start
 * without the switch, which then applies the default. Nothing here can stop the server from starting.
 */
export const NATIVE_RUNNER_ADAPTER = "paperclip_runner";
const NAME = "agent runner";

/** `KYOUBE_NATIVE_RUNNER=on` keeps KyoubeAI's default from being applied; anything else, unset included, applies it. */
export function nativeRunnerChosen(env: NodeJS.ProcessEnv): boolean {
  return (env.KYOUBE_NATIVE_RUNNER ?? "").trim().toLowerCase() === "on";
}

/** The core's own adapter settings file (adapter-plugin-store.js `adapterSettingsPath`). */
export function adapterSettingsPath(home: string): string {
  return path.posix.join(home, "adapter-settings.json");
}

/** KyoubeAI's record that it applied the default, next to the layout record. */
export function runnerRecordPath(home: string): string {
  return path.posix.join(home, "kyoube", "runner-default.json");
}

/**
 * The note that the container last started with `KYOUBE_NATIVE_RUNNER=on`. It is not the record above:
 * the default is still applied at the first start without the switch, which removes the note.
 */
export function runnerSwitchPath(home: string): string {
  return path.posix.join(home, "kyoube", "runner-switch.json");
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
  /** `warning`: the switch could not be noted for doctor. */
  | { status: "switch-on"; warning?: string }
  /** `warning`: the note of an earlier start's switch could not be removed. */
  | { status: "recorded"; warning?: string }
  /** `recordError`: the setting is in place, but the record that it was applied could not be written. */
  | { status: "applied"; added: boolean; warning?: string; recordError?: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Applies the default once. The settings are written before the record, so a failure between the two
 * leaves the runner off and unrecorded (`recordError`), and the next start records it without adding it
 * twice. Throws when it cannot read or write the core's settings; `runRunnerDefault` turns that into one
 * line.
 */
export async function applyRunnerDefault(home: string, env: NodeJS.ProcessEnv, now: Date, fs: RunnerFs = realFs): Promise<RunnerDefaultOutcome> {
  const switchFile = runnerSwitchPath(home);
  if (nativeRunnerChosen(env)) {
    try {
      if (!(await present(switchFile))) {
        await writeAtomically(switchFile, `${JSON.stringify({ version: 1, nativeRunner: "on", at: now.toISOString() }, null, 2)}\n`, 0o600, fs);
      }
      return { status: "switch-on" };
    } catch (error) {
      return { status: "switch-on", warning: message(error) };
    }
  }
  // The switch is gone: so is its note, and the default applies as on any start without it.
  let warning: string | undefined;
  try {
    await rm(switchFile, { force: true });
  } catch (error) {
    warning = message(error);
  }
  const outcome = await applyDefault(home, now, fs);
  return warning === undefined ? outcome : { ...outcome, warning };
}

async function applyDefault(home: string, now: Date, fs: RunnerFs): Promise<RunnerDefaultOutcome> {
  const recordFile = runnerRecordPath(home);
  if (await present(recordFile)) return { status: "recorded" };
  const file = adapterSettingsPath(home);
  const current = await readAdapterSettings(file);
  const added = !current?.disabledTypes.includes(NATIVE_RUNNER_ADAPTER);
  if (added) {
    // The core's own shape and format (adapter-plugin-store.js `setAdapterDisabled`, `writeSettings`):
    // every other key kept, the type appended to the list, two-space JSON.
    const next = { ...(current?.value ?? {}), disabledTypes: [...(current?.disabledTypes ?? []), NATIVE_RUNNER_ADAPTER] };
    await writeAtomically(file, JSON.stringify(next, null, 2), current?.mode ?? 0o644, fs);
  }
  const record = { version: 1, appliedAt: now.toISOString(), adapterType: NATIVE_RUNNER_ADAPTER, added };
  try {
    await writeAtomically(recordFile, `${JSON.stringify(record, null, 2)}\n`, 0o600, fs);
  } catch (error) {
    return { status: "applied", added, recordError: message(error) };
  }
  return { status: "applied", added };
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
    const outcome = await applyRunnerDefault(await deps.home(), env, deps.now(), deps.fs);
    if (outcome.status === "switch-on") {
      deps.log(`kyoube: agent runner: KYOUBE_NATIVE_RUNNER=on, so KyoubeAI leaves the core's native runner as the core sets it${outcome.warning ? ` (could not note the switch for kyoube doctor (${outcome.warning}), so doctor may warn that the default is not applied)` : ""}`);
      return 0;
    }
    if (outcome.warning) {
      deps.log(`kyoube: agent runner: could not remove ${runnerSwitchPath(await deps.home())}, the note of an earlier start with KYOUBE_NATIVE_RUNNER=on (${outcome.warning}); kyoube doctor may report the switch as on`);
    }
    if (outcome.status === "applied" && outcome.recordError !== undefined) {
      // Until the record exists, doctor reads the setting as an admin's, and the next start applies the
      // default again, over an admin who turned the runner on in between.
      deps.log(`kyoube: agent runner: ${outcome.added
        ? "turned the core's native runner off (KyoubeAI's default), but could not record it"
        : "the core's native runner is already off, but KyoubeAI could not record its default as applied"} (${outcome.recordError}). Until it is recorded, \`kyoube doctor\` reports the runner as off by an admin, and each start turns it off again if an admin has turned it on; fix what the error names, then docker compose restart app`);
    } else if (outcome.status === "applied") {
      deps.log(outcome.added
        ? "kyoube: agent runner: turned the core's native runner off (KyoubeAI's default): new Claude and Codex agents use the CLI adapters. An admin can turn it on under Adapters; KyoubeAI does not change it again"
        : "kyoube: agent runner: the core's native runner is already off; KyoubeAI's default is recorded as applied");
    }
  } catch (error) {
    deps.log(`kyoube: agent runner: could not turn the core's native runner off (${error instanceof Error ? error.message : String(error)}); the server starts with the core's own choice, which can put new Claude and Codex agents on the native runner. \`kyoube doctor\` shows this until it is fixed`);
  }
  return 0;
}

/**
 * `kyoube doctor`'s line, read from the files alone, without the server or the environment: the
 * switch is read from the note the last start left, so a Terminal shell, whose environment is closed
 * (plugins/kyoube-terminal/src/spawn-env.ts), says what `docker compose exec` says.
 */
export async function runnerDoctorCheck(home: string): Promise<Check> {
  const file = adapterSettingsPath(home);
  let off: boolean;
  let recorded: boolean;
  let switchOn: boolean;
  try {
    off = (await readAdapterSettings(file))?.disabledTypes.includes(NATIVE_RUNNER_ADAPTER) ?? false;
    recorded = await present(runnerRecordPath(home));
    switchOn = await present(runnerSwitchPath(home));
  } catch (error) {
    return {
      name: NAME, ok: true, warn: true,
      detail: `cannot read the core's adapter settings (${error instanceof Error ? error.message : String(error)}), so KyoubeAI could not apply its default; the core may treat every adapter as on, and new Claude and Codex agents may then start on the native runner. Fix or remove ${file}, then docker compose restart app`,
    };
  }
  if (off) return { name: NAME, ok: true, detail: recorded ? "new agents use the CLI adapters (native runner off, KyoubeAI's default)" : "new agents use the CLI adapters (native runner off by an admin)" };
  if (switchOn) return { name: NAME, ok: true, detail: "native runner on (KYOUBE_NATIVE_RUNNER=on)" };
  if (recorded) return { name: NAME, ok: true, detail: "native runner on (chosen by an admin under Adapters)" };
  return {
    name: NAME, ok: true, warn: true,
    detail: "KyoubeAI's default (native runner off) is not applied, so new Claude and Codex agents may start on the native runner, which did not start in this image when tried (arm64). Read the `kyoube: agent runner` line in docker compose logs app, fix what it names, then docker compose restart app (or turn the runner off under Adapters)",
  };
}
