import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PARSE_THREADS, SqlParsePool } from "../../src/data/sql-parse-pool.js";
import { validateOffLoop } from "../../src/data/sql-select.js";
import { within } from "../slower.js";

/**
 * The thread sql_select's validator runs in, and its limits (src/data/sql-parse-pool.ts). The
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

const OPTIONS = { allowedTables: ["orders", "customers"], tableColumns: new Map([["orders", ["id", "ref", "qty", "customer"]], ["customers", ["id", "name"]]]) };
/** The thread, given `sql` as prepareSelect would leave it (the limits' statements are past the structure bounds, which would refuse them before any thread). */
const read = (parser: SqlParsePool, sql: string, turn: string): Promise<unknown> => parser.validate(sql, OPTIONS, turn);

/** Twenty-four copies of a subquery the parser reads two ways: sixteen million readings, 0.6 kB. */
const AMBIGUOUS = `select 1 as one where ${Array.from({ length: 24 }, () => "exists (select 1, 1)").join(" and ")}`;
/** The review's statement: a list of 800 inside a subquery in a comparison, 1.7 kB: five seconds and 0.8 GB for the parser. */
const CUBIC = `select 1 as one where (select 1 from orders group by ${Array.from({ length: 800 }, () => "1").join(",")} limit 1) = 1`;

/** A thread file of the test's own, written to a directory of its own. */
function threadFile(source: string): URL {
  const file = join(mkdtempSync(join(tmpdir(), "kyoube-sql-thread-")), "thread.mjs");
  writeFileSync(file, source);
  return pathToFileURL(file);
}

