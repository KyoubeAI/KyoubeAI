import { existsSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALLOWED_SQL_FUNCTIONS, SQL_SYNTAX_FUNCTIONS } from "../../src/data/sql-functions.js";
import { parseSelectHere, prepareSelect, validatePrepared } from "../../src/data/sql-select.js";
import { FOLD_RULES, MAX_EXPANDED_BYTES, statementShape } from "../../src/data/sql-shape.js";
import { EXPANSION_CALLS, EXPANSION_COLUMNS, EXPANSION_DDL, measurePlanning } from "../sql-expansion-forms.js";
import { PLANNER_FAMILIES, REFUSED_PLANNER_FORMS } from "../sql-planner-forms.js";
import { createTestDatabase } from "./setup.js";

/**
 * What Postgres's planner copies, grows and folds, measured on the server the suite runs on (1.19.0, fix round 5).
 *
 * - Every place the planner copies or grows a part of an admitted statement (tests/sql-planner-forms.ts) is planned
 *   at growing sizes as the reader runs it (EXPLAIN of the wrapped statement, JIT off): every statement layer one
 *   admits is planned within PLANNING_MS_BOUND and PLANNING_MEMORY_BOUND; where the planner copies (COPYING), with at
 *   most PLANNING_MEMORY_PER_EXPANDED_BYTE bytes of backend growth for each byte of its expanded size (the join search
 *   grows with the items and the chains of equalities, which layer one bounds apart: MAX_FROM_ITEMS,
 *   MAX_EQUIVALENT_ITEMS); and every family that grows without bound is refused somewhere. With KYOUBE_SQL_PLANNER_OUT set (a path), the table is written there under the server's major.
 * - pg_proc on this server agrees with FOLD_RULES (src/data/sql-shape.ts): what a rule says the planner does not fold
 *   is an aggregate, a window function, a set-returning or a volatile function in every form of it; and the functions
 *   on the lists written in SQL, which the planner inlines, are the ones named here, each naming each argument once.
 * - For arguments that make each function's value as large as its rule allows, the value Postgres makes is within
 *   what the count says the folded constants come to.
 */
const PLANNING_MS_BOUND = 500;
const PLANNING_MEMORY_BOUND = 100 * 1024 * 1024;
/** The most backend growth per byte of expanded size, past a fixed 4 MB (EXPLAIN's own and the session's). */
export const PLANNING_MEMORY_PER_EXPANDED_BYTE = 48;
const PLANNING_BASE = 4 * 1024 * 1024;
/** The places where the planner copies a part of the statement, whose growth follows the expanded size. */
const COPYING = /^(pull-up|append relation|qualifier pushdown|inlining|constant folding|WITH queries)/;

const SCHEMA = "planner";
const options = { allowedTables: ["t"], tableColumns: new Map([["t", EXPANSION_COLUMNS]]) };
let db: Awaited<ReturnType<typeof createTestDatabase>>;
let url: string;
let admin: pg.Client;
let major = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  const at = new URL(process.env.KYOUBE_TEST_DATABASE_URL!);
  at.pathname = new URL(db.url).pathname;
  url = at.toString();
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  // With a primary key, as every company table has, and indexes on other columns, as a company may add: an equivalence
  // class over indexed columns costs the planner most.
  await admin.query(`CREATE SCHEMA ${SCHEMA}; SET search_path TO ${SCHEMA}; ${EXPANSION_DDL}; ALTER TABLE t ADD PRIMARY KEY (id); CREATE INDEX ON t (n); CREATE INDEX ON t (m); CREATE INDEX ON t (x)`);
  major = Math.floor(Number((await admin.query<{ v: string }>("SELECT current_setting('server_version_num') AS v")).rows[0]!.v) / 10000);
}, 120_000);
afterAll(async () => {
  await admin?.end();
  await db?.close();
});

