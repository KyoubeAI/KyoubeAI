import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { KeptToolsCompanies, KeptToolsConnection, KeptToolsStore } from "./plugin-tools.js";

/**
 * Where `kyoube ensure-plugins` leaves the Kyoube tools connections it kept before re-installing
 * kyoube.apps, for the agent-rules pass to bring back: on the home volume next to the agent-rules
 * state, so a restart or an image update in between loses nothing. The two run as separate
 * processes, so each change reads the file again first (`edit`).
 */
export function resolveKeptToolsPath(home: string): string {
  return path.posix.join(home, ".kyoube", "kyoube-tools-kept.json");
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function isKept(value: unknown): value is KeptToolsConnection {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const access = entry.access;
  const restoring = entry.restoring as Record<string, unknown> | undefined;
  return (
    typeof entry.connectionId === "string" &&
    typeof entry.keptAt === "string" &&
    typeof entry.status === "string" &&
    typeof entry.enabled === "boolean" &&
    isStrings(entry.tools) &&
    isStrings(entry.askFirst) &&
    (access === "all_agents" || (typeof access === "object" && access !== null && isStrings((access as Record<string, unknown>).agentIds))) &&
    (restoring === undefined || (typeof restoring === "object" && restoring !== null && typeof restoring.connectionId === "string" && typeof restoring.finished === "boolean"))
  );
}

export function createKeptToolsStore(file: string, warn: (line: string) => void = (line) => console.warn(line)): KeptToolsStore {
  // The agent-rules loop reads the file every minute through one store, so a warning is said once for
  // each content of the file: again only after the file changes, or after it was read without one.
  let warnedAbout: string | null = null;
  const warnOnce = (raw: string, line: string) => {
    if (raw !== warnedAbout) warn(line);
    warnedAbout = raw;
  };
  const load = async (): Promise<KeptToolsCompanies> => {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        warnedAbout = null;
        return {};
      }
      throw error;
    }
    let companies: unknown;
    try {
      companies = (JSON.parse(raw) as { companies?: unknown }).companies;
    } catch (error) {
      // Read every minute by the agent-rules loop: a hand-broken file must not stop it.
      warnOnce(raw, `kyoube: ignoring malformed ${file} (${error instanceof Error ? error.message : String(error)}); no Kyoube tools connection is waiting to be brought back`);
      return {};
    }
    const out: KeptToolsCompanies = {};
    let unreadable = 0;
    for (const [companyId, list] of Object.entries(typeof companies === "object" && companies !== null ? companies : {})) {
      if (!Array.isArray(list)) {
        unreadable += 1;
        continue;
      }
      const entries = list.filter(isKept);
      unreadable += list.length - entries.length;
      if (entries.length > 0) out[companyId] = entries;
    }
    if (unreadable > 0) warnOnce(raw, `kyoube: ignoring ${unreadable} unreadable entries in ${file}`);
    else warnedAbout = null;
    return out;
  };
  return {
    read: load,
    async edit(change) {
      const companies = await load();
      change(companies);
      await mkdir(path.dirname(file), { recursive: true });
      // Written to a temporary file and renamed, so a crash never leaves half a file.
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ version: 1, companies }, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, file);
    },
  };
}
