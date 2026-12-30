// Run as node, before the server starts. Never traverse symlinked home
// subdirectories or remove the Codex home (credentials, skills, sessions).
import { lstat, readlink, realpath, rm, unlink, rename } from "node:fs/promises";
import path from "node:path";

export async function retireCodex(home) {
  const bin = path.join(home, ".local/bin");
  const link = path.join(bin, "codex");
  const standalone = path.join(home, ".codex/packages/standalone");
  const npm = path.join(home, ".local/lib/node_modules/@openai/codex");
  const absent = (error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  };
  const info = await lstat(link).catch(absent);
  if (!info) return;
  if (await realpath(bin) !== bin) throw Error("Unexpected symlink in " + bin);
  const target = info.isSymbolicLink() ? path.resolve(bin, await readlink(link)) : null;
  const pkg = target === standalone + "/current/bin/codex" ? standalone :
    target === npm + "/bin/codex.js" ? npm : null;
  if (pkg) {
    const resolved = await realpath(pkg).catch(absent);
    if (resolved === pkg) {
      await rm(pkg, { recursive: true });
      console.log("kyoube: removed previous Codex installation at " + pkg);
    }
    await unlink(link);
  } else {
    // Preserve a custom wrapper, including a broken link, outside the lookup path.
    let saved = link + ".before-core";
    if (await lstat(saved).catch(absent)) saved += "." + crypto.randomUUID();
    await rename(link, saved);
    console.log("kyoube: saved previous Codex command at " + saved);
  }
}

if (import.meta.main) await retireCodex(process.env.PAPERCLIP_HOME || "/kyoubeai");
