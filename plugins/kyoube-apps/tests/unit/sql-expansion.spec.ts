import { readFileSync } from "node:fs";
import { parse } from "pgsql-ast-parser";
import { describe, expect, it } from "vitest";
import { assertReadOnlySelect, assertSelectAllowedShape, parseSelectHere } from "../../src/data/sql-select.js";
import { EXPRESSION_FORMS, MAX_EXPANDED_BYTES, STATEMENT_FIELDS, formOf, type OperandRule } from "../../src/data/sql-shape.js";
import { ANALYSIS_MEMORY_PER_EXPANDED_BYTE, EXPANSION_COLUMNS, K1, expansionCatalogue, fill, positionsOf } from "../sql-expansion-forms.js";

/**
 * The expanded size (src/data/sql-shape.ts; 1.19.0, fix round 4) is complete by construction: the
 * validator admits only the forms of EXPRESSION_FORMS and the fields of STATEMENT_FIELDS, and this
 * holds both lists to the measured catalogue (tests/sql-expansion-forms.ts) and the catalogue's
 * measurements on Postgres 16 and 17 (tests/fixtures/sql-expansion-measured.json, written by
 * tests/integration/sql-expansion-measured.spec.ts). A form or a field added to the validator
 * without a statement that grows it, measured on both versions, fails here.
 */

const options = { allowedTables: ["t", "orders"], tableColumns: new Map([["t", EXPANSION_COLUMNS], ["orders", ["id", "ref", "qty", "paid"]]]) };
const expanded = (sql: string): number | undefined => {
  try {
    return assertSelectAllowedShape(parseSelectHere(sql), options).expandedBytes;
  } catch {
    return undefined;
  }
};

const nest = (inner: string, depth: number, wrap: (x: string) => string): string => {
  let x = inner;
  for (let i = 0; i < depth; i += 1) x = wrap(x);
  return x;
};
const between = (depth: number, inner = "a.paid"): string => `select 1 as one from orders a where ${nest(inner, depth, (x) => `(${x} between false and true)`)}`;
const inTwo = (depth: number): string => `select 1 as one from orders a where ${nest("a.paid", depth, (x) => `(${x} in (a.paid, a.paid))`)}`;

describe("layer one counts the copies Postgres makes (the review of fix round 3)", () => {
  // Postgres analyses `x BETWEEN a AND b` as x >= a AND x <= b, and `x IN (i1, …)` with a copy of x for each
  // item that holds a column, so nesting doubles what it builds at every level. Measured on 16.15 and 17.11
  // before this: 13 levels stored 5.9 MB of tree, 16 levels 47 MB; at 21 levels PREPARE ran 6 s, at 22 levels
  // 10.5 s and 8.9 GB of backend memory, past the analysis limit and the call's deadline.
  for (const depth of [13, 16, 21, 22]) {
    it(`refuses BETWEEN nested ${depth} deep, naming BETWEEN`, () => {
      expect(() => assertReadOnlySelect(between(depth), options)).toThrow(/^invalid: the statement is too large for sql_select: .*BETWEEN analyses the expression on its left twice/);
    });
  }
  for (const depth of [13, 15]) {
    it(`refuses IN nested ${depth} deep, naming IN`, () => {
      expect(() => assertReadOnlySelect(inTwo(depth), options)).toThrow(/^invalid: the statement is too large for sql_select: .*IN analyses the expression on its left once for each item/);
    });
  }
  // With an 18,000-character constant it stored 31.4 MB and wrote 13.3 MB of WAL in one probe.
  it("refuses a long constant copied by nested BETWEEN", () => {
    expect(() => assertReadOnlySelect(between(9, `(a.ref = '${"Qz7".repeat(6000)}')`), options)).toThrow(/^invalid: the statement is too large for sql_select/);
  });
  it("and admits BETWEEN and IN as people write them, nested a few deep", () => {
    expect(expanded(between(4))).toBeLessThan(MAX_EXPANDED_BYTES);
    expect(expanded(inTwo(4))).toBeLessThan(MAX_EXPANDED_BYTES);
    expect(expanded(`select 1 as one from orders a where a.qty in (${Array.from({ length: 200 }, (_, i) => i).join(", ")})`)).toBeLessThan(MAX_EXPANDED_BYTES);
  });
});

describe("what the parser refuses outright (so no factor is needed for it)", () => {
  const refused = [
    "a.qty between symmetric 1 and 2", "a.qty not between symmetric 1 and 2", "a.qty is distinct from 1", "a.qty is not distinct from 1",
    "a.ref like 'x' escape '!'", "a.ref similar to 'x'", "a.ref not similar to 'x'", "a.ref similar to 'x' escape '!'", "(a.qty, a.ref) in (select 1, 'x')", "(a.qty, 1) = (select 1, 1)",
  ];
  for (const condition of refused) {
    it(condition, () => {
      expect(() => assertReadOnlySelect(`select 1 as one from orders a where ${condition}`, options)).toThrow(/^invalid: /);
    });
  }
  it("and WITHIN GROUP, which no function on the list takes", () => {
    expect(() => assertReadOnlySelect("select string_agg(a.ref, ',') within group (order by a.qty) as x from orders a", options)).toThrow(/^invalid: /);
  });
});

