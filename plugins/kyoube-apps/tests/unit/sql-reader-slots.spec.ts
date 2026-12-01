import { afterEach, describe, expect, it, vi } from "vitest";
import { ReaderSlots } from "../../src/db/sql-reader.js";

/**
 * The reader's session slots, shared by every company the plugin process serves (fix round 3 of
 * 1.19.0). The third review measured, with one global queue of four, a company's `select 1` waiting
 * 5.1 s behind four 5 s statements of another company and 15.6 s behind twelve.
 *
 * The property held here (fix round 4; the fourth review showed round 3's rule did not have the one
 * it stated, since a company holding one slot with older calls waiting took its own slot back, and a
 * fifth company's first call started after 3, 8 and 48 slots came free behind backlogs of 5, 10 and
 * 50): no company holds every slot; and a company with a call waiting and nothing running is served
 * ahead of every company that has a call running, in the order in which such companies came to
 * wait. So its call starts no later than the (m + 1)th slot to come free, m being the other
 * companies that were already waiting with nothing running, however many calls anyone has queued.
 * And a call that waits past its deadline is withdrawn, and never takes a slot.
 */
interface Call { company: string; granted: boolean; release?: () => void }

function call(slots: ReaderSlots, company: string, order: string[]): Call {
  const entry: Call = { company, granted: false };
  void slots.take(company).then((release) => {
    entry.granted = true;
    entry.release = release;
    order.push(company);
  });
  return entry;
}
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const running = (calls: Call[], company?: string): number => calls.filter((each) => each.granted && each.release !== undefined && (company === undefined || each.company === company)).length;
function finish(entry: Call): void {
  entry.release!();
  entry.release = undefined;
}

