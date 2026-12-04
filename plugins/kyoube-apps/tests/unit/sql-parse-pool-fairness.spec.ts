import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, inject, it } from "vitest";
import { SqlParsePool } from "../../src/data/sql-parse-pool.js";
import { validateOffLoop } from "../../src/data/sql-select.js";
import { within } from "../slower.js";

/**
 * Who waits for whom in the validator's threads (src/data/sql-parse-pool.ts; 1.19.0, fix round 3),
 * and what a statement that runs into a thread's limit is answered. A review found that two
 * companies sending statements the parser cannot read held both threads: another company made 8
 * calls in 12 s, median 1.8 s, 3 answered busy; with four such companies, 5 of 6.
 */
const pools: SqlParsePool[] = [];
const pool = (options: ConstructorParameters<typeof SqlParsePool>[0] = {}): SqlParsePool => {
  const made = new SqlParsePool(options);
  pools.push(made);
  return made;
};
afterEach(async () => {
  await Promise.all(pools.splice(0).map((each) => each.close()));
});

const OPTIONS = { allowedTables: ["orders"], tableColumns: new Map([["orders", ["id", "ref", "qty"]]]) };
const rep = (item: string, n: number, sep: string): string => Array.from({ length: n }, () => item).join(sep);
/**
 * Runs out of the thread's memory in about half a second, whatever the load (the parser reads it two
 * ways 24 times); with a larger heap, it runs out of time instead.
 */
const MEMORY_KILLER = `select 1 as one where ${rep("exists (select 1, 1)", 24, " and ")}`;
/** A thread that runs out of time before memory: a heap the statement cannot fill in the time. */
const TIME_FIRST = { timeLimitMs: 300, heapMb: 512 };
const ORDINARY = "select ref from orders where qty > 1";

const answerOf = (promise: Promise<unknown>): Promise<string> => promise.then(() => "accepted", (error: Error) => error.message);

/**
 * Companies `flooders` send `killer` three at a time while company "other" makes a call every 50 ms
 * for `ms`. "other" has had a statement read before the flood begins, as a company in use has.
 */
