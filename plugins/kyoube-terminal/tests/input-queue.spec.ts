import { describe, expect, it, vi } from "vitest";
import { createInputQueue, resizeChanged } from "../src/ui/input-queue.js";

/** A send whose promise the test settles by hand, in any order. */
function manualSend() {
  const calls: Array<{ data: string; resolve: () => void; reject: (e: unknown) => void }> = [];
  const send = (data: string) =>
    new Promise<void>((resolve, reject) => {
      calls.push({ data, resolve, reject });
    });
  return { calls, send };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createInputQueue", () => {
  it("keeps at most one send in flight and delivers what was typed in order", async () => {
    const { calls, send } = manualSend();
    const queue = createInputQueue(send, () => {});
    queue.push("l");
    queue.push("s");
    queue.push("\n");
    expect(calls.map((c) => c.data)).toEqual(["l"]);
    calls[0]!.resolve();
    await tick();
    expect(calls.map((c) => c.data)).toEqual(["l", "s\n"]);
    queue.push("x");
    calls[1]!.resolve();
    await tick();
    calls[2]!.resolve();
    await tick();
    expect(calls.map((c) => c.data).join("")).toBe("ls\nx");
  });

  it("delivers the typed string to the pty in order even when each request takes a different time to arrive", async () => {
    vi.useFakeTimers();
    try {
      // `arrived` is what the pty receives: a call lands after its own delay, so a sender that
      // does not wait for the previous call would deliver the characters shuffled.
      const delays = [5, 0, 3, 0, 4];
      const arrived: string[] = [];
      let call = 0;
      const send = (data: string) =>
        new Promise<void>((resolve) => {
          setTimeout(() => { arrived.push(data); resolve(); }, delays[call++ % delays.length]);
        });
      const queue = createInputQueue(send, () => {});
      const typed = "echo hello\n";
      for (const ch of typed) {
        queue.push(ch);
        await vi.advanceTimersByTimeAsync(1);
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(arrived.join("")).toBe(typed);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a rejected send once, drops it and what was queued behind it, and accepts new input", async () => {
    const { calls, send } = manualSend();
    const errors: unknown[] = [];
    const queue = createInputQueue(send, (e) => errors.push(e));
    queue.push("a");
    queue.push("b");
    const boom = new Error("boom");
    calls[0]!.reject(boom);
    await tick();
    expect(errors).toEqual([boom]);
    expect(calls).toHaveLength(1);
    queue.push("c");
    expect(calls.map((c) => c.data)).toEqual(["a", "c"]);
  });

  it("sends nothing after dispose", async () => {
    const { calls, send } = manualSend();
    const queue = createInputQueue(send, () => {});
    queue.push("a");
    queue.push("b");
    queue.dispose();
    calls[0]!.resolve();
    await tick();
    queue.push("c");
    expect(calls.map((c) => c.data)).toEqual(["a"]);
  });
});

describe("resizeChanged", () => {
  it("is true for the first size and when cols or rows differ, false when both are the same", () => {
    expect(resizeChanged(null, 80, 24)).toBe(true);
    expect(resizeChanged({ cols: 80, rows: 24 }, 80, 24)).toBe(false);
    expect(resizeChanged({ cols: 80, rows: 24 }, 81, 24)).toBe(true);
    expect(resizeChanged({ cols: 80, rows: 24 }, 80, 25)).toBe(true);
  });
});