type Trail = Array<{ node: Record<string, unknown>; key: string }>;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const STATEMENT_KINDS: Record<string, string> = { select: "SELECT", union: "UNION", "union all": "UNION", values: "VALUES", with: "WITH", "with recursive": "WITH RECURSIVE" };
const MARK = "zz_mark";

/** The fields from the root of the parser's tree down to the marker. */
function trailTo(value: unknown, trail: Trail): Trail | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = trailTo(item, trail);
      if (found) return found;
    }
    return undefined;
  }
  if (!isObject(value)) return undefined;
  if (value.type === "ref" && value.name === MARK) return trail;
  for (const key of Object.keys(value)) {
    if (key === "_location") continue;
    const found = trailTo(value[key], [...trail, { node: value, key }]);
    if (found) return found;
  }
  return undefined;
}

/** For each node with a type above the marker: its kind and the fields down to the next such node, as `kind:field.field`. */
function signatures(trail: Trail): string[] {
  const out: string[] = [];
  // A JOIN's own node has a type ("INNER JOIN"…) but is a part of the FROM item it stands on.
  const typed = (i: number): boolean => typeof trail[i]!.node.type === "string" && !(i > 0 && trail[i - 1]!.key === "join");
  for (let i = 0; i < trail.length; i += 1) {
    const { node } = trail[i]!;
    if (!typed(i)) continue;
    const keys = [trail[i]!.key];
    for (let j = i + 1; j < trail.length && !typed(j); j += 1) keys.push(trail[j]!.key);
    const inFrom = i > 0 && trail[i - 1]!.key === "from";
    const type = String(node.type);
    const kind = STATEMENT_KINDS[type]
      ?? (inFrom && type === "table" ? "a table in FROM" : inFrom && type === "statement" ? "a subquery in FROM" : formOf(node) ?? type);
    out.push(`${kind}:${keys.join(".")}`);
  }
  return out;
}

/** Every node's form in a tree. */
function formsIn(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) formsIn(item, into);
    return;
  }
  if (!isObject(value)) return;
  if (typeof value.type === "string") {
    const form = formOf(value);
    if (form !== undefined) into.add(form);
    if (value.type === "call" && Array.isArray(value.args) && value.args.length === 0 && form !== undefined) withoutArguments.add(form);
  }
  for (const key of Object.keys(value)) if (key !== "_location") formsIn(value[key], into);
}

/** The operand paths of a rule: `key` for an operand, `key.sub` for the operands of a part walked by its own rule. */
function operandPaths(rule: OperandRule, prefix = ""): string[] {
  const out: string[] = [];
  for (const [key, operand] of Object.entries(rule.operands ?? {})) {
    if (typeof operand === "object") out.push(...operandPaths(operand.each, `${prefix}${key}.`));
    else out.push(`${prefix}${key}`);
  }
  return out;
}

const catalogue = expansionCatalogue();
/** Calls the catalogue writes without arguments (now(), rank() OVER (…)…): their `args` has nothing to grow. */
const withoutArguments = new Set<string>();
const covered = new Set<string>();
const present = new Set<string>();

/** Statements of the catalogue the parser refuses: there must be none (each is to grow something the validator admits). */
const unparsed: string[] = [];
for (const [name, template] of Object.entries(catalogue)) {
  try {
    formsIn(parse(fill(template, -1, 1)), present);
  } catch {
    unparsed.push(name);
    continue;
  }
  positionsOf(template).forEach((_, at) => {
    const trail = trailTo(parse(fill(template, at, 1, `a.${MARK}`)), []);
    if (!trail) throw new Error(`no marker in ${name} @${at}`);
    for (const signature of signatures(trail)) covered.add(signature);
  });
}

/** Where each field of STATEMENT_FIELDS is grown (a signature some measured statement covers), or null for a field that holds no expression. */
const STATEMENT_POSITIONS: Record<keyof typeof STATEMENT_FIELDS, Record<string, string | null>> = {
  SELECT: { columns: "SELECT:columns.expr", from: "SELECT:from", where: "SELECT:where", groupBy: "SELECT:groupBy", having: "SELECT:having", limit: "SELECT:limit.limit", orderBy: "SELECT:orderBy.by", distinct: "SELECT:distinct" },
  "a column of SELECT": { expr: "SELECT:columns.expr", alias: null },
  LIMIT: { limit: "SELECT:limit.limit", offset: "SELECT:limit.offset" },
  UNION: { left: "UNION:left", right: "UNION:right" },
  VALUES: { values: "VALUES:values" },
  WITH: { bind: "WITH:bind.statement", in: "WITH:in" },
  "WITH query": { alias: null, statement: "WITH:bind.statement" },
  "WITH RECURSIVE": { alias: null, columnNames: null, bind: "WITH RECURSIVE:bind", in: "WITH RECURSIVE:in" },
  JOIN: { on: "a table in FROM:join.on", using: null },
  "a table in FROM": { name: null, lateral: null, join: "a table in FROM:join.on" },
  "a subquery in FROM": { statement: "a subquery in FROM:statement", alias: null, lateral: null, columnNames: null, db: null, join: null },
  "a function in FROM": { alias: null, lateral: null, withOrdinality: null, join: null },
};

