import { spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { Check } from "./commands/doctor.js";

/**
 * The runtime the core's Antigravity runs: Google Antigravity's `agy acp`, pinned by the core and never
 * shipped in its image. Only an explicit setup downloads it (core cli/src/commands/runtime.ts, "Only
 * explicit setup downloads"): `paperclipai runtime setup antigravity`, which runs the vendored
 * provision-antigravity.cjs. That CLI is not built in the image, so KyoubeAI runs the provisioner the way
 * the CLI does: `node --use-env-proxy <provisioner>` as `node`, with the CLI's setup environment and no
 * HOME, so it installs under node's own home, where the core looks (antigravity-installation.js
 * `antigravityRuntimeCachePath`): `~/.paperclip/runtimes/antigravity/<platform>-<arch>/<closure>`, on the
 * home volume, so it survives an update. The provisioner verifies what it downloads and writes the
 * closure's manifest last; with the runtime there it only verifies it again.
 *
 * The agent-rules loop starts this in the background at its first pass that finds an agent on the core's
 * Antigravity (commands/agent-rules.ts), once per start: a failure is logged, and the next start tries
 * again. `kyoube doctor` has a line for it.
 */

export const ANTIGRAVITY_PROVISIONER = "/app/server/dist/vendor/paperclip-runner/cli/provision-antigravity.cjs";
/** The core's pins of the runtime, one closure digest per platform. */
export const ANTIGRAVITY_DISTRIBUTIONS = "/app/server/dist/vendor/paperclip-runner/antigravity-distributions.json";
const MANIFEST = ".paperclip-antigravity-closure.json";
const SETUP_TIMEOUT_MS = 20 * 60_000;

export interface AntigravityPin {
  version: string;
  /** `<platform>-<arch>`, as the core keys its pins and the runtime folder. */
  key: string;
  closureSha256: string;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** This host's pinned runtime from the core's distribution list; throws, naming the file, when it has none or cannot be read. */
export async function readAntigravityPin(file: string, platform: string, arch: string): Promise<AntigravityPin> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`could not read ${file}: ${message(error)}`);
  }
  const key = `${platform}-${arch}`;
  const list = record(parsed);
  const version = list?.version;
  if (typeof version !== "string" || version.length === 0) throw new Error(`${file} names no runtime version`);
  const pin = record(record(list?.platforms)?.[key]);
  if (!pin) throw new Error(`${file} has no runtime for ${key}`);
  const closure = pin.closureSha256;
  if (typeof closure !== "string" || !/^[a-f0-9]{64}$/.test(closure)) throw new Error(`${file} has no closureSha256 for ${key}`);
  return { version, key, closureSha256: closure };
}

export type AntigravityRuntimeState =
  | { status: "installed" | "missing"; version: string; path: string }
  | { status: "unknown"; reason: string };

export interface RuntimeLocation {
  /** node's home, /kyoubeai (config.json's home): the core installs and looks under the user's own home. */
  home: string;
  pinFile?: string;
  platform?: string;
  arch?: string;
}

async function isRealDirectory(target: string): Promise<boolean> {
  try {
    const info = await lstat(target);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isFile();
  } catch {
    return false;
  }
}

/** Whether the pinned runtime is installed: its closure folder, a real one, with the manifest the provisioner writes once it has verified it. */
export async function antigravityRuntimeState(location: RuntimeLocation): Promise<AntigravityRuntimeState> {
  let pin: AntigravityPin;
  try {
    pin = await readAntigravityPin(location.pinFile ?? ANTIGRAVITY_DISTRIBUTIONS, location.platform ?? process.platform, location.arch ?? process.arch);
  } catch (error) {
    return { status: "unknown", reason: message(error) };
  }
  const dir = path.join(location.home, ".paperclip", "runtimes", "antigravity", pin.key, pin.closureSha256);
  const installed = (await isRealDirectory(dir)) && (await isFile(path.join(dir, MANIFEST)));
  return { status: installed ? "installed" : "missing", version: pin.version, path: dir };
}

