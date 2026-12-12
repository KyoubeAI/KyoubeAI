import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  antigravityRuntimeCheck,
  antigravityRuntimeState,
  antigravitySetupEnvironment,
  ensureAntigravityRuntime,
  readAntigravityPin,
} from "../src/antigravity-runtime.js";

const ARM_CLOSURE = "abbc84893dde911e12878bb611f9e068796686259efcaf9a2bd2e312a4626c8e";
const X64_CLOSURE = "8af424d013ce999900951e707888199ad63f4681ef8c5a5cd4ccae43ba60bfe6";

/** Core 2026.1207.0's server/dist/vendor/paperclip-runner/antigravity-distributions.json, cut to what the pin needs. */
const DISTRIBUTIONS = {
  schema: "paperclip.antigravity_distribution.v1",
  version: "1.5.19",
  build: "1.5.19-4821414830800896",
  platforms: {
    "linux-arm64": { closureSha256: ARM_CLOSURE, executable: "agy", args: ["acp"] },
    "linux-x64": { closureSha256: X64_CLOSURE, executable: "agy", args: ["acp"] },
  },
};

async function scratch() {
  const root = await mkdtemp(path.join(os.tmpdir(), "kyoube-agy-runtime-"));
  const home = path.join(root, "home");
  await mkdir(home);
  const pinFile = path.join(root, "antigravity-distributions.json");
  await writeFile(pinFile, JSON.stringify(DISTRIBUTIONS));
  return { root, home, pinFile };
}

/** What the core's provisioner leaves once it has verified a runtime: the closure folder with its manifest. */
async function install(home: string, key = "linux-arm64", closure = ARM_CLOSURE) {
  const dir = path.join(home, ".paperclip", "runtimes", "antigravity", key, closure);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, ".paperclip-antigravity-closure.json"), "{}\n");
  return dir;
}

describe("readAntigravityPin", () => {
  it("reads this host's pinned runtime from the core's distribution list", async () => {
    const { pinFile } = await scratch();
    expect(await readAntigravityPin(pinFile, "linux", "arm64")).toEqual({ version: "1.5.19", key: "linux-arm64", closureSha256: ARM_CLOSURE });
    expect(await readAntigravityPin(pinFile, "linux", "x64")).toEqual({ version: "1.5.19", key: "linux-x64", closureSha256: X64_CLOSURE });
  });

  it("refuses a host the list has no runtime for, and a list it cannot read", async () => {
    const { root, pinFile } = await scratch();
    await expect(readAntigravityPin(pinFile, "linux", "riscv64")).rejects.toThrow(/no runtime for linux-riscv64/);
    await expect(readAntigravityPin(path.join(root, "missing.json"), "linux", "arm64")).rejects.toThrow(/missing\.json/);
    const bad = path.join(root, "bad.json");
    await writeFile(bad, JSON.stringify({ version: "1.5.19", platforms: { "linux-arm64": { closureSha256: "short" } } }));
    await expect(readAntigravityPin(bad, "linux", "arm64")).rejects.toThrow(/closureSha256/);
  });
});

describe("antigravityRuntimeState", () => {
  it("finds the pinned runtime the provisioner verified, and nothing else", async () => {
    const { home, pinFile } = await scratch();
    const expected = path.join(home, ".paperclip", "runtimes", "antigravity", "linux-arm64", ARM_CLOSURE);
    expect(await antigravityRuntimeState({ home, pinFile, platform: "linux", arch: "arm64" })).toEqual({ status: "missing", version: "1.5.19", path: expected });
    // Another closure (an older pin) does not count, nor a folder without the provisioner's manifest.
    await install(home, "linux-arm64", "0".repeat(64));
    await mkdir(expected, { recursive: true });
    expect((await antigravityRuntimeState({ home, pinFile, platform: "linux", arch: "arm64" })).status).toBe("missing");
    await install(home);
    expect(await antigravityRuntimeState({ home, pinFile, platform: "linux", arch: "arm64" })).toEqual({ status: "installed", version: "1.5.19", path: expected });
  });

  it("does not take a symbolic link for the runtime, which the core refuses", async () => {
    const { root, home, pinFile } = await scratch();
    const elsewhere = path.join(root, "elsewhere");
    await install(elsewhere);
    await mkdir(path.join(home, ".paperclip", "runtimes", "antigravity", "linux-arm64"), { recursive: true });
    await symlink(path.join(elsewhere, ".paperclip", "runtimes", "antigravity", "linux-arm64", ARM_CLOSURE), path.join(home, ".paperclip", "runtimes", "antigravity", "linux-arm64", ARM_CLOSURE));
    expect((await antigravityRuntimeState({ home, pinFile, platform: "linux", arch: "arm64" })).status).toBe("missing");
  });

  it("says why when it cannot tell", async () => {
    const { root, home } = await scratch();
    const state = await antigravityRuntimeState({ home, pinFile: path.join(root, "none.json"), platform: "linux", arch: "arm64" });
    expect(state.status).toBe("unknown");
    expect(state.status === "unknown" && state.reason).toMatch(/none\.json/);
  });
});

