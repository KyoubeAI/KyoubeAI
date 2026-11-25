import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Who `kyoube layout` has already dealt with, on the home volume next to the licence files (so it is
 * in the volume backup). A person in it is never looked at again: that is what lets someone who
 * switches to Coordinator themselves stay there.
 */
export interface LayoutRecord {
  version: 1;
  handled: Record<string, string>;
}

export function resolveRecordPath(dir: string): string {
  return path.posix.join(dir, "layout-defaults.json");
}

/**
 * A missing file is a first run. A file that cannot be read is NOT an empty record: treating it as
 * one would put everyone who chose Coordinator back on Classic, so the pass fails and says why.
 */
export async function readRecord(file: string): Promise<LayoutRecord> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, handled: {} };
    throw error;
  }
  if (raw.trim() === "") {
    // What a power loss between a rename and the disk can leave. Never read it as "nobody handled yet".
    throw new Error(`${file} is empty; restore it from a backup, or delete it to let the next pass move everyone not on Classic once`);
  }
  let parsed: Partial<LayoutRecord> | null;
  try {
    parsed = JSON.parse(raw) as Partial<LayoutRecord> | null;
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${error instanceof Error ? error.message : String(error)}); fix or restore it, then the next pass goes on`);
  }
  if (!parsed || parsed.version !== 1 || !parsed.handled || typeof parsed.handled !== "object" || Array.isArray(parsed.handled)) {
    throw new Error(`${file} is not a layout record; fix or restore it, then the next pass goes on`);
  }
  return { version: 1, handled: { ...parsed.handled } };
}

interface FileHandleLike { writeFile(data: string): Promise<void>; sync(): Promise<void>; close(): Promise<void> }

/** The file system calls `writeRecord` makes; a seam for tests. */
export interface RecordFs {
  mkdir: (dir: string, options: { recursive: true }) => Promise<unknown>;
  open: (file: string, flags: string, mode?: number) => Promise<FileHandleLike>;
  rename: (from: string, to: string) => Promise<void>;
}

const realFs: RecordFs = { mkdir, open, rename };

/**
 * Written to a temporary file, synced to disk, renamed into place, and the directory synced, so
 * neither a crash nor a power loss leaves half a file, an empty one or the old one after a commit
 * that relied on the new one. A temporary file that cannot be written or synced fails the write
 * before anything is renamed or committed. The directory sync comes after the rename, is only a
 * durability nicety, and some file systems refuse it: its failure is returned as a warning, never
 * thrown, because the record is by then in place and the pass must go on to its commit.
 */
export async function writeRecord(file: string, record: LayoutRecord, fs: RecordFs = realFs): Promise<string | null> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const handle = await fs.open(temporary, "w", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  try {
    const dirHandle = await fs.open(dir, "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch (error) {
    return `the layout record is written but could not be synced to disk on this file system (${error instanceof Error ? error.message : String(error)})`;
  }
  return null;
}
