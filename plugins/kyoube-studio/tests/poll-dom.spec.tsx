// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePoll } from "../src/ui/shared.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let ticks = 0;
let visibility: DocumentVisibilityState = "visible";

function Probe({ failing }: { failing?: boolean }) {
  usePoll(() => { ticks += 1; }, 1_000, failing);
  return null;
}

const show = (failing?: boolean) => act(async () => { root!.render(createElement(Probe, { failing })); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const setVisibility = (state: DocumentVisibilityState) => act(async () => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
});

beforeEach(() => {
  vi.useFakeTimers();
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

  it("waits longer between reads while they keep failing, up to four intervals, and returns to every interval once one succeeds", async () => {
    await show(true);
    await wait(14_000);
    // Two intervals after the first failure, then four, then four again: 2, 6, 10 and 14 s.
    expect(ticks).toBe(4);
    await show(false);
    await wait(3_000);
    expect(ticks).toBe(7);
  });
});
