import { execFile } from "node:child_process";
import { mkdtemp, readlink, rename, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { writeAtomic } from "@kyoube/license";
import { HARNESS_ROOT, MANAGED_PACKAGES, readPolicy, readReport, systemProbe, type UpdateReport } from "./harnesses.js";
import { readConfig, resolveConfigPath } from "./config.js";
import { resolveBoardApiKey, resolveBoardKeyPath } from "./key-store.js";
import { createCoreClient } from "./core-api.js";
import { watch } from "./watch.js";

const execute = promisify(execFile);
const DAY = 86_400_000;
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function version(text: string): string {
  const value = text.trim().split(/\s+/).find(word => stable.test(word));
  if (!value) throw Error("No stable CLI version");
  return value;
}

export interface UpdateDeps {
  dir: string;
  root: string;
  now(): number;
  which(name: string): Promise<string | null>;
  idle(name: string): Promise<boolean>;
  latest(pkg: string): Promise<string>;
  install(pkg: string, target: string): Promise<void>;
  test(bin: string, name: string): Promise<string>;
}

export function updateDeps(env: NodeJS.ProcessEnv): UpdateDeps {
  const home = env.PAPERCLIP_HOME ?? "/kyoubeai";
  const system = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const clean = { PATH: system, HOME: "/tmp", DO_NOT_TRACK: "1", DISABLE_TELEMETRY: "1" };
  const npm = async (args: string[], cwd: string) => execute("/usr/local/bin/npm", [
    "--registry=https://registry.npmjs.org/", "--userconfig=/dev/null", "--no-fund", "--no-audit", ...args,
  ], { cwd, env: clean, timeout: 180_000, killSignal: "SIGKILL" });
  return {
    dir: path.join(home, "kyoube"), root: HARNESS_ROOT, now: Date.now,
    which: systemProbe({ PATH: home + "/.local/bin:" + system }).which,
    async idle(name) {
      const config = await readConfig(resolveConfigPath(env));
      const apiKey = await resolveBoardApiKey(env, resolveBoardKeyPath(config));
      if (!apiKey) throw Error("No board key");
      const api = createCoreClient({ apiBase: config.paperclipApiUrl, apiKey });
      for (const company of await api.listCompanies()) {
        const agents = await api.listAgents(company.id);
        if (agents.some(a => a.adapterType === name + "_local" && a.status === "running")) return false;
      }
      return true;
    },
    async latest(pkg) {
      const { stdout } = await npm(["view", pkg + "@latest", "version", "--json"], HARNESS_ROOT);
      return JSON.parse(stdout);
    },
    async install(pkg, target) {
      await npm(["install", "--global", "--prefix", target, pkg], target);
    },
    async test(bin, name) {
      const opts = { env: clean, timeout: 15_000, killSignal: "SIGKILL" as const };
      const { stdout, stderr } = await execute(bin, ["--version"], opts);
      if (name === "codex") await execute(bin, ["app-server", "--help"], opts);
      return version(stdout || stderr);
    },
  };
}

async function point(folder: string, target: string) {
  const tmp = path.join(folder, "switch-" + process.pid);
  await rm(tmp, { force: true });
  await symlink(target, tmp);
  await rename(tmp, path.join(folder, "active"));
}

// A single watcher runs serially under flock. An image recreation always
// starts from its own baseline, then rechecks any opt-in policies.
export async function reconcileHarness(name: string, deps: UpdateDeps): Promise<void> {
  const pkg = MANAGED_PACKAGES.get(name);
  if (!pkg) throw Error("Unknown harness");
  const folder = path.join(deps.root, name);
  const active = path.join(folder, "active");
  const file = path.join(folder, "report.json");
  const report = async (result: UpdateReport["result"]) =>
    writeAtomic(file, JSON.stringify({ at: new Date(deps.now()).toISOString(), result }));
  const policy = await readPolicy(deps.dir, name);
  const previous = await readlink(active);
  if (policy === "core" && previous === "core") {
    if (await readReport(folder)) await rm(file, { force: true });
    return;
  }
  const last = await readReport(folder);
  const elapsed = last ? deps.now() - Date.parse(last.at) : Infinity;
  if (policy === "automatic" && last && elapsed >= 0 && elapsed <
      (last.result === "waiting" ? 60_000 : last.result === "failed" ? 3_600_000 : DAY)) return;
  let stage: string | undefined;
  try {
    if (policy === "automatic" && await deps.which(name) !== "/usr/local/bin/" + name) return;
    let next = "core";
    let expected: string;
    if (policy === "automatic") {
      if (last?.result === "waiting" && !await deps.idle(name)) return;
      const current = await deps.test(active, name);
      expected = await deps.latest(pkg);
      if (typeof expected !== "string" || !stable.test(expected)) throw Error("Invalid release");
      if (expected.localeCompare(current, "en", { numeric: true }) <= 0) return await report("current");
      if (!await deps.idle(name)) return await report("waiting");
      stage = await mkdtemp(path.join(folder, "release-"));
      await deps.install(pkg + "@" + expected, stage);
      next = path.join(path.basename(stage), "bin", name);
      if (await deps.test(path.join(folder, next), name) !== expected) throw Error("Candidate failed");
    } else {
      expected = await deps.test(path.join(folder, "core"), name);
    }
    if (!await deps.idle(name)) return await report("waiting");
    if (await readPolicy(deps.dir, name) !== policy) return;
    if (policy === "automatic" && await deps.which(name) !== "/usr/local/bin/" + name) return;
    await point(folder, next);
    // Once active, never remove a stage unless rollback actually succeeded.
    const activated = stage;
    stage = undefined;
    try {
      if (await deps.test(active, name) !== expected) throw Error("Activation failed");
    } catch (error) {
      await point(folder, previous);
      stage = activated;
      throw error;
    }
    if (/^release-[a-zA-Z0-9]+\/bin\/[a-z]+$/.test(previous)) {
      await rm(path.join(folder, previous.split("/")[0]!), { recursive: true, force: true });
    }
    if (policy === "core") await rm(file, { force: true });
    else await report("updated");
  } catch {
    await report("failed");
    console.warn("kyoube: harness check failed for " + name);
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}

export async function watchHarnesses(env: NodeJS.ProcessEnv): Promise<number> {
  const deps = updateDeps(env);
  let ready = false;
  await watch({
    intervalMs: 60_000,
    log: console.warn,
    async pass() {
      // The entrypoint starts this watcher before the API. Do not mark a saved
      // policy as failed just because core is still running migrations.
      if (!ready) {
        const config = await readConfig(resolveConfigPath(env));
        await createCoreClient({ apiBase: config.paperclipApiUrl }).waitForHealth({ intervalMs: 2000 });
        ready = true;
      }
      for (const name of MANAGED_PACKAGES.keys()) {
        await reconcileHarness(name, deps).catch(() => console.warn("kyoube: cannot read harness state for " + name));
      }
      return "retry";
    },
  });
  return 0;
}
