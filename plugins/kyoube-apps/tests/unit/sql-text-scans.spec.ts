import { describe, expect, it } from "vitest";
import { unquotedWords, assertLexicallySafe } from "../../src/data/sql-lexical.js";
import { prepareSelect } from "../../src/data/sql-select.js";
import { statementStructure } from "../../src/data/sql-structure.js";

/**
 * Every pass layer one makes over a caller's raw text is linear in it (1.19.0, fix round 3). A
 * review found the trailing trim of prepareSelect quadratic (`/[ \t\r\n;]+$/` is tried from every
 * run of white space: 19.9 kB of spaces inside a string held the event loop half a second). Here
 * each scan is given, at the length limit (20,000 characters), the inputs that would be worst for
 * it, and held to SCAN_MS; and, since a time alone can hide a square that is still small at 20 kB,
 * the time at 20,000 is held to a small multiple of the time at 10,000.
 *
 * The scans (docs/operations.md lists them with these inputs and their measured times):
 * - assertLexicallySafe (sql-lexical.ts): the `/*` search, the control characters, the token walk
 *   (quoted strings and names, the white space after a string, `$n`, names, numbers);
 * - statementStructure (sql-structure.ts): the token and bracket walk;
 * - prepareSelect (sql-select.ts): the three above, `trim()`, and the trims at both ends;
 * - unquotedWords (sql-lexical.ts; in the validator's thread since round 3, with the rest of the
 *   rules): the word walk.
 * The parser and the rules over its tree run in the validator's thread (sql-parse-pool.ts) and are
 * timed there (sql-parse-cost.spec.ts).
 */
const SCAN_MS = 50;
const LIMIT = 20_000;

/** Pads `head` + `body` repeated + `tail` to exactly `length` characters (the body is cut to fit). */
function fill(head: string, body: string, tail: string, length = LIMIT): string {
  const room = length - head.length - tail.length;
  return head + body.repeat(Math.ceil(room / body.length)).slice(0, room) + tail;
}

/** The worst inputs found for any of the scans, at a given length. */
const INPUTS: Record<string, (length: number) => string> = {
  "spaces inside a string": (n) => fill("select '", " ", "' as b", n),
  "spaces between two items": (n) => fill("select 1 as a,", " ", "2 as b", n),
  "line feeds between two items": (n) => fill("select 1 as a,", "\n", "2 as b", n),
  "spaces and tabs at the end": (n) => fill("select 1 as a", " \t", "", n),
  "spaces and semicolons at the end": (n) => fill("select 1 as a", " ;", "", n),
  "spaces at the start": (n) => fill("", " ", "select 1 as a", n),
  "semicolons inside a string": (n) => fill("select '", ";", "' as b", n),
  "runs of spaces then one semicolon, inside a string": (n) => fill("select '", "     ;", "' as b", n),
  "doubled quotes inside a string": (n) => fill("select '", "''", "' as b", n),
  "strings separated by spaces": (n) => fill("select ", "'a'   ", "'z' as b", n),
  "strings separated by line breaks and spaces": (n) => fill("select ", "'a' ||\n  ", "'z' as b", n),
  "slashes and stars inside a string": (n) => fill("select '", "/ * ", "' as b", n),
  "dashes inside a string": (n) => fill("select '", "- ", "' as b", n),
  "quoted names of 63 characters": (n) => fill("select ", `1 as "${"x".repeat(63)}", `, "1 as z", n),
  "names of 63 characters": (n) => fill("select ", `${"x".repeat(63)}, `, "1 as z", n),
  "parameters": (n) => fill("select ", "$1+", "$1 as z", n),
  "numbers with a point": (n) => fill("select ", "1.5+", "1 as z", n),
  "opening brackets": (n) => fill("select ", "(", "", n),
  "brackets": (n) => fill("select ", "(1)+", "1 as z", n),
  "commas": (n) => fill("select 1 as a", ",1", "", n),
  "operators": (n) => fill("select 1 ", "+", "1 as z", n),
  "words": (n) => fill("select ", "a ", "", n),
  "a single word": (n) => fill("select ", "a", "", n),
};

function timeMs(work: () => unknown): number {
  const started = performance.now();
  try {
    work();
  } catch {
    // A refusal is an answer too: what is timed is the scan.
  }
  return performance.now() - started;
}

/**
 * The fastest of nine runs: what the scan costs, not what the machine did meanwhile (with the whole
 * suite running beside it, three were not enough: a pause in all three made a ratio of 5 to 14).
 */
function cost(work: () => unknown): number {
  let fastest = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 9; run += 1) fastest = Math.min(fastest, timeMs(work));
  return fastest;
}

const SCANS: Record<string, (sql: string) => unknown> = {
  assertLexicallySafe,
  statementStructure,
  prepareSelect,
  unquotedWords,
};

describe("layer one's passes over the caller's text", () => {
  for (const [scan, run] of Object.entries(SCANS)) {
    it(`${scan} is linear on every input found worst for any scan, at ${LIMIT.toLocaleString("en-US")} characters`, () => {
      const lines: string[] = [];
      for (const [name, make] of Object.entries(INPUTS)) {
        const whole = make(LIMIT);
        expect(whole.length).toBe(LIMIT);
        const quarter = make(LIMIT / 4);
        // Warmed, so that the first input is not timed against the compiler.
        timeMs(() => run(quarter));
        timeMs(() => run(whole));
        // Four times the text: four times the time if linear, sixteen if a square. Measured up to three
        // times, as the whole suite runs beside it and can pause any one measurement.
        let atWhole = Number.POSITIVE_INFINITY;
        let ratio = Number.POSITIVE_INFINITY;
        for (let round = 0; round < 3 && (atWhole >= SCAN_MS || (atWhole > 2 && ratio >= 8)); round += 1) {
          const whole1 = cost(() => run(whole));
          const quarter1 = cost(() => run(quarter));
          atWhole = Math.min(atWhole, whole1);
          ratio = Math.min(ratio, whole1 / Math.max(quarter1, 0.05));
        }
        lines.push(`${name}: ${atWhole.toFixed(2)} ms (${ratio.toFixed(1)} times a quarter of it)`);
        expect(atWhole, `${scan} on ${name}`).toBeLessThan(SCAN_MS);
        // Under two milliseconds the timer's own noise decides.
        if (atWhole > 2) expect(ratio, `${scan} on ${name}: 20,000 against 5,000 characters`).toBeLessThan(8);
      }
      if (process.env.KYOUBE_SQL_SCANS_OUT) process.stderr.write(`${scan}\n  ${lines.join("\n  ")}\n`);
    });
  }
});
