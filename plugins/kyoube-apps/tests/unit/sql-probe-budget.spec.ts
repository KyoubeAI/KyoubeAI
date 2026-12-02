import { describe, expect, it } from "vitest";
import { PROBE_BASE_CHARGE, PROBE_BUDGET_BYTES, PROBE_WINDOW_MS, ProbeBudget, probeCharge, unknownProbeCharge } from "../../src/db/sql-probe-budget.js";

/** The per-company budget of what sql_select's probe makes Postgres write (src/db/sql-probe-budget.ts; 1.19.0, fix round 3). */
describe("ProbeBudget", () => {
  const clock = (): { now: () => number; advance(ms: number): void } => {
    let at = 1_000_000;
    return { now: () => at, advance: (ms) => { at += ms; } };
  };
  const answer = (run: () => void): string => {
    try {
      run();
      return "ok";
    } catch (error) {
      return (error as Error).message;
    }
  };

  it("is 16 MB a minute", () => {
    expect(PROBE_BUDGET_BYTES).toBe(16 * 1024 * 1024);
    expect(PROBE_WINDOW_MS).toBe(60_000);
  });

  it("answers a company retryably busy once its charges in the window reach the budget, and not before", () => {
    const time = clock();
    const budget = new ProbeBudget({ bytes: 1000, now: time.now });
    budget.charge("a", 999);
    expect(answer(() => budget.check("a"))).toBe("ok");
    budget.charge("a", 1);
    expect(answer(() => budget.check("a"))).toBe("provider_unavailable: sql_select has checked as many statements for this company in the last minute as it allows (they made the database store more than it lets one company store in a minute); try again in a moment");
  });

  it("keeps companies apart", () => {
    const time = clock();
    const budget = new ProbeBudget({ bytes: 1000, now: time.now });
    budget.charge("a", 5000);
    expect(answer(() => budget.check("b"))).toBe("ok");
    expect(budget.spentBy("b")).toBe(0);
  });

  it("frees a charge when it leaves the window, a second late at most, and forgets a company with nothing left", () => {
    const time = clock();
    const budget = new ProbeBudget({ bytes: 1000, now: time.now });
    budget.charge("a", 600);
    time.advance(30_000);
    budget.charge("a", 600);
    expect(answer(() => budget.check("a"))).toMatch(/^provider_unavailable/);
    time.advance(31_000);
    expect(budget.spentBy("a")).toBe(600);
    expect(answer(() => budget.check("a"))).toBe("ok");
    time.advance(30_000);
    expect(budget.spentBy("a")).toBe(0);
    expect((budget as unknown as { spent: Map<string, unknown> }).spent.size).toBe(0);
  });

  it("drops companies that stopped calling once a window, so it holds only those charged lately", () => {
    const time = clock();
    const budget = new ProbeBudget({ now: time.now });
    for (let i = 0; i < 1000; i += 1) budget.charge(`company-${i}`, 10_000);
    time.advance(PROBE_WINDOW_MS + 2_000);
    budget.charge("last", 10_000);
    expect((budget as unknown as { spent: Map<string, unknown> }).spent.size).toBe(1);
  });

  it("charges what Postgres stored as measured: 8 kB, 1.5 times the size as stored and 256 bytes a dependency", () => {
    expect(probeCharge(0, 0)).toBe(PROBE_BASE_CHARGE);
    expect(probeCharge(2_819_808, 1001)).toBe(8_192 + 4_229_712 + 256_256);
    // The largest probe measured (walfit, 17): 2.82 MB as stored, 1,001 dependencies, 3.20 MB of WAL.
    expect(probeCharge(2_819_676, 1001)).toBeGreaterThan(3_203_768);
  });

  it("charges a probe whose size is unknown 32 MB a second it ran, the base at least: one that ran to the 1 s limit spends the minute twice", () => {
    expect(unknownProbeCharge(0)).toBe(PROBE_BASE_CHARGE);
    expect(unknownProbeCharge(1_000)).toBe(2 * PROBE_BUDGET_BYTES);
    expect(unknownProbeCharge(250)).toBe(8 * 1024 * 1024);
    // The fastest Postgres was measured to write a tree's WAL: 13.5 MB in the 1,010 ms of a probe cancelled at its limit (16).
    expect(unknownProbeCharge(1_010)).toBeGreaterThan(2 * 13_532_992);
  });
});