const layerOne = (sql: string, parameterBytes: number[] = []): { admitted: true; expanded: number; fold: number } | { admitted: false; why: string } => {
  try {
    const expanded = validatePrepared(prepareSelect(sql), { ...options, parameterBytes }).expandedBytes;
    return { admitted: true, expanded, fold: statementShape(parseSelectHere(sql).statement, options.tableColumns, true, parameterBytes).foldBytes };
  } catch (error) {
    return { admitted: false, why: (error as Error).message };
  }
};

describe("every place the planner copies or grows a statement (the factor table)", () => {
  it("each family is planned within the bounds wherever layer one admits it, and refused where it would grow past them", async () => {
    const rows: Array<Record<string, unknown>> = [];
    const over: string[] = [];
    for (const [name, family] of Object.entries(PLANNER_FAMILIES)) {
      let refusedAt: number | undefined;
      for (const n of family.sizes) {
        const sql = family.make(n);
        const one = layerOne(sql);
        if (!one.admitted) {
          refusedAt = n;
          rows.push({ name, place: family.place, n, refused: one.why.slice(0, 120) });
          break;
        }
        const planned = await measurePlanning(url, SCHEMA, sql);
        if ("error" in planned) {
          rows.push({ name, place: family.place, n, expanded: one.expanded, error: planned.error });
          continue;
        }
        const perByte = (planned.memory - PLANNING_BASE) / one.expanded;
        rows.push({ name, place: family.place, n, expanded: one.expanded, fold: one.fold, ms: +planned.ms.toFixed(2), memory: planned.memory, perByte: +Math.max(0, perByte).toFixed(1) });
        if (planned.ms > PLANNING_MS_BOUND) over.push(`${name}, n = ${n}: planned in ${planned.ms} ms`);
        if (planned.memory > PLANNING_MEMORY_BOUND) over.push(`${name}, n = ${n}: planning grew the backend ${planned.memory} bytes`);
        if (COPYING.test(family.place) && perByte > PLANNING_MEMORY_PER_EXPANDED_BYTE) over.push(`${name}, n = ${n}: ${perByte.toFixed(1)} bytes of planning for each byte of expanded size`);
      }
      rows.push({ name, place: family.place, refusedAt: refusedAt ?? null });
    }
    const out = process.env.KYOUBE_SQL_PLANNER_OUT;
    if (out) {
      const all = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>) : {};
      all[String(major)] = { rows };
      writeFileSync(out, `${JSON.stringify(all, null, 1)}\n`);
    }
    expect(over).toEqual([]);
    // The families that multiply are refused before the bounds: pull-up named twice and three times a level, WITH
    // queries the same, pushed conditions, and every growing constant.
    for (const name of [
      "subqueries n deep, the column named twice a level", "subqueries n deep, the column named three times a level", "WITH queries n deep, each named once, its column twice",
      "a condition of 400 additions over a UNION ALL of n branches", "the same, branches without FROM", "a condition of 400 additions pushed through n DISTINCT subqueries",
      "a chain of equalities on id over n items", "n EXISTS subqueries equal on id", "n items equal in a chain, one member 200 additions long",
      "char(n) padding of an empty string, 8 times", "repeat('ab', n), 8 times", "lpad of n characters, 8 times", "format with a width of n, 8 times", "a constant string joined to itself n times",
    ]) {
      expect(rows.find((row) => row.name === name && "refusedAt" in row)?.refusedAt, name).not.toBeNull();
    }
  }, 600_000);

  it("and layer one refuses the forms it would expand that it does not count: grouping sets, CUBE, ROLLUP, OVERLAPS", () => {
    for (const [name, sql] of Object.entries(REFUSED_PLANNER_FORMS)) expect(layerOne(sql).admitted, name).toBe(false);
  });
});