/**
 * The environment the core's CLI gives a runtime setup (cli/src/commands/runtime.ts
 * `buildPiSetupEnvironment`): the path, the language, and the proxy and certificate settings, never a
 * provider key, HOME or Node options.
 */
export function antigravitySetupEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { PATH: source.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" };
  for (const key of ["LC_ALL", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"]) {
    if (typeof source[key] === "string") environment[key] = source[key];
  }
  return environment;
}

export interface EnsureRuntimeOptions extends RuntimeLocation {
  log: (line: string) => void;
  env: NodeJS.ProcessEnv;
  provisioner?: string;
  nodePath?: string;
  timeoutMs?: number;
}

const PREFIX = "kyoube: Antigravity runtime:";

/** Installs the pinned runtime when it is missing. Never throws: "present", "installed", or "failed" with a logged line. */
export async function ensureAntigravityRuntime(options: EnsureRuntimeOptions): Promise<"present" | "installed" | "failed"> {
  const state = await antigravityRuntimeState(options);
  if (state.status === "unknown") {
    options.log(`${PREFIX} cannot tell whether it is installed (${state.reason}); not installing it`);
    return "failed";
  }
  if (state.status === "installed") return "present";
  options.log(`${PREFIX} an agent runs on the core's Antigravity and its runtime (Google Antigravity ${state.version}) is not installed; installing it in the background`);
  const outcome = await new Promise<{ code: number | null; stdout: string; stderr: string; error?: string }>((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(options.nodePath ?? process.execPath, ["--use-env-proxy", options.provisioner ?? ANTIGRAVITY_PROVISIONER], {
        env: antigravitySetupEnvironment(options.env),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ code: null, stdout, stderr, error: message(error) });
      return;
    }
    const timer = setTimeout(() => { child.kill("SIGTERM"); }, options.timeoutMs ?? SETUP_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout, stderr, error: message(error) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
  const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const verified = lines(outcome.stdout).find((line) => line.startsWith("Verified "));
  if (outcome.code === 0 && verified) {
    options.log(`${PREFIX} installed ${verified.slice("Verified ".length)}`);
    return "installed";
  }
  const why = outcome.error ?? lines(outcome.stderr).at(-1) ?? lines(outcome.stdout).at(-1) ?? `the provisioner exited with ${outcome.code ?? "a signal"}`;
  options.log(`${PREFIX} setup failed (${why}), so agents on the core's Antigravity cannot run. The next start tries again (docker compose restart app); \`kyoube doctor\` shows it until then`);
  return "failed";
}

const agentsOn = (count: number) => `${count} ${count === 1 ? "agent runs" : "agents run"} on the core's Antigravity`;

/**
 * `kyoube doctor`'s line. A warning only while an agent runs on the core's Antigravity: without the
 * runtime its runs fail. `agents` is null when the core could not be asked.
 */
export function antigravityRuntimeCheck(state: AntigravityRuntimeState, agents: number | null): Check {
  const name = "antigravity runtime";
  const using = agents ?? 0;
  if (state.status === "unknown") {
    return using > 0
      ? { name, ok: true, warn: true, detail: `cannot tell whether it is installed (${state.reason}), and ${agentsOn(using)}` }
      : { name, ok: true, detail: `cannot tell whether it is installed (${state.reason}); no agent runs on the core's Antigravity` };
  }
  if (state.status === "installed") {
    return { name, ok: true, detail: `Google Antigravity ${state.version} installed (${state.path})${using > 0 ? ` for ${using} ${using === 1 ? "agent" : "agents"}` : ""}` };
  }
  if (using > 0) {
    return {
      name, ok: true, warn: true,
      detail: `not installed, and ${agentsOn(using)}, so their runs fail until it is. Each start installs it in the background: read the \`kyoube: Antigravity runtime\` lines in docker compose logs app, fix what they name, then docker compose restart app`,
    };
  }
  return { name, ok: true, detail: `not installed; KyoubeAI installs Google Antigravity ${state.version} in the background once an agent runs on the core's Antigravity` };
}
