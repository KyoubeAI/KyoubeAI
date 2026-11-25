import { promises as fs } from "node:fs";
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
    const parsed = JSON.parse(await fs.readFile(filePath, "utf8")) as { home?: unknown } | null;
    if (typeof parsed?.home === "string" && path.posix.isAbsolute(parsed.home)) return parsed.home;
  } catch {
    // Fall through to the default below.
  }
  return DEFAULT_KYOUBE_HOME;
}

/** The server's own system folders: process memory and environment, devices, configuration, runtime secrets. */
const SYSTEM_FOLDERS = ["/proc", "/sys", "/dev", "/etc", "/run"];

/**
 * The server's own program, which the server's user owns and so could rewrite: the core (`/app`,
 * with the patched server code) and KyoubeAI's (`/opt/kyoube`: the plugins, the visibility module,
 * the `kyoube` CLI). Rewritten, it would run in the server at the next restart.
 */
const PROGRAM_FOLDERS = ["/app", "/opt/kyoube"];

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
 * - the server's program folders `/app` and `/opt/kyoube`, or any folder above them (`/opt`);
 * - the KyoubeAI home or any folder above it;
 * - `<home>/kyoube` (the config, with the database URL, and the keys);
 * - any hidden folder directly under the home (`.claude`, `.codex`, `.hermes`, `.ssh`, `.config`…,
 *   where the harnesses keep their credentials and transcripts);
 * - `<home>/instances` (the core's: `secrets/master.key` decrypts every stored secret, `db`,
 *   storage, agents' workspaces, every project's managed folders), except this project's own,
 *   `<home>/instances/<instance>/projects/<companyId>/<projectId>/…`, where the core puts the
 *   project's managed checkouts and their worktrees.
 * The names under the home (`kyoube`, `instances`, `projects`) and the ids are compared without
 * regard to case: a home on a macOS or Windows disk opens `Instances` as `instances`.
 * These are named places, not the whole disk: any other folder the server's user may read or
 * write can still be a project's folder.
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
  if (PROGRAM_FOLDERS.some((program) => target === program || target.startsWith(`${program}/`) || program.startsWith(`${target}/`))) {
    return "the server's own program files or a folder above them";
  }
  if (target === base || base.startsWith(`${target}/`)) return "the KyoubeAI home or a folder above it";
  const inside = path.posix.relative(base, target);
  if (inside === ".." || inside.startsWith("../")) return null;
  const segments = inside.split("/");
  const first = segments[0]!.toLowerCase();
  if (first === "kyoube") return "KyoubeAI's own settings folder";
  if (first.startsWith(".")) return "a hidden folder of the KyoubeAI home";
  if (first === "instances") {
    const ownProject = segments.length >= 5 && segments[2]!.toLowerCase() === "projects" && sameId(segments[3], companyId) && sameId(segments[4], projectId);
    if (!ownProject) return "the core's own folder, outside this project's own folders";
  }
  return null;
}

/** Why a folder whose links cannot all be followed, or that cannot be looked at, is refused. */
export const UNRESOLVABLE_ROOT = "a path that cannot be resolved";

/**
 * Judges a project's folder as the disk will open it, and answers the folder to open: `{ root }`
 * with every link in it followed, or `{ refused }` with the reason. The written path must be a
 * plain absolute path; then following the links in the part of it that exists and putting back the
 * rest, none of which exists, gives exactly what the kernel would open, with no link left in it.
 * A path that cannot be followed that way (too many links in a row, a folder it may not look into,
 * a file where a folder should be, a link that leads nowhere) is refused: half-resolved, the links
 * left in it would be followed again when it is opened. `refusedRootReason` is applied to the
 * resolved path and to the written one, against the home as written and as resolved; any refusal
 * wins. Opening `root` rather than the written path means what was judged is what is opened;
 * `opensAsJudged` confirms it at the point of use.
 */
export async function judgeWorkspaceRoot(folder: string, home: string, companyId: string, projectId: string): Promise<{ root: string } | { refused: string }> {
  const written = refusedRootReason(folder, home, companyId, projectId);
  if (written) return { refused: written };
  const root = await resolvedAsFarAsExists(withoutTrailingSlash(folder));
  const realHome = await resolvedAsFarAsExists(path.posix.resolve(home));
  if (root === null || realHome === null) return { refused: UNRESOLVABLE_ROOT };
  for (const base of [home, realHome]) {
    for (const candidate of [folder, root]) {
      const reason = refusedRootReason(candidate, base, companyId, projectId);
      if (reason) return { refused: reason };
    }
  }
  return { root };
}

/**
 * Whether the disk still resolves `root` (a folder `judgeWorkspaceRoot` answered) to itself, so
 * that the folder about to be opened is the one that was judged. False if a link has been put in
 * its way since, or it can no longer be resolved.
 */
export async function opensAsJudged(root: string): Promise<boolean> {
  return (await resolvedAsFarAsExists(root)) === root;
}

/**
 * `absolute` (a plain absolute path) with every link followed in the part of it that exists, and
 * the rest put back unchanged, or `null` when it cannot be resolved. It goes up a folder only when
 * the last part does not exist at all, not even as a link that leads nowhere; any other failure
 * (`ELOOP`, `EACCES`, `ENOTDIR`, `ENAMETOOLONG`…) gives `null`. So the answer is the real path of
 * the existing part plus parts none of which exists: it has no link left in it. It never
 * collapses `..` as text: a plain path has none.
 */
async function resolvedAsFarAsExists(absolute: string): Promise<string | null> {
  let head = absolute;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.posix.join(await fs.realpath(head), ...rest);
    } catch (error) {
      if (!isMissing(error) || !(await isAbsent(head))) return null;
      const parent = path.posix.dirname(head);
      if (parent === head) return null;
      rest.unshift(path.posix.basename(head));
      head = parent;
    }
  }
}

/** Whether nothing at all is at `p`, not even a link. */
async function isAbsent(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return false;
  } catch (error) {
    return isMissing(error);
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}
