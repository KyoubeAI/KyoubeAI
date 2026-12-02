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
 * How. One thread (src/data/sql-parse-thread.mjs) parses one statement at a time. The statement
 * goes to it as text and the tree comes back as plain data. A parse that is not back within
 * PARSE_TIME_LIMIT_MS, or that outgrows PARSE_HEAP_MB, ends with the thread: the thread is
 * terminated, the call is answered with the retryable `provider_unavailable` (the limit is in
 * time, and a busy machine can be why), saying what to simplify if it happens again, and a new
 * thread is started for the calls that wait. Calls wait by company in turn, so one company's
 * statements do not stand in front of another's for more than one parse; and a call that has
 * waited PARSE_WAIT_LIMIT_MS is answered busy instead of parsed late.
 *
 * What the event loop does itself for a statement is then linear in its length: the pre-lexer and
 * the structure count before the parse, and after it taking the tree over from the thread and
 * walking it for the validator's rules (tests/integration/sql-parse-limits.spec.ts measures all
 * of it against a stated figure).
 */

/**
 * How long one parse may take, in ms. The slowest statement the structure bounds admit that was
 * found (tests/unit/sql-parse-cost.spec.ts) takes the parser about 90 ms on the machine this was
 * measured on, an ordinary statement 1 to 5 ms; this leaves room for a machine several times
 * slower or busy.
 */
export const PARSE_TIME_LIMIT_MS = 400;
/** The thread's heap, in MB (old generation; the young one is 16 MB more). The parser at rest uses about 10 MB, and about 40 MB more for the largest admitted statement. */
export const PARSE_HEAP_MB = 96;
/** How long a call waits for the thread before it is answered busy, in ms. */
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

export class SqlParsePool {
  readonly counters: ParseCounters = { parsed: 0, overTime: 0, overMemory: 0, waitedOut: 0, threads: 0 };
  private worker: Worker | undefined;
  private ready = false;
  /** Waiting calls by turn (a company's id), in the order the turns came. */
  private readonly waiting = new Map<string, Job[]>();
  private active: { job: Job; timer: ReturnType<typeof setTimeout> } | undefined;
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 1;
  private lastTurn: string | undefined;
  private closed = false;
  private logged = false;

  constructor(private readonly options: SqlParsePoolOptions = {}) {}

  private get timeLimit(): number { return this.options.timeLimitMs ?? PARSE_TIME_LIMIT_MS; }

  /** Parses `sql` off the event loop. `turn` says whose call it is: calls of different turns take turns. Rejects with a DataError. */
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

  /** Ends the thread. Calls that wait or run are answered unavailable. */
  async close(): Promise<void> {
    this.closed = true;
    const failed = UNAVAILABLE(new Error("the parse pool was closed"));
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active.job.reject(failed);
      this.active = undefined;
    }
    for (const queue of this.waiting.values()) for (const job of queue) { clearTimeout(job.waitTimer); job.reject(failed); }
    this.waiting.clear();
    await this.stop();
  }

  private async stop(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    this.ready = false;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = undefined;
    if (worker) {
      worker.removeAllListeners();
      await worker.terminate().catch(() => {});
    }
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
    this.worker = worker;
    this.ready = false;
    this.counters.threads += 1;
    // The thread is the plugin's own and must not keep its process alive.
    worker.unref();
    this.startTimer = setTimeout(() => { if (this.worker === worker && !this.ready) void this.lost(worker, UNAVAILABLE(new Error("the parse thread did not start in time"))); }, START_LIMIT_MS);
    this.startTimer.unref();
    worker.on("message", (message: { ready?: boolean; id?: number; ast?: Statement[]; comments?: PGComment[]; error?: string; tooDeep?: boolean }) => {
      if (this.worker !== worker) return;
      if (message.ready) {
        this.ready = true;
        if (this.startTimer) clearTimeout(this.startTimer);
        this.startTimer = undefined;
        this.next();
        return;
      }
      const active = this.active;
      if (!active || active.job.id !== message.id) return;
      clearTimeout(active.timer);
      this.active = undefined;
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
      if (this.worker !== worker) return;
      const memory = error.code === "ERR_WORKER_OUT_OF_MEMORY";
      if (memory) this.counters.overMemory += 1;
      void this.lost(worker, memory ? TOO_LARGE() : UNAVAILABLE(error));
    });
    worker.on("exit", () => {
      if (this.worker === worker) void this.lost(worker, UNAVAILABLE(new Error("the parse thread ended")));
    });
  }

  /** The thread is gone or must go: the call it was parsing for gets `answer`, and the others a new thread. */
  private async lost(worker: Worker, answer: DataError): Promise<void> {
    if (this.worker !== worker) return;
    const active = this.active;
    this.active = undefined;
    if (active) clearTimeout(active.timer);
    await this.stop();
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
    if (this.closed || this.active || this.waiting.size === 0) return;
    if (!this.worker) {
      this.start();
      return;
    }
    if (!this.ready) return;
    // The first call of the turn that has waited longest, but not the turn served last while another waits:
    // so a caller whose statements keep coming stands in front of another caller for one parse at most.
    let chosen: [string, Job[]] | undefined;
    for (const entry of this.waiting) {
      chosen ??= entry;
      if (entry[0] !== this.lastTurn) {
        chosen = entry;
        break;
      }
    }
    const [turn, queue] = chosen!;
    this.lastTurn = turn;
    const job = queue.shift()!;
    this.waiting.delete(turn);
    if (queue.length > 0) this.waiting.set(turn, queue);
    clearTimeout(job.waitTimer);
    const worker = this.worker;
    const timer = setTimeout(() => {
      if (this.active?.job !== job) return;
      this.counters.overTime += 1;
      void this.lost(worker, TOO_SLOW(this.timeLimit));
    }, this.timeLimit);
    this.active = { job, timer };
    worker.postMessage({ id: job.id, sql: job.sql });
  }
}

let shared: SqlParsePool | undefined;
/** The process's one pool, started at the first statement. `log` is taken from the first caller that gives one. */
export function sharedSqlParsePool(log?: SqlParsePoolOptions["log"]): SqlParsePool {
  shared ??= new SqlParsePool({ log });
  return shared;
}