describe("every form and field the validator admits has a statement that grows it", () => {
  it("the parser reads every statement of the catalogue", () => {
    expect(unparsed).toEqual([]);
  });
  it("every form of EXPRESSION_FORMS appears in the catalogue", () => {
    expect(Object.keys(EXPRESSION_FORMS).filter((form) => !present.has(form))).toEqual([]);
  });
  it("every operand of every form is grown by one of its statements (the clauses of a call by one call, as every call shares them)", () => {
    const missing: string[] = [];
    for (const [form, rule] of Object.entries(EXPRESSION_FORMS)) {
      for (const path of operandPaths(rule)) {
        if (covered.has(`${form}:${path}`)) continue;
        if (form.startsWith("call ") && path !== "args" && [...covered].some((each) => each.startsWith("call ") && each.endsWith(`:${path}`))) continue;
        if (form.startsWith("call ") && path === "args" && withoutArguments.has(form)) continue;
        missing.push(`${form}:${path}`);
      }
    }
    expect(missing).toEqual([]);
  });
  it("every field of STATEMENT_FIELDS is placed, and those that hold expressions are grown", () => {
    for (const [kind, fields] of Object.entries(STATEMENT_FIELDS)) {
      expect(Object.keys(STATEMENT_POSITIONS[kind as keyof typeof STATEMENT_FIELDS]).sort(), kind).toEqual([...fields].sort());
    }
    const missing = Object.values(STATEMENT_POSITIONS).flatMap((fields) => Object.values(fields)).filter((each): each is string => each !== null && !covered.has(each));
    expect(missing).toEqual([]);
  });
});

interface FixtureRow { name: string; at: number; k2Terms?: number; error?: string; k1?: { bytes: number; memory: number }; k2?: { bytes: number; memory: number } }
const fixture = JSON.parse(readFileSync(new URL("../fixtures/sql-expansion-measured.json", import.meta.url), "utf8")) as Record<string, { K1: number; rows: FixtureRow[] }>;

describe.each(["16", "17"])("against what Postgres %s built for each statement of the catalogue", (major) => {
  const measured = fixture[major];
  it("was measured, for every statement and position of the catalogue as it stands", () => {
    expect(measured, `run tests/integration/sql-expansion-measured.spec.ts on Postgres ${major} with KYOUBE_SQL_EXPANSION_OUT`).toBeDefined();
    expect(measured!.K1).toBe(K1);
    const want = Object.entries(catalogue).flatMap(([name, template]) => (positionsOf(template).length === 0 ? [`${name} @-1`] : positionsOf(template).map((_, at) => `${name} @${at}`)));
    expect(measured!.rows.map((row) => `${row.name} @${row.at}`).sort()).toEqual(want.sort());
  });
  it("the expanded size is at least the stored tree, and the backend grew at most ANALYSIS_MEMORY_PER_EXPANDED_BYTE for each of its bytes", () => {
    const over: string[] = [];
    for (const row of measured?.rows ?? []) {
      if (row.error !== undefined) {
        // Only what Postgres's grammar refuses: it builds nothing.
        if (!/syntax error/.test(row.error)) over.push(`${row.name} @${row.at}: ${row.error}`);
        continue;
      }
      const template = catalogue[row.name];
      if (template === undefined) continue;
      const e1 = expanded(fill(template, row.at, K1));
      const e2 = expanded(fill(template, row.at, row.k2Terms ?? K1));
      if (e1 !== undefined && row.k1!.bytes > e1) over.push(`${row.name} @${row.at}, ${K1} terms: stored ${row.k1!.bytes}, counted ${e1}`);
      if (e2 !== undefined && row.k2!.bytes > e2) over.push(`${row.name} @${row.at}, ${row.k2Terms} terms: stored ${row.k2!.bytes}, counted ${e2}`);
      if (row.at >= 0 && e1 !== undefined && e2 !== undefined && e2 > e1 && row.k2!.memory - row.k1!.memory > ANALYSIS_MEMORY_PER_EXPANDED_BYTE * (e2 - e1)) {
        over.push(`${row.name} @${row.at}: grew ${row.k2!.memory - row.k1!.memory} bytes for ${e2 - e1} counted`);
      }
    }
    expect(over).toEqual([]);
    // Parsing the 456 statements of 512 terms on the main thread takes some seconds.
  }, 120_000);
});
