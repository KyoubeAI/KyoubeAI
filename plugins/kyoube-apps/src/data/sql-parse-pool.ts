import { Worker } from "node:worker_threads";
import type { PGComment, Statement } from "pgsql-ast-parser";
import { DataError } from "./errors.js";

/**
 * Where sql_select's statements are parsed (1.19.0): in a thread of its own, held to a time and a
 * memory limit, so that no statement can hold the plugin's event loop or exhaust its memory
 * through the parser.
 *
 * Why. The plugin serves every company from one event loop, and pgsql-ast-parser's parser is not
 * linear. A list inside a subquery costs the cube of its length; and some inputs it reads two
 * ways, each of which doubles its work, so that twenty copies of `exists (select 1, 1)`, half a
 * kilobyte, take it seconds and gigabytes before it refuses them as ambiguous. In every release up
 * to 1.19.0's last fix that ran on the event loop, five times a call: one 1.7 kB statement stopped
 * every company's calls for 13 to 17 seconds. sql-structure.ts bounds the shapes whose cost is
 * known before anything is parsed; this bounds the rest, whatever it is.
 *
 * How. A thread (src/data/sql-parse-thread.mjs) parses one statement at a time; there are
 * PARSE_THREADS of them at most. The statement goes to it as text and the tree comes back as plain
 * data. A parse that is not back within PARSE_TIME_LIMIT_MS, or that outgrows PARSE_HEAP_MB, ends
 * with its thread: the thread is terminated, the call is answered with the retryable
 * `provider_unavailable` (the limit is in time, and a busy machine can be why), saying what to
 * simplify if it happens again, and a new thread is started for the calls that wait. One company
 * has one statement in a thread at a time and companies take turns, so a company whose statements
 * all run into the limit holds one thread and the others have the other; and a call that has
 * waited PARSE_WAIT_LIMIT_MS is answered busy instead of parsed late.
 *
 * What the event loop does itself for a statement is then linear in its length: the pre-lexer and
 * the structure count before the parse, and after it taking the tree over from the thread and
 * walking it for the validator's rules (tests/integration/sql-parse-limits.spec.ts measures all
 * of it against a stated figure).
 */

/**
 * How long one parse may take, in ms. The slowest statement the structure bounds admit that a
 * sweep of 132 shapes found (tests/unit/sql-parse-cost.spec.ts) takes the parser 65 ms on the
 * machine this was measured on, and 230 ms with twenty other test processes running beside it; an
 * ordinary statement takes 1 to 5 ms. One second leaves room for a machine several times slower
 * or busy, and is what a statement the parser cannot read costs: one thread, off the event loop.
 */
export const PARSE_TIME_LIMIT_MS = 1_000;
/** The thread's heap, in MB (old generation; the young one is 16 MB more). The parser at rest uses about 10 MB, and about 40 MB more for the largest admitted statement. */
export const PARSE_HEAP_MB = 96;
/** How many threads there are at most. One caller's statements are parsed one at a time, so with two a caller whose statements run into the limits leaves a thread free for the others. */
export const PARSE_THREADS = 2;
/** How long a call waits for a thread before it is answered busy, in ms. */
export const PARSE_WAIT_LIMIT_MS = 2_000;
/** How long a new thread may take to load the parser, in ms. */
const START_LIMIT_MS = 10_000;

export interface ParsedText { ast: Statement[]; comments: PGComment[] }

/** What the pool has done in this process, for the operator's log and for tests. */
export interface ParseCounters { parsed: number; overTime: number; overMemory: number; waitedOut: number; threads: number }

interface Job { id: number; sql: string; turn: string; queuedAt: number; resolve(value: ParsedText): void; reject(error: Error): void; waitTimer?: ReturnType<typeof setTimeout> }

const TOO_SLOW = (ms: number): DataError => new DataError(
  "provider_unavailable",
  `sql_select could not read the statement within ${ms} ms and gave up; try again in a moment. If it happens again the statement is too involved for it: write fewer subqueries inside conditions, shorter lists inside them, and less nesting`,
);
const TOO_LARGE = (): DataError => new DataError(
  "provider_unavailable",
  "sql_select ran out of memory reading the statement and gave up; try again in a moment. If it happens again the statement is too involved for it: write fewer subqueries inside conditions, shorter lists inside them, and less nesting",
);
const BUSY = (): DataError => new DataError("provider_unavailable", "sql_select is busy reading other statements just now; try again in a moment");
const UNAVAILABLE = (cause: unknown): DataError => new DataError("provider_unavailable", "sql_select could not start reading the statement just now; try again in a moment", { cause });

