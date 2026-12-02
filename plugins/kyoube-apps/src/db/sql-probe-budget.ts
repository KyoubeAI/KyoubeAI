import { DataError } from "../data/errors.js";

/**
 * What one company may make Postgres write through sql_select's probe (src/db/sql-probe.ts), over
 * a minute; 1.19.0, fix rounds 3 and 4.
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
 * The rule. Every probe is reserved, before it runs, what the largest tree its statement's expanded
 * size allows would be charged (`probeReservation`; layer one counts the expanded size,
 * src/data/sql-shape.ts), and charged, after it ran, what it made Postgres write, as estimated from
 * what Postgres says it stored (`probeCharge`): the stored tree's size as stored, and the
 * dependencies Postgres recorded for it. The reservation is released when the charge is made. A
 * company whose charges and reservations in the last PROBE_WINDOW_MS come to PROBE_BUDGET_BYTES has
 * its further sql_select calls answered with a retryable `provider_unavailable` until the oldest of
 * those charges falls out of the window; it is checked when a call begins, before it takes a
 * session, and again when its probe is reserved. And a company has one probe at a time
 * (src/db/sql-reader.ts), so nothing of it runs that has not been reserved.
 *
 * The estimate, measured (16 and 17, an idle server, 106 statements of five forms over tables of
 * 15, 100 and 1,000 columns, from 2 kB to 2.8 MB as stored, each in a session of its own, scratch
 * tool walfit): the WAL a probe writes is at most 21 kB + 1.1 × the size as stored + 200 bytes per
 * dependency recorded, and about 2.85 kB for a small statement. The charge, 8 kB + 1.5 × the size
 * as stored + 256 bytes per dependency, is at or above the WAL measured for every one of them but
 * the first statements after a checkpoint, which also write the full images of the catalog pages
 * they change (up to 66 kB once per page per checkpoint, as any write after a checkpoint does).
 * tests/integration/sql-shape-stored.spec.ts holds, for everything the validator admits in its
 * sweeps, the WAL at or below the charge and the charge at or below the reservation.
 *
 * What is charged when Postgres does not say what it stored: a probe whose analysis ran into its
 * limit, or failed after the tree may have been stored (a lost connection, the call's deadline), is
 * charged PROBE_UNKNOWN_CHARGE_PER_SECOND for every second it ran, counted until its backend has
 * ended, not until the call was answered (sql-reader.ts waits for it, and the company's next probe
 * with it). Postgres writes the tree's WAL at up to 12.8 MB a second (measured: statements analysed
 * to their 1 s limit and just past it, scratch tool walcap), and the most one probe wrote is
 * 13.5 MB, an analysis cancelled at its limit while it stored the tree; the charge is 2.5 times that
 * rate.
 *
 * The bound that follows. Of the statements the validator admits, whose charge is at most their
 * reservation, a company's probes write at most PROBE_BUDGET_BYTES in any 60 s: every charge in a
 * window was reserved while the window's charges and reservations fitted the budget, and a charge
 * stays in the window at least 60 s (below). Tested with one company and with three sending the
 * statement charged the most of those admitted, back to back, the window shortened to 10 s and the
 * budget made four of its reservations (tests/integration/sql-probe-budget.spec.ts): the WAL of any
 * window was 9.6 MB for one company against 17.2 MB allowed, and 28.7 MB for three against 51.5 MB.
 * Were the count short for some statement, its probe could write more than it was reserved, but
 * only one probe of a company runs at a time and a company over its budget is answered busy, so a
 * minute holds the budget and one such probe: about 16 + 13.5 MB. The review's flood, a statement
 * the count got short in fix round 3 sent three at a time, wrote 235 MB in 10 s before fix round 3
 * and 14.7 MB in all now, after which every call of that company is answered busy. Several
 * companies: each has its own budget, so N companies sending at once can make Postgres write N
 * times as much. The window is per process: each plugin process keeps its own.
 *
 * What it costs a company that does not flood: the realistic statements of the test suite are
 * charged 11 to 17 kB a call, so the budget is about 960 of the largest of them a minute, sixteen a
 * second without a pause; the most any statement the validator admits was charged in the sweeps is
 * 418 kB, so about 39 of the largest a minute. The reservation is higher than
 * the charge (it is from the expanded size, not the stored tree): 6.1 MB at most, for a statement at
 * MAX_EXPANDED_BYTES, so a company that has spent ten megabytes in the minute waits before such a
 * statement is checked.
 */

