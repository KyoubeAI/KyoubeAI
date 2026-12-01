import { describe, expect, it } from "vitest";
import { visibilityUndecided } from "../../src/tasks/service.js";
import { TASK_WATCH, createTaskWatcher } from "../../src/ui/apps/task-watch.js";

/**
 * Hand-driven timers, clock and page: `tick()` fires every live interval once, as five seconds
 * passing would; `hide()` and `show()` switch the page as a tab going to the background and back.
 */
function harness(poll: (id: string) => Promise<unknown>) {
  const clock = { at: 0 };
  let next = 1;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  const posted: Array<Record<string, unknown>> = [];
  const ended: string[] = [];
  const polls: string[] = [];
  const page = { hidden: false, listeners: new Set<() => void>() };
  const watcher = createTaskWatcher({
    poll: (id) => { polls.push(id); return poll(id); },
    post: (task) => { posted.push(task); },
    onEnd: (id) => { ended.push(id); },
    setInterval: (fn, ms) => { const handle = next++; intervals.set(handle, { fn, ms }); return handle; },
    clearInterval: (handle) => { intervals.delete(handle as number); },
    now: () => clock.at,
    isHidden: () => page.hidden,
    onShown: (listener) => { page.listeners.add(listener); return () => { page.listeners.delete(listener); }; },
  });
  const flush = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  const tick = async () => {
    clock.at += TASK_WATCH.intervalMs;
    for (const entry of [...intervals.values()]) entry.fn();
    await flush();
  };
  const hide = () => { page.hidden = true; };
  const show = async () => {
    page.hidden = false;
    for (const listener of [...page.listeners]) listener();
    await flush();
  };
  return { watcher, posted, ended, polls, intervals, clock, flush, tick, hide, show, page };
}

const task = (status: string, updatedAt = "2026-10-11T10:00:00Z", result: string | null = null, id = "t1") => ({ id, status, updatedAt, result, template: "s", rowId: null });