describe("antigravitySetupEnvironment", () => {
  it("passes only the path, the language, the proxy and the certificate settings, as the core's own setup does", () => {
    expect(antigravitySetupEnvironment({
      PATH: "/usr/bin:/bin", HOME: "/kyoubeai", LC_ALL: "C", HTTPS_PROXY: "http://proxy:3128", no_proxy: "localhost",
      NODE_EXTRA_CA_CERTS: "/etc/ca.pem", GEMINI_API_KEY: "secret", PAPERCLIP_API_KEY: "pk", NODE_OPTIONS: "--require x",
    })).toEqual({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C", HTTPS_PROXY: "http://proxy:3128", no_proxy: "localhost", NODE_EXTRA_CA_CERTS: "/etc/ca.pem" });
    expect(antigravitySetupEnvironment({})).toEqual({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8" });
  });
});

describe("ensureAntigravityRuntime", () => {
  /** A stand-in for the core's provision-antigravity.cjs: records how it ran, then does what `behaviour` says. */
  async function provisioner(root: string, behaviour: "install" | "fail", home: string) {
    const file = path.join(root, "provision-antigravity.cjs");
    const record = path.join(root, "ran.json");
    const target = path.join(home, ".paperclip", "runtimes", "antigravity", "linux-arm64", ARM_CLOSURE);
    await writeFile(file, `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ execArgv: process.execArgv, env: Object.keys(process.env).sort() }));
if (${JSON.stringify(behaviour)} === "fail") {
  console.error("Antigravity archive download failed: 503");
  process.exitCode = 1;
} else {
  fs.mkdirSync(${JSON.stringify(target)}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(path.join(target, ".paperclip-antigravity-closure.json"))}, "{}");
  console.log("Verified Google Antigravity 1.5.19 (linux-arm64), build 1.5.19-4821414830800896");
  console.log("Runtime: ${target}. Run setup as the same OS user that runs Paperclip.");
}
`);
    return { file, record };
  }

  it("does nothing when the pinned runtime is there", async () => {
    const { root, home, pinFile } = await scratch();
    await install(home);
    const { file, record } = await provisioner(root, "install", home);
    const lines: string[] = [];
    expect(await ensureAntigravityRuntime({ home, pinFile, provisioner: file, platform: "linux", arch: "arm64", log: (line) => lines.push(line), env: {} })).toBe("present");
    expect(lines).toEqual([]);
    await expect(readFile(record, "utf8")).rejects.toThrow();
  });

  it("runs the core's provisioner with node --use-env-proxy and the setup environment, and says when it is done", async () => {
    const { root, home, pinFile } = await scratch();
    const { file, record } = await provisioner(root, "install", home);
    const lines: string[] = [];
    const outcome = await ensureAntigravityRuntime({
      home, pinFile, provisioner: file, platform: "linux", arch: "arm64", log: (line) => lines.push(line),
      env: { PATH: process.env.PATH, HTTPS_PROXY: "http://proxy:3128", GEMINI_API_KEY: "secret" },
    });
    expect(outcome).toBe("installed");
    const ran = JSON.parse(await readFile(record, "utf8")) as { execArgv: string[]; env: string[] };
    expect(ran.execArgv).toEqual(["--use-env-proxy"]);
    expect(ran.env.filter((key) => !["LC_CTYPE", "__CF_USER_TEXT_ENCODING"].includes(key))).toEqual(["HTTPS_PROXY", "LANG", "PATH"]);
    expect(lines).toEqual([
      "kyoube: Antigravity runtime: an agent runs on the core's Antigravity and its runtime (Google Antigravity 1.5.19) is not installed; installing it in the background",
      "kyoube: Antigravity runtime: installed Google Antigravity 1.5.19 (linux-arm64), build 1.5.19-4821414830800896",
    ]);
  });

  it("logs a failure with what the provisioner said, and leaves the retry to the next start", async () => {
    const { root, home, pinFile } = await scratch();
    const { file } = await provisioner(root, "fail", home);
    const lines: string[] = [];
    expect(await ensureAntigravityRuntime({ home, pinFile, provisioner: file, platform: "linux", arch: "arm64", log: (line) => lines.push(line), env: { PATH: process.env.PATH } })).toBe("failed");
    expect(lines[1]).toBe(
      "kyoube: Antigravity runtime: setup failed (Antigravity archive download failed: 503), so agents on the core's Antigravity cannot run. The next start tries again (docker compose restart app); `kyoube doctor` shows it until then",
    );
  });

  it("says once why it cannot tell whether the runtime is there, and runs nothing", async () => {
    const { root, home } = await scratch();
    const { file, record } = await provisioner(root, "install", home);
    const lines: string[] = [];
    expect(await ensureAntigravityRuntime({ home, pinFile: path.join(root, "none.json"), provisioner: file, platform: "linux", arch: "arm64", log: (line) => lines.push(line), env: {} })).toBe("failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^kyoube: Antigravity runtime: cannot tell whether it is installed \(.*none\.json.*\); not installing it$/);
    await expect(readFile(record, "utf8")).rejects.toThrow();
  });
});

describe("antigravityRuntimeCheck", () => {
  const installed = { status: "installed", version: "1.5.19", path: `/kyoubeai/.paperclip/runtimes/antigravity/linux-arm64/${ARM_CLOSURE}` } as const;
  const missing = { ...installed, status: "missing" } as const;

  it("is ok while no agent uses Antigravity, installed or not", () => {
    expect(antigravityRuntimeCheck(missing, 0)).toEqual({ name: "antigravity runtime", ok: true, detail: "not installed; KyoubeAI installs Google Antigravity 1.5.19 in the background once an agent runs on the core's Antigravity" });
    expect(antigravityRuntimeCheck(missing, null)).toEqual({ name: "antigravity runtime", ok: true, detail: "not installed; KyoubeAI installs Google Antigravity 1.5.19 in the background once an agent runs on the core's Antigravity" });
    expect(antigravityRuntimeCheck(installed, 0)).toEqual({ name: "antigravity runtime", ok: true, detail: `Google Antigravity 1.5.19 installed (${installed.path})` });
  });

  it("warns when an agent runs on Antigravity and the runtime is not there", () => {
    expect(antigravityRuntimeCheck(missing, 2)).toEqual({
      name: "antigravity runtime", ok: true, warn: true,
      detail: "not installed, and 2 agents run on the core's Antigravity, so their runs fail until it is. Each start installs it in the background: read the `kyoube: Antigravity runtime` lines in docker compose logs app, fix what they name, then docker compose restart app",
    });
    expect(antigravityRuntimeCheck(installed, 1)).toEqual({ name: "antigravity runtime", ok: true, detail: `Google Antigravity 1.5.19 installed (${installed.path}) for 1 agent` });
  });

  it("warns that it cannot tell only when an agent needs the runtime", () => {
    const unknown = { status: "unknown", reason: "could not read /app/server/dist/vendor/paperclip-runner/antigravity-distributions.json: ENOENT" } as const;
    expect(antigravityRuntimeCheck(unknown, 0)).toEqual({ name: "antigravity runtime", ok: true, detail: `cannot tell whether it is installed (${unknown.reason}); no agent runs on the core's Antigravity` });
    expect(antigravityRuntimeCheck(unknown, 3)).toEqual({ name: "antigravity runtime", ok: true, warn: true, detail: `cannot tell whether it is installed (${unknown.reason}), and 3 agents run on the core's Antigravity` });
  });
});
