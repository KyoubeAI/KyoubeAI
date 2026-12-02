import { describe, expect, it } from "vitest";
import { MAX_EXPANDED_BYTES } from "../../src/data/sql-shape.js";
import { PROBE_BASE_CHARGE, PROBE_BUDGET_BYTES, PROBE_WINDOW_MS, ProbeBudget, probeCharge, probeReservation, unknownProbeCharge } from "../../src/db/sql-probe-budget.js";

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

  it("frees a charge when it leaves the window, a second late at most and never early, and forgets a company with nothing left", () => {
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

  it("keeps a charge 60 to 61 s after it was made, never less: everything charged in the last 60 s is in what it holds (fix round 4; it was 59 to 60 s)", () => {
    for (const made of [1_999, 1_000]) {
      let now = made;
      const budget = new ProbeBudget({ now: () => now });
      budget.charge("c", 20 * 1024 * 1024);
      now = made + PROBE_WINDOW_MS;
      expect(budget.spentBy("c"), `made at ${made}`).toBe(20 * 1024 * 1024);
      now = 61_999;
      expect(budget.spentBy("c"), `made at ${made}`).toBe(20 * 1024 * 1024);
      now = 62_000;
      expect(budget.spentBy("c"), `made at ${made}`).toBe(0);
    }
  });

  it("reserves a probe's charge before it runs and settles it after: probes that start together cannot pass the budget between them", () => {
    const time = clock();
    const budget = new ProbeBudget({ bytes: 1000, now: time.now });
    const first = budget.reserve("a", 400);
    const second = budget.reserve("a", 400);
    expect(budget.reservedBy("a")).toBe(800);
    expect(answer(() => budget.reserve("a", 400))).toMatch(/^provider_unavailable: sql_select has checked as many statements/);
    expect(answer(() => budget.reserve("a", 200))).toBe("ok");
    expect(answer(() => budget.check("a"))).toMatch(/^provider_unavailable/);
    first(100);
    first(100);
    expect(budget.spentBy("a")).toBe(100);
    expect(budget.reservedBy("a")).toBe(600);
    second(0);
    expect(budget.reservedBy("a")).toBe(200);
    expect(answer(() => budget.reserve("b", 1000))).toBe("ok");
  });

  /**
   * The property the reader relies on: while no probe is charged more than it reserved, the charges of one
   * company made in any 60 s stay within the budget, however probes are reserved, settled and timed, and
   * with any number of companies, each within its own.
   */
  for (const companies of [1, 3]) {
    it(`holds what ${companies === 1 ? "one company is" : "each of three companies is"} charged in any 60 s to the budget (random reservations and settlements)`, () => {
      let state = 12345 + companies;
      const random = (): number => {
        state = (state * 1103515245 + 12345) % 2 ** 31;
        return state / 2 ** 31;
      };
      const time = clock();
      const budget = new ProbeBudget({ now: time.now });
      const charges: Array<{ company: string; at: number; bytes: number }> = [];
      const open: Array<{ company: string; settle: (bytes: number) => void; reserved: number; due: number }> = [];
      let refused = 0;
      let worst = 0;
      for (let step = 0; step < 20_000; step += 1) {
        time.advance(Math.floor(random() * 400));
        const now = time.now();
        for (const probe of open.filter((each) => each.due <= now)) {
          const bytes = Math.floor(random() * probe.reserved);
          probe.settle(bytes);
          charges.push({ company: probe.company, at: now, bytes });
          open.splice(open.indexOf(probe), 1);
        }
        const company = `c${Math.floor(random() * companies)}`;
        const reserved = Math.floor(random() ** 3 * probeReservation(MAX_EXPANDED_BYTES));
        try {
          open.push({ company, settle: budget.reserve(company, reserved), reserved, due: now + Math.floor(random() * 3000) });
        } catch {
          refused += 1;
        }
        for (let c = 0; c < companies; c += 1) {
          const inWindow = charges.filter((each) => each.company === `c${c}` && each.at > now - PROBE_WINDOW_MS).reduce((total, each) => total + each.bytes, 0);
          worst = Math.max(worst, inWindow);
        }
        while (charges.length > 0 && charges[0]!.at <= now - 2 * PROBE_WINDOW_MS) charges.shift();
      }
      expect(worst).toBeLessThanOrEqual(PROBE_BUDGET_BYTES);
      // The budget was reached, often: the property is not held by a light load.
      expect(worst).toBeGreaterThan(0.9 * PROBE_BUDGET_BYTES);
      expect(refused).toBeGreaterThan(1000);
    });
  }

  it("reserves for a statement what the largest tree its expanded size allows would be charged: at most 6.1 MB, under two fifths of the minute's budget", () => {
    expect(probeReservation(0)).toBe(probeCharge(4, 0));
    expect(probeReservation(100_000)).toBe(probeCharge(100_004, 1000));
    expect(probeReservation(MAX_EXPANDED_BYTES)).toBe(8192 + Math.ceil(1.5 * (MAX_EXPANDED_BYTES + 4)) + 256 * Math.ceil(MAX_EXPANDED_BYTES / 100));
    // So a company with nothing spent can always run the largest statement layer one admits, and two of them in a minute.
    expect(probeReservation(MAX_EXPANDED_BYTES)).toBeLessThan(PROBE_BUDGET_BYTES / 2.5);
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