export interface SqlParsePoolOptions { timeLimitMs?: number; heapMb?: number; waitLimitMs?: number; log?(message: string, meta?: Record<string, unknown>): void }

interface Thread { worker: Worker; ready: boolean; active?: { job: Job; timer: ReturnType<typeof setTimeout> }; startTimer?: ReturnType<typeof setTimeout> }

export class SqlParsePool {
  readonly counters: ParseCounters = { parsed: 0, overTime: 0, overMemory: 0, waitedOut: 0, threads: 0 };
  private readonly threads: Thread[] = [];
  /** Waiting calls by turn (a company's id), in the order the turns came. */
  private readonly waiting = new Map<string, Job[]>();
  private nextId = 1;
  private lastTurn: string | undefined;
  private closed = false;
  private logged = false;

  constructor(private readonly options: SqlParsePoolOptions = {}) {}

  private get timeLimit(): number { return this.options.timeLimitMs ?? PARSE_TIME_LIMIT_MS; }

  /** Parses `sql` off the event loop. `turn` says whose call it is: one statement of a turn is parsed at a time, and turns take turns. Rejects with a DataError. */
  parse(sql: string, turn: string): Promise<ParsedText> {
    if (this.closed) return Promise.reject(UNAVAILABLE(new Error("the parse pool is closed")));
    return new Promise<ParsedText>((resolve, reject) => {
      const job: Job = { id: this.nextId++, sql, turn, queuedAt: performance.now(), resolve, reject };
      job.waitTimer = setTimeout(() => {
        // Still waiting: withdrawn, so it is not parsed for nobody later.
        const queue = this.waiting.get(turn);
        const at = queue?.indexOf(job) ?? -1;
        if (queue && at >= 0) {
          queue.splice(at, 1);
          if (queue.length === 0) this.waiting.delete(turn);
          this.counters.waitedOut += 1;
          reject(BUSY());
        }
      }, this.options.waitLimitMs ?? PARSE_WAIT_LIMIT_MS);
      const queue = this.waiting.get(turn);
      if (queue) queue.push(job);
      else this.waiting.set(turn, [job]);
      this.next();
    });
  }

  /** Ends the threads. Calls that wait or run are answered unavailable. */
  async close(): Promise<void> {
    this.closed = true;
    const failed = UNAVAILABLE(new Error("the parse pool was closed"));
    for (const queue of this.waiting.values()) for (const job of queue) { clearTimeout(job.waitTimer); job.reject(failed); }
    this.waiting.clear();
    await Promise.all(this.threads.splice(0).map((thread) => {
      if (thread.active) {
        clearTimeout(thread.active.timer);
        thread.active.job.reject(failed);
      }
      return this.stop(thread);
    }));
  }

  private async stop(thread: Thread): Promise<void> {
    const at = this.threads.indexOf(thread);
    if (at >= 0) this.threads.splice(at, 1);
    if (thread.startTimer) clearTimeout(thread.startTimer);
    thread.worker.removeAllListeners();
    // It may still report running out of memory on its way out: heard, so that it is no uncaught error of the process's.
    thread.worker.on("error", () => {});
    await thread.worker.terminate().catch(() => {});
  }

