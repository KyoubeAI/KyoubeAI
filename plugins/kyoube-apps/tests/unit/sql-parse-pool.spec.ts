import { isDeepStrictEqual } from "node:util";
import { parseWithComments } from "pgsql-ast-parser";
import { afterEach, describe, expect, it } from "vitest";
import { PARSE_THREADS, SqlParsePool } from "../../src/data/sql-parse-pool.js";

/**
 * The thread sql_select's parser runs in, and its limits (src/data/sql-parse-pool.ts). The
 * statements here are ones the parser is slow on by its own nature; the limits must end each
 * without the test's own thread, which stands for the plugin's event loop, standing still.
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

/** The longest this thread stood still while `work` ran, in ms. */
async function stoodStill<T>(work: () => Promise<T>): Promise<{ value: T; stall: number; ms: number }> {
  let last = performance.now();
  let stall = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    stall = Math.max(stall, now - last - 2);
    last = now;
  }, 2);
  const started = performance.now();
  try {
    const value = await work();
    return { value, stall, ms: performance.now() - started };
  } finally {
    clearInterval(tick);
  }
}
const settle = async (promise: Promise<unknown>): Promise<string> => promise.then(() => "parsed", (error: Error & { code?: string }) => error.message);

/** Twenty-four copies of a subquery the parser reads two ways: sixteen million readings, 0.6 kB. */
const AMBIGUOUS = `select 1 as one where ${Array.from({ length: 24 }, () => "exists (select 1, 1)").join(" and ")}`;
/** The review's statement: a list of 800 inside a subquery in a comparison, 1.7 kB: five seconds and 0.8 GB for the parser. */
const CUBIC = `select 1 as one where (select 1 from orders group by ${Array.from({ length: 800 }, () => "1").join(",")} limit 1) = 1`;

