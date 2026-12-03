import { Worker } from "node:worker_threads";
import { DataError } from "./errors.js";
import type { ReadOnlySelectOptions } from "./sql-select.js";

/**
 * Where sql_select's statements are read (1.19.0): in threads of their own, held to a time and a
 * memory limit, so that nothing the validator does with a statement beyond one pass over its text
 * can hold the plugin's event loop or exhaust its memory.
 *
 * Why. The plugin serves every company from one event loop, and pgsql-ast-parser's parser is not
 * linear. A list inside a subquery costs the cube of its length; and some inputs it reads two
 * ways, each of which doubles its work, so that twenty copies of `exists (select 1, 1)`, half a
 * kilobyte, take it seconds and gigabytes before it refuses them as ambiguous. In every release up
 * to 1.19.0's last fix that ran on the event loop, five times a call: one 1.7 kB statement stopped
 * every company's calls for 13 to 17 seconds. And the validator's own walks of the tree were found
 * super-linear twice by reviews (a count that doubled with every nested recursive WITH query held
 * the loop 11.9 s for 2.3 kB). sql-structure.ts bounds the shapes whose cost is known before
 * anything is parsed; this bounds the rest, whatever it is: the event loop makes one pass over the
 * text (sql-select.ts prepareSelect) and hands everything else to a thread.
 *
 * How. A thread (sql-thread.ts) takes a statement's prepared text and the company's tables, parses
 * it, applies every rule over the tree, and answers with where the statement to run lies in the
 * text and the tables to lock, or with the validator's refusal (sql-select.ts validateOffLoop
 * checks the answer). Each reads one statement at a time; there are PARSE_THREADS of them at most.
 * A statement that is not answered within PARSE_TIME_LIMIT_MS, or whose reading outgrows
 * PARSE_HEAP_MB, ends with its thread: the thread is terminated, the statement is refused as
 * `invalid`, saying what to simplify (the heap limit does not depend on load, and the time limit is
 * fifteen times what the slowest statement the bounds admit takes alone), and a new thread is
 * started for the calls that wait.
 *
 * Who waits for whom. One company has one statement in a thread at a time, and companies take
 * turns. A company whose statement ran into a limit, or took longer than SLOW_MS, is kept to the
 * first thread for OVERRUN_PENALTY_MS: the second is for companies that have not, so any number of
 * companies sending statements that cannot be read share one thread among themselves and the rest
 * are read at once (each such company can take the second thread once, with its first statement).
 * A call that has waited PARSE_WAIT_LIMIT_MS is answered busy instead of read late. Inside one
 * company the queue is first come, first served: one member's flood holds up its colleagues.
 *
 * A thread that cannot start (its file missing or failing to load, no memory for it) fails every
 * waiting call closed (`provider_unavailable`) when no other thread is up, is logged once for each
 * run of failures, and is tried again after a pause that doubles from START_BACKOFF_MS up to
 * START_BACKOFF_MAX_MS, not at every call; meanwhile calls are refused at once.
 *
 * What the event loop does itself for a statement is then linear in its length: the pre-lexer, the
 * structure count and the trims (tests/unit/sql-text-scans.spec.ts), and taking back two offsets
 * and a list of table names (tests/unit/sql-parse-cost.spec.ts and
 * tests/integration/sql-parse-limits.spec.ts measure all of it against a stated figure).
 */

/**
 * How long reading one statement may take, in ms: the parse and every rule over the tree. The
 * slowest statement the structure bounds admit that the sweeps found takes 63 ms on the machine
 * this was measured on (tests/unit/sql-parse-cost.spec.ts), and 230 ms with twenty other test
 * processes running beside it; an ordinary statement takes 1 to 5 ms. One second leaves room for a
 * machine several times slower or busy, and is what a statement that cannot be read costs: one
 * thread, off the event loop.
 */
