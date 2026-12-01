import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataError, mapPgError } from "../../src/data/errors.js";
import { RecordsService, SQL_MAX_COLUMNS } from "../../src/data/records-service.js";
import { SchemaService } from "../../src/data/schema-service.js";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { SQL_MAX_BYTES } from "../../src/data/sql-wrapper.js";
import { ensureCompany, resetCompanyCache, withCompany, type CompanyScope } from "../../src/db/company-scope.js";
import { migrationsDirFrom, runMetaMigrations } from "../../src/db/migrate.js";
import { SqlReader } from "../../src/db/sql-reader.js";
import { readerWire, type ReaderWire } from "./reader-wire.js";
import { createTestDatabase } from "./setup.js";

const C = "5c5c5c5c-5c5c-4c5c-8c5c-5c5c5c5c5c5c";
const OWN_C = "5d5d5d5d-5d5d-4d5d-8d5d-5d5d5d5d5d5d";
/** The larger forms of the tests below, too heavy for a CI database: KYOUBE_SQL_CAP_LARGE=1 runs them. */
const LARGE = process.env.KYOUBE_SQL_CAP_LARGE === "1";
const MiB = 1024 * 1024;
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let scope: CompanyScope;
let schema: SchemaService;
let records: RecordsService;
/** The reader the references below run through: a session of the company's reader, as sqlSelect's own. */
let reference: SqlReader;

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

beforeAll(async () => {
  db = await createTestDatabase();
  resetCompanyCache();
  await runMetaMigrations(db.pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-select-cap.spec.ts", "src/db/migrate.ts")));
  scope = await ensureCompany(db.pool, C);
  schema = new SchemaService(db.pool);
  records = new RecordsService(db.pool, schema);
  reference = new SqlReader(db.pool, { connectionString: db.url });
  await schema.createTable(scope, { name: "deals", fields: [{ name: "title", kind: "text" }, { name: "amount", kind: "decimal" }] }, { kind: "user", id: "u1" });
  await records.insert(scope, "deals", [{ title: "Big one", amount: 1200.5 }, { title: "Small", amount: 10 }], { kind: "user", id: "u1" });
});
afterAll(async () => { await db.close(); });

/**
 * `sql` checked against the company's tables as sqlSelect checks it, `wrap`ped, and run in a session
 * of the company's reader, as sqlSelect's own. The references below use it, so that they take the
 * product's session. The text goes to the reader as a string, which it runs as it stands, unwrapped
 * and unjudged (layer two alone): a statement built in the session always runs inside the plugin's
 * wrapper, which is the byte cap (sql-wrapper.ts), so a reference without the cap can be run no
 * other way, and a reference's own measure (`pg_column_size`) is off the caller's list.
 */
async function throughReader(sql: string, wrap: (statement: string) => string, params: unknown[] = []) {
  const tableColumns = await schema.listTableColumns(scope);
  return reference.select(scope, wrap(assertReadOnlySelect(sql, { allowedTables: [...tableColumns.keys()], tableColumns })), params, { timeoutMs: 5000 });
}

/** What `sqlSelect` answered before the byte cap (1.19.0's reader path): the statement under `LIMIT 1001`, rows as node-pg builds them, trashed columns dropped. */
async function asBefore(sql: string, params: unknown[] = []): Promise<{ columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean }> {
  const result = await throughReader(sql, (statement) => `SELECT * FROM (\n${statement}\n) AS kyoube_q LIMIT 1001`, params);
  const normal = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith("_trash_")).map(([key, value]) => [key, value instanceof Date ? value.toISOString() : value]));
  return { columns: result.fields.map((field) => field.name).filter((name) => !name.startsWith("_trash_")), rows: result.rows.slice(0, 1000).map(normal), truncated: result.rows.length > 1000 };
}

/** Each row's size as the cap counts it (the larger of its stored size and its text), in the statement's order. */
async function rowSizes(sql: string): Promise<number[]> {
  const result = await throughReader(sql, (statement) => `SELECT greatest(pg_column_size(q), octet_length(q::text)) AS size FROM (\n${statement}\n) AS q LIMIT 1001`);
  return result.rows.map((row: { size: number }) => row.size);
}

