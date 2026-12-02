import { readFile } from "node:fs/promises";
import type pg from "pg";
import type { Check } from "./commands/doctor.js";
import { coreDatabaseUrl } from "./license/core-db.js";
import { withPg } from "./pg.js";

/**
 * Feedback votes stay on the instance (SECURITY.md, "Feedback votes stay on the instance"), for
 * `kyoube doctor`. The standing core patches feedback-share-off-* stop the core uploading a vote
 * with its agent's run log and session transcript; this says whether they are in the served
 * server code (docker/Dockerfile checks the same counts at build) and what this instance had
 * stored before them: a stored "allowed" or a trace the core marked as uploaded means votes left
 * the instance under an earlier version. Reads the core database, as licensing does
 * (license/core-db.ts); only `kyoube` uses this, never a plugin.
 */
export const FEEDBACK_SHARE_MARKER = "kyoube-feedback-share";
export const FEEDBACK_SHARE_PATCHED: ReadonlyArray<{ path: string; count: number }> = [
  { path: "/app/server/dist/services/feedback.js", count: 1 },
  { path: "/app/server/dist/services/feedback-share-client.js", count: 1 },
];

/** The instance's stored preference (null when none is stored) and the traces the core marked as uploaded. */
export interface FeedbackSharingState {
  preference: string | null;
  uploaded: number;
}

/**
 * The core keeps the preference in its one instance_settings row. It stamps a trace's exported_at
 * only once an upload succeeds (services/feedback.js, flushPendingFeedbackTraces), and nothing
 * clears it. The trace's status is no record: a later vote on the same message rewrites it (under
 * the patches a `sent` trace becomes `local_only`). Deleting a task deletes its traces, so the
 * count is a floor.
 */
export const FEEDBACK_UPLOADED = "exported_at IS NOT NULL";
export const FEEDBACK_SHARING_SQL =
  "SELECT (SELECT general->>'feedbackDataSharingPreference' FROM instance_settings WHERE singleton_key = 'default') AS preference, " +
  `(SELECT count(*)::int FROM feedback_exports WHERE ${FEEDBACK_UPLOADED}) AS uploaded`;
/** The uploads by task and time, as SECURITY.md and docs/operations.md give it to operators. */
export const FEEDBACK_UPLOADS_SQL = `SELECT issue_id, exported_at FROM feedback_exports WHERE ${FEEDBACK_UPLOADED} ORDER BY exported_at`;

export async function readFeedbackSharing(url: string, open?: (options: pg.PoolConfig) => pg.Pool): Promise<FeedbackSharingState> {
  return withPg(url, async (pool) => {
    const row = (await pool.query<{ preference: string | null; uploaded: number }>(FEEDBACK_SHARING_SQL)).rows[0];
    return { preference: row?.preference ?? null, uploaded: row?.uploaded ?? 0 };
  }, open);
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const OFF = "off (KyoubeAI core patch): votes stay on this instance";
const SEE = "SECURITY.md, \"Feedback votes stay on the instance\"";
const UNAVAILABLE = "stored preference unavailable (the core database cannot be read)";

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** What this instance had stored, and whether it says votes left it before this version. */
function storedText(state: FeedbackSharingState | null): { text: string; warn: boolean } {
  if (state === null) return { text: UNAVAILABLE, warn: false };
  const allowed = state.preference === "allowed";
  const preference = allowed
    ? `stored preference: allowed (someone answered "Always allow" under an earlier version: votes cast since then were uploaded to the upstream core's vendor with the agent's run log and session transcript; ${SEE})`
    : `stored preference: ${state.preference ?? "none"}`;
  const uploaded = state.uploaded > 0
    ? `at least ${plural(state.uploaded, "vote was", "votes were")} uploaded by an earlier version${allowed ? "" : `, with the agent's run log and session transcript (${SEE})`}`
    : "no vote recorded as uploaded";
  return { text: `${preference}; ${uploaded}`, warn: allowed || state.uploaded > 0 };
}

/**
 * The `feedback sharing` line: FAIL when a marker is missing from the served server code (a vote
 * can then be uploaded), WARN when the stored preference or the core's records say votes were
 * uploaded before this version, ok otherwise. An unreadable database never fails it.
 */
export async function feedbackSharingCheck(opts: {
  state: FeedbackSharingState | null;
  readText?: (file: string) => Promise<string | null>;
}): Promise<Check> {
  const name = "feedback sharing";
  const readText = opts.readText ?? readOptional;
  const wrong: string[] = [];
  for (const { path: file, count } of FEEDBACK_SHARE_PATCHED) {
    const found = ((await readText(file)) ?? "").split(FEEDBACK_SHARE_MARKER).length - 1;
    if (found !== count) wrong.push(`${file} has ${plural(found, `${FEEDBACK_SHARE_MARKER} marker`, `${FEEDBACK_SHARE_MARKER} markers`)}, expected ${count}`);
  }
  const stored = storedText(opts.state);
  if (wrong.length > 0) {
    return { name, ok: false, detail: `${wrong.join(", ")}: the core patches did not apply, so a vote can upload the agent's run log and session transcript to the upstream core's vendor; rebuild the image; ${stored.text}` };
  }
  if (opts.state === null) return { name, ok: true, detail: `${OFF}; ${UNAVAILABLE}` };
  return stored.warn ? { name, ok: true, warn: true, detail: `${OFF}; ${stored.text}` } : { name, ok: true, detail: `${OFF}; ${stored.text}` };
}

/** The doctor line, with the stored state read from the core database; an unreadable database never fails it. */
export async function feedbackSharingDoctorCheck(
  env: NodeJS.ProcessEnv,
  deps: {
    read?: (url: string) => Promise<FeedbackSharingState>;
    readText?: (file: string) => Promise<string | null>;
  } = {},
): Promise<Check> {
  const read = deps.read ?? ((url: string) => readFeedbackSharing(url));
  let state: FeedbackSharingState | null;
  try {
    state = await read(coreDatabaseUrl(env));
  } catch {
    state = null;
  }
  return feedbackSharingCheck({ state, readText: deps.readText });
}
