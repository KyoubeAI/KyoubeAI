import { afterEach, describe, expect, it, vi } from "vitest";
import { watch, type PassOutcome } from "../src/watch.js";

/** A pass that plays `script` in order: an outcome, or an Error to throw. */
function scripted(script: Array<PassOutcome | Error>) {
  let calls = 0;
  const pass = async (): Promise<PassOutcome> => {
    const step = script[calls++];
    if (step === undefined) throw new Error("the loop ran past its script");
    if (step instanceof Error) throw step;
    return step;
  };
  return { pass, calls: () => calls };
}

afterEach(() => { vi.useRealTimers(); });

describe("watch", () => {
  it("runs passes until one is done, waiting the interval after each one that is not", async () => {
    const { pass, calls } = scripted(["retry", "retry", "done"]);
    const sleeps: number[] = [];
    await watch({ intervalMs: 60_000, pass, log: () => {}, sleep: async (ms) => { sleeps.push(ms); } });
    expect(calls()).toBe(3);
    expect(sleeps).toEqual([60_000, 60_000]);
  });

  it("ends without waiting when the first pass is done", async () => {
    const sleeps: number[] = [];
    await watch({ intervalMs: 1000, pass: async () => "done", log: () => {}, sleep: async (ms) => { sleeps.push(ms); } });
    expect(sleeps).toEqual([]);
  });

  it("treats a pass that throws as a retry and logs its message once while it repeats", async () => {
    const { pass } = scripted([new Error("db down"), new Error("db down"), new Error("db down"), "done"]);
    const lines: string[] = [];
    const sleeps: number[] = [];
    await watch({ intervalMs: 5, pass, log: (line) => lines.push(line), sleep: async (ms) => { sleeps.push(ms); } });
    expect(lines).toEqual(["db down"]);
    expect(sleeps).toEqual([5, 5, 5]);
  });

  it("logs a failure whose message changed, and the same failure again after a pass that returned", async () => {
    const { pass } = scripted([new Error("a"), new Error("b"), new Error("b"), "retry", new Error("b"), new Error("a"), "done"]);
    const lines: string[] = [];
    await watch({ intervalMs: 0, pass, log: (line) => lines.push(line), sleep: async () => {} });
    expect(lines).toEqual(["a", "b", "b", "a"]);
  });

  it("logs a thrown value that is not an Error as text", async () => {
    const lines: string[] = [];
    let calls = 0;
    await watch({
      intervalMs: 0,
      pass: async () => { calls += 1; if (calls === 1) throw "plain"; return "done"; },
      log: (line) => lines.push(line),
      sleep: async () => {},
    });
    expect(lines).toEqual(["plain"]);
  });

  it("waits on a real timer when no sleep is given", async () => {
    vi.useFakeTimers();
    const { pass, calls } = scripted(["retry", "done"]);
    const done = watch({ intervalMs: 60_000, pass, log: () => {} });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(calls()).toBe(2);
  });
});
