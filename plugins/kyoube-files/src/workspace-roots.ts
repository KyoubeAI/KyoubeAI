import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

/** Where the Kyoube entrypoint renders its config (plugin workers receive no environment). */
export const DEFAULT_KYOUBE_CONFIG_PATH = "/kyoubeai/kyoube/config.json";
/** The image's home (`HOME` and `PAPERCLIP_HOME`), used when the config cannot be read. */
export const DEFAULT_KYOUBE_HOME = "/kyoubeai";

/**
 * The KyoubeAI home: the `home` the entrypoint wrote to its config. A config that cannot be read
 * or holds no absolute `home` gives the image's default, so the folders below are still refused.
 */
export async function readKyoubeHome(filePath: string = process.env.KYOUBE_CONFIG_PATH ?? DEFAULT_KYOUBE_CONFIG_PATH): Promise<string> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as { home?: unknown } | null;
    if (typeof parsed?.home === "string" && path.posix.isAbsolute(parsed.home)) return parsed.home;
  } catch {
    // Fall through to the default below.
  }
  return DEFAULT_KYOUBE_HOME;
}

/** The server's own system folders: process memory and environment, devices, configuration, runtime secrets. */
const SYSTEM_FOLDERS = ["/proc", "/sys", "/dev", "/etc", "/run"];

/**
 * Why `folder` may not be opened as a project's folder for a person acting in `companyId`, or
 * `null` when it may. Any non-viewer member or agent of the company may set a project workspace's
 * local folder in the core, so a folder that would show the server's own files, or another
 * company's, is refused, each with everything inside it:
 * - `/`, and the system folders `/proc`, `/sys`, `/dev`, `/etc` and `/run`;
 * - the KyoubeAI home or any folder above it;
 * - `<home>/kyoube` (the config, with the database URL, and the keys);
 * - any hidden folder directly under the home (`.claude`, `.codex`, `.hermes`, `.ssh`, `.config`…,
 *   where the harnesses keep their credentials and transcripts);
 * - `<home>/instances` (the core's: `secrets/master.key` decrypts every stored secret, `db`,
 *   storage, agents' workspaces, every company's project folders), except this company's own
 *   project folders, `<home>/instances/<instance>/projects/<companyId>/…`, where the core puts a
 *   project's managed folder. Company ids are compared without regard to case.
 * The paths are taken as written; `refusedWorkspaceRoot` also checks them with links followed.
 * The same rule, read from the same case table (tests/fixtures/workspace-root-cases.json), is
 * `kyoube doctor`'s, in docker/bootstrap/src/commands/doctor.ts.
 */
export function refusedRootReason(folder: string, home: string, companyId: string): string | null {
  const target = path.posix.resolve(folder);
  const base = path.posix.resolve(home);
  if (target === "/") return "the server's root folder";
  if (SYSTEM_FOLDERS.some((system) => target === system || target.startsWith(`${system}/`))) return "a system folder of the server";
  if (target === base || base.startsWith(`${target}/`)) return "the KyoubeAI home or a folder above it";
  const inside = path.posix.relative(base, target);
  if (inside === ".." || inside.startsWith("../")) return null;
  const segments = inside.split("/");
  const first = segments[0]!;
  if (first === "kyoube") return "KyoubeAI's own settings folder";
  if (first.startsWith(".")) return "a hidden folder of the KyoubeAI home";
  if (first === "instances") {
    const ownProjects = segments.length >= 4 && segments[2] === "projects" && companyId !== "" && segments[3]!.toLowerCase() === companyId.toLowerCase();
    if (!ownProjects) return "the core's own folder, outside this company's project folders";
  }
  return null;
}

/** `refusedRootReason` for the paths as written and as they resolve on disk, so a link to a refused folder is refused too. */
export async function refusedWorkspaceRoot(folder: string, home: string, companyId: string): Promise<string | null> {
  const folders = [folder, await resolvedAsFarAsExists(folder)];
  const homes = [home, await resolvedAsFarAsExists(home)];
  for (const candidate of folders) {
    for (const base of homes) {
      const reason = refusedRootReason(candidate, base, companyId);
      if (reason) return reason;
    }
  }
  return null;
}

/**
 * `p` with every link followed in the part of it that exists, and the rest (a folder not made
 * yet) put back on unchanged.
 */
async function resolvedAsFarAsExists(p: string): Promise<string> {
  const absolute = path.posix.resolve(p);
  let head = absolute;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.posix.join(await realpath(head), ...rest);
    } catch {
      const parent = path.posix.dirname(head);
      if (parent === head) return absolute;
      rest.unshift(path.posix.basename(head));
      head = parent;
    }
  }
}
