/**
 * The host side of `kyoube.tasks.watch` (docs/app-tasks.md). The frame asks once; from then on the
 * runner — not the frame — polls `apps.task_get` for that id and pushes a `task` event into the
 * frame when something the app can see changed. The polls are the host's own work, so they cost
 * the frame nothing from its bridge budget; what bounds them is here: one poll every 5 s per id,
 * never two in flight for the same id, none while the page is hidden (one as soon as it is shown
 * again, if a tick was skipped), at most 30 minutes per watch, and an end at `done` or `cancelled`.
 * The bridge's guard caps a frame at 10 watches.
 *
 * A failed poll ends the watch only when the worker refused outright — `not_found`, `forbidden` or
 * `disabled`. Under need-to-know, `not_found` also stands for a task whose reading could not be
 * decided just then (the host failed reading it or a task above it), since a hidden task must answer
 * exactly as a missing one; that passing failure therefore ends the watch too, as a missing task does.
 * Anything else (a plugin restart, a timeout, a dropped connection, and `provider_unavailable` when
 * the person's need-to-know policy or role could not be read at all) is waited out: the next tick
 * tries again, and while polls keep failing the wait doubles, to 10 s after two failures in a row,
 * then 20 s and 40 s, and at most a minute, until one succeeds; the 30-minute cap and the no-overlap
 * rule bound what the rest costs.
 *
 * Pure apart from the error mapping: the timers, the clock and the page's visibility are injected,
 * so the stop conditions are unit-tested without a DOM.
 */
import { appErrorPayload } from "./app-errors.js";

export const TASK_WATCH = {
  intervalMs: 5_000,
  maxMs: 30 * 60_000,
  /** The longest wait between two polls while they keep failing. */
  maxBackoffMs: 60_000,
} as const;

/** The worker's answers that are final for this viewer and this id: the watch ends on them. */
const REFUSALS: ReadonlySet<string> = new Set(["not_found", "forbidden", "disabled"]);

export interface TaskWatchDeps {
  /** `apps.task_get` for this id; resolves with the worker's `AppTask`. */
  poll(id: string): Promise<unknown>;
  /** Hands a changed task to the frame. Called only for a watch still running. */
  post(task: Record<string, unknown>): void;
  /** A watch ended — by `stop`, `stopAll`, a final status, the time limit or a refusal — so its slot can be freed. */
  onEnd?(id: string): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  now(): number;
  /** Whether the page is hidden (a background tab): its ticks poll nothing. Left out, it never is. */
  isHidden?(): boolean;
  /** Calls `listener` each time the page is shown again; answers what stops that. */
  onShown?(listener: () => void): () => void;
}

export interface TaskWatcher {
  /** Starts watching `id`, or — when it is already watched — restarts its clock and posts its state again. */
  start(id: string): void;
  stop(id: string): void;
  /** Ends every watch; the runner calls it on unmount and whenever it stops. */
  stopAll(): void;
}

interface Watch {
  handle: unknown;
  startedAt: number;
  last: string | null;
  inFlight: boolean;
  /** Ticks since the last poll started, and how many to wait between polls (more while they fail). */
  ticks: number;
  wait: number;
  /** Transient failures in a row. */
  failures: number;
  /** A tick was skipped because the page was hidden. */
  missed: boolean;
}

const FINAL = new Set(["done", "cancelled"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Intervals to wait after `failures` transient failures in a row: 1, 1, 2, 4, 8, then a minute's worth. */
function ticksAfter(failures: number): number {
  if (failures < 2) return 1;
  return Math.min(2 ** (failures - 1), TASK_WATCH.maxBackoffMs / TASK_WATCH.intervalMs);
}

export function createTaskWatcher(deps: TaskWatchDeps): TaskWatcher {
  const watches = new Map<string, Watch>();
  const hidden = (): boolean => deps.isHidden?.() === true;
  // Listening for the page being shown only while something is watched.
  let stopListening: (() => void) | null = null;

  const end = (id: string): void => {
    const watch = watches.get(id);
    if (!watch) return;
    watches.delete(id);
    deps.clearInterval(watch.handle);
    if (watches.size === 0 && stopListening) { stopListening(); stopListening = null; }
    deps.onEnd?.(id);
  };

  const poll = (id: string, watch: Watch): void => {
    // Every reply is checked against the map: a watch that was stopped (or replaced) while its get
    // was in flight posts nothing.
    if (watches.get(id) !== watch) return;
    if (deps.now() - watch.startedAt >= TASK_WATCH.maxMs) { end(id); return; }
    if (watch.inFlight) return;
    watch.inFlight = true;
    watch.ticks = 0;
    deps.poll(id).then((task) => {
      watch.inFlight = false;
      watch.failures = 0;
      watch.wait = 1;
      if (watches.get(id) !== watch) return;
      // Not the watched task: nothing to post, and nothing that says the next poll will differ.
      if (!isRecord(task) || task.id !== id) return;
      // What the app can act on: a new status, a new result, or any other update the issue records.
      const seen = JSON.stringify([task.status, task.updatedAt, task.result]);
      if (seen !== watch.last) {
        watch.last = seen;
        deps.post(task);
      }
      if (typeof task.status === "string" && FINAL.has(task.status)) end(id);
    }, (error: unknown) => {
      watch.inFlight = false;
      if (watches.get(id) !== watch) return;
      // The host's rejection carries the worker's code inside its message (see `appErrorPayload`).
      if (REFUSALS.has(appErrorPayload(error).code)) { end(id); return; }
      watch.failures += 1;
      watch.wait = ticksAfter(watch.failures);
    });
  };

  const tick = (id: string, watch: Watch): void => {
    if (watches.get(id) !== watch) return;
    // The time limit holds in a hidden page too, so a watch nobody looks at still frees its slot.
    if (deps.now() - watch.startedAt >= TASK_WATCH.maxMs) { end(id); return; }
    if (hidden()) { watch.missed = true; return; }
    watch.ticks += 1;
    if (watch.ticks >= watch.wait) poll(id, watch);
  };

  const schedule = (id: string, watch: Watch): void => {
    watch.handle = deps.setInterval(() => { tick(id, watch); }, TASK_WATCH.intervalMs);
  };

  /** The page is shown again: each watch that skipped a tick polls now, and counts its next interval from this poll. */
  const shown = (): void => {
    if (hidden()) return;
    for (const [id, watch] of [...watches]) {
      if (!watch.missed) continue;
      watch.missed = false;
      deps.clearInterval(watch.handle);
      schedule(id, watch);
      poll(id, watch);
    }
  };

  return {
    start(id: string): void {
      const existing = watches.get(id);
      if (existing) {
        // A second watch of the same id: the app has a new listener that has heard nothing yet.
        existing.startedAt = deps.now();
        existing.last = null;
        poll(id, existing);
        return;
      }
      const watch: Watch = { handle: null, startedAt: deps.now(), last: null, inFlight: false, ticks: 0, wait: 1, failures: 0, missed: false };
      watches.set(id, watch);
      if (!stopListening && deps.onShown) stopListening = deps.onShown(shown);
      schedule(id, watch);
      poll(id, watch);
    },
    stop: end,
    stopAll(): void {
      for (const id of [...watches.keys()]) end(id);
    },
  };
}
