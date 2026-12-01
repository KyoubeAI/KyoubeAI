import { describe, expect, it } from "vitest";
import { createSerialized, mapLimit } from "../src/worker/index.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createSerialized", () => {
  it("runs the calls of one key one after another, in order", async () => {
    const serialized = createSerialized();
    const log: string[] = [];
    const first = deferred();
    const a = serialized("c1", async () => { log.push("a start"); await first.promise; log.push("a end"); return "a"; });
    const b = serialized("c1", async () => { log.push("b"); return "b"; });
    await tick();
    expect(log).toEqual(["a start"]);
    first.resolve();
    expect(await a).toBe("a");
    expect(await b).toBe("b");
    expect(log).toEqual(["a start", "a end", "b"]);
  });

  it("does not hold one key's calls behind another's", async () => {
    const serialized = createSerialized();
    const blocked = deferred();
    const log: string[] = [];
    void serialized("c1", async () => { await blocked.promise; log.push("c1"); });
    await serialized("c2", async () => { log.push("c2"); });
    expect(log).toEqual(["c2"]);
    blocked.resolve();
  });

  it("passes a failure to its own caller and still runs the next call", async () => {
    const serialized = createSerialized();
    const failing = serialized("c1", async () => { throw new Error("boom"); });
    const next = serialized("c1", async () => "ran");
    await expect(failing).rejects.toThrow("boom");
    expect(await next).toBe("ran");
  });

  it("keeps each instance's chain to itself", async () => {
    const one = createSerialized();
    const two = createSerialized();
    const blocked = deferred();
    void one("c1", () => blocked.promise);
    expect(await two("c1", async () => "free")).toBe("free");
    blocked.resolve();
  });
});

describe("mapLimit", () => {
  it("keeps the results in the order of the items", async () => {
    expect(await mapLimit([3, 1, 2], 2, async (n) => { await new Promise((resolve) => setTimeout(resolve, n)); return n * 10; })).toEqual([30, 10, 20]);
  });

  it("has at most `limit` calls in flight", async () => {
    let inFlight = 0;
    let most = 0;
    await mapLimit(Array.from({ length: 10 }, (_, i) => i), 3, async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await tick();
      inFlight -= 1;
    });
    expect(most).toBe(3);
  });

  it("answers an empty list without calling fn", async () => {
    let calls = 0;
    expect(await mapLimit([], 4, async () => { calls += 1; })).toEqual([]);
    expect(calls).toBe(0);
  });

  it("rejects with the first failure", async () => {
    await expect(mapLimit([1, 2, 3], 2, async (n) => { if (n === 2) throw new Error("two"); return n; })).rejects.toThrow("two");
  });
});