/** What one company's probes may be charged in PROBE_WINDOW_MS, in bytes of WAL as estimated. */
export const PROBE_BUDGET_BYTES = 16 * 1024 * 1024;
/** The window, in ms: a minute. */
export const PROBE_WINDOW_MS = 60_000;
/**
 * Charges are kept in buckets of this many ms. A charge leaves the window between 60 and 61 s after
 * it was made: up to one bucket late, never early, so that what the window holds at any moment is at
 * least everything charged in the 60 s before it. (Until fix round 4 it left 59 to 60 s after, up to
 * one bucket early, which this comment said was late.)
 */
const BUCKET_MS = 1_000;

/** What every probe is charged on top of what it stored: the catalog rows of the function and the transaction's own records. */
export const PROBE_BASE_CHARGE = 8_192;
/** What a probe whose size is unknown is charged for each second it ran: 2.5 times the most WAL Postgres was seen to write in one (12.8 MB). */
export const PROBE_UNKNOWN_CHARGE_PER_SECOND = 32 * 1024 * 1024;

/** The charge of a probe that stored a tree of `packed` bytes as stored (pg_column_size) and recorded `dependencies` dependencies for it. */
export function probeCharge(packed: number, dependencies: number): number {
  return Math.ceil(PROBE_BASE_CHARGE + 1.5 * Math.max(0, packed) + 256 * Math.max(0, dependencies));
}

/**
 * The fewest bytes of expanded size one dependency stands for. Postgres records a dependency for each
 * column, function, operator and type the tree names, and each is named by something the expanded
 * size counts at 200 bytes or more (a node, a listed column, a FROM item), which names two of them at
 * most (a column and the cast Postgres adds to it); measured, it was 371 bytes or more in every sweep.
 */
const BYTES_PER_DEPENDENCY = 100;

/**
 * What a probe is reserved before it runs, from the statement's expanded size (sql-shape.ts): the
 * charge of the largest tree that size allows, the stored size being at most the text's (it is
 * compressed, if at all) and its dependencies at most one per BYTES_PER_DEPENDENCY. So a probe is
 * never charged more than it was reserved while the expanded size holds, which
 * tests/integration/sql-shape-stored.spec.ts checks of everything layer one admits.
 */
export function probeReservation(expandedBytes: number): number {
  const bytes = Math.max(0, expandedBytes);
  return probeCharge(bytes + 4, Math.ceil(bytes / BYTES_PER_DEPENDENCY));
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
  /** What is reserved for each company's probes under way and not yet settled. */
  private readonly reserved = new Map<string, number>();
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

  /** What is reserved for `companyId`'s probes under way, in bytes. */
  reservedBy(companyId: string): number {
    return this.reserved.get(companyId) ?? 0;
  }

  /** Throws a retryable `provider_unavailable` when `companyId` has been charged, or has reserved, its budget in the window. */
  check(companyId: string): void {
    if (this.spentBy(companyId) + this.reservedBy(companyId) >= this.bytes) throw new DataError("provider_unavailable", OVER_BUDGET);
  }

  /**
   * Reserves `bytes` for a probe of `companyId` about to run (sql-reader.ts: from the statement's
   * expanded size, probeReservation), or throws the retryable busy answer when what the company was
   * charged in the window, what is reserved for its probes under way and this would pass the budget.
   * Returns the function that settles the reservation with what the probe was charged, once
   * Postgres has said (or its time has run): called once, it releases the reservation and charges
   * that. So probes that start together can no longer pass the check while nothing is spent yet.
   */
  reserve(companyId: string, bytes: number): (charged: number) => void {
    const wanted = Math.max(0, bytes);
    if (this.spentBy(companyId) + this.reservedBy(companyId) + wanted > this.bytes) throw new DataError("provider_unavailable", OVER_BUDGET);
    this.reserved.set(companyId, this.reservedBy(companyId) + wanted);
    let settled = false;
    return (charged: number) => {
      if (settled) return;
      settled = true;
      const left = this.reservedBy(companyId) - wanted;
      if (left > 0) this.reserved.set(companyId, left);
      else this.reserved.delete(companyId);
      this.charge(companyId, charged);
    };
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
    // A bucket is dropped once all of it is more than the window ago.
    const oldest = Math.floor((now - this.windowMs) / BUCKET_MS);
    let drop = 0;
    while (drop < entry.buckets.length && entry.buckets[drop]!.at < oldest) {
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