describe("the thread sql_select's parser runs in", () => {
  it("gives back the tree the parser builds, as plain data, for one statement after another", async () => {
    const parser = pool();
    for (const sql of ["select 1 as one", "select a.x, count(*) from t a join u b on a.id = b.id where a.x in (1, 2) group by a.x order by 2 desc limit 10", "with w as (select 1 as n) select n from w union all select 2"]) {
      const here = parseWithComments(sql, { locationTracking: true });
      const there = await parser.parse(sql, "a");
      // The same tree, own properties and all (the parser hangs some on its arrays): what comes over is a structured clone.
      expect(isDeepStrictEqual(there.ast, here.ast)).toBe(true);
      expect(there.comments).toEqual(here.comments);
    }
    expect(parser.counters).toMatchObject({ parsed: 3, overTime: 0, overMemory: 0, threads: 1 });
  });

  it("answers the parser's own refusal as the tool's invalid", async () => {
    const parser = pool();
    expect(await settle(parser.parse("select from where", "a"))).toMatch(/^invalid: sql could not be parsed: /);
    expect(await settle(parser.parse("select 1 as one where exists (select 1, 1)", "a"))).toMatch(/^invalid: sql could not be parsed: .*Ambiguous SQL syntax/);
    expect(await settle(parser.parse("select 1 as one", "a"))).toBe("parsed");
  });

  it("ends a parse at its time limit, answers it as retryable saying what to simplify, and reads the next statement in a new thread", async () => {
    // A heap the statements cannot fill in the time, so that the time limit is what ends them.
    const parser = pool({ timeLimitMs: 150, heapMb: 512 });
    expect(await settle(parser.parse("select 1 as one", "a"))).toBe("parsed");
    for (const sql of [AMBIGUOUS, CUBIC]) {
      const { value, stall, ms } = await stoodStill(() => settle(parser.parse(sql, "a")));
      expect(value).toBe("provider_unavailable: sql_select could not read the statement within 150 ms and gave up; try again in a moment. If it happens again the statement is too involved for it: write fewer subqueries inside conditions, shorter lists inside them, and less nesting");
      // The limit and the end of the thread, not the parser's seconds; and this thread never stood still for it.
      expect(ms).toBeGreaterThanOrEqual(140);
      expect(parser.counters.overMemory).toBe(0);
      expect(ms).toBeLessThan(600);
      expect(stall).toBeLessThan(50);
    }
    expect(await settle(parser.parse("select 2 as two", "a"))).toBe("parsed");
    expect(parser.counters).toMatchObject({ parsed: 2, threads: 3 });
    expect(parser.counters.overTime + parser.counters.overMemory).toBe(2);
    expect(PARSE_THREADS).toBe(2);
  }, 30_000);

  it("ends a parse that outgrows its memory, without the process growing by it", async () => {
    // A generous time limit, so that the memory limit is what ends it.
    const parser = pool({ timeLimitMs: 20_000, heapMb: 48 });
    expect(await settle(parser.parse("select 1 as one", "a"))).toBe("parsed");
    const before = process.memoryUsage().rss;
    const { value, stall } = await stoodStill(() => settle(parser.parse(CUBIC, "a")));
    expect(value).toMatch(/^provider_unavailable: sql_select ran out of memory reading the statement and gave up; try again in a moment\. If it happens again/);
    expect(stall).toBeLessThan(50);
    expect(process.memoryUsage().rss - before).toBeLessThan(150e6);
    expect(parser.counters).toMatchObject({ overMemory: 1 });
    expect(await settle(parser.parse("select 2 as two", "a"))).toBe("parsed");
  }, 60_000);

  it("reads one caller's statements one at a time and has a second thread for the others, so that a caller whose statements all run into the limit holds up nobody else", async () => {
    const parser = pool({ timeLimitMs: 500 });
    await parser.parse("select 1 as one", "warm");
    const order: string[] = [];
    const note = (name: string) => (): void => { order.push(name); };
    // Company a sends four statements that each run into the limit; companies b and c one ordinary statement each after them.
    const flood = Array.from({ length: 4 }, (_, i) => settle(parser.parse(AMBIGUOUS, "a")).then(note(`a${i}`)));
    const started = performance.now();
    const others = await Promise.all(["b", "c"].map((turn) => settle(parser.parse("select 3 as three", turn)).then((answer) => { order.push(turn); return { answer, ms: performance.now() - started }; })));
    expect(others.map((each) => each.answer)).toEqual(["parsed", "parsed"]);
    // Neither waited for any of a's statements, which take half a second each: the second thread had only to start.
    expect(order).toEqual(["b", "c"]);
    for (const each of others) expect(each.ms).toBeLessThan(450);
    await Promise.all(flood);
    // a's own went one at a time, in order, each to its limit.
    expect(order).toEqual(["b", "c", "a0", "a1", "a2", "a3"]);
    expect(parser.counters.overTime + parser.counters.overMemory).toBe(4);
    // And two callers that both flood share the threads in turn: the third still waits for one parse at most.
    const two = ["a", "b"].flatMap((turn) => Array.from({ length: 3 }, () => settle(parser.parse(AMBIGUOUS, turn))));
    const again = performance.now();
    expect(await settle(parser.parse("select 4 as four", "c"))).toBe("parsed");
    // Behind one statement's limit and one new thread at most, not behind the six.
    expect(performance.now() - again).toBeLessThan(1200);
    await Promise.all(two);
  }, 30_000);

  it("answers a call busy that has waited its limit, and does not parse it afterwards", async () => {
    const parser = pool({ timeLimitMs: 300, waitLimitMs: 100 });
    // Until a thread is up: on a busy machine its start alone can outlast this test's short wait.
    while ((await settle(parser.parse("select 1 as one", "warm"))) !== "parsed") await new Promise((resolve) => setTimeout(resolve, 20));
    const waitedOutBefore = parser.counters.waitedOut;
    const slow = settle(parser.parse(AMBIGUOUS, "a"));
    const waited = await settle(parser.parse("select 4 as four", "a"));
    expect(waited).toBe("provider_unavailable: sql_select is busy reading other statements just now; try again in a moment");
    expect(await slow).toMatch(/could not read the statement within 300 ms|ran out of memory reading the statement/);
    expect(parser.counters).toMatchObject({ parsed: 1, waitedOut: waitedOutBefore + 1 });
  }, 30_000);

  it("answers a statement nested or chained past the parser's stack as invalid, never a raw error", async () => {
    const parser = pool({ timeLimitMs: 5000 });
    const deep = `select ${"(".repeat(20_000)}1${")".repeat(20_000)} as c`;
    const answer = await settle(parser.parse(deep, "a"));
    expect(answer).toMatch(/^(invalid: the statement nests or chains too deep for sql_select to read|provider_unavailable: sql_select (could not read the statement within|ran out of memory))/);
    expect(await settle(parser.parse("select 5 as five", "a"))).toBe("parsed");
  }, 30_000);

  it("answers unavailable once closed, and leaves no thread", async () => {
    const parser = pool();
    await parser.parse("select 1 as one", "a");
    await parser.close();
    expect(await settle(parser.parse("select 1 as one", "a"))).toMatch(/^provider_unavailable: sql_select could not start reading the statement just now/);
  });
});
