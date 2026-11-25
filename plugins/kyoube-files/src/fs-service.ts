import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { FilesError } from "./errors.js";
import { isFsError, mapFsError } from "./fs-errors.js";
import { assertNameFits, assertNotSaveCopyName, baseName, isSaveCopyName, isWithin, joinRelative, looksLikeText, normalizeRelativePath, parentOf, SAVE_TEMP_PREFIX, validateEntryName } from "./paths.js";

export type EntryKind = "file" | "dir" | "symlink" | "other";

export interface FileEntry {
  name: string;
  /** Canonical path relative to the workspace root. */
  path: string;
  kind: EntryKind;
  size: number;
  mtimeMs: number;
}

export interface Listing {
  path: string;
  /** `false` when the folder does not exist yet (a project no agent has run in). */
  exists: boolean;
  entries: FileEntry[];
}

export interface ReadResult {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  /** `utf8` carries `content` as text; `base64` carries the raw bytes; `none` carries no content. */
  encoding: "utf8" | "base64" | "none";
  content: string | null;
  /** The file is not text and was asked for as text. */
  binary: boolean;
  /** The file is larger than the limit the caller passed. */
  tooLarge: boolean;
}

export type LinesResult =
  | { kind: "text"; path: string; size: number; mtimeMs: number; content: string; startLine: number; endLine: number; totalLines: number }
  | { kind: "binary" | "too_large"; path: string; size: number; mtimeMs: number };

export interface ListOptions {
  /** How many folder levels to show, 1 to 3 (default 1). */
  depth?: number;
  /** Most entries returned; more than that sets `cut`. Omitted means no cap (`cut` is always false). */
  maxEntries?: number;
}

export interface EditOptions {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
  /** The mtime the caller last saw; a different one on disk means the file changed since. */
  baseMtimeMs?: number | null;
  /** Upper bound on the file read and on the file written. */
  maxBytes: number;
}

export interface WriteOptions {
  encoding?: "utf8" | "base64";
  /** The mtime the caller last saw; a different one on disk means someone (an agent) changed the file since. */
  baseMtimeMs?: number | null;
  /** Fail if the file already exists. */
  mustCreate?: boolean;
  /** Fail if the file does not exist yet (a save of an open file whose target vanished). */
  mustExist?: boolean;
  /** When the write creates the file, hold its name to the rules for a new name (`validateEntryName`). */
  checkNewName?: boolean;
}

export interface WorkspaceFilesOptions {
  /** Upper bound on `read`; a caller may ask for less, never more. */
  maxReadBytes: number;
  /** Upper bound on `write`. */
  maxWriteBytes: number;
}

/** The errno code of a failed call, never its message: Node's text carries the absolute path. */
function codeOf(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "unknown error";
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

/**
 * Runs one operation on `rel`, so that every filesystem call in it that fails answers as a
 * `FilesError` (`mapFsError`), never with Node's message, which names the absolute server path.
 * Anything that is not a failed system call (a bug) is left as it is, for the operator's log.
 */
async function guarded<T>(rel: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw isFsError(error) ? mapFsError(error, rel) : error;
  }
}

/** The mode a new file is created with, before the umask: what `fs.writeFile` uses. */
const NEW_FILE_MODE = 0o666;

export { SAVE_TEMP_PREFIX } from "./paths.js";

/** How old a save's copy must be before a later save in its folder takes it for a crash's leftover. */
const STALE_SAVE_COPY_MS = 60 * 60 * 1000;

/**
 * Removes the save copies in `dir` left over an hour ago (a crash between writing the copy and
 * renaming it). Best effort: every error is ignored. Only regular files with the copy prefix are
 * removed; `unlink` never follows a link, and a link or folder with that name is left alone.
 */
async function sweepStaleSaveCopies(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_SAVE_COPY_MS;
  for (const name of names) {
    if (!isSaveCopyName(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile() && stat.mtimeMs < cutoff) await fs.unlink(file);
    } catch {
      // gone already, or not ours to remove
    }
  }
}

