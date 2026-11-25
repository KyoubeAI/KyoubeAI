import { FilesError, type FilesErrorCode } from "./errors.js";

/** Whether `error` is a failed system call: Node's errors carry an `errno` number and a `code` string. */
export function isFsError(error: unknown): error is { code: string; errno: number } {
  if (typeof error !== "object" || error === null) return false;
  const { code, errno } = error as { code?: unknown; errno?: unknown };
  return typeof code === "string" && typeof errno === "number";
}

const KNOWN: Record<string, [FilesErrorCode, string]> = {
  EACCES: ["forbidden", "permission denied on the server"],
  EPERM: ["forbidden", "permission denied on the server"],
  ENOSPC: ["limit", "no space left on the server"],
  ENAMETOOLONG: ["invalid", "a name is too long for the server's file system"],
  EINVAL: ["invalid", "the server's file system refused this as invalid"],
  ENOTEMPTY: ["invalid", "the folder is not empty"],
  EISDIR: ["invalid", "a folder is in the way"],
  // The three below are what the service already answers when it sees these cases itself; here
  // they cover the same cases arising between its checks and the call (an agent at work).
  ENOENT: ["not_found", "not found"],
  ENOTDIR: ["not_found", "not found"],
  EEXIST: ["exists", "already exists"],
  ELOOP: ["invalid", "a symbolic link is in the way; links are not followed"],
};

/**
 * A failed filesystem call as a `FilesError` a caller may see: the code says what kind of failure
 * it was, and the message names only `rel` (the path relative to the project folder, `""` for the
 * folder itself). Never `error.message`: Node's text carries the absolute server path. An errno
 * not listed answers `invalid` with the bare errno code, as the service always has. A `FilesError`
 * passes through unchanged.
 */
export function mapFsError(error: unknown, rel: string): FilesError {
  if (error instanceof FilesError) return error;
  const errno = isFsError(error) ? error.code : null;
  const known = errno ? KNOWN[errno] : undefined;
  const subject = rel ? `${rel}: ` : "";
  if (known) return new FilesError(known[0], `${subject}${known[1]}`);
  return new FilesError("invalid", `${subject}the server could not do this (${errno ?? "unknown error"})`);
}
