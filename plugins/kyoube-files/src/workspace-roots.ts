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

/** `p` without one trailing slash; `/` stays `/`. */
function withoutTrailingSlash(p: string): string {
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

/**
 * Whether `folder` is a plain absolute path: absolute, with no `.` or `..` segment and no empty
 * segment but one trailing slash, so `path.posix.normalize` leaves it as it is. Only such a path
 * means what its text says: in `/var/run/../x` the kernel follows the link `/var/run` first and
 * then goes up from where it leads, while the text says `/var/x`.
 */
export function isPlainAbsolutePath(folder: string): boolean {
  return path.posix.isAbsolute(folder) && withoutTrailingSlash(path.posix.normalize(folder)) === withoutTrailingSlash(folder);
}

function sameId(segment: string | undefined, id: string): boolean {
  return id !== "" && segment !== undefined && segment.toLowerCase() === id.toLowerCase();
}

/**
 * Why `folder` may not be opened as the folder of project `projectId` in `companyId`, or `null`
 * when it may. Any non-viewer member or agent of the company may set a project workspace's local
 * folder in the core, so a folder that is not a plain absolute path (`isPlainAbsolutePath`), or
 * that would show the server's own files or another project's, is refused, each with everything
 * inside it:
 * - `/`, and the system folders `/proc`, `/sys`, `/dev`, `/etc` and `/run`;
 * - the KyoubeAI home or any folder above it;
 * - `<home>/kyoube` (the config, with the database URL, and the keys);
 * - any hidden folder directly under the home (`.claude`, `.codex`, `.hermes`, `.ssh`, `.config`…,
 *   where the harnesses keep their credentials and transcripts);
 * - `<home>/instances` (the core's: `secrets/master.key` decrypts every stored secret, `db`,
 *   storage, agents' workspaces, every project's managed folders), except this project's own,
 *   `<home>/instances/<instance>/projects/<companyId>/<projectId>/…`, where the core puts the
 *   project's managed checkouts and their worktrees. Ids are compared without regard to case.
 * This reads `folder` as text; `judgeWorkspaceRoot` applies it to the folder as the disk resolves
 * it too. The same rule, read from the same case table (tests/fixtures/workspace-root-cases.json),
 * is `kyoube doctor`'s, in docker/bootstrap/src/commands/doctor.ts.
 */
export function refusedRootReason(folder: string, home: string, companyId: string, projectId: string): string | null {
  if (!isPlainAbsolutePath(folder)) return "not a plain absolute path";
  const target = withoutTrailingSlash(folder);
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
    const ownProject = segments.length >= 5 && segments[2] === "projects" && sameId(segments[3], companyId) && sameId(segments[4], projectId);
    if (!ownProject) return "the core's own folder, outside this project's own folders";
  }
  return null;
}

/**
 * Judges a project's folder as the disk will open it, and answers the folder to open: `{ root }`
 * with every link in it followed, or `{ refused }` with the reason. The written path must be a
 * plain absolute path, so following the links in the part of it that exists and putting back the
 * rest gives exactly what the kernel would open. `refusedRootReason` is applied to that path and
 * to the written one, against the home as written and as resolved; any refusal wins. Opening
 * `root` rather than the written path means what was judged is what is opened.
 */
export async function judgeWorkspaceRoot(folder: string, home: string, companyId: string, projectId: string): Promise<{ root: string } | { refused: string }> {
  const written = refusedRootReason(folder, home, companyId, projectId);
  if (written) return { refused: written };
  const root = await resolvedAsFarAsExists(withoutTrailingSlash(folder));
  const homes = [home, await resolvedAsFarAsExists(path.posix.resolve(home))];
  for (const base of homes) {
    for (const candidate of [folder, root]) {
      const reason = refusedRootReason(candidate, base, companyId, projectId);
      if (reason) return { refused: reason };
    }
  }
  return { root };
}

/**
 * `absolute` (a plain absolute path) with every link followed in the part of it that exists, and
 * the rest (folders not made yet) put back unchanged. It never collapses `..` as text: a plain
 * path has none.
 */
async function resolvedAsFarAsExists(absolute: string): Promise<string> {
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