describe("TaskWatcher", () => {
  it("polls every 5 s, posting once immediately and then only on a change", async () => {
    expect(TASK_WATCH.intervalMs).toBe(5_000);
    let current = task("waiting");
    const h = harness(async () => current);
    h.watcher.start("t1");
    await h.flush();
    expect([...h.intervals.values()].map((entry) => entry.ms)).toEqual([5_000]);
    expect(h.posted).toEqual([current]);
    await h.tick();
    await h.tick();
    expect(h.polls).toHaveLength(3);
    expect(h.posted).toHaveLength(1);
    current = task("working", "2026-10-11T10:01:00Z");
    await h.tick();
    expect(h.posted.at(-1)).toEqual(current);
    current = task("working", "2026-10-11T10:01:00Z", "partial");
    await h.tick();
    expect(h.posted).toHaveLength(3);
    current = task("working", "2026-10-11T10:02:00Z", "partial");
    await h.tick();
    expect(h.posted).toHaveLength(4);
  });

  it("stops at done and at cancelled, after posting that state", async () => {
    for (const status of ["done", "cancelled"]) {
      let current = task("working");
      const h = harness(async () => current);
      h.watcher.start("t1");
      await h.flush();
      current = task(status, "2026-10-11T11:00:00Z", status === "done" ? "All done" : null);
      await h.tick();
      expect(h.posted.at(-1)).toEqual(current);
      expect(h.ended).toEqual(["t1"]);
      expect(h.intervals.size).toBe(0);
      const polls = h.polls.length;
      await h.tick();
      expect(h.polls).toHaveLength(polls);
    }
  });

  it("stops after 30 minutes", async () => {
    expect(TASK_WATCH.maxMs).toBe(30 * 60_000);
    const h = harness(async () => task("working"));
    h.watcher.start("t1");
    await h.flush();
    for (let i = 0; i < 30 * 12 - 1; i += 1) await h.tick();
    expect(h.ended).toEqual([]);
    const polls = h.polls.length;
    await h.tick();
    expect(h.ended).toEqual(["t1"]);
    expect(h.polls).toHaveLength(polls);
    expect(h.intervals.size).toBe(0);
  });

  it("stop(id) ends one watch; a reply still in flight is not posted", async () => {
    const pending: Array<(value: unknown) => void> = [];
    const h = harness(() => new Promise((resolve) => { pending.push(resolve); }));
    h.watcher.start("t1");
    h.watcher.start("t2");
    h.watcher.stop("t1");
    pending[0]!(task("working"));
    pending[1]!(task("working", undefined, null, "t2"));
    await h.flush();
    expect(h.posted.map((entry) => entry.id)).toEqual(["t2"]);
    expect(h.ended).toEqual(["t1"]);
    expect(h.intervals.size).toBe(1);
  });

  it("stopAll() ends every watch, as on unmount", async () => {
    const h = harness(async (id) => task("working", undefined, null, id));
    h.watcher.start("t1");
    h.watcher.start("t2");
    await h.flush();
    h.watcher.stopAll();
    expect(h.intervals.size).toBe(0);
    expect(h.ended.sort()).toEqual(["t1", "t2"]);
    const posted = h.posted.length;
    await h.tick();
    expect(h.posted).toHaveLength(posted);
    // Starting again after a stop is a fresh watch.
    h.watcher.start("t1");
    await h.flush();
    expect(h.posted).toHaveLength(posted + 1);
  });

  it("does not overlap polls: a slow get skips the ticks it spans", async () => {
    const pending: Array<(value: unknown) => void> = [];
    const h = harness(() => new Promise((resolve) => { pending.push(resolve); }));
    h.watcher.start("t1");
    await h.tick();
    await h.tick();
    expect(h.polls).toHaveLength(1);
    pending[0]!(task("working"));
    await h.flush();
    await h.tick();
    expect(h.polls).toHaveLength(2);
  });

  it("keeps polling through transient failures, so an update after a worker blip still arrives", async () => {
    let fail = true;
    const h = harness(async () => {
      // The host bridge's own rejection shape: a transport code, no worker code in the message.
      if (fail) throw { code: "WORKER_ERROR", message: "worker restarting" };
      return task("done", "2026-10-11T10:05:00Z", "All done");
    });
    h.watcher.start("t1");
    await h.flush();
    // 25 s of failures: polls at 0, 5 and 15 s, the wait doubling from the second failure in a row.
    for (let i = 0; i < 5; i += 1) await h.tick();
    expect(h.polls).toHaveLength(3);
    expect(h.ended).toEqual([]);
    expect(h.posted).toEqual([]);
    fail = false;
    // The next poll, 20 s after the third failure, finds the update.
    await h.tick();
    await h.tick();
    expect(h.posted).toEqual([task("done", "2026-10-11T10:05:00Z", "All done")]);
    expect(h.ended).toEqual(["t1"]);
  });

  it("waits longer while polls keep failing: 10 s after two failures in a row, then 20 s, 40 s and at most a minute, and 5 s again after one succeeds", async () => {
    let fail = true;
    const at: number[] = [];
    let clock = { at: 0 };
    const h = harness(async () => {
      at.push(clock.at);
      if (fail) throw { code: "TIMEOUT", message: "timeout: the worker took too long" };
      return task("working");
    });
    clock = h.clock;
    h.watcher.start("t1");
    await h.flush();
    for (let i = 0; i < 60; i += 1) await h.tick();
    expect(at).toEqual([0, 5_000, 15_000, 35_000, 75_000, 135_000, 195_000, 255_000]);
    fail = false;
    for (let i = 0; i < 7; i += 1) await h.tick();
    // The poll a minute after the last failure succeeds; from then on every 5 s.
    expect(at.slice(8)).toEqual([315_000, 320_000, 325_000, 330_000, 335_000]);
    expect(h.ended).toEqual([]);
  });

  it("polls 33 times over a whole 30-minute watch that keeps failing, not 360", async () => {
    const h = harness(async () => { throw { code: "WORKER_ERROR", message: "worker restarting" }; });
    h.watcher.start("t1");
    await h.flush();
    for (let i = 0; i < 30 * 12; i += 1) await h.tick();
    expect(h.ended).toEqual(["t1"]);
    expect(h.polls).toHaveLength(33);
  });

  it("polls nothing while the page is hidden, once when it is shown again, and every 5 s from that poll", async () => {
    const h = harness(async () => task("working"));
    h.watcher.start("t1");
    await h.flush();
    h.hide();
    for (let i = 0; i < 24; i += 1) await h.tick(); // two minutes in a background tab
    expect(h.polls).toHaveLength(1);
    const [before] = [...h.intervals.keys()];
    h.clock.at += 2_000;
    await h.show();
    expect(h.polls).toHaveLength(2);
    // The interval starts again from the poll on show, so the next one is a full interval later.
    expect([...h.intervals.keys()]).not.toContain(before);
    expect(h.intervals.size).toBe(1);
    await h.tick();
    expect(h.polls).toHaveLength(3);
  });

  it("polls once when a watch is started, or started again, in a hidden page, and nothing more until the page is shown (docs/app-tasks.md)", async () => {
    const h = harness(async () => task("working"));
    h.hide();
    h.watcher.start("t1");
    await h.flush();
    for (let i = 0; i < 12; i += 1) await h.tick();
    expect(h.polls).toHaveLength(1);
    h.watcher.start("t1");
    await h.flush();
    for (let i = 0; i < 12; i += 1) await h.tick();
    expect(h.polls).toHaveLength(2);
    await h.show();
    expect(h.polls).toHaveLength(3);
  });

  it("polls nothing extra when the page is shown again before a tick was skipped", async () => {
    const h = harness(async () => task("working"));
    h.watcher.start("t1");
    await h.flush();
    h.hide();
    await h.show();
    expect(h.polls).toHaveLength(1);
    await h.tick();
    expect(h.polls).toHaveLength(2);
  });

  it("still ends a watch at 30 minutes in a hidden page, and stops listening for the page once nothing is watched", async () => {
    const h = harness(async () => task("working"));
    h.watcher.start("t1");
    await h.flush();
    expect(h.page.listeners.size).toBe(1);
    h.hide();
    for (let i = 0; i < 30 * 12; i += 1) await h.tick();
    expect(h.ended).toEqual(["t1"]);
    expect(h.polls).toHaveLength(1);
    expect(h.intervals.size).toBe(0);
    expect(h.page.listeners.size).toBe(0);
  });

  it("treats a timeout as transient too", async () => {
    const h = harness(async () => { throw { code: "TIMEOUT", message: "timeout: the worker took too long" }; });
    h.watcher.start("t1");
    await h.flush();
    for (let i = 0; i < 6; i += 1) await h.tick();
    expect(h.ended).toEqual([]);
    expect(h.intervals.size).toBe(1);
  });

  it("waits out need-to-know that could not be checked (policy or role unreadable), so the watch picks up once it can", async () => {
    let fail = true;
    const h = harness(async () => {
      // The host's rejection carries the worker's message, as for every other worker error.
      if (fail) throw { code: "WORKER_ERROR", message: visibilityUndecided().message };
      return task("done", "2026-10-11T10:05:00Z", "All done");
    });
    h.watcher.start("t1");
    await h.flush();
    for (let i = 0; i < 5; i += 1) await h.tick();
    expect(h.ended).toEqual([]);
    expect(h.intervals.size).toBe(1);
    fail = false;
    // Three failures in a row: the next poll is 20 s after the last.
    await h.tick();
    await h.tick();
    expect(h.posted).toEqual([task("done", "2026-10-11T10:05:00Z", "All done")]);
    expect(h.ended).toEqual(["t1"]);
  });

  it("ends the watch, freeing its slot, on a definitive refusal", async () => {
    for (const message of ["not_found: no such task", "forbidden: You don't have access to this app. Ask a company admin.", "disabled: app tasks are not available here"]) {
      const h = harness(async () => { throw { code: "WORKER_ERROR", message }; });
      h.watcher.start("t1");
      await h.flush();
      expect(h.ended).toEqual(["t1"]);
      expect(h.intervals.size).toBe(0);
      const polls = h.polls.length;
      await h.tick();
      expect(h.polls).toHaveLength(polls);
    }
  });

  it("ignores a reply that is not the watched task, and keeps watching", async () => {
    const h = harness(async () => ({ id: "other", status: "done" }));
    h.watcher.start("t1");
    await h.flush();
    expect(h.posted).toEqual([]);
    expect(h.ended).toEqual([]);
  });

  it("re-watching an id posts its current state again without a second timer", async () => {
    const h = harness(async () => task("working"));
    h.watcher.start("t1");
    await h.flush();
    h.watcher.start("t1");
    await h.flush();
    expect(h.posted).toHaveLength(2);
    expect(h.intervals.size).toBe(1);
  });
});
