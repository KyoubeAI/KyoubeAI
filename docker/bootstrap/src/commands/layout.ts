import { coreDatabaseUrl } from "../license/core-db.js";
import { openLayoutDb, type LayoutDb } from "../layout/core-db.js";
import { readRecord, resolveRecordPath, writeRecord, type LayoutRecord, type RecordFs } from "../layout/record.js";
import { watch } from "../watch.js";
import { kyoubeDir, WAIT_NOTICE_PASSES } from "./license.js";

export const LAYOUT_INTERVAL_MS = 60_000;
const USAGE = "usage: kyoube layout --once | --watch";

/** `KYOUBE_CLASSIC_LAYOUT=off` turns the pass off; anything else, unset included, leaves it on. */
export function classicLayoutEnabled(env: NodeJS.ProcessEnv): boolean {
  return (env.KYOUBE_CLASSIC_LAYOUT ?? "on").trim().toLowerCase() !== "off";
}

export interface LayoutDeps {
  /** /kyoubeai/kyoube, from config.json's home. */
  dir: () => Promise<string>;
  openDb: () => LayoutDb;
  now: () => Date;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** Ends `--watch` after this many passes; tests only. */
  maxPasses?: number;
  /** The record's file system calls; tests only. */
  recordFs?: RecordFs;
}

export type LayoutPass =
  | { status: "waiting" }
  | { status: "done"; recorded: number; changed: number; warning?: string };

/**
 * One pass: every person not yet in the record is put on Classic (when they are not already) and
 * recorded; people already in the record are not looked at.
 *
 * Order, inside one database transaction that holds a lock all passes share: read the record, write
 * the layout rows, write the record, COMMIT. The record is written before the commit and cannot join
 * the transaction (it is a file). So the one way the two can disagree is a crash or a failure of the
 * COMMIT itself, after the record is on disk: then the person is recorded but not on Classic, and
 * stays on the core's own default, Coordinator. That is the safe side: the other order (commit, then
 * record) leaves a person unrecorded but on Classic, and if they switched to Coordinator in the
 * meantime the next pass would put them back. A failure before the record is written rolls the rows
 * back, so nothing is half done.
 */
export async function layoutPass(db: LayoutDb, recordFile: string, now: Date, fs?: RecordFs): Promise<LayoutPass> {
  return db.transaction(async (tx): Promise<LayoutPass> => {
    if (!(await tx.ready())) return { status: "waiting" };
    // Read under the lock, so a pass that waited for another one sees what it recorded.
    const record = await readRecord(recordFile);
    const fresh = (await tx.listUserIds()).filter((id) => !(id in record.handled));
    if (fresh.length === 0) return { status: "done", recorded: 0, changed: 0 };
    const changed = await tx.setClassic(fresh);
    const next: LayoutRecord = { version: 1, handled: { ...record.handled } };
    for (const id of fresh) next.handled[id] = now.toISOString();
    const warning = await writeRecord(recordFile, next, fs);
    return { status: "done", recorded: fresh.length, changed: changed.length, ...(warning ? { warning } : {}) };
  });
}

function defaults(env: NodeJS.ProcessEnv): LayoutDeps {
  return {
    dir: () => kyoubeDir(env),
    openDb: () => openLayoutDb(coreDatabaseUrl(env)),
    now: () => new Date(),
    log: (line) => console.log(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

function changedLine(changed: number): string {
  return `kyoube: layout: put ${changed} ${changed === 1 ? "person" : "people"} on the Classic layout (their own choice stands from now on)`;
}

/** What `--watch` says once when the core's layout column has not appeared after ten minutes of passes. */
export const LAYOUT_WAIT_NOTICE =
  "kyoube: layout: still waiting for the core's layout setting (\"user\" and user_workspace_preferences.classic_workspace_enabled); nobody is being put on the Classic layout";

/**
 * Puts each person on the Classic layout once, the first time it sees them (docs/operations.md).
 * `--watch` runs one pass a minute; the entrypoint starts it. It logs a line when it changes someone,
 * when something fails (once per distinct message) and once when the core's layout column is still
 * missing after ten minutes, and nothing otherwise.
 */
export async function runLayout(
  flags: Record<string, string | true>,
  env: NodeJS.ProcessEnv,
  overrides: Partial<LayoutDeps> = {},
): Promise<number> {
  const deps = { ...defaults(env), ...overrides };
  if (flags.once !== true && flags.watch !== true) {
    deps.log(USAGE);
    return 1;
  }
  if (!classicLayoutEnabled(env)) {
    // No database is read or written; `--watch` ends instead of polling for nothing.
    deps.log("kyoube: layout: off (KYOUBE_CLASSIC_LAYOUT=off); people keep the layout the core gives them");
    return 0;
  }
  if (flags.watch === true) {
    let lastWarning: string | null = null;
    let waitingPasses = 0;
    let passes = 0;
    const passesUsed = () => deps.maxPasses !== undefined && passes >= deps.maxPasses;
    await watch({
      intervalMs: LAYOUT_INTERVAL_MS,
      sleep: deps.sleep,
      // A failure is said once while it repeats; a pass that gets through ends it.
      log: (message) => deps.log(`kyoube: layout: could not put new people on the Classic layout: ${message}`),
      pass: async () => {
        // maxPasses (tests only): when the last pass allowed threw, the loop ends here, one wait later.
        if (passesUsed()) return "done";
        passes += 1;
        const result = await layoutPass(deps.openDb(), resolveRecordPath(await deps.dir()), deps.now(), deps.recordFs);
        if (result.status === "waiting") {
          // Quiet at first (a first start polls before the core's migrations finish); once, if it never ends,
          // as when a later core renames the column.
          waitingPasses += 1;
          if (waitingPasses === WAIT_NOTICE_PASSES) deps.log(LAYOUT_WAIT_NOTICE);
        } else {
          waitingPasses = 0;
          if (result.changed > 0) deps.log(changedLine(result.changed));
          if (result.warning && result.warning !== lastWarning) deps.log(`kyoube: layout: ${result.warning}`);
          // A pass that wrote the record and synced it cleanly ends the warning: the next one is news again.
          if (result.warning) lastWarning = result.warning;
          else if (result.recorded > 0) lastWarning = null;
        }
        return passesUsed() ? "done" : "retry";
      },
    });
    return 0;
  }

  try {
    const result = await layoutPass(deps.openDb(), resolveRecordPath(await deps.dir()), deps.now(), deps.recordFs);
    if (result.status === "done" && result.warning) deps.log(`kyoube: layout: ${result.warning}`);
    if (result.status === "waiting") deps.log("kyoube: layout: the core's database is not set up yet; nothing done");
    else if (result.changed > 0) deps.log(changedLine(result.changed));
    return 0;
  } catch (error) {
    deps.log(`kyoube: layout: could not put new people on the Classic layout: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
