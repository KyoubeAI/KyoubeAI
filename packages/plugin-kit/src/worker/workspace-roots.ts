import path from "node:path";

/** The server's own system folders: process memory and environment, devices, configuration, runtime secrets. */
const SYSTEM_FOLDERS = ["/proc", "/sys", "/dev", "/etc", "/run"];

/**
 * The server's own program, which the server's user owns and so could rewrite: the core (`/app`,
 * with the patched server code) and KyoubeAI's (`/opt/kyoube`: the plugins, the visibility module,
 * the `kyoube` CLI). Rewritten, it would run in the server at the next restart.
 */
const PROGRAM_FOLDERS = ["/app", "/opt/kyoube"];

/** `p` without one trailing slash; `/` stays `/`. */
export function withoutTrailingSlash(p: string): string {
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

// The names and ids are compared after toLowerCase(), which does not fold every letter a
// case-insensitive disk might fold: `ſ` (long s) and `ı` (dotless i) stay as they are, so on such a
// home mount `inſtances` may name the instances folder and not be refused. Known and parked, not
// fixed here: a fix changes this rule and its case table together.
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
 * This reads `folder` as text. The Files plugin (`judgeWorkspaceRoot`, plugins/kyoube-files/src/
 * workspace-roots.ts) and `kyoube doctor` (docker/bootstrap/src/commands/doctor.ts) apply it to the
 * folder as the disk resolves it too; both are held to this package's case table
 * (tests/fixtures/workspace-root-cases.json).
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
