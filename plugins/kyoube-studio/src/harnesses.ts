import path from "node:path";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { PluginPerformActionContext } from "@paperclipai/plugin-sdk/protocol";
import { KYOUBE_DIR, licensePaths, readUserSnapshot, writeAtomic } from "@kyoube/license";
import {
  HARNESS_ROOT, MANAGED_PACKAGES, policyFile, probeHarnesses, readPolicy, readReport,
  systemProbe, type HarnessRow, type ProbeDeps,
} from "@kyoube/plugin-kit/harnesses";
import { createSerialized } from "@kyoube/plugin-kit/worker";

export interface HarnessDeps {
  dir?: string;
  root?: string;
  probe?: ProbeDeps;
}

export function registerHarnessActions(ctx: PluginContext, deps: HarnessDeps = {}) {
  const dir = deps.dir ?? KYOUBE_DIR;
  const home = path.dirname(dir);
  const root = deps.root ?? HARNESS_ROOT;
  const serialize = createSerialized();
  // Workers can have a filtered PATH. Probe the server's default commands,
  // without passing the worker's environment or any connection secrets.
  const probe = deps.probe ?? systemProbe({
    HOME: home, HERMES_HOME: home + "/.hermes",
    PATH: home + "/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  });

  async function requireAdmin({ actor }: PluginPerformActionContext) {
    const snapshot = await readUserSnapshot(licensePaths(dir).users);
    const age = snapshot ? Date.now() - Date.parse(snapshot.at) : NaN;
    if (!snapshot || !(age >= 0 && age < 150_000)) throw Error("Waiting for a fresh instance user list. Try again in a minute.");
    if (actor.type !== "user" || !actor.userId || !snapshot.users.some(u => u.id === actor.userId && u.isInstanceAdmin)) {
      throw Error("Only instance admins can manage harnesses.");
    }
  }

  ctx.actions.register("harnesses.status", async (_, context): Promise<HarnessRow[]> => {
    await requireAdmin(context);
    const statuses = await probeHarnesses(home, probe);
    return Promise.all(statuses.map(async ({ spec: { name, label }, path: bin, version, origin }) => {
      const managed = MANAGED_PACKAGES.has(name) && bin === "/usr/local/bin/" + name;
      const folder = path.join(root, name);
      const policy = managed ? await readPolicy(dir, name) : null;
      const independent = origin === "independent release";
      const report = managed ? await readReport(folder) : null;
      return { name, label, path: bin, version: version?.slice(0, 128) ?? null, policy, independent, report };
    }));
  });

  ctx.actions.register("harnesses.policy", async ({ name, policy }, context) => {
    await requireAdmin(context);
    if (typeof name !== "string" || !MANAGED_PACKAGES.has(name) || (policy !== "automatic" && policy !== "core")) {
      throw Error("Invalid harness or policy.");
    }
    return serialize(name, async () => {
      if (await probe.which(name) !== "/usr/local/bin/" + name) throw Error("Only core commands support this policy.");
      await writeAtomic(policyFile(dir, name), policy);
      return { name, policy };
    });
  });
}
