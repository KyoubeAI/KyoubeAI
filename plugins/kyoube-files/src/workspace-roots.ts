import { promises as fs } from "node:fs";
import path from "node:path";
import { refusedRootReason, withoutTrailingSlash } from "@kyoube/plugin-kit/worker";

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
 * `opensAsJudged` confirms it at the point of use. `refusedRootReason` (the kit's,
 * packages/plugin-kit/src/worker/workspace-roots.ts) is `kyoube doctor`'s rule too, and both are
 * held to the kit's case table.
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
