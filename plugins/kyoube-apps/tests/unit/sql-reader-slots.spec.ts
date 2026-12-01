import { afterEach, describe, expect, it, vi } from "vitest";
import { ReaderSlots } from "../../src/db/sql-reader.js";

/**
 * The reader's session slots, shared by every company the plugin process serves (fix round 3 of
 * 1.19.0). The third review measured, with one global queue of four, a company's `select 1` waiting
 * 5.1 s behind four 5 s statements of another company and 15.6 s behind twelve. The property held
 * here: a call from a company with nothing running waits for at most one slot to be released,
 * however many calls other companies have queued, and no company holds every slot.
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