describe("ReaderSlots", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts a call of another company at once while one company floods with four or twelve", async () => {
    for (const flood of [4, 12]) {
      const slots = new ReaderSlots(4);
      const order: string[] = [];
      const a = Array.from({ length: flood }, () => call(slots, "a", order));
      await settle();
      expect(running(a), `flood ${flood}`).toBe(3);
      const b = call(slots, "b", order);
      await settle();
      expect(b.granted, `flood ${flood}`).toBe(true);
    }
  });

  it("never gives one company every slot, and never more than the total", async () => {
    const slots = new ReaderSlots(4);
    const order: string[] = [];
    const calls = Array.from({ length: 20 }, () => call(slots, "a", order));
    await settle();
    for (let round = 0; round < 17; round += 1) {
      expect(running(calls, "a")).toBe(3);
      finish(calls.find((each) => each.release !== undefined)!);
      await settle();
    }
    expect(order.length).toBe(20);
  });

  it("gives a company with nothing running the first slot released, ahead of every call others queued", async () => {
    for (const queued of [12, 100]) {
      const slots = new ReaderSlots(4);
      const order: string[] = [];
      const a = Array.from({ length: queued }, () => call(slots, "a", order));
      const c = Array.from({ length: queued }, () => call(slots, "c", order));
      await settle();
      expect(running(a)).toBe(3);
      expect(running(c)).toBe(1);
      const b = call(slots, "b", order);
      await settle();
      expect(b.granted).toBe(false);
      finish(a.find((each) => each.release !== undefined)!);
      await settle();
      expect(b.granted, `${queued} queued by each of two others`).toBe(true);
      expect(running([...a, ...c, b])).toBe(4);
    }
  });

  it("serves companies with calls waiting in turn", async () => {
    const slots = new ReaderSlots(4);
    const order: string[] = [];
    const a = Array.from({ length: 10 }, () => call(slots, "a", order));
    const c = Array.from({ length: 10 }, () => call(slots, "c", order));
    await settle();
    const granted = order.length;
    // Statements of equal length finish in the order they started; each slot released goes to the
    // company given one longest ago among those below their share.
    const started: Call[] = [];
    const startedOrder = (): Call[] => [...a, ...c].filter((each) => each.granted && !started.includes(each));
    started.push(...startedOrder());
    for (let round = 0; round < 12; round += 1) {
      finish(started.find((each) => each.release !== undefined)!);
      await settle();
      started.push(...startedOrder());
    }
    const after = order.slice(granted);
    expect(after.length).toBe(12);
    // In turn throughout, not one company's queue and then the other's: every prefix stays even.
    for (let length = 1; length <= after.length; length += 1) {
      const prefix = after.slice(0, length);
      const fromA = prefix.filter((each) => each === "a").length;
      expect(Math.abs(fromA - (length - fromA)), after.join("")).toBeLessThanOrEqual(2);
    }
  });

  it("lets one company alone use three slots, and a fourth company's first call the fourth", async () => {
    const slots = new ReaderSlots(4);
    const order: string[] = [];
    const a = Array.from({ length: 3 }, () => call(slots, "a", order));
    const b = call(slots, "b", order);
    const c = call(slots, "c", order);
    await settle();
    expect(running([...a, b, c])).toBe(4);
    expect(c.granted).toBe(false);
    finish(b);
    await settle();
    expect(c.granted).toBe(true);
  });

  it("with five-second statements, starts the call of a company with nothing running within one statement's time (fake clock)", async () => {
    vi.useFakeTimers();
    const STATEMENT_MS = 5000;
    const slots = new ReaderSlots(4);
    let now = 0;
    const statement = async (company: string, started: (at: number) => void): Promise<void> => {
      const release = await slots.take(company);
      started(now);
      await new Promise<void>((resolve) => setTimeout(resolve, STATEMENT_MS));
      release();
    };
    // Two companies flood (twelve each); the third's call arrives a second later.
    for (let index = 0; index < 12; index += 1) {
      void statement("a", () => {});
      void statement("c", () => {});
    }
    let startedAt = -1;
    const advance = async (ms: number): Promise<void> => {
      for (let step = 0; step < ms; step += 100) {
        now += 100;
        await vi.advanceTimersByTimeAsync(100);
      }
    };
    await advance(1000);
    void statement("b", (at) => { startedAt = at; });
    await advance(STATEMENT_MS + 1000);
    expect(startedAt).toBeGreaterThanOrEqual(1000);
    expect(startedAt - 1000).toBeLessThanOrEqual(STATEMENT_MS);
  });

  it("gives the fifth company's first call the first slot to come free, behind four companies with backlogs of 5, 10 and 50 (the fourth review)", async () => {
    for (const backlog of [5, 10, 50]) {
      const slots = new ReaderSlots(4);
      const order: string[] = [];
      const calls: Call[] = [];
      // Four companies queue `backlog` calls each (w first, so it starts with three slots).
      for (const company of ["w", "x", "y", "z"]) for (let index = 0; index < backlog; index += 1) calls.push(call(slots, company, order));
      await settle();
      // Statements of equal length finish in the order they started.
      const started: Call[] = [];
      const finishOldest = async (): Promise<void> => {
        for (const each of calls) if (each.granted && !started.includes(each)) started.push(each);
        finish(started.find((each) => each.release !== undefined)!);
        await settle();
      };
      for (let guard = 0; guard < 20 && !["w", "x", "y", "z"].every((company) => running(calls, company) === 1); guard += 1) await finishOldest();
      expect(["w", "x", "y", "z"].map((company) => running(calls, company)), `backlog ${backlog}`).toEqual([1, 1, 1, 1]);
      // The fifth company has nothing running and nothing waiting; its first call arrives now.
      const b = call(slots, "b", order);
      await settle();
      expect(b.granted).toBe(false);
      let freed = 0;
      while (!b.granted && freed < 1000) {
        await finishOldest();
        freed += 1;
      }
      expect(freed, `backlog ${backlog}: slots that came free before the fifth company's call started`).toBe(1);
    }
  });

  it("gives a company that was served a moment ago the first slot too: what counts is that it has nothing running", async () => {
    const slots = new ReaderSlots(4);
    const order: string[] = [];
    const calls: Call[] = [];
    for (const company of ["w", "x", "y", "z"]) for (let index = 0; index < 10; index += 1) calls.push(call(slots, company, order));
    await settle();
    const started: Call[] = [];
    const finishOldest = async (): Promise<void> => {
      for (const each of calls) if (each.granted && !started.includes(each)) started.push(each);
      finish(started.find((each) => each.release !== undefined)!);
      await settle();
    };
    for (let guard = 0; guard < 20 && !["w", "x", "y", "z"].every((company) => running(calls, company) === 1); guard += 1) await finishOldest();
    // The fifth company calls five times, one call after another: each starts at the next slot to
    // come free, and the backlogged companies still get every slot it does not take.
    for (let round = 0; round < 5; round += 1) {
      const b = call(slots, "b", order);
      await settle();
      expect(b.granted, `round ${round}`).toBe(false);
      await finishOldest();
      expect(b.granted, `round ${round}`).toBe(true);
      finish(b);
      await settle();
      expect(running(calls), `round ${round}`).toBe(4);
    }
  });

  it("serves companies that arrive together in the order they arrived, one slot each, ahead of every call of a company that has one running", async () => {
    const slots = new ReaderSlots(4);
    const order: string[] = [];
    // Two companies hold the four slots (three and one) and have forty more calls waiting.
    const busy = [...Array.from({ length: 23 }, () => call(slots, "w", order)), ...Array.from({ length: 21 }, () => call(slots, "x", order))];
    await settle();
    expect(running(busy)).toBe(4);
    // Six companies with nothing running arrive, more than there are slots.
    const fresh = ["b1", "b2", "b3", "b4", "b5", "b6"].map((company) => call(slots, company, order));
    await settle();
    expect(fresh.some((each) => each.granted)).toBe(false);
    const granted = order.length;
    // Each slot that comes free goes to the next of them: the mth is served by the mth release.
    const everyone = [...busy, ...fresh];
    for (let released = 1; released <= 6; released += 1) {
      finish(everyone.find((each) => each.release !== undefined)!);
      await settle();
      expect(order.slice(granted), `after ${released} slots came free`).toEqual(["b1", "b2", "b3", "b4", "b5", "b6"].slice(0, released));
    }
  });

  it("does not let companies that call one at a time starve a company with a backlog", async () => {
    const slots = new ReaderSlots(4);
    const order: string[] = [];
    const cycling = ["c1", "c2", "c3", "c4", "c5", "c6"];
    // Every call in the order it was made, with its company.
    const calls: Call[] = cycling.map((company) => call(slots, company, order));
    calls.push(...Array.from({ length: 200 }, () => call(slots, "w", order)));
    await settle();
    // Statements of equal length end in the order they started. Each cycling company sends its next
    // call as soon as its last one ends, so six companies always have one waiting or running; w
    // waits with a backlog.
    const started: Call[] = [];
    for (let round = 0; round < 140; round += 1) {
      for (const each of calls) if (each.granted && !started.includes(each)) started.push(each);
      const oldest = started.find((each) => each.release !== undefined)!;
      finish(oldest);
      if (oldest.company !== "w") calls.push(call(slots, oldest.company, order));
      await settle();
    }
    // Seven companies take turns: w is given a slot every seventh time, never left out.
    let longest = 0;
    let since = 0;
    for (const company of order) {
      since = company === "w" ? 0 : since + 1;
      longest = Math.max(longest, since);
    }
    expect(order.filter((company) => company === "w").length).toBeGreaterThanOrEqual(18);
    expect(longest, order.join(" ")).toBeLessThanOrEqual(cycling.length);
  });

  it("holds its limits and its bound over random schedules (300 seeds, 2 to 6 companies)", async () => {
    const violations: string[] = [];
    for (let seed = 1; seed <= 300; seed += 1) {
      let state = seed >>> 0;
      const random = (): number => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
      };
      const total = 4;
      const slots = new ReaderSlots(total);
      const companies = ["a", "b", "c", "d", "e", "f"].slice(0, 2 + Math.floor(random() * 5));
      interface Sim { id: number; company: string; arrivedAt: number; ahead: number; alone: boolean; granted: boolean; grantedAt: number; release?: () => void; done: boolean }
      const calls: Sim[] = [];
      let releases = 0;
      const runningOf = (company?: string): number => calls.filter((each) => each.granted && !each.done && (company === undefined || each.company === company)).length;
      const waitingOf = (company: string): number => calls.filter((each) => !each.granted && each.company === company).length;
      const arrive = (company: string): void => {
        // A company with nothing running and nothing waiting: its call must start by the (ahead + 1)th
        // release, `ahead` being the other companies already waiting with nothing running.
        const alone = runningOf(company) === 0 && waitingOf(company) === 0;
        const ahead = new Set(calls.filter((each) => !each.granted && runningOf(each.company) === 0).map((each) => each.company)).size;
        const entry: Sim = { id: calls.length, company, arrivedAt: releases, ahead, alone, granted: false, grantedAt: -1, done: false };
        calls.push(entry);
        void slots.take(company).then((release) => {
          entry.granted = true;
          entry.grantedAt = releases;
          entry.release = release;
        });
      };
      const end = (entry: Sim): void => {
        entry.done = true;
        releases += 1;
        entry.release!();
      };
      for (let step = 0; step < 400; step += 1) {
        if (random() < 0.55) {
          // Skewed: the first company floods.
          arrive(random() < 0.6 ? companies[0]! : companies[Math.floor(random() * companies.length)]!);
        } else {
          const running = calls.filter((each) => each.granted && !each.done);
          if (running.length > 0) {
            const entry = running[Math.floor(random() * running.length)]!;
            end(entry);
            // Giving a slot back twice must change nothing.
            if (random() < 0.1) entry.release!();
          }
        }
        await settle();
        if (runningOf() > total) violations.push(`seed ${seed}: ${runningOf()} running`);
        for (const company of companies) if (runningOf(company) > total - 1) violations.push(`seed ${seed}: ${company} runs ${runningOf(company)}`);
        if (runningOf() < total && calls.some((each) => !each.granted && runningOf(each.company) < total - 1)) violations.push(`seed ${seed}: a free slot while a call that may have it waits`);
      }
      for (let guard = 0; guard < 5000 && calls.some((each) => !each.done); guard += 1) {
        const running = calls.filter((each) => each.granted && !each.done);
        if (running.length === 0) {
          violations.push(`seed ${seed}: ${calls.filter((each) => !each.granted).length} calls never granted`);
          break;
        }
        end(running[0]!);
        await settle();
      }
      for (const entry of calls) {
        if (entry.alone && entry.granted && entry.grantedAt - entry.arrivedAt > entry.ahead + 1) {
          violations.push(`seed ${seed}: call ${entry.id} of ${entry.company} waited for ${entry.grantedAt - entry.arrivedAt} slots with ${entry.ahead} companies ahead`);
        }
      }
    }
    expect(violations).toEqual([]);
  }, 120_000);

  it("withdraws a call that waited past its deadline: it is answered busy and never takes a slot", async () => {
    vi.useFakeTimers();
    const slots = new ReaderSlots(4);
    const order: string[] = [];
    const a = Array.from({ length: 3 }, () => call(slots, "a", order));
    const b = call(slots, "b", order);
    await vi.advanceTimersByTimeAsync(0);
    expect(running([...a, b])).toBe(4);
    // Two more calls wait, one with a deadline and one without.
    let abandoned: unknown;
    let abandonedGranted = false;
    void slots.take("c", { deadlineMs: 10_000 }).then(() => { abandonedGranted = true; }, (error: unknown) => { abandoned = error; });
    const patient = call(slots, "d", order);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(abandoned).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(abandoned).toMatchObject({ code: "provider_unavailable" });
    expect((abandoned as Error).message).toMatch(/sql_select could not get a database session within 10 seconds.*try again in a moment/);
    // Every slot comes free, again and again: the withdrawn call never starts, the other does.
    for (const each of [...a, b]) finish(each);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(abandonedGranted).toBe(false);
    expect(patient.granted).toBe(true);
    expect(order).toEqual(["a", "a", "a", "b", "d"]);
    finish(patient);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(abandonedGranted).toBe(false);
    // And a call granted before its deadline is not withdrawn afterwards.
    let late: unknown;
    const release = await slots.take("c", { deadlineMs: 10_000 }).catch((error: unknown) => { late = error; return undefined; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(late).toBeUndefined();
    expect(typeof release).toBe("function");
  });

  it("keeps a company's place when its first waiting call is withdrawn and another of its calls still waits", async () => {
    vi.useFakeTimers();
    const slots = new ReaderSlots(4);
    const order: string[] = [];
    const a = Array.from({ length: 3 }, () => call(slots, "a", order));
    const x = call(slots, "x", order);
    await vi.advanceTimersByTimeAsync(0);
    void slots.take("c", { deadlineMs: 1_000 }).catch(() => {});
    const c2 = call(slots, "c", order);
    const d = call(slots, "d", order);
    await vi.advanceTimersByTimeAsync(1_001);
    finish(x);
    await vi.advanceTimersByTimeAsync(0);
    // c came to wait before d, and still has a call waiting.
    expect(c2.granted).toBe(true);
    expect(d.granted).toBe(false);
    expect(running([...a, x, c2, d])).toBe(4);
  });

  it("refuses a call at once when its company already has as many waiting as may wait", async () => {
    const slots = new ReaderSlots(4, { maxWaitingPerCompany: 5 });
    const order: string[] = [];
    const a = Array.from({ length: 8 }, () => call(slots, "a", order));
    await settle();
    expect(running(a)).toBe(3);
    await expect(slots.take("a")).rejects.toMatchObject({ code: "provider_unavailable", message: expect.stringMatching(/5 sql_select calls of this company are already waiting.*try again in a moment/) });
    // Another company's call is not refused for it.
    const b = call(slots, "b", order);
    await settle();
    expect(b.granted).toBe(true);
  });

  it("with one slot, still serves every call", async () => {
    const slots = new ReaderSlots(1);
    const order: string[] = [];
    const calls = [call(slots, "a", order), call(slots, "a", order), call(slots, "b", order)];
    await settle();
    expect(running(calls)).toBe(1);
    for (let round = 0; round < 3; round += 1) {
      finish(calls.find((each) => each.release !== undefined)!);
      await settle();
    }
    expect(order.length).toBe(3);
  });
});