async function flood(parser: SqlParsePool, killer: string, flooders: number, ms: number): Promise<{ waits: number[]; busy: number; answers: string[]; floodCalls: number }> {
  await answerOf(validateOffLoop("select 1 as one", OPTIONS, parser, "other"));
  let going = true;
  let floodCalls = 0;
  const floods = Array.from({ length: flooders }, (_, company) => Array.from({ length: 3 }, async () => {
    while (going) {
      await answerOf(validateOffLoop(killer, OPTIONS, parser, `flood-${company}`));
      floodCalls += 1;
    }
  })).flat();
  const waits: number[] = [];
  const answers: string[] = [];
  const until = performance.now() + ms;
  while (performance.now() < until) {
    const started = performance.now();
    answers.push(await answerOf(validateOffLoop(ORDINARY, OPTIONS, parser, "other")));
    waits.push(performance.now() - started);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  going = false;
  await Promise.all(floods);
  return { waits, busy: answers.filter((answer) => /busy/.test(answer)).length, answers, floodCalls };
}

const median = (values: number[]): number => [...values].sort((x, y) => x - y)[Math.floor(values.length / 2)]!;

describe("the validator's threads under companies that flood them", () => {
  for (const flooders of [1, 2, 4]) {
    it(`leave another company's calls unhindered with ${flooders} compan${flooders === 1 ? "y" : "ies"} sending statements that run out of memory`, async () => {
      const got = await flood(pool(), MEMORY_KILLER, flooders, 5_000);
      if (process.env.KYOUBE_SQL_POOL_OUT) process.stderr.write(`${JSON.stringify({ killer: "memory", flooders, calls: got.waits.length, medianMs: Math.round(median(got.waits)), maxMs: Math.round(Math.max(...got.waits)), busy: got.busy, floodCalls: got.floodCalls })}\n`);
      expect(got.busy).toBe(0);
      expect(got.answers.every((answer) => answer === "accepted")).toBe(true);
      // A flooding company's first statement may take the second thread while no known company waits: one at most is ahead of a call.
      expect(median(got.waits)).toBeLessThan(within(100));
      expect(Math.max(...got.waits)).toBeLessThan(within(1_500));
      expect(got.floodCalls).toBeGreaterThan(flooders);
    }, 60_000);
  }

  it("leave another company's calls unhindered with two companies sending statements that run out of time", async () => {
    const got = await flood(pool(TIME_FIRST), MEMORY_KILLER, 2, 5_000);
    if (process.env.KYOUBE_SQL_POOL_OUT) process.stderr.write(`${JSON.stringify({ killer: "time", flooders: 2, calls: got.waits.length, medianMs: Math.round(median(got.waits)), maxMs: Math.round(Math.max(...got.waits)), busy: got.busy, floodCalls: got.floodCalls })}\n`);
    expect(got.busy).toBe(0);
    expect(median(got.waits)).toBeLessThan(within(100));
    expect(Math.max(...got.waits)).toBeLessThan(within(1_500));
  }, 60_000);
});

describe.runIf(process.env.KYOUBE_SQL_POOL_OUT)("the review's pool setup, measured (KYOUBE_SQL_POOL_OUT)", () => {
  for (const [killer, options] of [["memory", {}], ["time", { heapMb: 512 }]] as const) {
    for (const flooders of [1, 2, 3, 4]) {
      it(`${flooders} compan${flooders === 1 ? "y" : "ies"} flooding with statements that run out of ${killer}, for 12 s`, async () => {
        const got = await flood(pool(options), MEMORY_KILLER, flooders, 12_000);
        process.stderr.write(`${JSON.stringify({ setup: "review", killer, flooders, calls: got.waits.length, medianMs: Math.round(median(got.waits)), maxMs: Math.round(Math.max(...got.waits)), busy: got.busy, floodCalls: got.floodCalls })}\n`);
      }, 120_000);
    }
  }
  it("a company that makes its first call as four companies begin to flood", async () => {
    const parser = pool();
    await answerOf(validateOffLoop("select 1 as one", OPTIONS, parser, "warm"));
    let going = true;
    const floods = Array.from({ length: 4 }, (_, company) => Array.from({ length: 3 }, async () => { while (going) await answerOf(validateOffLoop(MEMORY_KILLER, OPTIONS, parser, `flood-${company}`)); })).flat();
    const started = performance.now();
    const answer = await answerOf(validateOffLoop(ORDINARY, OPTIONS, parser, "new"));
    process.stderr.write(`${JSON.stringify({ setup: "new company", answer: answer.slice(0, 40), ms: Math.round(performance.now() - started) })}\n`);
    going = false;
    await Promise.all(floods);
  }, 60_000);
});

describe("a statement that runs into a thread's limit", () => {
  it("is invalid when it runs out of memory, which it does again whatever the load, saying to shorten it", async () => {
    const parser = pool({ timeLimitMs: 20_000 });
    const answer = await answerOf(validateOffLoop(MEMORY_KILLER, OPTIONS, parser, "a"));
    expect(answer).toBe("invalid: sql_select could not read the statement within 96 MB of memory and gave up. It is too involved for sql_select: write fewer subqueries inside conditions, shorter lists inside them, and less nesting, or split it into several statements");
    expect(parser.counters.overMemory).toBe(1);
  }, 30_000);

  it("is invalid when it runs out of time: the slowest statement the bounds admit takes a fifteenth of the limit", async () => {
    const parser = pool(TIME_FIRST);
    const answer = await answerOf(validateOffLoop(MEMORY_KILLER, OPTIONS, parser, "a"));
    expect(answer).toBe("invalid: sql_select could not read the statement within 300 ms and gave up. It is too involved for sql_select: write fewer subqueries inside conditions, shorter lists inside them, and less nesting, or split it into several statements");
    expect(parser.counters.overTime).toBe(1);
  }, 30_000);
});

describe("a thread that cannot start", () => {
  /** A thread file of the test's own, in a directory of its own, which the test can rewrite. */
  function threadFile(source: string): { url: URL; write(source: string): void } {
    const file = join(mkdtempSync(join(tmpdir(), "kyoube-sql-thread-")), "thread.mjs");
    writeFileSync(file, source);
    return { url: pathToFileURL(file), write: (next) => writeFileSync(file, next) };
  }

  for (const [kind, source] of [["is missing", undefined], ["throws as it loads", "throw new Error('cannot load');"]] as const) {
    it(`${kind}: every call fails closed at once, it is logged once, and it is tried again after a pause, not at every call`, async () => {
      const file = threadFile(source ?? "");
      const entry = source === undefined ? new URL("missing.mjs", file.url) : file.url;
      const logged: string[] = [];
      const parser = pool({ entry, log: (message) => logged.push(message) });
      const answers: string[] = [];
      const until = performance.now() + 2_000;
      while (performance.now() < until) {
        const started = performance.now();
        answers.push(await answerOf(validateOffLoop(ORDINARY, OPTIONS, parser, "a")));
        expect(performance.now() - started).toBeLessThan(within(1_000));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(answers.length).toBeGreaterThan(20);
      expect(new Set(answers)).toEqual(new Set(["provider_unavailable: sql_select could not start reading the statement just now; try again in a moment"]));
      // The first start, and at most one more after the first pause of a second: the review counted 223 to 235 in 2 s.
      expect(parser.counters.threads).toBeLessThanOrEqual(3);
      expect(logged.filter((line) => /cannot start its validator's thread/.test(line))).toHaveLength(1);
    }, 30_000);
  }

  it("starts again once the thread can, after the pause, and says so", async () => {
    const file = threadFile("throw new Error('cannot load');");
    const logged: string[] = [];
    const parser = pool({ entry: file.url, log: (message) => logged.push(message) });
    expect(await answerOf(validateOffLoop(ORDINARY, OPTIONS, parser, "a"))).toMatch(/^provider_unavailable: sql_select could not start/);
    // The thread's file as the tests bundle it, from here on.
    file.write(`import ${JSON.stringify(inject("sqlThreadEntry"))};\n`);
    let answer = "";
    const until = performance.now() + 5_000;
    while (performance.now() < until && answer !== "accepted") {
      answer = await answerOf(validateOffLoop(ORDINARY, OPTIONS, parser, "a"));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(answer).toBe("accepted");
    expect(logged.some((line) => /starts again/.test(line))).toBe(true);
  }, 30_000);
});
