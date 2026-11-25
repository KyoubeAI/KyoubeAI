import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { procCmdlines, serverEntryCheck } from "../src/commands/doctor.js";

const NODE = "/usr/local/bin/node";
const doctorItself = [NODE, "/opt/kyoube/bootstrap/cli.js", "doctor"];
const watcher = [NODE, "/opt/kyoube/bootstrap/cli.js", "ensure-plugins", "--watch"];

describe("serverEntryCheck", () => {
  it("is ok when the running server's command line names server/dist/index.js", async () => {
    const check = await serverEntryCheck(async () => [watcher, [NODE, "--import", "./server/node_modules/tsx/dist/loader.mjs", "server/dist/index.js"], doctorItself]);
    expect(check).toEqual({ name: "server entry", ok: true, detail: "server/dist/index.js — the build-time patches are in the running server" });
  });

  it("is ok with an absolute path to the same file", async () => {
    expect(await serverEntryCheck(async () => [[NODE, "/app/server/dist/index.js"]])).toMatchObject({ ok: true });
  });

  it("fails, saying the patches are not in effect, when the server runs another entry", async () => {
    const check = await serverEntryCheck(async () => [[NODE, "/app/server/dist-runtime/index.mjs"]]);
    expect(check).toMatchObject({ name: "server entry", ok: false });
    expect(check.warn).toBeUndefined();
    expect(check.detail).toContain("server/dist-runtime/index.mjs");
    expect(check.detail).toContain("server/dist");
    expect(check.detail).toMatch(/not in effect/);
  });

  it("warns, and does not fail, when no server process can be found", async () => {
    expect(await serverEntryCheck(async () => [watcher, doctorItself])).toMatchObject({ name: "server entry", ok: true, warn: true });
  });

  it("warns when /proc cannot be read", async () => {
    const check = await serverEntryCheck(async () => { throw new Error("EACCES"); });
    expect(check).toMatchObject({ ok: true, warn: true });
    expect(check.detail).toContain("EACCES");
  });
});

describe("procCmdlines", () => {
  it("reads each numeric entry's NUL-separated command line and skips the ones it cannot read", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "kyoube-proc-"));
    await mkdir(path.join(root, "1"));
    await writeFile(path.join(root, "1", "cmdline"), "/usr/local/bin/node\0server/dist/index.js\0");
    await mkdir(path.join(root, "2"));
    await mkdir(path.join(root, "self"));
    await writeFile(path.join(root, "version"), "x");
    expect(await procCmdlines(root)).toEqual([["/usr/local/bin/node", "server/dist/index.js"]]);
  });
});
