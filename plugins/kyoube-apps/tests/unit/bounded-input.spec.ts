import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { APP_MANIFEST_SCHEMA } from "../../src/apps/manifest.js";
import { CONNECTION_TOOL_DEFINITIONS } from "../../src/connections/tools.js";
import { questionSchema, questionsSchema } from "../../src/decisions/contract.js";
import { MCP_TASK_DEFINITIONS } from "../../src/mcp/task-tools.js";
import { DATA_TOOL_PARAMS } from "../../src/tools.js";

/**
 * A request of 10 MB, the most the server takes, holds about five million list entries. zod keeps
 * a problem for each bad one, which took the worker 5 GB for one request (GHSA-mrhx-c7xc-m3w5).
 * So a list or a named set is refused by its size, as one problem, before its entries are looked at.
 */
const MANY = 50_000;
const ones = Array(MANY).fill(1);
const named = Object.fromEntries(ones.map((one, i) => [`k${i.toString(36)}`, one]));
const bad = Object.fromEntries(Object.keys(named).map((key) => [key, true]));
const manifest = { name: "A", slug: "app-one", tables: [{ name: "t" }] };
const task = { agent: "a", title: "t", instructions: "i" };
const tool = (definitions: ReadonlyArray<{ name: string; schema: z.ZodType }>, name: string): z.ZodType => definitions.find((one) => one.name === name)!.schema;

const OVERSIZED: Array<[string, z.ZodType, unknown]> = [
  ["rows to insert", DATA_TOOL_PARAMS.insert, { table: "t", rows: ones }],
  ["row ids", DATA_TOOL_PARAMS.delete, { table: "t", ids: ones }],
  ["a table's fields", DATA_TOOL_PARAMS.createTable, { name: "t", fields: ones }],
  ["a new field's choices", DATA_TOOL_PARAMS.addField, { table: "t", field: { name: "f", kind: "select", options: { choices: ones } } }],
  ["a field's new choices", DATA_TOOL_PARAMS.updateField, { table: "t", field: "f", choices: ones }],
  ["the fields a query returns", DATA_TOOL_PARAMS.query, { table: "t", fields: ones }],
  ["a query's order", DATA_TOOL_PARAMS.query, { table: "t", orderBy: ones }],
  ["a manifest's surfaces", APP_MANIFEST_SCHEMA, { ...manifest, surfaces: ones }],
  ["a manifest's decision sets", APP_MANIFEST_SCHEMA, { ...manifest, decisions: named }],
  ["a manifest's task templates", APP_MANIFEST_SCHEMA, { ...manifest, tasks: named }],
  ["a task template's inputs", APP_MANIFEST_SCHEMA, { ...manifest, tasks: { one: { ...task, inputs: named } } }],
  ["a task template's writes", APP_MANIFEST_SCHEMA, { ...manifest, tasks: { one: { ...task, writes: ones } } }],
  ["questions", questionsSchema, named],
  ["a choice's options", questionSchema, { type: "choice", instructions: "i", options: named }],
  ["a connection call's query", tool(CONNECTION_TOOL_DEFINITIONS, "connections_call"), { name: "c", query: named }],
  ["a connection call's headers", tool(CONNECTION_TOOL_DEFINITIONS, "connections_call"), { name: "c", headers: named }],
  ["a started task's inputs", tool(MCP_TASK_DEFINITIONS, "apps_task_start"), { app: "app-one", template: "one", inputs: bad }],
];

describe("oversized input", () => {
  it.each(OVERSIZED)("%s: refused as one problem, not one per entry", (_name, schema, input) => {
    const parsed = schema.safeParse(input);
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues).toHaveLength(1);
  });
});

/** The text from the bracket at `open` to the one that closes it, brackets in strings and patterns aside. */
function bracketed(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i]!;
    if (c === '"' || c === "'" || c === "`") { for (i++; source[i] !== c; i++) if (source[i] === "\\") i++; }
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && --depth === 0) return source.slice(open, i + 1);
  }
  throw new Error("unbalanced source");
}

/** The calls chained on what ends at `at`: `.min(1).max(5)` gives `min(1)`, `max(5)`. */
function chained(source: string, at: number): string[] {
  const calls: string[] = [];
  for (let match; (match = /^\s*\.(\w+)(?=\()/.exec(source.slice(at)));) {
    const args = bracketed(source, at + match[0].length);
    calls.push(match[1]! + args);
    at += match[0].length + args.length;
  }
  return calls;
}

/** Whether a list's maximum comes first among its checks: after another one, zod looks at every entry before it. */
const capped = (calls: string[]): boolean => calls.find((call) => !/^(min|nonempty)\(/.test(call))?.startsWith("max(") ?? false;

/** Lists with no `max`, and named sets that check their entries without `boundedRecord`. */
function unbounded(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/\bz\.(array|record|partialRecord|looseRecord|set|map)(?=\()|\.(array(?=\(\))|catchall(?=\()|rest(?=\())/g)) {
    const open = match.index + match[0].length;
    const args = bracketed(source, open);
    // Any name with any value: no entry can be bad, so none leaves a problem behind.
    if (match[1] === "record" && args === "(z.string(), z.unknown())") continue;
    if ((match[1] ?? match[2]) === "array" && capped(chained(source, open + args.length))) continue;
    found.push(match[0] + args.slice(0, 60));
  }
  return found;
}

describe("every list and named set in the plugins' checks states its size", () => {
  it("sees the ones that don't", () => {
    expect(unbounded("z.array(z.string())")).toHaveLength(1);
    expect(unbounded("z.array(z.array(z.string()).max(2))")).toHaveLength(1);
    expect(unbounded("z.array(z.string().max(5)).optional()")).toHaveLength(1);
    expect(unbounded("z.record(z.string(), z.string())")).toHaveLength(1);
    expect(unbounded('z.array(z.string().regex(/a/, "no )")).min(1)\n    .max(5).optional()')).toEqual([]);
    expect(unbounded("z.record(z.string(), z.unknown())")).toEqual([]);
    // zod looks at the entries first when another check stands before the maximum.
    expect(unbounded("z.array(z.string()).refine(() => true).max(5)")).toHaveLength(1);
    expect(unbounded("z.string().array()")).toHaveLength(1);
    expect(unbounded("z.string().array().max(5)")).toEqual([]);
    for (const other of ["z.partialRecord(z.string(), z.string())", "z.looseRecord(z.string(), z.string())", "z.object({}).catchall(z.string())", "z.tuple([]).rest(z.string())"]) {
      expect(unbounded(other), other).toHaveLength(1);
    }
  });

  const plugins = fileURLToPath(new URL("../../../", import.meta.url));
  const sources = readdirSync(plugins).flatMap((plugin) => {
    const src = join(plugins, plugin, "src");
    try { return readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file)).map((file) => join(src, file)); } catch { return []; }
  }).filter((file) => /from "zod"/.test(readFileSync(file, "utf8")));

  it("finds the checks", () => { expect(sources.length).toBeGreaterThan(12); });

  it.each(sources.map((file) => [relative(plugins, file), file]))("%s", (name, file) => {
    if (name === join("kyoube-apps", "src", "bounded-record.ts")) return;
    expect(unbounded(readFileSync(file, "utf8"))).toEqual([]);
  });
});
