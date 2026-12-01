#!/usr/bin/env node
// Builds src/data/sql-node-inventory.ts, the node text format sql_select's judge reads
// (src/data/sql-judge.ts), from Postgres's own source, one major version at a time.
//
// Postgres writes a stored query tree (pg_proc.prosqlbody) with nodeToString. Since Postgres 16
// the code that writes each node is generated at build time from the node headers by
// src/backend/nodes/gen_node_support.pl, as outfuncs.funcs.c; three nodes of a query tree are
// written by hand in src/backend/nodes/outfuncs.c (Const, BoolExpr, RangeTblEntry). This script
// reads both, and the enums the judge compares against from the headers, and prints the fields of
// each node in the order Postgres writes them, with how each is written.
//
// To add a major version (docs/upgrading.md, "A new Postgres major version"):
//   1. Fetch that version's branch of the public Postgres source (REL_<n>_STABLE): the files
//      src/backend/nodes/{gen_node_support.pl,outfuncs.c}, src/backend/catalog/Catalog.pm and the
//      headers gen_node_support.pl names in @all_input_files, under an include directory.
//   2. Run Postgres's generator on them, somewhere without network access:
//        cd <include dir> && perl -I <dir of Catalog.pm> <gen_node_support.pl> --outdir <out> <the headers>
//   3. node scripts/sql-node-inventory.mjs <n>=<dir> [<m>=<dir> …] > src/data/sql-node-inventory.ts
//      where each <dir> holds outfuncs.funcs.c (step 2), outfuncs.c, primnodes.h, parsenodes.h and
//      nodes.h of that version.
//   4. Read the difference from the version before it, give every new field of an accepted node a
//      rule in sql-judge.ts (tests/unit/sql-judge-inventory.spec.ts fails until each has one), add
//      the version to SUPPORTED_POSTGRES_MAJORS there and in docker/bootstrap/src/apps-db.ts, capture
//      fixtures from a server of that version (tests/integration/sql-judge-fixtures.spec.ts) and
//      run the whole integration suite against it.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** How a field is written: see sql-node-text.ts FieldKind. */
const KIND = { BOOL: "b", INT: "i", UINT: "i", UINT64: "i", LONG: "i", ENUM: "i", LOCATION: "i", OID: "o", CHAR: "c", FLOAT: "f", STRING: "s", NODE: "n", BITMAPSET: "m" };

/**
 * The nodes an analysed query tree can hold: every node of primnodes.h, and the ones parsenodes.h
 * lists under "Nodes for a Query tree" (Query itself among them; RangeTblEntry is read apart). The
 * raw parse tree's nodes and the utility statements are left out: the judge accepts none of them, and
 * a tag that is not here is refused as unknown.
 */
const QUERY_TREE_PARSENODES = ["Query", "RTEPermissionInfo", "RangeTblFunction", "TableSampleClause", "WithCheckOption", "SortGroupClause", "GroupingSet", "WindowClause", "RowMarkClause", "CommonTableExpr", "CTESearchClause", "CTECycleClause", "SetOperationStmt", "MergeAction"];

/** The enums whose values the judge names. */
const ENUMS = ["CmdType", "RTEKind", "ParamKind", "CoercionForm", "SQLValueFunctionOp", "SubLinkType", "MinMaxOp", "RowCompareType", "SetOperation", "JoinType", "NullTestType", "BoolTestType", "CTEMaterialize", "LimitOption", "QuerySource", "OverridingKind"];

function fieldsOf(body, where) {
  const fields = [];
  for (const line of body.split("\n")) {
    const text = line.trim();
    let match = text.match(/^WRITE_(\w+)_FIELD\(([\w.]+)(?:, \w+)?\);$/);
    if (match) {
      if (!KIND[match[1]]) throw new Error(`${where}: unknown macro ${text}`);
      fields.push(`${match[2]}:${KIND[match[1]]}`);
      continue;
    }
    match = text.match(/^WRITE_(\w+)_ARRAY\((\w+), .*\);$/);
    if (match) {
      // Arrays that are not Lists: plan and path nodes only. A query tree node with one would need a reader.
      fields.push(`${match[2]}:array`);
      continue;
    }
    if (text === "" || text.startsWith("WRITE_NODE_TYPE") || text.startsWith("/*") || text.startsWith("*")) continue;
    fields.push(`?:${text}`);
  }
  return fields;
}