export const PARSE_TIME_LIMIT_MS = 1_000;
/** A thread's heap, in MB (old generation; the young one is 16 MB more). The validator at rest uses about 10 MB, and about 40 MB more for the largest admitted statement. */
export const PARSE_HEAP_MB = 96;
/** How many threads there are at most: one that any company may use, and one for the companies that have not run into a limit lately. */
export const PARSE_THREADS = 2;
/** A statement that took longer than this, in ms, keeps its company to the first thread as one that ran into a limit does: eight times the slowest the bounds admit. */
export const SLOW_MS = 500;
/** How long after its statement ran into a limit, or was slow, a company is kept to the first thread, in ms. */
export const OVERRUN_PENALTY_MS = 60_000;
/** How long after a statement of its was read within the limits a company goes first for the second thread, in ms. */
export const KNOWN_MS = 600_000;
/** How long a call waits for a thread before it is answered busy, in ms. */
export const PARSE_WAIT_LIMIT_MS = 2_000;
/** How long a new thread may take to load the validator, in ms. */
const START_LIMIT_MS = 10_000;
/** The pause after a thread failed to start, in ms: doubled for each failure in a row, up to the maximum. */
export const START_BACKOFF_MS = 1_000;
export const START_BACKOFF_MAX_MS = 30_000;

/** A thread's answer for a statement it accepts, as it came (sql-select.ts validateOffLoop checks it): where the statement to run lies in the prepared text, the tables it names, and its expanded size (sql-shape.ts). */
export interface ThreadVerdict { start: unknown; end: unknown; tables: unknown; expandedBytes: unknown }

/** What the pool has done in this process, for the operator's log and for tests. */
export interface ParseCounters { read: number; overTime: number; overMemory: number; slow: number; waitedOut: number; threads: number; startFailures: number }

interface Job {
  id: number; turn: string; request: { text: string; allowedTables: string[]; tableColumns: Array<[string, string[]]>; parameterBytes: number[] };
  resolve(value: ThreadVerdict): void; reject(error: Error): void; waitTimer?: ReturnType<typeof setTimeout>;
}

const SIMPLIFY = "It is too involved for sql_select: write fewer subqueries inside conditions, shorter lists inside them, and less nesting, or split it into several statements";
const TOO_SLOW = (ms: number): DataError => new DataError("invalid", `sql_select could not read the statement within ${ms} ms and gave up. ${SIMPLIFY}`);
const TOO_LARGE = (mb: number): DataError => new DataError("invalid", `sql_select could not read the statement within ${mb} MB of memory and gave up. ${SIMPLIFY}`);
const BUSY = (): DataError => new DataError("provider_unavailable", "sql_select is busy reading other statements just now; try again in a moment");
const UNAVAILABLE = (cause: unknown): DataError => new DataError("provider_unavailable", "sql_select could not start reading the statement just now; try again in a moment", { cause });

export interface SqlParsePoolOptions {
  timeLimitMs?: number; heapMb?: number; waitLimitMs?: number; penaltyMs?: number; slowMs?: number;
  /** The thread's file, in place of the one the pool starts (a test's: one that cannot start, or answers wrongly). */
  entry?: URL;
  log?(message: string, meta?: Record<string, unknown>): void;
}

/** The file a thread is started from: `sql-parse-thread.mjs` beside the worker bundle, as build.mjs ships it (sql-thread-build.mjs). */
let threadEntry: URL = new URL("./sql-parse-thread.mjs", import.meta.url);
/** For the tests, which run from source and bundle the thread themselves (tests/sql-thread.global.ts). Product code does not call this. */
export function setSqlThreadEntry(entry: URL): void {
  threadEntry = entry;
}

interface Thread { slot: number; worker: Worker; ready: boolean; active?: { job: Job; timer: ReturnType<typeof setTimeout>; startedAt: number }; startTimer?: ReturnType<typeof setTimeout> }

