import { existsSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertSelectAllowedShape, parseSelectHere } from "../../src/data/sql-select.js";
import { ANALYSIS_MEMORY_PER_EXPANDED_BYTE, EXPANSION_COLUMNS, EXPANSION_DDL, K1, K2, expansionCatalogue, fill, measureExpansion, positionsOf, type Measured } from "../sql-expansion-forms.js";
import { createTestDatabase } from "./setup.js";

/**
 * The expanded size (src/data/sql-shape.ts) against what Postgres builds, measured on the server the
 * suite runs on: every form and every part of a statement the validator admits, each operand grown
 * on its own from K1 to K2 terms (tests/sql-expansion-forms.ts). Postgres must store no more than
 * the expanded size says, at either size, and its backend grow no more than
 * ANALYSIS_MEMORY_PER_EXPANDED_BYTE times it. With KYOUBE_SQL_EXPANSION_OUT set (a path), what was
 * measured is written there under the server's major, for tests/fixtures/sql-expansion-measured.json.
 */


const options = { allowedTables: ["t"], tableColumns: new Map([["t", EXPANSION_COLUMNS]]) };
const expanded = (sql: string): number | undefined => {
  try {
    return assertSelectAllowedShape(parseSelectHere(sql), options).expandedBytes;
  } catch {
    return undefined;
  }
};

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let url: string;
let major = 0;
const SCHEMA = "expansion";

beforeAll(async () => {
  db = await createTestDatabase();
  const at = new URL(process.env.KYOUBE_TEST_DATABASE_URL!);
  at.pathname = new URL(db.url).pathname;
  url = at.toString();
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${SCHEMA}; SET search_path TO ${SCHEMA}; ${EXPANSION_DDL}`);
  major = Math.floor(Number((await admin.query<{ server_version_num: string }>("SHOW server_version_num")).rows[0]!.server_version_num) / 10000);
  await admin.end();
}, 120_000);
afterAll(async () => {
  await db.close();
});

/** The fewer bytes of memory and the less time of `runs` measurements (bytes are the same every time). */
async function best(sql: string, runs: number): Promise<Measured | { error: string }> {
  let found: Measured | undefined;
  for (let i = 0; i < runs; i += 1) {
    const m = await measureExpansion(url, SCHEMA, sql);
    if ("error" in m) return m;
    found = found ? { ...found, memory: Math.min(found.memory, m.memory), ms: Math.min(found.ms, m.ms) } : m;
  }
  return found!;
}

describe("the expanded size holds what Postgres builds, for every form and operand the validator admits", () => {
  it("stored tree and analysis memory, each operand grown from K1 to K2 terms", async () => {
    const rows: Array<Record<string, unknown>> = [];
    const over: string[] = [];
    let mostRatio = 0;
    for (const [name, template] of Object.entries(expansionCatalogue())) {
      const positions = positionsOf(template);
      for (let at = positions.length === 0 ? -1 : 0; at < positions.length; at += 1) {
        const small = fill(template, at, K1);
        const e1 = expanded(small);
        // K2 terms, or the most the validator admits below it (a long AND chain passes its bound on words first).
        let k2 = K2;
        while (k2 > 2 * K1 && expanded(fill(template, at, k2)) === undefined) k2 /= 2;
        const large = fill(template, at, k2);
        const e2 = expanded(large);
        const m1 = await best(small, 2);
        const m2 = at < 0 ? m1 : await best(large, 2);
        if ("error" in m1 || "error" in m2) {
          rows.push({ name, at, error: "error" in m1 ? m1.error : (m2 as { error: string }).error });
          continue;
        }
        rows.push({ name, at, type: positions[at] ?? null, k2Terms: k2, k1: { bytes: m1.bytes, memory: m1.memory, ms: +m1.ms.toFixed(2), deps: m1.dependencies }, k2: { bytes: m2.bytes, memory: m2.memory, ms: +m2.ms.toFixed(2), deps: m2.dependencies }, e1, e2 });
        // Statements the validator refuses prove nothing here; those it admits must be counted at least as Postgres builds them.
        if (e1 !== undefined && m1.bytes > e1) over.push(`${name} @${at} K1: stored ${m1.bytes} > ${e1}`);
        if (e2 !== undefined && m2.bytes > e2) over.push(`${name} @${at} ${k2} terms: stored ${m2.bytes} > ${e2}`);
        if (at >= 0 && e1 !== undefined && e2 !== undefined && e2 > e1) {
          const ratio = (m2.memory - m1.memory) / (e2 - e1);
          mostRatio = Math.max(mostRatio, ratio);
          if (ratio > ANALYSIS_MEMORY_PER_EXPANDED_BYTE) over.push(`${name} @${at}: the backend grew ${(ratio).toFixed(1)} bytes for each byte of expanded size`);
        }
      }
    }
    const out = process.env.KYOUBE_SQL_EXPANSION_OUT;
    if (out) {
      const all = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>) : {};
      all[String(major)] = { K1, K2, mostMemoryPerExpandedByte: +mostRatio.toFixed(2), rows };
      writeFileSync(out, `${JSON.stringify(all, null, 1)}\n`);
    }
    expect(over).toEqual([]);
    // Every statement was measured but those Postgres's grammar refuses, for which it builds nothing (current_date(),
    // extract(a, b): the validator's parser reads them as calls).
    const errors = rows.filter((row) => row.error !== undefined).map((row) => `${String(row.name)}: ${String(row.error)}`);
    expect(errors.filter((each) => !/^call (current_date|current_time|current_timestamp|extract): syntax error/.test(each))).toEqual([]);
  }, 1_200_000);
});
