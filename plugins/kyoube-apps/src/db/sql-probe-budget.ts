import { DataError } from "../data/errors.js";

/**
 * What one company may make Postgres write through sql_select's probe (src/db/sql-probe.ts), over
 * a minute; 1.19.0, fix round 3.
 *
 * Why. To check a statement, the probe has Postgres store its analysed tree in the catalog and roll
 * it back. Rolled back or not, what Postgres stored was written to its log (WAL) first, and that
 * log is the server's: its disk, its replicas, its backups. The validator's shape count (layer one,
 * src/data/sql-shape.ts) keeps what an admitted statement stores small, and three reviews in a row
 * found a form it counted short: one 0.9 kB statement had Postgres store 73 to 93 MB and write 7.5
 * to 9.5 MB of WAL, and a company sending it three at a time made Postgres write about 0.5 GB of
 * WAL a minute. The count is fixed for every form found and a generated property holds it, but
 * this is what bounds the cost when a count is wrong somewhere again, whatever it says.
 *
 * The rule. Every probe is charged what it made Postgres write, as estimated from what Postgres
 * says it stored (`probeCharge`): the stored tree's size as stored, and the dependencies Postgres
 * recorded for it. A company whose probes were charged PROBE_BUDGET_BYTES in the last
 * PROBE_WINDOW_MS has its further sql_select calls answered with a retryable
 * `provider_unavailable` until the oldest of those charges falls out of the window. It is checked
 * when a call begins, before it takes a session, so it costs nothing while it refuses.
 *
 * The estimate, measured (16 and 17, an idle server, 106 statements of five forms over tables of
 * 15, 100 and 1,000 columns, from 2 kB to 2.8 MB as stored, each in a session of its own, scratch
 * tool walfit): the WAL a probe writes is at most 21 kB + 1.1 × the size as stored + 200 bytes per
 * dependency recorded, and about 2.85 kB for a small statement. The charge, 8 kB + 1.5 × the size
 * as stored + 256 bytes per dependency, is at or above the WAL measured for every one of them but
 * the first statements after a checkpoint, which also write the full images of the catalog pages
 * they change (up to 66 kB once per page per checkpoint, as any write after a checkpoint does).
 * tests/integration/sql-shape-stored.spec.ts holds the charge at or above the WAL of everything the
 * validator admits in its sweeps.
 *
 * What is charged when Postgres does not say what it stored: a probe whose analysis ran into its
 * limit, or failed after the tree may have been stored (a lost connection, the call's deadline), is
 * charged PROBE_UNKNOWN_CHARGE_PER_SECOND for every second it ran. Postgres writes the tree's WAL
 * at up to 12.8 MB a second (measured: statements analysed to their 1 s limit and just past it,
 * scratch tool walcap), and the most one probe wrote is 13.5 MB, an analysis cancelled at its
 * limit while it stored the tree; the charge is 2.5 times that rate, and one that runs to the limit
 * spends a company's minute twice over.
 *
 * The bound that follows. A company's probes write at most PROBE_BUDGET_BYTES a minute, and beyond
 * it only the calls already under way when it ran out: at most three (sql-reader.ts: no company
 * runs more than MAX_CONCURRENT - 1 calls at once; each is checked again just before its probe),
 * each writing what one probe can. With the statements the validator admits (at most 0.4 MB of WAL
 * each, as tests/integration/sql-shape-stored.spec.ts holds; 0.34 MB the most measured) that is at
 * most 17.2 MB a minute; with a statement whose size it counted short, 16 + 3 × 13.5, about 57 MB a
 * minute. The review's flood of three at a time wrote 235 MB in 10 s before this; now 21.4 MB, after
 * which every call of that company is answered busy (tests/integration/sql-probe-budget.spec.ts).
 * The window is per process: each plugin process keeps its own.
 *
 * What it costs a company that does not flood: the realistic statements of the test suite are
 * charged 11 to 17 kB a call, so the budget is about 960 of the largest of them a minute, sixteen a
 * second without a pause; the most any statement the validator admits is charged is 456 kB in the
 * sweeps (the tests hold 512 kB), so 35 of the largest a minute.
 */

