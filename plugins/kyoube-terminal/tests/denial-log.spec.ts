import { describe, expect, it } from "vitest";
import { DenialLogLimiter } from "../src/denial-log.js";

describe("DenialLogLimiter", () => {
  it("allows one line per key per window", () => {
    let now = 0;
    const limiter = new DenialLogLimiter(() => now, 60_000);
    expect(limiter.shouldLog("a")).toBe(true);
    expect(limiter.shouldLog("a")).toBe(false);
    expect(limiter.shouldLog("b")).toBe(true);
    now = 60_000;
    expect(limiter.shouldLog("a")).toBe(true);
  });

  it("stays bounded as keys come and go", () => {
    const limiter = new DenialLogLimiter(() => 0, 60_000, 3);
    for (const key of ["a", "b", "c", "d"]) expect(limiter.shouldLog(key)).toBe(true);
    // "a" was the oldest and made room for "d", so it may log again; "d" may not.
    expect(limiter.shouldLog("d")).toBe(false);
    expect(limiter.shouldLog("a")).toBe(true);
    expect((limiter as unknown as { last: Map<string, number> }).last.size).toBeLessThanOrEqual(3);
  });
});
