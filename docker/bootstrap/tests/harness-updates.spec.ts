import { mkdir, mkdtemp, readFile, readlink, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { policyFile, readReport } from "../src/harnesses.js";
import { reconcileHarness, type UpdateDeps } from "../src/harness-updates.js";

let dir: string;
let folder: string;
let active: string;
let policy: string;
let deps: UpdateDeps;
const run = () => reconcileHarness("codex", deps);

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kyoube-updates-"));
  folder = path.join(dir, "codex");
  active = path.join(folder, "active");
  policy = policyFile(dir, "codex");
  await mkdir(folder);
  await mkdir(path.dirname(policy));
  await writeFile(path.join(folder, "core"), "0.9.1");
  await symlink("core", active);
  deps = {
    root: dir, dir, now: Date.now,
    which: async () => "/usr/local/bin/codex",
    idle: async () => true,
    latest: vi.fn(async () => "0.10.0"),
    install: vi.fn(async (pkg, target) => {
      await mkdir(path.join(target, "bin"));
      await writeFile(path.join(target, "bin", "codex"), pkg.split("@").at(-1)!);
    }),
    test: bin => readFile(bin, "utf8"),
  };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("independent harness releases", () => {
  it("defaults to core without registry calls, opts in once per day and restores the original", async () => {
    await run();
    expect(deps.latest).not.toHaveBeenCalled();
    await writeFile(policy, "automatic");
    await run();
    expect(await readFile(active, "utf8")).toBe("0.10.0");
    expect(deps.install).toHaveBeenCalledWith("@openai/codex@0.10.0", expect.any(String));
    expect((await readReport(folder))?.result).toBe("updated");
    await run();
    expect(deps.latest).toHaveBeenCalledTimes(1);
    deps.now = () => Date.now() + 86_400_000;
    await run();
    expect(deps.latest).toHaveBeenCalledTimes(2);
    expect(deps.install).toHaveBeenCalledTimes(1);
    await writeFile(policy, "core");
    await run();
    expect(await readlink(active)).toBe("core");
    expect((await readdir(folder)).sort()).toEqual(["active", "core"]);
  });

  it.each(["0.8.0", "0.10.0-beta.1", "1.0.0; rm", "v1.0.0"])("skips an older or invalid release %s", async candidate => {
    await writeFile(policy, "automatic");
    deps.latest = async () => candidate;
    await run();
    expect(deps.install).not.toHaveBeenCalled();
    expect(await readlink(active)).toBe("core");
  });

  it("waits for idle agents, including a run started during installation", async () => {
    await writeFile(policy, "automatic");
    let calls = 0;
    deps.idle = async () => ++calls === 1;
    await run();
    expect((await readReport(folder))?.result).toBe("waiting");
    expect(await readlink(active)).toBe("core");
    expect((await readdir(folder)).some(name => name.startsWith("release-"))).toBe(false);
  });

  it("cancels activation when the user changes policy while it downloads", async () => {
    await writeFile(policy, "automatic");
    const install = deps.install;
    deps.install = async (...args) => { await install(...args); await writeFile(policy, "core"); };
    await run();
    expect(await readlink(active)).toBe("core");
  });

  it("rolls back a bad activation and removes its release", async () => {
    await writeFile(policy, "automatic");
    const test = deps.test;
    deps.test = async (bin, name) => {
      if (bin === active && await readlink(active) !== "core") throw Error("failed probe");
      return test(bin, name);
    };
    await run();
    expect(await readlink(active)).toBe("core");
    expect((await readReport(folder))?.result).toBe("failed");
    expect((await readdir(folder)).some(name => name.startsWith("release-"))).toBe(false);
  });
});
