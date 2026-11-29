import type { PoolClient } from "pg";
import { parse } from "pgsql-ast-parser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataError } from "../../src/data/errors.js";
import { assertLexicallySafe } from "../../src/data/sql-lexical.js";
import { assertReadOnlySelect } from "../../src/data/sql-select.js";
import { createTestDatabase } from "./setup.js";

/**
 * sql_select's names, round-tripped (fix round 2 of 1.19.0): for every name the pre-lexer accepts,
 * the string pgsql-ast-parser puts in its tree is the identifier Postgres stores.
 *
 * Postgres's identifier is read back from the server itself: the name of the column a statement
 * returns (the RowDescription field, which is the stored `name`, cut to 63 bytes if it were longer).
 * Postgres reads names in its scanner, the same way in every position, so one position read back
 * is that name everywhere; the statements below also use the name as a relation, a column of it, a
 * CTE, an alias column list and an ORDER BY key, so that a disagreement in any of them makes the
 * statement fail or return a different name. The parser is checked in every one of those positions,
 * and as a function and a type name, against the name Postgres returned.
 *
 * The validator compares these strings to each other and to Postgres's own names (company tables
 * and columns, CTE names against catalog relations, function and type names against its lists), so
 * equality here is what makes those comparisons mean what Postgres will do.
 */

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let client: PoolClient;

beforeAll(async () => {
  db = await createTestDatabase();
  client = await db.pool.connect();
}, 60_000);
afterAll(async () => {
  client?.release();
  await db.close();
});

/** Statements in which every `@` is the identifier under test, and Postgres returns one column named by it. */
const TEMPLATES = [
  "select 1 as @",
  "select @.@ from (select 1 as @) as @",
  "with @ as (select 1 as @) select @.@ from @ order by @.@",
  "select @.@ from generate_series(1, 2) as @(@) order by @",
  "select @ from (values (1)) as v(@)",
];
/** Names the templates use that are not the identifier under test. */
const FIXED = new Set(["generate_series", "v"]);
const TABLES = { allowedTables: ["t"], tableColumns: new Map([["t", ["id", "v"]]]) };

/** Every identifier string in the parser's tree: `name`, `alias` and `schema`, wherever they sit. */
function treeNames(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) treeNames(item, out);
    return out;
  }
  if (typeof node !== "object" || node === null) return out;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "_location") continue;
    if ((key === "name" || key === "alias" || key === "schema") && typeof value === "string") out.push(value);
    else treeNames(value, out);
  }
  return out;
}

function accepted(sql: string): boolean {
  try {
    assertReadOnlySelect(sql, TABLES);
    return true;
  } catch (error) {
    if (error instanceof DataError) return false;
    throw error;
  }
}

interface Trip {
  /** The column name Postgres returned, or why it would not run the statement. */
  postgres?: string;
  refused?: string;
  /** Every string the parser gave in an identifier position. */
  parser: string[];
}

async function roundTrip(template: string, identifier: string): Promise<Trip> {
  const sql = template.replaceAll("@", identifier);
  const parser = treeNames(parse(sql)).filter((name) => !FIXED.has(name));
  try {
    const result = await client.query({ text: sql, rowMode: "array" });
    return { postgres: result.fields[0]!.name, parser };
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error), parser };
  }
}

/** The parser's name for `identifier` used as a function name and as a type name. */
function parserCallAndTypeNames(identifier: string): string[] {
  const names: string[] = [];
  for (const sql of [`select ${identifier}(1) as x`, `select 1::${identifier} as x`]) {
    try {
      const [statement] = parse(sql);
      const expr = (statement as { columns: Array<{ expr: { function?: { name: string }; to?: { name: string } } }> }).columns[0]!.expr;
      names.push(expr.function?.name ?? expr.to?.name ?? "<none>");
    } catch {
      // A name the parser cannot take in this position is refused there, whatever Postgres would do.
    }
  }
  return names;
}

async function assertRoundTrips(identifier: string): Promise<number> {
  let compared = 0;
  for (const template of TEMPLATES) {
    const sql = template.replaceAll("@", identifier);
    if (!accepted(sql)) continue;
    const trip = await roundTrip(template, identifier);
    expect(trip.refused, `${JSON.stringify(sql)}: Postgres refused what the validator accepted`).toBeUndefined();
    // As many names as the template has @s: the parser has not merged or dropped one.
    expect(trip.parser.length, JSON.stringify(sql)).toBe(template.split("@").length - 1);
    for (const name of trip.parser) expect(name, JSON.stringify(sql)).toBe(trip.postgres);
    for (const name of parserCallAndTypeNames(identifier)) expect(name, `${identifier} as a function or type name`).toBe(trip.postgres);
    compared += 1;
  }
  return compared;
}

