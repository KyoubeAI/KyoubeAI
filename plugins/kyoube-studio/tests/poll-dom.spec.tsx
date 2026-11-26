// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePoll } from "../src/ui/shared.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let ticks = 0;
let visibility: DocumentVisibilityState = "visible";

/** Every read, as the second (fake time) it was made at. */
let at: number[] = [];

function Probe({ failing, retryAfterMs, company = "c1" }: { failing?: boolean; retryAfterMs?: number; company?: string }) {
  usePoll(() => { ticks += 1; at.push(Date.now() / 1_000); }, 1_000, { failing, retryAfterMs }, company);
  return null;
}

const show = (failing?: boolean, props: { retryAfterMs?: number; company?: string } = {}) => act(async () => { root!.render(createElement(Probe, { failing, ...props })); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const setVisibility = (state: DocumentVisibilityState) => act(async () => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
});

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  at = [];
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  ticks = 0;
  visibility = "visible";
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("usePoll", () => {
  it("ticks once every interval on a visible page whose reads succeed, as before", async () => {
    await show();
    await wait(10_000);
    expect(ticks).toBe(10);
    await show(false);
    await wait(5_000);
    expect(ticks).toBe(15);
  });

  it("skips while the tab is hidden and ticks once as soon as it is shown again", async () => {
    await show();
    await wait(2_000);
    await setVisibility("hidden");
    await wait(5_000);
    expect(ticks).toBe(2);
    await setVisibility("visible");
    expect(ticks).toBe(3);
    // Then on the interval as before.
    await wait(1_000);
    expect(ticks).toBe(4);
  });

  it("does not tick on being shown when no tick was missed", async () => {
    await show();
    await wait(1_000);
    await setVisibility("hidden");
    await setVisibility("visible");
    expect(ticks).toBe(1);
  });

  it("tries a failed read again at the next interval, waits longer while reads keep failing, up to four intervals, and returns to every interval once one succeeds", async () => {
    await show(true);
    await wait(14_000);
    // One interval after the first failure, as before; then two, then four: 1, 3, 7 and 11 s.
    expect(at).toEqual([1, 3, 7, 11]);
    await show(false);
    await wait(3_000);
    expect(at).toEqual([1, 3, 7, 11, 15, 16, 17]);
  });

  it("reads once when a hidden tab is shown between ticks, and counts the next interval from there", async () => {
    await show();
    await wait(2_000);
    await setVisibility("hidden");
    await wait(1_500);
    await setVisibility("visible");
    expect(at).toEqual([1, 2, 3.5]);
    // Not again half an interval later, on the old beat, but one interval after the read on show.
    await wait(500);
    expect(at).toEqual([1, 2, 3.5]);
    await wait(500);
    expect(at).toEqual([1, 2, 3.5, 4.5]);
  });

  it("starts again from every interval on another company, however the reads went on the last one", async () => {
    await show(true);
    await wait(4_000);
    expect(at).toEqual([1, 3]);
    await show(false, { company: "c2" });
    await wait(2_000);
    expect(at).toEqual([1, 3, 5, 6]);
  });

  it("leaves a read that failed alone for as long as the server's Retry-After asks", async () => {
    await show(true, { retryAfterMs: 5_000 });
    await wait(6_000);
    expect(at).toEqual([5]);
    await setVisibility("hidden");
    await wait(2_000);
    // Shown 3 s after a failed read the server asked to leave for 5 s: not yet.
    await setVisibility("visible");
    expect(at).toEqual([5]);
  });

  it("waits a minute at most, whatever the Retry-After it is given", async () => {
    await show(true, { retryAfterMs: 86_400_000 });
    await wait(61_000);
    expect(at).toEqual([60]);
  });

  it("takes a Retry-After it cannot use as none", async () => {
    await show(true, { retryAfterMs: Number.POSITIVE_INFINITY });
    await wait(1_000);
    expect(at).toEqual([1]);
  });
});