describe("the functions on the lists, as this server's pg_proc has them", () => {
  const names = [...ALLOWED_SQL_FUNCTIONS, ...SQL_SYNTAX_FUNCTIONS];
  it("what FOLD_RULES says the planner leaves to the run is an aggregate, a window, a set-returning or a volatile function in every form of it", async () => {
    const rows = (await admin.query<{ name: string; aggregate: boolean; window: boolean; srf: boolean; volatile: boolean }>(
      "SELECT p.proname::text AS name, bool_and(p.prokind = 'a') AS aggregate, bool_and(p.prokind IN ('w', 'a')) AS window, bool_and(p.proretset) AS srf, bool_and(p.provolatile = 'v') AS volatile " +
        "FROM pg_proc p WHERE p.pronamespace = 'pg_catalog'::regnamespace AND p.proname = ANY($1::text[]) GROUP BY p.proname",
      [names],
    )).rows;
    const wrong: string[] = [];
    for (const row of rows) {
      const rule = FOLD_RULES[row.name];
      if (!rule || rule.kind !== "not folded") continue;
      // A window function (rank, dense_rank, percent_rank, cume_dist are also aggregates WITHIN GROUP): a window or an aggregate in every form.
      const is = rule.as === "aggregate" ? row.aggregate : rule.as === "window" ? row.window : rule.as === "set-returning" ? row.srf : rule.as === "volatile" ? row.volatile : false;
      if (!is) wrong.push(`${row.name}: the rule says ${rule.as}, pg_proc does not in every form`);
    }
    expect(wrong).toEqual([]);
    // Not vacuous: the rules of every aggregate, window, set-returning and volatile function were checked. (Every
    // function on the lists has a rule: tests/unit/sql-planner.spec.ts.)
    expect(rows.filter((row) => FOLD_RULES[row.name]?.kind === "not folded").length).toBe(Object.values(FOLD_RULES).filter((rule) => rule.kind === "not folded").length - 1);
  });

  it("the ones written in SQL, which the planner inlines, are these, and each body names each argument once but OVERLAPS's, which layer one refuses", async () => {
    const rows = (await admin.query<{ fn: string; body: string; args: number }>(
      "SELECT p.oid::regprocedure::text AS fn, regexp_replace(coalesce(pg_get_function_sqlbody(p.oid), p.prosrc), '\\s+', ' ', 'g') AS body, p.pronargs::int AS args FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang " +
        "WHERE l.lanname = 'sql' AND p.pronamespace = 'pg_catalog'::regnamespace AND p.proname = ANY($1::text[]) ORDER BY 1",
      [names],
    )).rows;
    expect([...new Set(rows.map((row) => row.fn.replace(/\(.*$/, "").replace(/"/g, "")))].sort()).toEqual(["age", "date_part", "log", "lpad", "overlaps", "quote_literal", "round", "rpad", "substring", "trunc"]);
    const twice: string[] = [];
    for (const row of rows) {
      for (let i = 1; i <= row.args; i += 1) if ((row.body.match(new RegExp(`\\$${i}(?!\\d)`, "g")) ?? []).length > 1) twice.push(row.fn);
    }
    expect([...new Set(twice.map((fn) => fn.replace(/\(.*$/, "").replace(/"/g, "")))]).toEqual(["overlaps"]);
    expect(layerOne(REFUSED_PLANNER_FORMS.OVERLAPS!).admitted).toBe(false);
  });
});

/** Constants for each type of operand in EXPANSION_CALLS: what makes a value as large as a rule allows, within a statement's 20,000 characters. */
const CONSTANT: Readonly<Record<string, string>> = {
  num: "7", cnum: "3", bool: "true", text: `'${"Qz7é".repeat(1_000)}'`, json: `'{"k": [${Array.from({ length: 200 }, (_, i) => i).join(", ")}]}'::jsonb`,
  arr: `array[${Array.from({ length: 200 }, (_, i) => i).join(", ")}]`, ts: "timestamptz '2024-02-29 12:34:56.789+00'", numeric: `${"9".repeat(900)}.${"9".repeat(900)}`, str: `'${"q".repeat(4_000)}'`,
};
/** Arguments chosen to make the growing functions' values as large as their rules allow. */
const GROWING_SAMPLES: readonly string[] = [
  "repeat('ab', 300000)", "repeat('é', 200000)", `repeat('${"xy".repeat(2_000)}', 100)`,
  "lpad('x', 300000, 'é')", "rpad('x', 300000, 'ab')", "lpad('x', 200000)", "rpad('x', 200000)", `lpad('${"x".repeat(4_000)}', 3000, 'y')`,
  "power(10::numeric, 100000)", "power(9.999::numeric, 20000)", "exp(5000::numeric)", "power(2::numeric, -1000)", "10::numeric ^ 50000",
  `replace('${"a".repeat(3_000)}', 'a', '${"bé".repeat(2_000)}')`, `regexp_replace('${"a".repeat(3_000)}', 'a', '${"bé".repeat(2_000)}', 'g')`, `regexp_replace('${"a".repeat(3_000)}', '(a)', '\\1\\1\\1\\1', 'g')`,
  `regexp_match('${"abc".repeat(1_000)}', '${"(a)(b)(c)".repeat(50)}')`, `concat_ws('${"é".repeat(2_000)}', ${Array.from({ length: 50 }, () => "'x'").join(", ")})`,
  `array_to_string(array[${Array.from({ length: 1_000 }, () => "'x'").join(", ")}], '${"é".repeat(2_000)}')`, `to_char(timestamptz '2024-02-29 12:34:56+00', '${"FMMonth FMDay ".repeat(300)}')`,
  "format('%300000s', 'x')", "format('%-300000s|%s', 'x', 'y')", `format('${"%1$s".repeat(1_000)}', '${"q".repeat(4_000)}')`, `format('${"%s".repeat(400)}', ${Array.from({ length: 400 }, () => "'qqqqqqqqqqqqqqqqqqqq'").join(", ")})`,
  "''::char(1000000)", "array['', '', '']::char(300000)[]", "'x'::varchar(1000000)", "1::numeric(1000, 999)", `upper('${"ß".repeat(4_000)}')`, `initcap('${"ǆ".repeat(4_000)}')`,
  `quote_literal('${"'".repeat(4_000)}')`, `quote_ident('${'"'.repeat(4_000)}')`, `encode('${"é".repeat(4_000)}'::bytea, 'escape')`, `encode('${"q".repeat(8_000)}'::bytea, 'hex')`,
  `to_jsonb('${"\u0001".repeat(4_000)}'::text)`, `string_to_array('${",".repeat(8_000)}', ',')`, `jsonb_build_object(${Array.from({ length: 200 }, (_, i) => `'k${i}', '${"\u0001".repeat(20)}'`).join(", ")})`,
];

describe("folded constants: the count's bound holds what Postgres makes", () => {
  it("for every function the planner may fold, and arguments that make each value as large as its rule allows", async () => {
    const samples: string[] = [...GROWING_SAMPLES];
    for (const [name, call] of Object.entries(EXPANSION_CALLS)) {
      // What the planner leaves to the run is not folded (checked against pg_proc above).
      if (FOLD_RULES[name]?.kind === "not folded" || /\bselect\b|\{(bool)\}/.test(call)) continue;
      samples.push(call.replace(/\{(\w+)\}/g, (_, type: string) => CONSTANT[type] ?? "1"));
    }
    const over: string[] = [];
    let measured = 0;
    let refused = 0;
    for (const call of samples) {
      const sql = `select ${call} as v`;
      if (sql.length > 20_000) continue;
      const one = layerOne(sql);
      if (!one.admitted) {
        refused += 1;
        continue;
      }
      let size: number;
      try {
        size = Number((await admin.query<{ n: string }>(`SELECT pg_column_size(v)::int8 AS n FROM (${sql}) q`)).rows[0]!.n ?? 0);
      } catch {
        continue; // Postgres refuses the arguments (an out-of-range value, an invalid encoding …): nothing is kept.
      }
      measured += 1;
      if (size > one.fold) over.push(`${call.slice(0, 80)}: Postgres made ${size} bytes, the count's folded constants ${one.fold}`);
      if (one.expanded > MAX_EXPANDED_BYTES) over.push(`${call.slice(0, 80)}: admitted over the bound`);
    }
    expect(over).toEqual([]);
    // Not vacuous: most samples are measured, and the largest are refused.
    expect(measured).toBeGreaterThan(70);
    expect(refused).toBeGreaterThan(10);
  }, 300_000);
});