/** Refuses anything but a regular file, with the words the service has always used. */
function assertRegularFile(stat: Stats, rel: string): void {
  if (stat.isSymbolicLink()) throw new FilesError("invalid", `${rel} is a symbolic link; links are not followed`);
  if (stat.isDirectory()) throw new FilesError("invalid", `${rel} is a folder`);
  if (!stat.isFile()) throw new FilesError("invalid", `${rel} is not a regular file`);
}

/** Writes `bytes` through `handle` (after setting `mode`, when given) and closes it, on failure too; answers the file as written. */
async function writeAndClose(handle: FileHandle, bytes: Buffer, mode?: number): Promise<Stats> {
  try {
    if (mode !== undefined) await handle.chmod(mode);
    await handle.writeFile(bytes);
    const stat = await handle.stat();
    await handle.close();
    return stat;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Every filesystem operation the plugin performs, bound to one workspace root.
 *
 * Two invariants hold for every method:
 *
 * 1. **Nothing outside the root is ever touched.** Paths are normalised by
 *    `normalizeRelativePath` (no absolute paths, no `..`), and then the
 *    *resolved* location is checked against the root's own resolved location,
 *    so a symlink an agent (or a cloned repository) left inside the folder
 *    cannot lead a read or a write out of it. The root is resolved once per
 *    call, not cached, because it may be created between calls.
 * 2. **Symlinks are never followed.** They are listed as `symlink`, can be
 *    renamed or deleted (which acts on the link itself), and are refused for
 *    read and write. Following one would let a link to, say,
 *    `/kyoubeai/.claude/.credentials.json` be read by anyone who can browse
 *    the project. A file is read through an `O_NOFOLLOW` handle, so one an
 *    agent swaps for a link after the checks is refused, not read through.
 *
 * Writes never overwrite what they did not mean to: a new file is created
 * exclusively (`wx`), and a save replaces a file by renaming a complete copy
 * over it (see `replaceFile`), so a reader never sees half a file and a change
 * that lands while the copy is written is refused as `conflict`.
 */
export class WorkspaceFiles {
  constructor(readonly root: string, private readonly opts: WorkspaceFilesOptions) {
    if (!path.isAbsolute(root)) throw new FilesError("invalid", "workspace root must be an absolute path");
  }

  async list(relative: unknown, options: ListOptions = {}): Promise<Listing & { cut: boolean }> {
    const rel = normalizeRelativePath(relative);
    return guarded(rel, async () => {
      const depth = options.depth ?? 1;
      const maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY;
      if (!Number.isInteger(depth) || depth < 1 || depth > 3) throw new FilesError("invalid", "depth must be 1, 2 or 3");
      if (options.maxEntries !== undefined && (!Number.isInteger(maxEntries) || maxEntries < 1)) throw new FilesError("invalid", "maxEntries must be a positive whole number");
      const abs = await this.resolveExisting(rel, { allowMissingRoot: true });
      if (abs === null) return { path: rel, exists: false, entries: [], cut: false };
      if (rel !== "" && (await fs.lstat(abs)).isSymbolicLink()) throw new FilesError("invalid", `${rel} is a symbolic link; links are not followed`);
      const entries: FileEntry[] = [];
      let cut = false;
      // Breadth first: every folder of one level is listed before any of the next.
      let level: { abs: string; rel: string }[] = [{ abs, rel }];
      for (let current = 1; current <= depth && level.length > 0 && !cut; current++) {
        const next: { abs: string; rel: string }[] = [];
        for (const folder of level) {
          const children = await this.readFolder(folder.abs, folder.rel);
          for (const child of children) {
            if (entries.length >= maxEntries) {
              cut = true;
              break;
            }
            entries.push(child);
            if (child.kind === "dir") next.push({ abs: path.join(folder.abs, child.name), rel: child.path });
          }
          if (cut) break;
        }
        level = next;
      }
      return { path: rel, exists: true, entries, cut };
    });
  }

  /** The sorted entries of one folder: folders first, then names case-insensitively. A save's copy (`SAVE_TEMP_PREFIX`) is never listed. */
  private async readFolder(abs: string, rel: string): Promise<FileEntry[]> {
    let dirents;
    try {
      dirents = await fs.readdir(abs, { withFileTypes: true });
    } catch (error) {
      if (isErrno(error, "ENOENT")) throw new FilesError("not_found", `no folder ${rel || "/"}`);
      if (isErrno(error, "ENOTDIR")) throw new FilesError("invalid", `${rel} is not a folder`);
      throw error;
    }
    const entries: FileEntry[] = [];
    for (const dirent of dirents) {
      if (isSaveCopyName(dirent.name)) continue;
      const entryPath = joinRelative(rel, dirent.name);
      let stat;
      try {
        stat = await fs.lstat(path.join(abs, dirent.name));
      } catch {
        continue; // vanished between readdir and lstat: an agent is at work
      }
      entries.push({
        name: dirent.name,
        path: entryPath,
        kind: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other",
        size: stat.isFile() ? stat.size : 0,
        mtimeMs: stat.mtimeMs,
      });
    }
    entries.sort((a, b) => {
      const aDir = a.kind === "dir" ? 0 : 1;
      const bDir = b.kind === "dir" ? 0 : 1;
      return aDir - bDir || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.name.localeCompare(b.name);
    });
    return entries;
  }

  async stat(relative: unknown): Promise<FileEntry> {
    const rel = normalizeRelativePath(relative);
    return guarded(rel, async () => {
      const abs = await this.resolveExisting(rel);
      const stat = await fs.lstat(abs);
      return {
        name: baseName(rel),
        path: rel,
        kind: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other",
        size: stat.isFile() ? stat.size : 0,
        mtimeMs: stat.mtimeMs,
      };
    });
  }

  /**
   * Reads a file. As `utf8`, a binary file comes back with `binary: true` and
   * no content; as `base64`, the bytes come back whatever they are. A file
   * larger than `maxBytes` (capped by the service's own limit) comes back with
   * `tooLarge: true` and no content, never truncated: a truncated file that
   * was then saved would be a destroyed file.
   */
  async read(relative: unknown, options: { encoding?: "utf8" | "base64"; maxBytes?: number } = {}): Promise<ReadResult> {
    const rel = normalizeRelativePath(relative);
    return guarded(rel, async () => {
      if (rel === "") throw new FilesError("invalid", "the project folder itself is not a file");
      const encoding = options.encoding ?? "utf8";
      const maxBytes = Math.min(this.opts.maxReadBytes, options.maxBytes ?? this.opts.maxReadBytes);
      const { abs } = await this.existingFile(rel);
      const { stat, bytes } = await this.readNoFollow(abs, rel, maxBytes);
      const base = { path: rel, name: baseName(rel), size: stat.size, mtimeMs: stat.mtimeMs };
      if (bytes === null) return { ...base, encoding: "none", content: null, binary: false, tooLarge: true };
      if (encoding === "base64") return { ...base, encoding: "base64", content: bytes.toString("base64"), binary: false, tooLarge: false };
      if (!looksLikeText(bytes)) return { ...base, encoding: "none", content: null, binary: true, tooLarge: false };
      return { ...base, encoding: "utf8", content: bytes.toString("utf8"), binary: false, tooLarge: false };
    });
  }

  /**
   * Reads a window of lines from a text file. Lines split on `\n` (a final
   * `\n` does not start another); `content` is the exact text of the window,
   * line endings included, so what is read can be edited exactly.
   */
  async readLines(relative: unknown, options: { offset?: number; limit?: number; maxBytes: number }): Promise<LinesResult> {
    const rel = normalizeRelativePath(relative);
    return guarded(rel, async () => {
      if (rel === "") throw new FilesError("invalid", "the project folder itself is not a file");
      const offset = options.offset ?? 1;
      const limit = options.limit ?? 2000;
      if (!Number.isInteger(offset) || offset < 1) throw new FilesError("invalid", "offset must be a whole number of 1 or more");
      if (!Number.isInteger(limit) || limit < 1 || limit > 2000) throw new FilesError("invalid", "limit must be a whole number from 1 to 2000");
      const maxBytes = Math.min(this.opts.maxReadBytes, options.maxBytes);
      const { abs } = await this.existingFile(rel);
      const { stat, bytes } = await this.readNoFollow(abs, rel, maxBytes);
      const base = { path: rel, size: stat.size, mtimeMs: stat.mtimeMs };
      if (bytes === null) return { kind: "too_large", ...base };
      if (!looksLikeText(bytes)) return { kind: "binary", ...base };
      const text = bytes.toString("utf8");
      const starts: number[] = [];
      if (text.length > 0) starts.push(0);
      for (let at = text.indexOf("\n"); at !== -1 && at + 1 < text.length; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
      const totalLines = starts.length;
      if (offset > totalLines) return { kind: "text", ...base, content: "", startLine: offset, endLine: offset - 1, totalLines };
      const endLine = Math.min(totalLines, offset + limit - 1);
      const from = starts[offset - 1] as number;
      const to = endLine < totalLines ? (starts[endLine] as number) : text.length;
      return { kind: "text", ...base, content: text.slice(from, to), startLine: offset, endLine, totalLines };
    });
  }

  /**
   * Replaces an exact passage in a text file. The passage must match once
   * unless `replaceAll`; nothing is guessed. The write carries the mtime this
   * call read, so a change in between fails as `conflict`.
   */
  async edit(relative: unknown, options: EditOptions): Promise<FileEntry & { replacements: number }> {
    const rel = normalizeRelativePath(relative);
    return guarded(rel, async () => {
      if (rel === "") throw new FilesError("invalid", "the project folder itself is not a file");
      if (typeof options.oldText !== "string" || typeof options.newText !== "string") throw new FilesError("invalid", "oldText and newText must be strings");
      if (options.oldText === "") throw new FilesError("invalid", "oldText must not be empty");
      const { abs } = await this.existingFile(rel);
      const { stat, bytes } = await this.readNoFollow(abs, rel, options.maxBytes);
      if (bytes === null) throw new FilesError("limit", `${rel} is ${stat.size} bytes; the limit is ${options.maxBytes}`);
      if (options.baseMtimeMs !== undefined && options.baseMtimeMs !== null && Math.floor(stat.mtimeMs) !== Math.floor(options.baseMtimeMs)) {
        throw new FilesError("conflict", `${rel} changed on disk since it was read`);
      }
      if (!looksLikeText(bytes)) throw new FilesError("invalid", `${rel} is not a text file`);
      const text = bytes.toString("utf8");
      let count = 0;
      for (let at = text.indexOf(options.oldText); at !== -1; at = text.indexOf(options.oldText, at + options.oldText.length)) count++;
      if (count === 0) throw new FilesError("invalid", "the passage was not found");
      if (count > 1 && !options.replaceAll) {
        throw new FilesError("invalid", `the passage matches ${count} times: add surrounding text or set replaceAll`);
      }
      const next = text.split(options.oldText).join(options.newText);
      const nextBytes = Buffer.byteLength(next, "utf8");
      if (nextBytes > options.maxBytes) throw new FilesError("limit", `the result is ${nextBytes} bytes; the limit is ${options.maxBytes}`);
      const written = await this.write(rel, next, { baseMtimeMs: stat.mtimeMs, mustExist: true });
      return { ...written, replacements: count };
    });
  }

  /** An existing regular file's absolute path and `lstat`; links, folders and the like are refused. */
  private async existingFile(rel: string) {
    const abs = await this.resolveExisting(rel);
    const stat = await fs.lstat(abs);
    assertRegularFile(stat, rel);
    return { abs, stat };
  }

  /**
   * The file's `stat` and, unless it is larger than `maxBytes`, its bytes (`null` when larger).
   * It is opened with `O_NOFOLLOW` and checked again through the open handle, so a file an agent
   * swapped for a link (or a folder) after the caller's checks is refused, never read through.
   */
  private async readNoFollow(abs: string, rel: string, maxBytes: number): Promise<{ stat: Stats; bytes: Buffer | null }> {
    let handle: FileHandle;
    try {
      handle = await fs.open(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (error) {
      if (isErrno(error, "ELOOP")) throw new FilesError("invalid", `${rel} is a symbolic link; links are not followed`);
      throw error;
    }
    try {
      const stat = await handle.stat();
      assertRegularFile(stat, rel);
      return { stat, bytes: stat.size > maxBytes ? null : await handle.readFile() };
    } finally {
      await handle.close();
    }
  }

  async write(relative: unknown, content: string, options: WriteOptions = {}): Promise<FileEntry> {
    const rel = normalizeRelativePath(relative);
    return guarded(rel, async () => {
      if (rel === "") throw new FilesError("invalid", "the project folder itself is not a file");
      if (typeof content !== "string") throw new FilesError("invalid", "content must be a string");
      const bytes = options.encoding === "base64" ? decodeBase64(content) : Buffer.from(content, "utf8");
      if (bytes.byteLength > this.opts.maxWriteBytes) {
        throw new FilesError("limit", `content is ${bytes.byteLength} bytes; the limit is ${this.opts.maxWriteBytes}`);
      }
      assertNotSaveCopyName(baseName(rel));
      // Before the disk is touched, so a name no file system takes is answered as such, not from its
      // error. No existing file can have such a name, so this refuses no replace; the other rules
      // for a new name wait until the write is known to create the file.
      assertNameFits(baseName(rel));
      const abs = await this.resolveForWrite(rel);
      const existing = await lstatOrNull(abs);
      let written: Stats;
      if (existing) {
        if (options.mustCreate) throw new FilesError("exists", `${rel} already exists`);
        assertRegularFile(existing, rel);
        if (changedSince(existing, options.baseMtimeMs)) throw new FilesError("conflict", `${rel} changed on disk since it was opened`);
        written = await this.replaceFile(abs, rel, bytes, existing, options);
      } else if (options.mustExist) {
        throw new FilesError("not_found", `${rel} no longer exists`);
      } else {
        if (options.checkNewName) validateEntryName(baseName(rel));
        written = await this.createFile(abs, rel, bytes, options.mustCreate === true);
      }
      // The file as this call wrote it: a writer that replaced it since must not lend this answer its mtime.
      return { name: baseName(rel), path: rel, kind: "file", size: written.size, mtimeMs: written.mtimeMs };
    });
  }

  /**
   * Creates a file that was not there at the check, exclusively (`wx`): if anything took the name
   * since, a link included, nothing is overwritten and the caller is told. A failed write removes
   * the half-made file.
   */
  private async createFile(abs: string, rel: string, bytes: Buffer, mustCreate: boolean): Promise<Stats> {
    let handle: FileHandle;
    try {
      handle = await fs.open(abs, "wx", NEW_FILE_MODE);
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
      throw mustCreate ? new FilesError("exists", `${rel} already exists`) : new FilesError("conflict", `${rel} was created by someone else while this was being saved`);
    }
    try {
      return await writeAndClose(handle, bytes);
    } catch (error) {
      await fs.unlink(abs).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Replaces an existing file so that no reader ever sees it half-written: the bytes go to a new
   * file in the same folder (created `wx` with the mode a direct create uses, then given the old
   * file's permission bits), which is renamed over the target. Just before the rename the target is
   * looked at again: a change since `baseMtimeMs` is refused as `conflict`, and a target that has
   * become a link or a folder is refused as at the first check. The temporary file is removed on
   * every failure. What stays racy by nature is the moment between that last look and the rename.
   * The copy is named `SAVE_TEMP_PREFIX` + random hex, which listings skip; before writing it, the
   * save removes copies in the same folder left over an hour ago by a crash.
   */
  private async replaceFile(abs: string, rel: string, bytes: Buffer, existing: Stats, options: WriteOptions): Promise<Stats> {
    // A file the server may not write stays unwritten, as it did when a save wrote in place.
    await fs.access(abs, fsConstants.W_OK);
    await sweepStaleSaveCopies(path.dirname(abs));
    const temp = path.join(path.dirname(abs), `${SAVE_TEMP_PREFIX}${randomBytes(8).toString("hex")}`);
    const handle = await fs.open(temp, "wx", NEW_FILE_MODE);
    try {
      const written = await writeAndClose(handle, bytes, existing.mode & 0o777);
      const now = await lstatOrNull(abs);
      if (now) assertRegularFile(now, rel);
      if (changedSince(now, options.baseMtimeMs)) throw new FilesError("conflict", `${rel} changed on disk while it was being saved`);
      if (!now && options.mustExist) throw new FilesError("not_found", `${rel} no longer exists`);
      await fs.rename(temp, abs);
      return written;
    } catch (error) {
      await fs.unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  /** Creates a folder; `checkNewName` holds its name to the rules for a new name (`validateEntryName`). */
  async mkdir(relative: unknown, options: { checkNewName?: boolean } = {}): Promise<FileEntry> {
    const rel = normalizeRelativePath(relative);
    return guarded(rel, async () => {
      if (rel === "") throw new FilesError("invalid", "the project folder already exists");
      assertNotSaveCopyName(baseName(rel));
      if (options.checkNewName) validateEntryName(baseName(rel));
      const abs = await this.resolveForWrite(rel);
      if (await lstatOrNull(abs)) throw new FilesError("exists", `${rel} already exists`);
      await fs.mkdir(abs);
      const stat = await fs.lstat(abs);
      return { name: baseName(rel), path: rel, kind: "dir", size: 0, mtimeMs: stat.mtimeMs };
    });
  }

  /**
   * Renames or moves. The target's parent must already exist; nothing is overwritten. `rename(2)`
   * replaces whatever is at the target, so the name is first claimed exclusively — an empty file
   * (`wx`), or an empty folder for a folder — and the entry is renamed over that claim: a name
   * someone takes after the check fails the claim with `exists` instead of being overwritten.
   */
  async rename(fromRelative: unknown, toRelative: unknown): Promise<FileEntry> {
    const from = normalizeRelativePath(fromRelative);
    const to = normalizeRelativePath(toRelative);
    return guarded(from, async () => {
      if (from === "" || to === "") throw new FilesError("invalid", "the project folder itself cannot be moved");
      if (from === to) throw new FilesError("invalid", "the new name is the same as the old one");
      if (isWithin(from, to)) throw new FilesError("invalid", "a folder cannot be moved into itself");
      validateEntryName(baseName(to));
      const fromAbs = await this.resolveExisting(from);
      const toAbs = await this.resolveForWrite(to);
      if (await lstatOrNull(toAbs)) throw new FilesError("exists", `${to} already exists`);
      const folder = (await fs.lstat(fromAbs)).isDirectory();
      try {
        if (folder) await fs.mkdir(toAbs);
        else await (await fs.open(toAbs, "wx", NEW_FILE_MODE)).close();
      } catch (error) {
        if (isErrno(error, "EEXIST")) throw new FilesError("exists", `${to} already exists`);
        throw mapFsError(error, to);
      }
      try {
        await fs.rename(fromAbs, toAbs);
      } catch (error) {
        // Give the name back; `rmdir` leaves a claimed folder that someone has put something in.
        await (folder ? fs.rmdir(toAbs) : fs.unlink(toAbs)).catch(() => undefined);
        throw error;
      }
      const stat = await fs.lstat(toAbs);
      return {
        name: baseName(to),
        path: to,
        kind: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other",
        size: stat.isFile() ? stat.size : 0,
        mtimeMs: stat.mtimeMs,
      };
    });
  }

  /** Deletes a file, a symlink (the link, never its target), or — only with `recursive` — a folder and everything in it. */
  async remove(relative: unknown, options: { recursive?: boolean } = {}): Promise<{ path: string; kind: EntryKind }> {
    const rel = normalizeRelativePath(relative);
    return guarded(rel, async () => {
      if (rel === "") throw new FilesError("invalid", "the project folder itself cannot be deleted");
      const abs = await this.resolveExisting(rel);
      const stat = await fs.lstat(abs);
      if (stat.isSymbolicLink()) {
        await fs.unlink(abs);
        return { path: rel, kind: "symlink" };
      }
      if (stat.isDirectory()) {
        if (!options.recursive) throw new FilesError("invalid", `${rel} is a folder; confirm deleting it and everything in it`);
        await fs.rm(abs, { recursive: true, force: false });
        return { path: rel, kind: "dir" };
      }
      await fs.unlink(abs);
      return { path: rel, kind: stat.isFile() ? "file" : "other" };
    });
  }

  // ---- containment -------------------------------------------------------

  /** The root's resolved location, or `null` when it does not exist yet. */
  private async resolvedRoot(): Promise<string | null> {
    try {
      return await fs.realpath(this.root);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return null;
      throw new FilesError("invalid", `project folder is unreadable (${codeOf(error)})`);
    }
  }

  private assertInside(rootReal: string, real: string, rel: string): void {
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw new FilesError("invalid", `${rel} resolves outside the project folder`);
    }
  }

  /**
   * The absolute path of an existing entry, or `not_found`. The path *to* the
   * entry is resolved (so a symlinked folder along the way that leaves the
   * root is refused), while the entry itself is left as found — `lstat` by
   * every caller — so a symlink *as* the entry stays the caller's decision.
   */
  private async resolveExisting(rel: string, opts: { allowMissingRoot: true }): Promise<string | null>;
  private async resolveExisting(rel: string, opts?: { allowMissingRoot?: false }): Promise<string>;
  private async resolveExisting(rel: string, opts: { allowMissingRoot?: boolean } = {}): Promise<string | null> {
    const rootReal = await this.resolvedRoot();
    if (rootReal === null) {
      if (opts.allowMissingRoot) return null;
      throw new FilesError("not_found", rel ? `no ${rel}: the project folder does not exist yet` : "the project folder does not exist yet");
    }
    if (rel === "") return rootReal;
    const parentRel = parentOf(rel);
    const parentReal = await this.realpathOrNotFound(path.join(rootReal, parentRel), rel);
    this.assertInside(rootReal, parentReal, rel);
    const entryAbs = path.join(parentReal, baseName(rel));
    if (!(await lstatOrNull(entryAbs))) throw new FilesError("not_found", `no ${rel}`);
    return entryAbs;
  }

  /** The absolute path a new entry may be created at: its parent must exist, be a folder, and resolve inside the root. */
  private async resolveForWrite(rel: string): Promise<string> {
    let rootReal = await this.resolvedRoot();
    if (rootReal === null) {
      // First write into a project no agent has run in yet: the core creates
      // this folder lazily on the first run, and so does the plugin.
      await fs.mkdir(this.root, { recursive: true });
      rootReal = await fs.realpath(this.root);
    }
    const parentRel = parentOf(rel);
    const parentAbs = path.join(rootReal, parentRel);
    const parentReal = await this.realpathOrNotFound(parentAbs, parentRel || "/");
    this.assertInside(rootReal, parentReal, parentRel || "/");
    const parentStat = await fs.lstat(parentReal);
    if (!parentStat.isDirectory()) throw new FilesError("invalid", `${parentRel} is not a folder`);
    return path.join(parentReal, baseName(rel));
  }

  private async realpathOrNotFound(abs: string, rel: string): Promise<string> {
    try {
      return await fs.realpath(abs);
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) throw new FilesError("not_found", `no ${rel}`);
      throw error;
    }
  }
}

/** Whether a file is gone or carries another mtime than the caller last saw (none given: never). */
function changedSince(stat: Stats | null, baseMtimeMs: number | null | undefined): boolean {
  if (baseMtimeMs === undefined || baseMtimeMs === null) return false;
  return stat === null || Math.floor(stat.mtimeMs) !== Math.floor(baseMtimeMs);
}

async function lstatOrNull(abs: string) {
  try {
    return await fs.lstat(abs);
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

function decodeBase64(value: string): Buffer {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw new FilesError("invalid", "content is not valid base64");
  return Buffer.from(value, "base64");
}