  private start(): void {
    const heap = this.options.heapMb ?? PARSE_HEAP_MB;
    let worker: Worker;
    try {
      worker = new Worker(new URL("./sql-parse-thread.mjs", import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: heap, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 } });
    } catch (error) {
      this.fail(UNAVAILABLE(error));
      return;
    }
    const thread: Thread = { worker, ready: false };
    this.threads.push(thread);
    this.counters.threads += 1;
    // The thread is the plugin's own and must not keep its process alive.
    worker.unref();
    thread.startTimer = setTimeout(() => { if (!thread.ready) this.lost(thread, UNAVAILABLE(new Error("the parse thread did not start in time"))); }, START_LIMIT_MS);
    thread.startTimer.unref();
    worker.on("message", (message: { ready?: boolean; id?: number; ast?: Statement[]; comments?: PGComment[]; error?: string; tooDeep?: boolean }) => {
      if (!this.threads.includes(thread)) return;
      if (message.ready) {
        thread.ready = true;
        if (thread.startTimer) clearTimeout(thread.startTimer);
        thread.startTimer = undefined;
        this.next();
        return;
      }
      const active = thread.active;
      if (!active || active.job.id !== message.id) return;
      clearTimeout(active.timer);
      thread.active = undefined;
      this.counters.parsed += 1;
      if (message.error !== undefined) {
        active.job.reject(message.tooDeep
          ? new DataError("invalid", "the statement nests or chains too deep for sql_select to read; write it with fewer operators in one chain and less nesting")
          : new DataError("invalid", `sql could not be parsed: ${message.error}`));
      } else {
        active.job.resolve({ ast: message.ast ?? [], comments: message.comments ?? [] });
      }
      this.next();
    });
    worker.on("error", (error: Error & { code?: string }) => {
      const memory = error.code === "ERR_WORKER_OUT_OF_MEMORY";
      if (memory && this.threads.includes(thread)) this.counters.overMemory += 1;
      this.lost(thread, memory ? TOO_LARGE() : UNAVAILABLE(error));
    });
    worker.on("exit", () => {
      this.lost(thread, UNAVAILABLE(new Error("the parse thread ended")));
    });
  }

  /**
   * A thread is gone or must go: the call it was parsing for gets `answer` at once, and the others a
   * new thread. Nothing here waits for the old thread to end: it is told to, and is no longer the
   * pool's; if it is slow to die (deep in a collection of garbage), its heap limit still holds it.
   */
  private lost(thread: Thread, answer: DataError): void {
    if (!this.threads.includes(thread)) return;
    const active = thread.active;
    thread.active = undefined;
    if (active) clearTimeout(active.timer);
    void this.stop(thread);
    if (active) {
      if (!this.logged && this.options.log) {
        this.logged = true;
        this.options.log("sql_select gave up reading a statement that took its parser too long or too much memory; it did not run, and the parser was restarted", { reason: answer.message.slice(0, 60) });
      }
      active.job.reject(answer);
    }
    if (!this.closed) this.next();
  }

  /** Every waiting call fails: there is no thread to be had. */
  private fail(error: DataError): void {
    for (const queue of this.waiting.values()) for (const job of queue) { clearTimeout(job.waitTimer); job.reject(error); }
    this.waiting.clear();
  }

  private next(): void {
    for (;;) {
      if (this.closed || this.waiting.size === 0) return;
      // The first call of the turn that has waited longest, among the turns that have no statement in a thread
      // now; and not the turn served last while another waits. So one caller holds one thread at most, and its
      // statements stand in front of another caller's for one parse at most.
      const busy = new Set(this.threads.map((thread) => thread.active?.job.turn));
      let chosen: [string, Job[]] | undefined;
      for (const entry of this.waiting) {
        if (busy.has(entry[0])) continue;
        chosen ??= entry;
        if (entry[0] !== this.lastTurn) {
          chosen = entry;
          break;
        }
      }
      if (!chosen) return;
      const thread = this.threads.find((each) => each.ready && !each.active);
      if (!thread) {
        // A new thread while there is room; else the call waits for one to come free.
        if (this.threads.length < PARSE_THREADS) this.start();
        return;
      }
      const [turn, queue] = chosen;
      this.lastTurn = turn;
      const job = queue.shift()!;
      this.waiting.delete(turn);
      if (queue.length > 0) this.waiting.set(turn, queue);
      clearTimeout(job.waitTimer);
      const timer = setTimeout(() => {
        if (thread.active?.job !== job) return;
        this.counters.overTime += 1;
        this.lost(thread, TOO_SLOW(this.timeLimit));
      }, this.timeLimit);
      thread.active = { job, timer };
      thread.worker.postMessage({ id: job.id, sql: job.sql });
    }
  }
}

let shared: SqlParsePool | undefined;
/** The process's one pool, started at the first statement. `log` is taken from the first caller that gives one. */
export function sharedSqlParsePool(log?: SqlParsePoolOptions["log"]): SqlParsePool {
  shared ??= new SqlParsePool({ log });
  return shared;
}
