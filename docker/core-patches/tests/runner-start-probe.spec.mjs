import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { applyToText, countMatches } from "../lib.mjs";
import { PATCHES } from "../patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Core 2026.1207.0 (ghcr.io/paperclipai/paperclip:2026.1207.0), byte-exact and whole:
//   docker run --rm --entrypoint cat ghcr.io/paperclipai/paperclip:2026.1207.0 /app/server/dist/lib/agent-runner-platform.js > tests/fixtures/agent-runner-platform-2026.1207.0.js
const CORE = await readFile(path.join(HERE, "fixtures", "agent-runner-platform-2026.1207.0.js"), "utf8");
const SHA256 = "268ea63d5041fd265718ba7387e393392f1f63d5847cd8eb068b5b6e05534c07";
// The line PR #22176 changes, as its head has it; the rest of the file is the same.
const UPSTREAM = CORE.replace("timeout: 1_000,", "timeout: 10_000,");

const entry = PATCHES.find((patch) => patch.id === "runner-start-probe-waits");
const patched = () => applyToText(CORE, entry).text;

const dirs = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

/**
 * Loads `code` as the server does: a module beside it keeps the process busy for `busyMs` while the answer
 * of getconf waits to be read. Gives what the core then takes the machine to be. getconf is a stand-in, so
 * the test says the same on every machine.
 */
async function start(code, busyMs) {
  const dir = await mkdtemp(path.join(tmpdir(), "runner-probe-"));
  dirs.push(dir);
  await mkdir(path.join(dir, "bin"));
  await writeFile(path.join(dir, "bin", "getconf"), '#!/bin/sh\necho "glibc 2.41"\n');
  await chmod(path.join(dir, "bin", "getconf"), 0o755);
  await writeFile(path.join(dir, "linux.mjs"), 'Object.defineProperty(process, "platform", { value: "linux" });\n');
  await writeFile(path.join(dir, "shared.mjs"), "export const paperclipRunnerSupportsPlatform = () => true;\n");
  await writeFile(path.join(dir, "platform.mjs"), code.replace('"@paperclipai/shared"', '"./shared.mjs"'));
  await writeFile(path.join(dir, "busy.mjs"), `const until = Date.now() + ${busyMs};\nwhile (Date.now() < until);\n`);
  await writeFile(path.join(dir, "server.mjs"),
    'import "./linux.mjs";\nimport { localAgentRunnerTarget } from "./platform.mjs";\nimport "./busy.mjs";\nconsole.log(JSON.stringify(localAgentRunnerTarget()));\n');
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(dir, "server.mjs")],
    { env: { ...process.env, PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}` } });
  return JSON.parse(stdout);
}

describe("runner-start-probe-waits", () => {
  it("runs on the core's own code", () => {
    expect(createHash("sha256").update(CORE).digest("hex")).toBe(SHA256);
    expect(UPSTREAM).not.toBe(CORE);
  });

  it("the unpatched core loses the answer when the start keeps it busy for longer than a second", async () => {
    expect(await start(CORE, 0)).toMatchObject({ libc: "glibc", glibcVersion: "2.41" });
    const target = await start(CORE, 1500);
    expect(target.libc).toBe("unknown");
    expect(target).not.toHaveProperty("glibcVersion");
  });

  it("is a temporary entry for upstream PR #22176 on the served file", () => {
    expect(entry).toBeDefined();
    expect(entry.standing).toBeUndefined();
    expect(entry.upstream).toBe("https://github.com/paperclipai/paperclip/pull/22176");
    expect(entry.files).toEqual(["server/dist/lib/agent-runner-platform.js"]);
    expect(entry.expect).toBe(1);
  });

  it("the patched core keeps the answer after a slow start", async () => {
    expect(await start(patched(), 1500)).toMatchObject({ libc: "glibc", glibcVersion: "2.41" });
  });

  it("matches the core once, and nothing once patched or once upstream carries its fix", () => {
    expect(countMatches(CORE, entry.pattern)).toBe(1);
    expect(countMatches(patched(), entry.pattern)).toBe(0);
    expect(countMatches(UPSTREAM, entry.pattern)).toBe(0);
    expect(countMatches(UPSTREAM, entry.upstreamFix)).toBe(1);
    expect(countMatches(CORE, entry.upstreamFix)).toBe(0);
    expect(countMatches(patched(), entry.upstreamFix)).toBe(0);
  });
});
