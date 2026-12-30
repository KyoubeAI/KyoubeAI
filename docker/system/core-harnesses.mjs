// Build-time wiring only. Keep the core's package files immutable. The node
// watcher switches one symlink per CLI without write access to /usr/local.
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { execFileSync } from "node:child_process";

const root = "/opt/kyoube/harnesses";
for (const name of ["codex", "claude", "gemini", "kimi", "opencode"]) {
  const command = "/usr/local/bin/" + name;
  const original = realpathSync(command);
  if (!original.startsWith("/usr/local/lib/node_modules/")) throw Error("Unexpected core CLI " + original);
  const dir = root + "/" + name;
  mkdirSync(dir, { recursive: true });
  symlinkSync(original, dir + "/core");
  symlinkSync("core", dir + "/active");
  unlinkSync(command);
  symlinkSync(dir + "/active", command);
}

// Even an ACP launch with a filtered environment must use the same Codex.
// Resolve the adapter's own optional native package for this architecture.
// Fail a core bump if the package layout changes.
const adapter = createRequire("/app/packages/adapters/codex-local/package.json");
const acp = createRequire(adapter.resolve("@agentclientprotocol/codex-acp"));
const bundled = acp.resolve("@openai/codex/bin/codex.js");
const native = dirname(createRequire(bundled).resolve("@openai/codex-linux-" + process.arch + "/package.json"));
const prefix = "/app/node_modules/.pnpm/@openai+codex@";
if (!bundled.startsWith(prefix) || !native.startsWith(prefix) || !native.endsWith("/node_modules/@openai/codex")
  || JSON.parse(readFileSync(native + "/package.json", "utf8")).name !== "@openai/codex") {
  throw Error("Unexpected Codex package layout");
}
rmSync(native, { recursive: true });
unlinkSync(bundled);
symlinkSync("/usr/local/bin/codex", bundled);
const version = execFileSync("/usr/local/bin/codex", ["--version"], { encoding: "utf8" });
if (execFileSync(process.execPath, [bundled, "--version"], { encoding: "utf8" }) !== version) {
  throw Error("ACP and CLI Codex disagree");
}
console.log("Core and ACP use", version.trim());