function functionBody(source, name, where) {
  const match = source.match(new RegExp(`^_out${name}\\(StringInfo str, const \\w+ \\*node\\)\\n\\{\\n([\\s\\S]*?)^\\}`, "m"));
  if (!match) throw new Error(`${where}: no _out${name}`);
  return match[1];
}

function enumValues(header, name) {
  const match = header.match(new RegExp(`typedef enum ${name}\\s*\\{([\\s\\S]*?)\\}\\s*${name};`));
  if (!match) return null;
  const body = match[1].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const values = {};
  let next = 0;
  for (const part of body.split(",")) {
    const text = part.trim();
    if (text === "") continue;
    const member = text.match(/^(\w+)(?:\s*=\s*(-?\w+))?$/);
    if (!member) throw new Error(`enum ${name}: cannot read "${text}"`);
    if (member[2] !== undefined) {
      next = /^-?\d+$/.test(member[2]) ? Number(member[2]) : values[member[2]];
      if (next === undefined) throw new Error(`enum ${name}: cannot read "${text}"`);
    }
    values[member[1]] = next;
    next += 1;
  }
  return values;
}

function inventory(dir) {
  const generated = readFileSync(join(dir, "outfuncs.funcs.c"), "utf8");
  const written = readFileSync(join(dir, "outfuncs.c"), "utf8");
  const headers = ["nodes.h", "primnodes.h", "parsenodes.h"].map((file) => readFileSync(join(dir, file), "utf8")).join("\n");
  const primnodes = readFileSync(join(dir, "primnodes.h"), "utf8");
  const kept = new Set([...[...primnodes.matchAll(/^typedef struct (\w+)$/gm)].map((match) => match[1]), ...QUERY_TREE_PARSENODES]);
  // A node that is another's struct under its own tag (DistinctExpr and NullIfExpr are OpExpr).
  for (const match of primnodes.matchAll(/^typedef (\w+) (\w+);$/gm)) if (kept.has(match[1])) kept.add(match[2]);
  const nodes = {};
  for (const fn of generated.matchAll(/^_out(\w+)\(StringInfo str, const \w+ \*node\)\n\{\n([\s\S]*?)^\}/gm)) {
    const tag = fn[2].match(/WRITE_NODE_TYPE\("(\w+)"\)/)?.[1];
    if (!tag) throw new Error(`no node type in _out${fn[1]}`);
    if (!kept.has(fn[1])) continue;
    nodes[tag] = fieldsOf(fn[2], tag).join(" ");
  }
  // Written by hand: Const ends with its value, a datum; BoolExpr starts with its operator, a bare word.
  const constBody = functionBody(written, "Const", dir);
  if (!/appendStringInfoString\(str, " :constvalue "\);\s*if \(node->constisnull\)\s*appendStringInfoString\(str, "<>"\);\s*else\s*outDatum\(/.test(constBody)) throw new Error("_outConst is not as this script reads it");
  nodes.CONST = [...fieldsOf(constBody, "CONST").filter((field) => !field.startsWith("?:")), "constvalue:d"].join(" ");
  const boolBody = functionBody(written, "BoolExpr", dir);
  if (!/opstr = "and";[\s\S]*opstr = "or";[\s\S]*opstr = "not";[\s\S]*appendStringInfoString\(str, " :boolop "\);\s*outToken\(str, opstr\);/.test(boolBody)) throw new Error("_outBoolExpr is not as this script reads it");
  nodes.BOOLEXPR = ["boolop:w", ...fieldsOf(boolBody, "BOOLEXPR").filter((field) => !field.startsWith("?:"))].join(" ");
  // RangeTblEntry: fields before the switch on rtekind, one list per kind, fields after it.
  const rteBody = functionBody(written, "RangeTblEntry", dir);
  const [head, rest] = rteBody.split(/^\tswitch \(node->rtekind\)\n\t\{\n/m);
  const [cases, tail] = rest.split(/^\t\}\n/m);
  const kinds = enumValues(headers, "RTEKind");
  const byKind = {};
  for (const block of cases.split(/^\t\tcase /m).slice(1)) {
    const name = block.match(/^(\w+):/)[1];
    if (!(name in kinds)) throw new Error(`RangeTblEntry: unknown kind ${name}`);
    byKind[kinds[name]] = fieldsOf(block.slice(block.indexOf("\n")).replace(/^\t+break;$/m, "").replace(/^\t+default:[\s\S]*$/m, ""), `RANGETBLENTRY ${name}`).join(" ");
  }
  for (const [name, value] of Object.entries(kinds)) if (!(value in byKind)) throw new Error(`RangeTblEntry: no case for ${name}`);
  const rte = { head: fieldsOf(head, "RANGETBLENTRY").join(" "), byKind, tail: fieldsOf(tail, "RANGETBLENTRY").join(" ") };
  const enums = {};
  for (const name of ENUMS) {
    const values = enumValues(headers, name);
    if (!values) throw new Error(`no enum ${name} in ${dir}`);
    enums[name] = values;
  }
  return { nodes, rte, enums };
}

const versions = {};
for (const arg of process.argv.slice(2)) {
  const [major, dir] = arg.split("=");
  if (!/^\d+$/.test(major) || !dir) throw new Error("usage: sql-node-inventory.mjs <major>=<dir> …");
  versions[major] = inventory(dir);
}
if (Object.keys(versions).length === 0) throw new Error("usage: sql-node-inventory.mjs <major>=<dir> …");

const lines = [];
lines.push("// Generated by scripts/sql-node-inventory.mjs from Postgres's source (REL_<major>_STABLE). Do not edit by hand.");
lines.push("// Per major version: every node an analysed query tree can hold, with its fields in the order");
lines.push("// they are written and how each is written (sql-node-text.ts FieldKind); RangeTblEntry, whose");
lines.push("// fields depend on its kind; and the enums sql-judge.ts names.");
lines.push("");
lines.push("export interface NodeInventory {");
lines.push("  readonly nodes: Readonly<Record<string, string>>;");
lines.push("  readonly rte: { readonly head: string; readonly byKind: Readonly<Record<number, string>>; readonly tail: string };");
lines.push("  readonly enums: Readonly<Record<string, Readonly<Record<string, number>>>>;");
lines.push("}");
lines.push("");
lines.push("export const NODE_INVENTORY: Readonly<Record<number, NodeInventory>> = {");
for (const [major, { nodes, rte, enums }] of Object.entries(versions)) {
  lines.push(`  ${major}: {`);
  lines.push("    nodes: {");
  for (const [tag, fields] of Object.entries(nodes)) {
    if (/(^|\s)\?:|:array(\s|$)/.test(fields)) throw new Error(`${tag} has a field this script cannot read: ${fields}`);
    lines.push(`      ${tag}: ${JSON.stringify(fields)},`);
  }
  lines.push("    },");
  lines.push("    rte: {");
  lines.push(`      head: ${JSON.stringify(rte.head)},`);
  lines.push("      byKind: {");
  for (const [kind, fields] of Object.entries(rte.byKind)) lines.push(`        ${kind}: ${JSON.stringify(fields)},`);
  lines.push("      },");
  lines.push(`      tail: ${JSON.stringify(rte.tail)},`);
  lines.push("    },");
  lines.push("    enums: {");
  for (const [name, values] of Object.entries(enums)) lines.push(`      ${name}: ${JSON.stringify(values)},`);
  lines.push("    },");
  lines.push("  },");
}
lines.push("};");
console.log(lines.join("\n"));