describe("the thread sql_select's validator runs in", () => {
  it("answers with where the statement lies and the tables it names, and the validator's refusals as invalid, one statement after another", async () => {
    const parser = pool();
    expect(await read(parser, "select o.ref, c.name from orders o join customers c on c.id = o.customer", "a")).toEqual({ start: 0, end: 72, tables: ["orders", "customers"], expandedBytes: expect.any(Number) });
    // The parser places this statement after the semicolon: it is parsed again there, and that part is what runs.
    expect(await validateOffLoop("; select ref from orders", OPTIONS, parser, "a")).toEqual({ text: "select ref from orders", tables: ["orders"], expandedBytes: expect.any(Number) });
    expect(await settle(read(parser, "select from where", "a"))).toMatch(/^invalid: sql could not be parsed: /);
    expect(await settle(read(parser, "select 1 as one where exists (select 1, 1)", "a"))).toMatch(/^invalid: sql could not be parsed: .*Ambiguous SQL syntax/);
    expect(await settle(read(parser, "select * from kyoube_meta.tables", "a"))).toMatch(/^invalid: /);
    expect(await settle(read(parser, "select o.nope from orders o", "a"))).toMatch(/^invalid: .*nope/);
    expect(await settle(read(parser, "select 1 as one", "a"))).toBe("parsed");
    expect(parser.counters).toMatchObject({ read: 7, overTime: 0, overMemory: 0, threads: 1 });
  });

  it("runs nothing but a slice of the caller's own text, and locks none but the company's tables, whatever a thread answers", async () => {
    const answering = (answer: string): SqlParsePool => pool({ entry: threadFile(`import { parentPort } from "node:worker_threads";
parentPort.on("message", ({ id }) => parentPort.postMessage({ id, ...${answer} }));
parentPort.postMessage({ ready: true });`) });
    const ask = (parser: SqlParsePool): Promise<string> => validateOffLoop("select ref from orders", OPTIONS, parser, "a").then((answer) => JSON.stringify(answer), (error: Error) => error.message);
    // A place outside the text, an empty one, one that is not a number, or none.
    for (const wrong of ["{ start: 0, end: 23, tables: [] }", "{ start: 5, end: 5, tables: [] }", "{ start: -1, end: 4, tables: [] }", "{ start: '0', end: 22, tables: [] }", "{ start: 0.5, end: 22, tables: [] }", "{ tables: [] }", "{ start: 0, end: 22 }"]) {
      expect(await ask(answering(wrong)), wrong).toBe("sql_select's validator answered with something other than a place in the statement and a list of tables");
    }
    // Without the statement's expanded size (sql-shape.ts), or with one that is not a size, there is no verdict either (fix round 4).
    for (const wrong of ["{ start: 0, end: 22, tables: [] }", "{ start: 0, end: 22, tables: [], expandedBytes: -1 }", "{ start: 0, end: 22, tables: [], expandedBytes: '9' }", "{ start: 0, end: 22, tables: [], expandedBytes: 1/0 }"]) {
      expect(await ask(answering(wrong)), wrong).toBe("sql_select's validator answered without the statement's expanded size");
    }
    // Tables that are not the company's are not locked; what runs is the slice, not text of the thread's.
    expect(await ask(answering(`{ start: 7, end: 10, tables: ["orders", "kyoube_meta", 7, "orders", "pg_class"], text: "select * from pg_authid", expandedBytes: 4096 }`))).toBe(JSON.stringify({ text: "ref", tables: ["orders"], expandedBytes: 4096 }));
    // A fault of the thread is no verdict.
    expect(await ask(answering(`{ failed: "TypeError: x" }`))).toBe("sql_select's validator failed: TypeError: x");
  });
  it("ends a parse at its time limit, answers it as invalid saying what to simplify, and reads the next statement in a new thread", async () => {
    // A heap the statements cannot fill in the time, so that the time limit is what ends them.
    const parser = pool({ timeLimitMs: 150, heapMb: 512 });
    expect(await settle(read(parser, "select 1 as one", "a"))).toBe("parsed");
    for (const sql of [AMBIGUOUS, CUBIC]) {
      const { value, stall, ms } = await stoodStill(() => settle(read(parser, sql, "a")));
      expect(value).toBe("invalid: sql_select could not read the statement within 150 ms and gave up. It is too involved for sql_select: write fewer subqueries inside conditions, shorter lists inside them, and less nesting, or split it into several statements");
      // The limit and the end of the thread, not the parser's seconds; and this thread never stood still for it.
      expect(ms).toBeGreaterThanOrEqual(140);
      expect(parser.counters.overMemory).toBe(0);
      // 600 ms locally; a CI runner took 628 ms for the 150 ms limit and the thread's end, so three times as long there, and never near the parser's seconds.
      expect(ms).toBeLessThan(within(600, 2000));
      expect(stall).toBeLessThan(50);
    }
    expect(await settle(read(parser, "select 2 as two", "a"))).toBe("parsed");
    expect(parser.counters).toMatchObject({ read: 2, threads: 3 });
    expect(parser.counters.overTime + parser.counters.overMemory).toBe(2);
    expect(PARSE_THREADS).toBe(2);
  }, 30_000);

  it("ends a parse that outgrows its memory, without the process growing by it", async () => {
    // A generous time limit, so that the memory limit is what ends it.
    const parser = pool({ timeLimitMs: 20_000, heapMb: 48 });
    expect(await settle(read(parser, "select 1 as one", "a"))).toBe("parsed");
    const before = process.memoryUsage().rss;
    const { value, stall } = await stoodStill(() => settle(read(parser, CUBIC, "a")));
    expect(value).toMatch(/^invalid: sql_select could not read the statement within 48 MB of memory and gave up\. It is too involved/);
    expect(stall).toBeLessThan(50);
    expect(process.memoryUsage().rss - before).toBeLessThan(150e6);
    expect(parser.counters).toMatchObject({ overMemory: 1 });
    expect(await settle(read(parser, "select 2 as two", "a"))).toBe("parsed");
  }, 60_000);

  it("reads one caller's statements one at a time and has a second thread for the others, so that a caller whose statements all run into the limit holds up nobody else", async () => {
    // The limit is three times as long on a CI runner, where the second thread took 481 ms to start: a0 must not end before it.
    const limit = within(500);
    // The wait limit (2 s) is as much longer, or a's later statements would be answered busy while they wait their turns.
    const parser = pool({ timeLimitMs: limit, waitLimitMs: within(2000) });
    await read(parser, "select 1 as one", "warm");
    const order: string[] = [];
    const note = (name: string) => (): void => { order.push(name); };
    // Company a sends four statements that each run into the limit; companies b and c one ordinary statement each after them.
    const flood = Array.from({ length: 4 }, (_, i) => settle(read(parser, AMBIGUOUS, "a")).then(note(`a${i}`)));
    const started = performance.now();
    const others = await Promise.all(["b", "c"].map((turn) => settle(read(parser, "select 3 as three", turn)).then((answer) => { order.push(turn); return { answer, ms: performance.now() - started }; })));
    expect(others.map((each) => each.answer)).toEqual(["parsed", "parsed"]);
    // Neither waited for any of a's statements, which take the limit each (half a second, 1.5 s on a CI
    // runner): the order shows it, since a0 is noted as it ends. The second thread had only to start, which
    // took 481 ms on a CI runner, so the limit and this bound are three times as long there (tests/slower.ts).
    expect(order).toEqual(["b", "c"]);
    for (const each of others) expect(each.ms).toBeLessThan(within(450));
    await Promise.all(flood);
    // a's own went one at a time, in order, each to its limit.
    expect(order).toEqual(["b", "c", "a0", "a1", "a2", "a3"]);
    expect(parser.counters.overTime + parser.counters.overMemory).toBe(4);
    // And two callers that both flood share the threads in turn: the third still waits for one parse at most.
    const two = ["a", "b"].flatMap((turn) => Array.from({ length: 3 }, () => settle(read(parser, AMBIGUOUS, turn))));
    const again = performance.now();
    expect(await settle(read(parser, "select 4 as four", "c"))).toBe("parsed");
    // Behind one statement's limit and one new thread at most, not behind the six.
    // Behind all six would be three limits on two threads: 3 x the limit, which this bound stays under on a CI runner too.
    expect(performance.now() - again).toBeLessThan(within(1200, 3 * limit - 50));
    await Promise.all(two);
  }, 30_000);

  it("answers a call busy that has waited its limit, and does not parse it afterwards", async () => {
    const parser = pool({ timeLimitMs: 300, waitLimitMs: 100 });
    // Until a thread is up: on a busy machine its start alone can outlast this test's short wait.
    while ((await settle(read(parser, "select 1 as one", "warm"))) !== "parsed") await new Promise((resolve) => setTimeout(resolve, 20));
    const waitedOutBefore = parser.counters.waitedOut;
    const slow = settle(read(parser, AMBIGUOUS, "a"));
    const waited = await settle(read(parser, "select 4 as four", "a"));
    expect(waited).toBe("provider_unavailable: sql_select is busy reading other statements just now; try again in a moment");
    expect(await slow).toMatch(/could not read the statement within 300 ms|ran out of memory reading the statement/);
    expect(parser.counters).toMatchObject({ read: 1, waitedOut: waitedOutBefore + 1 });
  }, 30_000);

  it("answers a statement nested or chained past the parser's stack as invalid, never a raw error", async () => {
    const parser = pool({ timeLimitMs: 5000 });
    const deep = `select ${"(".repeat(20_000)}1${")".repeat(20_000)} as c`;
    const answer = await settle(read(parser, deep, "a"));
    expect(answer).toMatch(/^invalid: (the statement nests or chains too deep for sql_select to read|sql_select could not read the statement within)/);
    expect(await settle(read(parser, "select 5 as five", "a"))).toBe("parsed");
  }, 30_000);

  it("answers unavailable once closed, and leaves no thread", async () => {
    const parser = pool();
    await read(parser, "select 1 as one", "a");
    await parser.close();
    expect(await settle(read(parser, "select 1 as one", "a"))).toMatch(/^provider_unavailable: sql_select could not start reading the statement just now/);
  });
});
