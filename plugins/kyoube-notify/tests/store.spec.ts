import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import { MAX_DEVICES, NotifyStore, deviceIdOf } from "../src/store.js";
import { parseSubscription } from "../src/webpush/endpoints.js";
import { makeDevice } from "./helpers.js";

function setup(start = Date.parse("2026-10-07T10:00:00Z")) {
  const harness = createTestHarness({ manifest });
  let now = start;
  const store = new NotifyStore(harness.ctx.state, () => now);
  return { harness, store, advance: (ms: number) => { now += ms; } };
}
const target = () => parseSubscription(makeDevice().subscription, null);

describe("NotifyStore", () => {
  it("creates the VAPID key pair once and keeps it", async () => {
    const { store, harness } = setup();
    const first = await store.vapid();
    expect(await store.vapid()).toEqual(first);
    expect(harness.getState({ scopeKind: "instance", namespace: "notify", stateKey: "vapid" })).toEqual(first);
  });

  it("adds, replaces and removes a person's devices", async () => {
    const { store } = setup();
    const t = target();
    const added = await store.addDevice("u1", t, "iPhone");
    expect(added).toMatchObject({ id: deviceIdOf(t.endpoint), label: "iPhone", lastSuccessAt: null, createdAt: "2026-10-07T10:00:00.000Z" });
    await store.addDevice("u1", t, "iPhone again");
    expect((await store.devices("u1")).map((d) => d.label)).toEqual(["iPhone again"]);
    expect(await store.devices("u2")).toEqual([]);
    expect(await store.removeDevice("u2", added.id)).toBe(false);
    expect(await store.removeDevice("u1", added.id)).toBe(true);
    expect(await store.devices("u1")).toEqual([]);
  });

  it(`keeps at most ${MAX_DEVICES} devices, dropping the oldest`, async () => {
    const { store } = setup();
    const ids: string[] = [];
    for (let i = 0; i < MAX_DEVICES + 2; i += 1) ids.push((await store.addDevice("u1", target(), `d${i}`)).id);
    expect((await store.devices("u1")).map((d) => d.id)).toEqual(ids.slice(2));
  });

  it("records deliveries, refusals and dropped subscriptions in one write", async () => {
    const { store, advance } = setup();
    const a = await store.addDevice("u1", target(), "a");
    const b = await store.addDevice("u1", target(), "b");
    const c = await store.addDevice("u1", target(), "c");
    advance(60_000);
    await store.applyOutcomes("u1", new Map([
      [a.id, { result: "delivered", status: 201 }],
      [b.id, { result: "failed", status: 403, error: "push service refused the request (403)" }],
      [c.id, { result: "gone", status: 410 }],
    ]));
    const devices = await store.devices("u1");
    expect(devices.map((d) => d.id)).toEqual([a.id, b.id]);
    expect(devices[0]).toMatchObject({ lastSuccessAt: "2026-10-07T10:01:00.000Z", lastError: null });
    expect(devices[1]).toMatchObject({ lastSuccessAt: null, lastError: "push service refused the request (403)", lastErrorAt: "2026-10-07T10:01:00.000Z" });
  });

  it("defaults both opt-ins to off and merges changes", async () => {
    const { store } = setup();
    expect(await store.prefs("u1")).toEqual({ failures: false, comments: false });
    expect(await store.setPrefs("u1", { comments: true })).toEqual({ failures: false, comments: true });
    expect(await store.setPrefs("u1", { failures: true })).toEqual({ failures: true, comments: true });
  });

  it("claims a question once and a failure once per window", async () => {
    const { store, advance } = setup();
    expect(await store.claimQuestion("t1", "i1")).toBe(true);
    expect(await store.claimQuestion("t1", "i1")).toBe(false);
    expect(await store.claimFailure("agent-1", 30 * 60_000)).toBe(true);
    advance(29 * 60_000);
    expect(await store.claimFailure("agent-1", 30 * 60_000)).toBe(false);
    advance(2 * 60_000);
    expect(await store.claimFailure("agent-1", 30 * 60_000)).toBe(true);
  });

  it("swaps a task's status atomically, returning the one stored before", async () => {
    const { store } = setup();
    const results = await Promise.all([store.swapStatus("i", "done"), store.swapStatus("i", "done")]);
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(results.filter((r) => r === "done")).toHaveLength(1);
    expect(await store.swapStatus("i", "blocked")).toBe("done");
  });

  it("ensures a question is claimed exactly once across concurrent checks", async () => {
    const { store } = setup();
    const results = await Promise.all([store.claimQuestion("t1", "q1"), store.claimQuestion("t1", "q1")]);
    expect(results.filter((r) => r === true)).toHaveLength(1);
  });

  it("keeps a task's seen questions under one key with the time each was seen", async () => {
    const { store, harness } = setup();
    const key = { scopeKind: "instance" as const, namespace: "notify", stateKey: "seen-questions:t1" };
    const at = Date.parse("2026-10-07T10:00:00Z");
    expect(await store.claimQuestion("t1", "q1")).toBe(true);
    expect(await store.claimQuestion("t1", "q2")).toBe(true);
    expect(harness.getState(key)).toEqual({ q1: at, q2: at });
  });

  it("prunes only questions that are no longer open and were seen more than an hour ago", async () => {
    const { store, harness, advance } = setup();
    const key = { scopeKind: "instance" as const, namespace: "notify", stateKey: "seen-questions:t1" };
    await store.claimQuestion("t1", "old");
    advance(2 * 3_600_000);
    await store.claimQuestion("t1", "recent");
    await store.claimQuestion("t1", "open");
    advance(10 * 60_000);
    await store.pruneQuestions("t1", ["open"]);
    expect(Object.keys(harness.getState(key) as object).sort()).toEqual(["open", "recent"]);
    advance(2 * 3_600_000);
    await store.pruneQuestions("t1", ["open"]);
    expect(Object.keys(harness.getState(key) as object)).toEqual(["open"]);
    await store.pruneQuestions("t1", []);
    expect(harness.getState(key)).toBeUndefined(); // "open" is now two hours old and no longer open
  });

  it("does not notify a question twice when a stale check prunes between two checks", async () => {
    const { store } = setup();
    // A listed nothing, B listed q1 and claimed it, A's prune runs, then C lists q1 again.
    expect(await store.claimQuestion("t1", "q1")).toBe(true);
    await store.pruneQuestions("t1", []);
    expect(await store.claimQuestion("t1", "q1")).toBe(false);
  });

  it("reads the earlier array shape as ids seen now, and drops the key once it is empty", async () => {
    const { store, harness, advance } = setup();
    const key = { scopeKind: "instance" as const, namespace: "notify", stateKey: "seen-questions:t1" };
    await harness.ctx.state.set(key, ["q1", "q2"]);
    expect(await store.claimQuestion("t1", "q1")).toBe(false);
    await store.pruneQuestions("t1", []);
    expect(harness.getState(key)).toBeDefined(); // treated as seen now, so kept
    advance(2 * 3_600_000);
    await store.pruneQuestions("t1", []);
    expect(harness.getState(key)).toBeUndefined();
  });

  // 1.18.2 recorded each announced question under its own `seen-interaction:<id>` key.
  it("takes a question 1.18.2 already announced as seen, moving it into the task's map and dropping the old key", async () => {
    const { store, harness } = setup();
    const legacy = { scopeKind: "instance" as const, namespace: "notify", stateKey: "seen-interaction:q1" };
    const key = { scopeKind: "instance" as const, namespace: "notify", stateKey: "seen-questions:t1" };
    await harness.ctx.state.set(legacy, "2026-10-06T09:00:00.000Z");
    expect(await store.claimQuestion("t1", "q1")).toBe(false);
    expect(harness.getState(key)).toEqual({ q1: Date.parse("2026-10-07T10:00:00Z") });
    expect(harness.getState(legacy)).toBeUndefined();
    expect(await store.claimQuestion("t1", "q1")).toBe(false);
    // A question with neither key is claimed once, as before.
    expect(await store.claimQuestion("t1", "q2")).toBe(true);
    expect(await store.claimQuestion("t1", "q2")).toBe(false);
  });

  it("does not let a slow state call for one key delay another key", async () => {
    const harness = createTestHarness({ manifest });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const state = {
      get: async (key: Parameters<typeof harness.ctx.state.get>[0]) => {
        if (key.stateKey === "issue-status:slow") await gate;
        return harness.ctx.state.get(key);
      },
      set: harness.ctx.state.set.bind(harness.ctx.state),
      delete: harness.ctx.state.delete.bind(harness.ctx.state),
    };
    const store = new NotifyStore(state);
    const slow = store.swapStatus("slow", "done");
    const quick = await Promise.race([
      store.swapStatus("quick", "done").then(() => "answered"),
      new Promise<string>((resolve) => setTimeout(() => resolve("delayed"), 50)),
    ]);
    expect(quick).toBe("answered");
    // The same key still queues behind itself.
    release();
    expect(await slow).toBeNull();
  });

  it("returns equal keys from concurrent vapid calls", async () => {
    const { store } = setup();
    const keys = await Promise.all([store.vapid(), store.vapid()]);
    expect(keys[0]).toEqual(keys[1]);
  });

  it("keeps both devices from concurrent addDevice of different targets", async () => {
    const { store } = setup();
    const t1 = target();
    const t2 = target();
    await Promise.all([store.addDevice("u1", t1, "d1"), store.addDevice("u1", t2, "d2")]);
    const devices = await store.devices("u1");
    expect(devices).toHaveLength(2);
    expect(devices.map((d) => d.id).sort()).toEqual([deviceIdOf(t1.endpoint), deviceIdOf(t2.endpoint)].sort());
  });

  it("treats a future timestamp in claimFailure as expired", async () => {
    const { store, advance } = setup();
    expect(await store.claimFailure("agent-1", 30 * 60_000)).toBe(true);
    advance(35 * 60_000);
    expect(await store.claimFailure("agent-1", 30 * 60_000)).toBe(true);
    advance(-10 * 60_000);
    expect(await store.claimFailure("agent-1", 30 * 60_000)).toBe(true);
  });

  it("moves a browser's device to whoever turned it on last", async () => {
    const { store, harness } = setup();
    const t = target();
    const id = deviceIdOf(t.endpoint);
    const owner = () => harness.getState({ scopeKind: "instance", namespace: "notify", stateKey: `endpoint-owner:${id}` });
    await store.addDevice("a", t, "shared");
    expect(owner()).toBe("a");
    await store.addDevice("b", t, "shared");
    expect((await store.devices("a")).map((d) => d.id)).toEqual([]);
    expect((await store.devices("b")).map((d) => d.id)).toEqual([id]);
    expect(owner()).toBe("b");
    expect(await store.removeDevice("a", id)).toBe(false);
    expect(owner()).toBe("b");
    expect(await store.removeDevice("b", id)).toBe(true);
    expect(owner()).toBeUndefined();
  });

  it("keeps the previous owner's other devices when a shared one moves", async () => {
    const { store } = setup();
    const shared = target();
    const mine = target();
    await store.addDevice("a", mine, "mine");
    await store.addDevice("a", shared, "shared");
    await store.addDevice("b", shared, "shared");
    expect((await store.devices("a")).map((d) => d.id)).toEqual([deviceIdOf(mine.endpoint)]);
  });

  it("ends with the device in exactly one list after concurrent adds by two people", async () => {
    const { store } = setup();
    const t = target();
    await Promise.all([store.addDevice("a", t, "x"), store.addDevice("b", t, "x")]);
    const lists = [await store.devices("a"), await store.devices("b")];
    expect(lists.flat().filter((d) => d.id === deviceIdOf(t.endpoint))).toHaveLength(1);
  });

  it("clears the owner entry when a send finds the device gone", async () => {
    const { store, harness } = setup();
    const t = target();
    const id = deviceIdOf(t.endpoint);
    await store.addDevice("a", t, "x");
    await store.applyOutcomes("a", new Map([[id, { result: "gone", status: 410 }]]));
    expect(harness.getState({ scopeKind: "instance", namespace: "notify", stateKey: `endpoint-owner:${id}` })).toBeUndefined();
  });
});