describe("sql_select's accepted names round-trip through Postgres", () => {
  it("gives every accepted form of name exactly as Postgres stores it, in every position", async () => {
    const forms = [
      "a", "abc", "ABC", "MixedCase", "_x", "x_1", "order_total", "a".repeat(63), "Q".repeat(63),
      '"a"', '"ABC"', '"Total Sales"', '"a  b"', "\"it's\"", '"order"', '"select"', '"$1"', '"a-b.c"', '"x y z!"',
      `"${"Z".repeat(63)}"`, '"!#$%&\'()+,-./:;<=>?@[\\]^_`{|}~"', '"pg_sleep"', '"PG_CLASS"',
    ];
    const tally = new Map<string, number>();
    for (const form of forms) tally.set(form, await assertRoundTrips(form));
    // Each form was accepted, and compared, in every template.
    for (const [form, compared] of tally) expect(compared, form).toBe(TEMPLATES.length);
  });

  it("accepts no name that the parser and Postgres read differently: the forms of the 1.19.0 second review", async () => {
    const forms = [
      `${"a".repeat(64)}`, `"${"a".repeat(64)}"`, `"${"é".repeat(32)}"`, '" pg_sleep"', '"pg_sleep "', '"\tpg_sleep"', '" pg_sleep"',
      '"pg_class\n"', '"a""b"', '""', '"  "', '"café"', '"﻿x"',
    ];
    for (const form of forms) {
      for (const template of TEMPLATES) {
        const sql = template.replaceAll("@", form);
        expect(accepted(sql), JSON.stringify(sql)).toBe(false);
      }
    }
  });

  it("holds for every name the pre-lexer accepts in a few thousand random statements", async () => {
    // A fixed seed, so a failure names a statement that fails again.
    let seed = 20261129;
    const random = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_";
    const WORD = `${LETTERS}0123456789`;
    // Every kind of character a quoted name could hold, the ones each lexer reads its own way among them.
    const WIDE = [...`${WORD} !#$%&'()+,-./:;<=>?@[\\]^\`{|}~`, "\t", "\n", "\r", " ", " ", "　", "﻿", " ", "é", "名", "\u{1f600}", '""', "*"];
    const NARROW = [...`${WORD} !#$%&'()+,-./:;<=>?@[\\]^\`{|}~`];
    /** A length that is often near the 63-byte limit. */
    const length = (): number => (random() < 0.4 ? 58 + Math.floor(random() * 10) : 1 + Math.floor(random() * 12));
    const token = (): string => {
      const kind = random();
      if (kind < 0.3) {
        let word = pick([...LETTERS]);
        const size = length();
        while (word.length < size) word += pick([...WORD]);
        return word;
      }
      const alphabet = kind < 0.65 ? NARROW : WIDE;
      let content = "";
      const size = length();
      while (Buffer.byteLength(content) < size) content += pick(alphabet);
      if (random() < 0.15) content = ` ${content}`;
      if (random() < 0.15) content = `${content}${pick([" ", "\t", " "])}`;
      return `"${content}"`;
    };

    const STATEMENTS = 3000;
    let lexed = 0;
    let compared = 0;
    for (let index = 0; index < STATEMENTS; index += 1) {
      const identifier = token();
      const template = pick(TEMPLATES);
      const sql = template.replaceAll("@", identifier);
      try {
        assertLexicallySafe(sql);
      } catch (error) {
        if (error instanceof DataError) continue;
        throw error;
      }
      lexed += 1;
      let tree: unknown;
      try {
        tree = parse(sql);
      } catch {
        continue;
      }
      const parser = treeNames(tree).filter((name) => !FIXED.has(name));
      let postgres: string;
      try {
        postgres = (await client.query({ text: sql, rowMode: "array" })).fields[0]!.name;
      } catch {
        // Postgres would not run it (a reserved word as a name, say): nothing ran, so nothing to compare.
        continue;
      }
      for (const name of parser) expect(name, JSON.stringify(sql)).toBe(postgres);
      compared += 1;
    }
    // Enough accepted statements to mean something, of each kind.
    expect(lexed).toBeGreaterThan(1500);
    expect(compared).toBeGreaterThan(1200);
  }, 120_000);
});