export class SqlParsePool {
  readonly counters: ParseCounters = { read: 0, overTime: 0, overMemory: 0, slow: 0, waitedOut: 0, threads: 0, startFailures: 0 };
  private readonly threads: Thread[] = [];
  /** Waiting calls by turn (a company's id), in the order the turns came. */
  private readonly waiting = new Map<string, Job[]>();
  /** When each turn's statement last ran into a limit or was slow. */
  private readonly penalties = new Map<string, number>();
  /** When a statement of each turn was last read within the limits, quickly: such turns go first for the second thread. */
  private readonly known = new Map<string, number>();
  private nextId = 1;
  private lastTurn: string | undefined;
  private closed = false;
  private loggedOverrun = false;
  /** Failures to start in a row, and when the next start may be tried. */
  private failedStarts = 0;
  private startAfter = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: SqlParsePoolOptions = {}) {}

  private get timeLimit(): number { return this.options.timeLimitMs ?? PARSE_TIME_LIMIT_MS; }
  private get heap(): number { return this.options.heapMb ?? PARSE_HEAP_MB; }

  /** Whether `turn`'s statement ran into a limit, or was slow, within the penalty time: then it may use the first thread only. */
  penalised(turn: string): boolean {
    const at = this.penalties.get(turn);
    if (at === undefined) return false;
    if (performance.now() - at < (this.options.penaltyMs ?? OVERRUN_PENALTY_MS)) return true;
    this.penalties.delete(turn);
    return false;
  }

  /** Whether a statement of `turn`'s was read within the limits lately, and none has run into one since. */
  private isKnown(turn: string): boolean {
    const at = this.known.get(turn);
    if (at === undefined) return false;
    if (performance.now() - at < KNOWN_MS) return true;
    this.known.delete(turn);
    return false;
  }

  /** Keeps `turn` to the first thread for a while, and no longer known. */
  private penalise(turn: string): void {
    this.penalties.set(turn, performance.now());
    this.known.delete(turn);
  }

  /**
   * Has a thread parse `text` (prepareSelect's) and apply the validator's rules for a company with
   * these tables. `turn` says whose call it is: one statement of a turn is read at a time, and turns
   * take turns. Rejects with a DataError: the validator's refusal, a limit, or that no thread is to
   * be had; or with a plain Error when the thread itself failed.
   */
  validate(text: string, options: ReadOnlySelectOptions, turn: string): Promise<ThreadVerdict> {
    if (this.closed) return Promise.reject(UNAVAILABLE(new Error("the parse pool is closed")));
    // No thread could be started a moment ago and none is up: refused at once, not queued behind a start that is not coming.
    if (!this.threads.some((thread) => thread.ready) && performance.now() < this.startAfter) return Promise.reject(UNAVAILABLE(new Error("the validator's thread could not be started")));
    return new Promise<ThreadVerdict>((resolve, reject) => {
      const request = {
        text, allowedTables: [...options.allowedTables], tableColumns: [...(options.tableColumns ?? new Map<string, readonly string[]>())].map(([name, columns]) => [name, [...columns]] as [string, string[]]),
        parameterBytes: [...(options.parameterBytes ?? [])],
      };
      const job: Job = { id: this.nextId++, turn, request, resolve, reject };
      job.waitTimer = setTimeout(() => {
        // Still waiting: withdrawn, so it is not read for nobody later.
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
    if (this.retry) clearTimeout(this.retry);
    this.fail(UNAVAILABLE(new Error("the parse pool was closed")));
    await Promise.all([...this.threads].map((thread) => {
      if (thread.active) {
        clearTimeout(thread.active.timer);
        thread.active.job.reject(UNAVAILABLE(new Error("the parse pool was closed")));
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

  private start(slot: number): void {
    let worker: Worker;
    try {
      worker = new Worker(this.options.entry ?? threadEntry, { resourceLimits: { maxOldGenerationSizeMb: this.heap, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 } });
    } catch (error) {
      this.startFailed(error);
      return;
    }
    const thread: Thread = { slot, worker, ready: false };
    this.threads.push(thread);
    this.counters.threads += 1;
    // The thread is the plugin's own and must not keep its process alive.
    worker.unref();
    thread.startTimer = setTimeout(() => { if (!thread.ready) this.lost(thread, new Error("the validator's thread did not start in time")); }, START_LIMIT_MS);
    thread.startTimer.unref();
    worker.on("message", (message: { ready?: boolean; id?: number; start?: unknown; end?: unknown; tables?: unknown; expandedBytes?: unknown; refused?: unknown; failed?: unknown }) => {
      if (!this.threads.includes(thread)) return;
      if (message.ready) {
        thread.ready = true;
        if (thread.startTimer) clearTimeout(thread.startTimer);
        thread.startTimer = undefined;
        if (this.failedStarts > 0) this.options.log?.("sql_select's validator thread starts again; its calls are answered", { afterFailures: this.failedStarts });
        this.failedStarts = 0;
        this.startAfter = 0;
        this.next();
        return;
      }
      const active = thread.active;
      if (!active || active.job.id !== message.id) return;
      clearTimeout(active.timer);
      thread.active = undefined;
      this.counters.read += 1;
      if (performance.now() - active.startedAt > (this.options.slowMs ?? SLOW_MS)) {
        this.counters.slow += 1;
        this.penalise(active.job.turn);
      } else if (!this.penalised(active.job.turn)) {
        this.known.set(active.job.turn, performance.now());
      }
      // The validator's refusal is `invalid` with its message; a fault of the thread is no answer about the statement.
      if (message.refused !== undefined) active.job.reject(new DataError("invalid", String(message.refused)));
      else if (message.failed !== undefined) active.job.reject(new Error(`sql_select's validator failed: ${String(message.failed)}`));
      else active.job.resolve({ start: message.start, end: message.end, tables: message.tables, expandedBytes: message.expandedBytes });
      this.next();
    });
    worker.on("error", (error: Error & { code?: string }) => this.lost(thread, error));
    worker.on("exit", () => this.lost(thread, new Error("the validator's thread ended")));
  }

  /**
   * A thread is gone or must go. The statement it was reading is refused at once, by the limit it
   * ran into, and its company kept to the first thread for a while; a thread lost before it was
   * ever ready is a failure to start. Nothing here waits for the old thread to end: it is told to,
   * and is no longer the pool's; if it is slow to die, its heap limit still holds it.
   */
  private lost(thread: Thread, why: Error & { code?: string }, overTime = false): void {
    if (!this.threads.includes(thread)) return;
    const active = thread.active;
    const started = thread.ready;
    thread.active = undefined;
    if (active) clearTimeout(active.timer);
    void this.stop(thread);
    if (active) {
      const overMemory = why.code === "ERR_WORKER_OUT_OF_MEMORY";
      if (overMemory) this.counters.overMemory += 1;
      if (overTime) this.counters.overTime += 1;
      if (overMemory || overTime) {
        this.penalise(active.job.turn);
        if (!this.loggedOverrun) {
          this.loggedOverrun = true;
          this.options.log?.("sql_select refused a statement that its validator could not read within its limits; it did not run, and the validator's thread was restarted", { limit: overMemory ? `${this.heap} MB` : `${this.timeLimit} ms` });
        }
      }
      active.job.reject(overMemory ? TOO_LARGE(this.heap) : overTime ? TOO_SLOW(this.timeLimit) : UNAVAILABLE(why));
    }
    if (!started) this.startFailed(why);
    else if (!this.closed) this.next();
  }

  /**
   * No thread could be started: logged once for this run of failures, and the next start waits a
   * pause that doubles with each failure in a row. The waiting calls fail closed unless another
   * thread is up to read them.
   */
  private startFailed(why: unknown): void {
    this.counters.startFailures += 1;
    this.failedStarts += 1;
    const pause = Math.min(START_BACKOFF_MAX_MS, START_BACKOFF_MS * 2 ** (this.failedStarts - 1));
    this.startAfter = performance.now() + pause;
    if (this.failedStarts === 1) {
      this.options.log?.("sql_select cannot start its validator's thread, so its calls are refused until it can; it is tried again after a pause that doubles up to 30 s", { error: why instanceof Error ? why.message : String(why) });
    }
    if (!this.threads.some((thread) => thread.ready)) this.fail(UNAVAILABLE(why));
    if (this.closed || this.retry) return;
    // Tried again by itself when the pause is over, if a call is waiting by then; a call that comes later tries it.
    this.retry = setTimeout(() => { this.retry = undefined; this.next(); }, pause);
    this.retry.unref();
  }

  /** Every waiting call fails. */
  private fail(error: DataError): void {
    for (const queue of this.waiting.values()) for (const job of queue) { clearTimeout(job.waitTimer); job.reject(error); }
    this.waiting.clear();
  }

  private next(): void {
    /** Turns a thread is being started for in this pass: not chosen again for the other slot meanwhile. */
    const starting = new Set<string>();
    for (;;) {
      if (this.closed || this.waiting.size === 0) return;
      const busy = new Set(this.threads.map((thread) => thread.active?.job.turn));
      /** The threads that are free, by slot; and the slots with no thread, while a start may be tried. */
      const free = new Map<number, Thread | undefined>();
      const mayStart = performance.now() >= this.startAfter;
      for (let slot = 0; slot < PARSE_THREADS; slot += 1) {
        const thread = this.threads.find((each) => each.slot === slot);
        if (thread ? thread.ready && !thread.active : mayStart) free.set(slot, thread);
      }
      if (free.size === 0) return;
      /**
       * The call of the turn that has waited longest among `eligible` turns with no statement in a thread now, and
       * not the turn served last while another such waits; with `knownFirst`, a known turn before any other.
       */
      const choose = (eligible: (turn: string) => boolean, knownFirst: boolean): { turn: string; queue: Job[] } | undefined => {
        let best: { turn: string; queue: Job[]; rank: number } | undefined;
        for (const [turn, queue] of this.waiting) {
          if (busy.has(turn) || starting.has(turn) || !eligible(turn)) continue;
          const rank = (knownFirst && !this.isKnown(turn) ? 2 : 0) + (turn === this.lastTurn ? 1 : 0);
          if (!best || rank < best.rank) best = { turn, queue, rank };
          if (rank === 0) break;
        }
        return best;
      };
      // The second thread is for turns not kept to the first, known turns first: so companies whose statements ran
      // into a limit lately share the first, and a company whose statements are read in time is not held up by any
      // number of them, nor by new companies' first statements. The first thread takes any turn.
      let chosen: { turn: string; queue: Job[]; slot: number } | undefined;
      if (free.has(1)) {
        const second = choose((turn) => !this.penalised(turn), true);
        if (second) chosen = { ...second, slot: 1 };
      }
      if (!chosen && free.has(0)) {
        const first = choose(() => true, false);
        if (first) chosen = { ...first, slot: 0 };
      }
      if (!chosen) return;
      const thread = free.get(chosen.slot);
      if (!thread) {
        // No thread in that slot yet: one is started, and the call waits for it to be ready (a failed start sets a
        // pause, after which no empty slot is offered); the other slot may still serve another turn meanwhile.
        starting.add(chosen.turn);
        this.start(chosen.slot);
        continue;
      }
      const { turn, queue } = chosen;
      this.lastTurn = turn;
      const job = queue.shift()!;
      this.waiting.delete(turn);
      if (queue.length > 0) this.waiting.set(turn, queue);
      clearTimeout(job.waitTimer);
      const timer = setTimeout(() => {
        if (thread.active?.job === job) this.lost(thread, new Error("the statement was not read in time"), true);
      }, this.timeLimit);
      thread.active = { job, timer, startedAt: performance.now() };
      thread.worker.postMessage({ id: job.id, ...job.request });
    }
  }
}

let shared: SqlParsePool | undefined;
/** The process's one pool, started at the first statement. `log` is taken from the first caller that gives one. */
export function sharedSqlParsePool(log?: SqlParsePoolOptions["log"]): SqlParsePool {
  shared ??= new SqlParsePool({ log });
  return shared;
}
