import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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

/** Written to a temporary file and renamed, so a crash never leaves half a file. */
export async function writeRecord(file: string, record: LayoutRecord): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}
