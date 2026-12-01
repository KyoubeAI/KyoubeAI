import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCEPTED_NODES, ruleSuitsKind, SUPPORTED_POSTGRES_MAJORS } from "../../src/data/sql-judge.js";
import { NODE_INVENTORY } from "../../src/data/sql-node-inventory.js";
import { parseFieldList } from "../../src/data/sql-node-text.js";

/**
 * The judge's rules (src/data/sql-judge.ts ACCEPTED_NODES) against the node inventory generated
 * from Postgres's source (src/data/sql-node-inventory.ts): for every supported version, every
 * field Postgres writes for an accepted node has a rule, and a rule of the right sort for how the
 * field is written. A field that holds an OID can then only have a rule that judges an OID. This
 * is what fails first when a new major version's inventory is added.
 */
function fieldsOf(major: number, tag: string): Array<{ name: string; kind: string }> {
  const inventory = NODE_INVENTORY[major]!;
  if (tag === "RANGETBLENTRY") return [inventory.rte.head, ...Object.values(inventory.rte.byKind), inventory.rte.tail].flatMap((list) => parseFieldList(list));
  return parseFieldList(inventory.nodes[tag]!);
}

describe("the judge's rules cover the node inventory", () => {
  it("has an inventory for every supported version, and supports no version without one", () => {
    expect(SUPPORTED_POSTGRES_MAJORS).toEqual([16, 17]);
    expect(Object.keys(NODE_INVENTORY).map(Number).sort()).toEqual([...SUPPORTED_POSTGRES_MAJORS].sort());
  });

  it.each(SUPPORTED_POSTGRES_MAJORS)("knows every accepted node in Postgres %i's inventory", (major) => {
    for (const tag of Object.keys(ACCEPTED_NODES)) {
      if (tag === "RANGETBLENTRY") continue;
      expect(Object.hasOwn(NODE_INVENTORY[major]!.nodes, tag), tag).toBe(true);
    }
  });

  it.each(SUPPORTED_POSTGRES_MAJORS)("has a rule of the right sort for every field Postgres %i writes for an accepted node", (major) => {
    const missing: string[] = [];
    const unsuited: string[] = [];
    for (const [tag, rules] of Object.entries(ACCEPTED_NODES)) {
      for (const { name, kind } of fieldsOf(major, tag)) {
        const rule = rules[name];
        // A range table entry of a kind the judge refuses (a table function, a named tuplestore) needs no rule for that kind's fields.
        if (rule === undefined) {
          if (!(tag === "RANGETBLENTRY" && ["tablefunc", "enrname", "enrtuples"].includes(name))) missing.push(`${tag}.${name}`);
          continue;
        }
        if (!ruleSuitsKind(rule, kind)) unsuited.push(`${tag}.${name}: rule ${rule}, written as ${kind}`);
      }
    }
    expect(missing).toEqual([]);
    expect(unsuited).toEqual([]);
  });

  it("gives every field that holds an OID a rule that judges it or holds it to zero", () => {
    const judged = new Set(["type", "type0", "cast", "coll", "rel", "rel0", "func", "op", "op0", "zero", "custom"]);
    for (const major of SUPPORTED_POSTGRES_MAJORS) {
      for (const [tag, rules] of Object.entries(ACCEPTED_NODES)) {
        for (const { name, kind } of fieldsOf(major, tag)) {
          if (kind === "o" && rules[name] !== undefined) expect(judged.has(rules[name]!), `${tag}.${name}`).toBe(true);
        }
      }
    }
  });

  it("has no rule for a field no supported version writes", () => {
    for (const [tag, rules] of Object.entries(ACCEPTED_NODES)) {
      const written = new Set(SUPPORTED_POSTGRES_MAJORS.flatMap((major) => fieldsOf(major, tag).map((field) => field.name)));
      for (const name of Object.keys(rules)) expect(written.has(name), `${tag}.${name}`).toBe(true);
    }
  });

  it("names, for every `custom` field, a check in the judge's own code", () => {
    const source = readFileSync(new URL("../../src/data/sql-judge.ts", import.meta.url), "utf8");
    const custom = source.slice(source.indexOf("private custom(node: PgNode)"));
    for (const [tag, rules] of Object.entries(ACCEPTED_NODES)) {
      for (const [name, rule] of Object.entries(rules)) {
        if (rule !== "custom") continue;
        expect(custom, `${tag}.${name}`).toContain(`case "${tag}"`);
        expect(custom, `${tag}.${name}`).toMatch(new RegExp(`fields\\.${name}\\b|"${name}"`));
      }
    }
  });

  it("differs between 16 and 17 exactly where the source does", () => {
    const changed = Object.keys(ACCEPTED_NODES).filter((tag) => JSON.stringify(fieldsOf(16, tag)) !== JSON.stringify(fieldsOf(17, tag)));
    expect(changed.sort()).toEqual(["QUERY", "RANGETBLENTRY", "WINDOWCLAUSE", "WINDOWFUNC"]);
  });
});