/** What one company's probes may be charged in PROBE_WINDOW_MS, in bytes of WAL as estimated. */
export const PROBE_BUDGET_BYTES = 16 * 1024 * 1024;
/** The window, in ms: a minute. */
export const PROBE_WINDOW_MS = 60_000;
/** Charges are kept in buckets of this many ms; a charge leaves the window up to one bucket late. */
const BUCKET_MS = 1_000;

/** What every probe is charged on top of what it stored: the catalog rows of the function and the transaction's own records. */
export const PROBE_BASE_CHARGE = 8_192;
/** What a probe whose size is unknown is charged for each second it ran: 2.5 times the most WAL Postgres was seen to write in one (12.8 MB). */
export const PROBE_UNKNOWN_CHARGE_PER_SECOND = 32 * 1024 * 1024;

/** The charge of a probe that stored a tree of `packed` bytes as stored (pg_column_size) and recorded `dependencies` dependencies for it. */
export function probeCharge(packed: number, dependencies: number): number {
  return Math.ceil(PROBE_BASE_CHARGE + 1.5 * Math.max(0, packed) + 256 * Math.max(0, dependencies));
}

/** The charge of a probe whose size is unknown and that ran for `ms`: never less than the base. */
export function unknownProbeCharge(ms: number): number {
  return Math.max(PROBE_BASE_CHARGE, Math.ceil((PROBE_UNKNOWN_CHARGE_PER_SECOND * Math.max(0, ms)) / 1000));
}

export interface ProbeBudgetOptions {
  /** Tests make the budget and the window smaller; nothing in the plugin sets these. */
  bytes?: number;
  windowMs?: number;
  /** The clock, in ms (tests). */
  now?: () => number;
}

interface Spent { buckets: Array<{ at: number; bytes: number }>; total: number }

const OVER_BUDGET = "sql_select has checked as many statements for this company in the last minute as it allows (they made the database store more than it lets one company store in a minute); try again in a moment";

export class ProbeBudget {
  readonly bytes: number;
  readonly windowMs: number;
  private readonly now: () => number;
  private readonly spent = new Map<string, Spent>();
  private lastSweep = 0;

  constructor(options: ProbeBudgetOptions = {}) {
    this.bytes = options.bytes ?? PROBE_BUDGET_BYTES;
    this.windowMs = options.windowMs ?? PROBE_WINDOW_MS;
    this.now = options.now ?? (() => performance.now());
  }

  /** What `companyId`'s probes were charged in the window, in bytes. */
  spentBy(companyId: string): number {
    const entry = this.spent.get(companyId);
    if (!entry) return 0;
    this.expire(companyId, entry, this.now());
    return entry.total;
  }

  /** Throws a retryable `provider_unavailable` when `companyId` has been charged its budget in the window. */
  check(companyId: string): void {
    if (this.spentBy(companyId) >= this.bytes) throw new DataError("provider_unavailable", OVER_BUDGET);
  }

  /** Charges `companyId` `bytes` now. */
  charge(companyId: string, bytes: number): void {
    if (!(bytes > 0)) return;
    const now = this.now();
    const at = Math.floor(now / BUCKET_MS);
    let entry = this.spent.get(companyId);
    if (!entry) {
      entry = { buckets: [], total: 0 };
      this.spent.set(companyId, entry);
    }
    this.expire(companyId, entry, now);
    if (!this.spent.has(companyId)) this.spent.set(companyId, entry);
    const last = entry.buckets[entry.buckets.length - 1];
    if (last && last.at === at) last.bytes += bytes;
    else entry.buckets.push({ at, bytes });
    entry.total += bytes;
    // Companies that stopped calling are dropped once a window, so the map holds only those charged lately.
    if (now - this.lastSweep >= this.windowMs) {
      this.lastSweep = now;
      for (const [company, each] of this.spent) this.expire(company, each, now);
    }
  }

  /** Drops the buckets that have left the window, and the company when none is left. */
  private expire(companyId: string, entry: Spent, now: number): void {
    const oldest = Math.floor((now - this.windowMs) / BUCKET_MS);
    let drop = 0;
    while (drop < entry.buckets.length && entry.buckets[drop]!.at <= oldest) {
      entry.total -= entry.buckets[drop]!.bytes;
      drop += 1;
    }
    if (drop > 0) entry.buckets.splice(0, drop);
    if (entry.buckets.length === 0) {
      entry.total = 0;
      this.spent.delete(companyId);
    }
  }
}