/** How many leading rows fit in the cap. */
function fitting(sizes: number[]): number {
  let total = 0;
  for (const [index, size] of sizes.entries()) {
    total += size;
    if (total > SQL_MAX_BYTES) return index;
  }
  return sizes.length;
}

/**
 * A RecordsService on a database of its own, so that the temporary files `pg_stat_database` counts for
 * that database are the calls' made here and nothing else's. The statement runs in a session of the
 * company's reader, whose backend writes the files and reports them only as it exits, which can be
 * after the call has returned: `tempBytes` waits for every such session on the database to be gone.
 */
async function ownDatabase(): Promise<{ records: RecordsService; scope: CompanyScope; tempBytes(): Promise<number>; close(): Promise<void> }> {
  const own = await createTestDatabase();
  const pool = new pg.Pool({ connectionString: own.url, max: 1 });
  await runMetaMigrations(pool, migrationsDirFrom(import.meta.url.replace("tests/integration/sql-select-cap.spec.ts", "src/db/migrate.ts")));
  const ownScope = await ensureCompany(pool, OWN_C);
  return {
    records: new RecordsService(pool, new SchemaService(pool)),
    scope: ownScope,
    async tempBytes() {
      // A backend reports its statistics before it leaves pg_stat_activity.
      for (const until = Date.now() + 10_000; ;) {
        const open = Number((await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'kyoube-apps-sql'")).rows[0]!.n);
        if (open === 0) break;
        if (Date.now() > until) throw new Error(`${open} sql_select session(s) still open on the test database after 10 s`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return Number((await pool.query<{ n: string }>("SELECT temp_bytes::text AS n FROM pg_stat_database WHERE datname = current_database()")).rows[0]!.n);
    },
    async close() { await pool.end(); await own.close(); },
  };
}

/**
 * A RecordsService whose reader's sessions go through a relay that counts the bytes the database sends
 * the worker on them (reader-wire.ts): the statement's rows travel there, not on the plugin's pool.
 */
async function counted(): Promise<{ records: RecordsService; wire: ReaderWire; received(): number; close(): Promise<void> }> {
  const wire = await readerWire(db.url);
  return { records: new RecordsService(db.pool, schema, new SqlReader(db.pool, { connectionString: wire.url })), wire, received: () => wire.received(), close: () => wire.close() };
}

/** How far the worker's heap and buffers rose above where they started while `run` ran, at their highest (sampled every millisecond). */
async function peakGrowth<T>(run: () => Promise<T>): Promise<{ result: T; heap: number; buffers: number }> {
  gc();
  const start = process.memoryUsage();
  let heap = 0;
  let buffers = 0;
  const sample = () => {
    const now = process.memoryUsage();
    heap = Math.max(heap, now.heapUsed - start.heapUsed);
    buffers = Math.max(buffers, now.arrayBuffers - start.arrayBuffers);
  };
  const timer = setInterval(sample, 1);
  try {
    const result = await run();
    sample();
    return { result, heap, buffers };
  } finally {
    clearInterval(timer);
  }
}

const summary = (result: { columns: string[]; rows: unknown[]; truncated: boolean }) => ({ columns: result.columns, rows: result.rows.length, truncated: result.truncated });

describe("sql_select's byte cap", () => {
  it("cuts a value over the cap in SQL: the database sends the worker none of it, and the worker's heap never rises by 16 MiB", async () => {
    // 50 MB proves the bound; 500 MB (KYOUBE_SQL_CAP_LARGE=1) is the size the worker once had to hold. The length
    // comes from a row, not a constant: the validator refuses a constant Postgres would fold to over 1.5 MB.
    const own = await counted();
    try {
      const { result, heap, buffers } = await peakGrowth(() => own.records.sqlSelect(scope, `select repeat('x', g) as big from generate_series(${LARGE ? 500_000_000 : 50_000_000}, ${LARGE ? 500_000_000 : 50_000_000}) as g`));
      expect(summary(result)).toEqual({ columns: ["big"], rows: 0, truncated: true });
      expect(own.wire.sessions()).toBe(1);
      expect(own.received()).toBeLessThan(64 * 1024);
      expect(heap / MiB).toBeLessThan(16);
      expect(buffers / MiB).toBeLessThan(16);
    } finally {
      await own.close();
    }
  });

  it("keeps a result just under the cap unchanged, keeps one exactly at it, and cuts one a byte over", async () => {
    // A row of one text value is stored as the value plus a fixed overhead, which is more than its text adds.
    const [probe] = await rowSizes("select repeat('x', 1000) as s");
    const overhead = probe! - 1000;
    // Lengths from a row, as above: a constant of 4 MiB is refused before it runs.
    const of = (length: number) => `select repeat('x', g) as s from generate_series(${length}, ${length}) as g`;
    const under = of(SQL_MAX_BYTES - overhead - 1);
    const result = await records.sqlSelect(scope, under);
    const reference = await asBefore(under);
    expect(summary(result)).toEqual({ columns: ["s"], rows: 1, truncated: false });
    expect(result.rows[0]!.s === reference.rows[0]!.s && (result.rows[0]!.s as string).length === SQL_MAX_BYTES - overhead - 1).toBe(true);
    expect(summary(await records.sqlSelect(scope, of(SQL_MAX_BYTES - overhead)))).toEqual({ columns: ["s"], rows: 1, truncated: false });
    expect(summary(await records.sqlSelect(scope, of(SQL_MAX_BYTES - overhead + 1)))).toEqual({ columns: ["s"], rows: 0, truncated: true });
  });

  it("cuts many small rows at a row boundary, keeping the first ones in the statement's order", async () => {
    const sql = "select n, repeat('x', 10000) as s from generate_series(1, 1000) as n order by n desc";
    const kept = fitting(await rowSizes(sql));
    expect(kept).toBeGreaterThan(400);
    expect(kept).toBeLessThan(1000);
    const result = await records.sqlSelect(scope, sql);
    expect(summary(result)).toEqual({ columns: ["n", "s"], rows: kept, truncated: true });
    expect(result.rows.map((row) => row.n)).toEqual(Array.from({ length: kept }, (_, index) => 1000 - index));
    expect(result.rows.every((row) => row.s === "x".repeat(10000))).toBe(true);
  });

  it("cuts a thousand rows of 1.5 MB each after the first two, and sends the worker those two only", async () => {
    // 1.5 GB in all, which the worker once received whole; the 5 s limit itself fails a slow cut.
    const own = await counted();
    try {
      const result = await own.records.sqlSelect(scope, "select n, repeat(md5(n::text), 46875) as s from generate_series(1, 1001) as n");
      expect(summary(result)).toEqual({ columns: ["n", "s"], rows: 2, truncated: true });
      expect(result.rows.map((row) => row.n)).toEqual([1, 2]);
      expect(own.wire.sessions()).toBe(1);
      expect(own.received()).toBeGreaterThan(3_000_000);
      expect(own.received()).toBeLessThan(SQL_MAX_BYTES);
    } finally {
      await own.close();
    }
  });

  it("reads the statement's rows no further than the one after the cut", async () => {
    // Rows of 3 MB: the first is kept, the second crosses the cap, the third is read to see that it
    // comes after the cut, and the fourth, which divides by zero, is never computed.
    // The length depends on the row (3000000 + 0 * n): a constant of 3 MB is refused before it runs.
    const failsLate = "select n, repeat('x', 3000000 + 0 * n) || case when n >= 4 then (1 / (n - n))::text else '' end as s from generate_series(1, 1001) as n";
    const result = await records.sqlSelect(scope, failsLate);
    expect(summary(result)).toEqual({ columns: ["n", "s"], rows: 1, truncated: true });
    expect(result.rows[0]!.n).toBe(1);
    // 1,001 rows of 3.9 MiB, 4 GB in all: three are made, not a thousand (which take longer than the 5 s limit).
    expect(summary(await records.sqlSelect(scope, "select n, repeat(md5(n::text), 127795) as s from generate_series(1, 1001) as n"))).toEqual({ columns: ["n", "s"], rows: 1, truncated: true });
  });

  it("writes no temporary file for rows of 1.5 MB or 3 MB, which its running sums hold in memory with the work_mem it asks for", async () => {
    // Rows of 3 MB need the raised work_mem: at Postgres's default 4 MB a window spills them, and then
    // writes the whole rest of its input to disk (over a gigabyte for 200 rows).
    const own = await ownDatabase();
    try {
      for (const [rows, repeats, kept] of LARGE ? [[200, 46875, 2], [1001, 46875, 2], [200, 93750, 1], [1001, 93750, 1]] : [[200, 46875, 2], [200, 93750, 1]]) {
        const sql = `select n, repeat(md5(n::text), ${repeats}) as s from generate_series(1, ${rows}) as n`;
        const before = await own.tempBytes();
        expect(summary(await own.records.sqlSelect(own.scope, sql)), sql).toEqual({ columns: ["n", "s"], rows: kept, truncated: true });
        expect(await own.tempBytes() - before, sql).toBe(0);
      }
    } finally {
      await own.close();
    }
  });

  it("counts a value stored compressed at the length of its text, not its stored size", async () => {
    await schema.createTable(scope, { name: "notes", fields: [{ name: "body", kind: "long_text" }] }, { kind: "user", id: "u1" });
    await records.insert(scope, "notes", Array.from({ length: 60 }, () => ({ body: "ab".repeat(50_000) })), { kind: "user", id: "u1" });
    // Stored, the 60 rows are far under the cap: a window over the stored size alone would send all 6 MB.
    const stored = await withCompany(db.pool, scope, async ({ client }) => (await client.query<{ n: number }>("SELECT sum(pg_column_size(q))::int AS n FROM (SELECT body FROM notes) AS q")).rows[0]!.n, { readOnly: true });
    expect(stored).toBeLessThan(SQL_MAX_BYTES / 10);
    const sql = "select body from notes";
    const kept = fitting(await rowSizes(sql));
    expect(kept).toBe(41);
    const result = await records.sqlSelect(scope, sql);
    expect(summary(result)).toEqual({ columns: ["body"], rows: kept, truncated: true });
    expect(result.rows.every((row) => row.body === "ab".repeat(50_000))).toBe(true);
  });

  it("answers an empty result, and the row limit, as before", async () => {
    for (const sql of ["select 1 as a where false", "select n from generate_series(1, 1000) as n", "select n from generate_series(1, 1500) as n"]) {
      expect(await records.sqlSelect(scope, sql), sql).toEqual(await asBefore(sql));
    }
    expect(summary(await records.sqlSelect(scope, "select n from generate_series(1, 1500) as n"))).toEqual({ columns: ["n"], rows: 1000, truncated: true });
    expect(summary(await records.sqlSelect(scope, "select 1 as a where false"))).toEqual({ columns: ["a"], rows: 0, truncated: false });
  });

  it("keeps the columns' names, order and types, whatever the statement calls them", async () => {
    const typed = `select 1 as a, 2 as a, 1 + 1, 9007199254740993::bigint as big, 12.50::numeric as amount, true as yes,
      date '2026-11-26' as day, timestamptz '2026-11-26 10:00:00+00' as at, '{"k": [1, "two"]}'::jsonb as doc, array['x', 'y'] as tags,
      'a1b2c3d4-0000-4000-8000-000000000000'::uuid as uid, null::text as nothing, row(1, 'a') as pair,
      'mine' as kept, 'mine' as r, 'mine' as kyoube_q, 'mine' as kyoube_k, 'mine' as bytes, 'mine' as stored, 'mine' as past, 'mine' as size`;
    const result = await records.sqlSelect(scope, typed);
    expect(result).toEqual(await asBefore(typed));
    expect(result.columns).toEqual(["a", "a", "?column?", "big", "amount", "yes", "day", "at", "doc", "tags", "uid", "nothing", "pair", "kept", "r", "kyoube_q", "kyoube_k", "bytes", "stored", "past", "size"]);
    expect(result.rows).toEqual([{
      a: 2, "?column?": 2, big: "9007199254740993", amount: 12.5, yes: true, day: "2026-11-26", at: "2026-11-26T10:00:00.000Z", doc: { k: [1, "two"] }, tags: ["x", "y"],
      uid: "a1b2c3d4-0000-4000-8000-000000000000", nothing: null, pair: "(1,a)", kept: "mine", r: "mine", kyoube_q: "mine", kyoube_k: "mine", bytes: "mine", stored: "mine", past: "mine", size: "mine",
    }]);
    for (const [sql, params] of [
      ["with won as (select title, amount from deals where amount > 100) select * from won", []],
      ["select title from deals union all select 'extra' order by 1 desc", []],
      ["values (1, 'one'), (2, 'two')", []],
      ["select title, amount from deals order by amount desc limit 1 offset 0", []],
      // A line comment no longer reaches Postgres (the validator refuses comments since 1.19.0; below).
      ["select title from deals where amount > $1 order by title", [5]],
      ["select ';' as s, ') AS kyoube_q LIMIT 1 --' as t;", []],
      ["select * from deals order by title desc", []],
    ] as Array<[string, unknown[]]>) {
      expect(await records.sqlSelect(scope, sql, params), sql).toEqual(await asBefore(sql, params));
    }
  });

  it("costs a wide result a small multiple of the statement alone, its columns carried one by one", async () => {
    // 1,000 rows of 300 columns. Expanded from one whole-row value, each column is found by walking
    // the row from its start, which makes a row's cost grow with the square of its width. 300, not
    // 1,600 as first written: the validator takes at most 2,500 words and symbols, and the probe reads
    // no tree over 1 MB, which the wrapper's levels reach at about 380 columns.
    const sql = `select ${Array.from({ length: 300 }, () => "'x'").join(", ")} from generate_series(1, 1000) as n`;
    const median = async (run: () => Promise<unknown>) => {
      const times: number[] = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const started = performance.now();
        await run();
        times.push(performance.now() - started);
      }
      return times.sort((a, b) => a - b)[1]!;
    };
    const result = await records.sqlSelect(scope, sql);
    expect(summary(result)).toEqual({ columns: Array.from({ length: 300 }, () => "?column?"), rows: 1000, truncated: false });
    const alone = await median(() => asBefore(sql));
    const capped = await median(() => records.sqlSelect(scope, sql));
    expect(capped / alone, `${capped.toFixed(0)} ms against ${alone.toFixed(0)} ms`).toBeLessThan(4);
  });

  it("answers a failing statement as before", async () => {
    const code = async (promise: Promise<unknown>) => promise.then(() => "resolved", (error: unknown) => error as { code?: string; message?: string });
    expect(await code(records.sqlSelect(scope, "select 1 / 0 as n"))).toMatchObject({ code: "invalid", message: "invalid: invalid value" });
    const grouping = await code(records.sqlSelect(scope, "select title, count(*) from deals"));
    expect(grouping).toMatchObject({ code: "invalid" });
    expect((grouping as Error).message).toContain('column "deals.title" must appear in the GROUP BY clause');
    // A placeholder with no value given: refused as the author's mistake, as it was.
    expect(await code(records.sqlSelect(scope, "select $1 as a"))).toMatchObject({ code: "invalid" });
    // A statement with a trailing line comment, which the wrapper once had to keep from swallowing its tail, is refused before it runs.
    expect(await code(records.sqlSelect(scope, "select title from deals where amount > $1 order by title -- a trailing comment", [5]))).toMatchObject({ code: "invalid" });
    expect(await code(records.sqlSelect(scope, "delete from deals"))).toMatchObject({ code: "invalid" });
  });

  it("refuses a statement too wide to check before it reaches Postgres, and answers Postgres's own too-many-columns error with the tool's limit", async () => {
    // 1,663 columns never reach Postgres through the tool: the validator takes at most 2,500 words and symbols.
    const columns = (count: number) => `select ${Array.from({ length: count }, () => "'x'").join(", ")}`;
    const refused = await records.sqlSelect(scope, columns(1663)).then(() => "resolved", (error: unknown) => error);
    expect(refused).toBeInstanceOf(DataError);
    expect((refused as DataError).message).toMatch(/^invalid: the statement is too long for sql_select: it has 3,326 words and symbols, and 2,500 are allowed/);
    // Should one reach it, Postgres's 54011 names its own 1,664 entries: the wrapper's two columns take the rest.
    const mapped = mapPgError(Object.assign(new Error("target lists can have at most 1664 entries"), { code: "54011" }), { authoredSql: true, maxColumns: SQL_MAX_COLUMNS });
    expect(mapped).toBeInstanceOf(DataError);
    expect(mapped).toMatchObject({ code: "invalid", message: "invalid: the statement selects too many columns; sql_select answers at most 1,662" });
  });
});
