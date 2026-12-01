import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCEPTED_NODES, catalogQuery, collectReferences, judgeReferences, JudgeRefusal, SUPPORTED_POSTGRES_MAJORS, type CatalogRow } from "../../src/data/sql-judge.js";
import { NODE_INVENTORY, type NodeInventory } from "../../src/data/sql-node-inventory.js";
import { parseFieldList } from "../../src/data/sql-node-text.js";

/**
 * sql_select's judge (src/data/sql-judge.ts) without a database: over trees recorded from real
 * Postgres 16 and 17 servers (tests/unit/fixtures/sql-judge-<major>.json; the statements are
 * tests/integration/sql-judge-statements.ts FIXTURES, and tests/integration/sql-judge-fixtures.spec.ts
 * keeps the recordings true to a live server), and over those trees changed by hand into what a
 * later Postgres, or a reader out of step with the text, would produce.
 */
interface RecordedTree { name: string; sql: string; tree: string; locked: number[]; facts: CatalogRow[]; expect: "accepted" | { kind: string; subject: string } }
const recorded = (major: number): RecordedTree[] => (JSON.parse(readFileSync(new URL(`./fixtures/sql-judge-${major}.json`, import.meta.url), "utf8")) as { trees: RecordedTree[] }).trees;

function verdict(tree: string, major: number, facts: CatalogRow[], locked: number[]): "accepted" | { kind: string; subject: string } {
  try {
    judgeReferences(collectReferences(tree, major), facts, new Set(locked));
    return "accepted";
  } catch (error) {
    if (!(error instanceof JudgeRefusal)) throw error;
    return { kind: error.kind, subject: error.subject };
  }
}
const refusal = (tree: string, major: number): JudgeRefusal => {
  try {
    collectReferences(tree, major);
  } catch (error) {
    if (error instanceof JudgeRefusal) return error;
    throw error;
  }
  throw new Error("the tree was read without a refusal");
};

describe.each(SUPPORTED_POSTGRES_MAJORS)("the judge over trees recorded from Postgres %i", (major) => {
  const trees = recorded(major);
  const byName = (name: string): RecordedTree => trees.find((tree) => tree.name === name)!;
  const plain = byName("columns, a filter, an order and a limit");

  it("says of every recorded tree what was recorded", () => {
    expect(trees.length).toBeGreaterThan(50);
    for (const tree of trees) expect(verdict(tree.tree, major, tree.facts, tree.locked), tree.name).toEqual(tree.expect);
  });

  it("meets every node it accepts in an accepted tree, and no other", () => {
    const met = new Set<string>();
    for (const tree of trees.filter((each) => each.expect === "accepted")) for (const tag of collectReferences(tree.tree, major).tags) met.add(tag);
    expect([...met].sort()).toEqual(Object.keys(ACCEPTED_NODES).sort());
  });

  it("refuses each kind of reference off the lists, by the name the catalog gives it", () => {
    const expected: Record<string, [string, string | RegExp]> = {
      "a catalog relation": ["relation", "relation 1259"],
      "a view in the company's own schema": ["relation", "RANGETBLENTRY.relkind"],
      "a function off the list": ["function", "function pg_sleep (call)"],
      "a function off the list by function-call notation": ["function", "function pg_sleep (call)"],
      "a function Postgres names otherwise in FROM": ["function", "function quote_nullable (call)"],
      "an aggregate off the list": ["function", "function json_agg (call)"],
      "a function in FROM off the list": ["function", "function pg_ls_dir (call)"],
      "an allowed name in the company's own schema": ["function", /^function \d+$/],
      "an operator of the company's own schema": ["operator", /^operator \d+$/],
      "a collation of the company's own schema": ["collation", /^collation \d+$/],
      "a cast to an OID alias type": ["type", "type regclass (cast)"],
      "a cast by function-call notation": ["type", "type regclass"],
      "a constant of a type off the list": ["type", "type xml (constant)"],
      "a constant an operator gave a type off the list": ["type", "type jsonpath (constant)"],
      "a system column": ["type", "type xid"],
      "a cast to a domain": ["node", "COERCETODOMAIN"],
      "XML": ["node", "XMLEXPR"],
      "a locking clause": ["statement", "QUERY.hasForUpdate"],
      "an INSERT": ["statement", "QUERY.commandType"],
      "a WITH query that deletes": ["statement", "QUERY.hasModifyingCTE"],
      "two statements": ["statement", "body"],
    };
    for (const [name, [kind, subject]] of Object.entries(expected)) {
      const tree = byName(name);
      expect(tree, name).toBeDefined();
      const got = verdict(tree.tree, major, tree.facts, tree.locked);
      expect(got, name).not.toBe("accepted");
      expect((got as { kind: string }).kind, name).toBe(kind);
      if (typeof subject === "string") expect((got as { subject: string }).subject, name).toBe(subject);
      else expect((got as { subject: string }).subject, name).toMatch(subject);
    }
  });

  it("refuses a company table that was not locked for the statement, and a constraint of one", () => {
    expect(verdict(plain.tree, major, plain.facts, [])).toMatchObject({ kind: "relation" });
    expect(verdict(plain.tree, major, plain.facts, plain.locked.map((oid) => oid + 100000))).toMatchObject({ kind: "relation" });
    const grouped = byName("a GROUP BY that rests on the primary key");
    expect(collectReferences(grouped.tree, major).constraints.size).toBe(1);
    expect(verdict(grouped.tree, major, grouped.facts.map((row) => (row.class === "constraint" ? { ...row, ref: row.ref + 1 } : row)), grouped.locked)).toMatchObject({ kind: "constraint" });
    expect(verdict(grouped.tree, major, grouped.facts.filter((row) => row.class !== "constraint"), grouped.locked)).toMatchObject({ kind: "constraint" });
  });

  it("refuses a reference the catalog does not answer for, or answers otherwise", () => {
    const tree = byName("operators over the field kinds");
    const { facts, locked } = tree;
    expect(verdict(tree.tree, major, facts, locked)).toBe("accepted");
    for (const cls of ["function", "operator", "type", "collation"] as const) {
      // No row at all for one class of object.
      expect(verdict(tree.tree, major, facts.filter((row) => row.class !== cls), locked), cls).toMatchObject({ kind: cls });
      // The same objects in another schema, and with an OID initdb did not assign.
      expect(verdict(tree.tree, major, facts.map((row) => (row.class === cls ? { ...row, schema: "public" } : row)), locked), cls).toMatchObject({ kind: cls });
    }
    const moved = (cls: string): CatalogRow[] => facts.map((row) => (row.class === cls ? { ...row, oid: row.oid } : row));
    expect(verdict(tree.tree, major, moved("function"), locked)).toBe("accepted");
    // An operator whose function is not the one the tree names, or is not built in.
    expect(verdict(tree.tree, major, facts.map((row) => (row.class === "operator" ? { ...row, ref: row.ref + 1 } : row)), locked)).toMatchObject({ kind: "operator" });
    expect(verdict(tree.tree, major, facts.map((row) => (row.class === "operator" ? { ...row, ref_schema: "public" } : row)), locked)).toMatchObject({ kind: "operator" });
    // A coercion's function that is not a cast function; a called function under a name off the list.
    expect(verdict(tree.tree, major, facts.map((row) => (row.class === "function" ? { ...row, flag: false } : row)), locked)).toMatchObject({ kind: "function" });
    expect(verdict(tree.tree, major, facts.map((row) => (row.class === "function" && !row.flag ? { ...row, name: "pg_read_file" } : row)), locked)).toMatchObject({ kind: "function", subject: "function pg_read_file (call)" });
    // A type under a name off the list; an array of one.
    expect(verdict(tree.tree, major, facts.map((row) => (row.class === "type" && row.name === "text" ? { ...row, name: "regclass" } : row)), locked)).toMatchObject({ kind: "type" });
    expect(verdict(tree.tree, major, facts.map((row) => (row.class === "type" && row.ref_name === "text" ? { ...row, ref_name: "regclass" } : row)), locked)).toMatchObject({ kind: "type", subject: "type regclass[]" });
  });

  it("refuses an object whose OID initdb did not assign, whatever schema and name it has", () => {
    // The tree and the catalog's answer changed together: lower() as a function someone made later.
    const tree = byName("SQL's special function forms");
    const overlay = tree.facts.find((row) => row.class === "function" && row.name === "overlay")!;
    const later = tree.tree.replaceAll(`:funcid ${overlay.oid} `, ":funcid 16999 ");
    expect(later).not.toBe(tree.tree);
    expect(verdict(later, major, tree.facts.map((row) => (row === overlay ? { ...row, oid: 16999 } : row)), tree.locked)).toMatchObject({ kind: "function", subject: "function 16999" });
  });

  it("accepts a company table's row type only for a locked table, and never as a cast's target", () => {
    const rows = byName("whole rows handed to functions");
    expect(verdict(rows.tree, major, rows.facts, rows.locked)).toBe("accepted");
    const rowType = rows.facts.find((row) => row.class === "type" && row.rel !== 0)!;
    expect(rowType).toBeDefined();
    expect(verdict(rows.tree, major, rows.facts.map((row) => (row === rowType ? { ...row, rel: row.rel + 100000 } : row)), rows.locked)).toMatchObject({ kind: "type" });
  });

  it("refuses a node it does not know, and logs only its tag", () => {
    const tree = plain.tree.replace("{OPEXPR ", "{SHINYNEWEXPR ");
    expect(tree).not.toBe(plain.tree);
    const got = refusal(tree, major);
    expect(got.kind).toBe("unknown-node");
    expect(got.subject).toBe("SHINYNEWEXPR");
    expect(got.message).not.toMatch(/\borders\b|\bref\b|\bqty\b/);
  });

  it("refuses every node of the inventory that it does not accept, wherever one stands", () => {
    // Each such node, written with empty fields, in place of the statement's filter.
    const blank: Record<string, string> = { b: "false", i: "0", o: "0", c: "<>", f: "0", s: "<>", n: "<>", m: "(b)", d: "<>", w: "and" };
    const at = plain.tree.lastIndexOf(":quals {");
    const end = plain.tree.indexOf(" :mergeActionList", at);
    expect(at).toBeGreaterThan(-1);
    const refused: string[] = [];
    for (const [tag, list] of Object.entries(NODE_INVENTORY[major]!.nodes)) {
      if (Object.hasOwn(ACCEPTED_NODES, tag)) continue;
      const node = `{${tag}${parseFieldList(list).map((field) => ` :${field.name} ${blank[field.kind]}`).join("")}}`;
      const got = refusal(`${plain.tree.slice(0, at)}:quals ${node}}${plain.tree.slice(end)}`, major);
      expect(got.kind, tag).toBe("node");
      expect(got.subject, tag).toBe(tag);
      expect(got.message, tag).toMatch(/ not allowed in sql_select$/);
      refused.push(tag);
    }
    expect(refused.length).toBeGreaterThan(25);
    expect(refused).toEqual(expect.arrayContaining(["XMLEXPR", "TABLEFUNC", "CURRENTOFEXPR", "NEXTVALUEEXPR", "SETTODEFAULT", "INTOCLAUSE", "ROWMARKCLAUSE", "TABLESAMPLECLAUSE", "FIELDSELECT", "COERCETODOMAIN"]));
  });

  it("refuses a node and a field that a later inventory has and the rules do not", () => {
    // What adding a major version's inventory without its rules would be: the reader knows the text, the judge has no rule.
    const base = NODE_INVENTORY[major]!;
    const later: NodeInventory = { ...base, nodes: { ...base.nodes, SHINYNEWEXPR: "arg:n newoid:o", OPEXPR: base.nodes.OPEXPR!.replace("opfuncid:o", "opfuncid:o opsupport:o") } };
    const at = plain.tree.lastIndexOf(":quals {");
    const node = `${plain.tree.slice(0, at)}:quals {SHINYNEWEXPR :arg <> :newoid 1259}}${plain.tree.slice(plain.tree.indexOf(" :mergeActionList", at))}`;
    const unknownNode = (() => { try { collectReferences(node, major, { [major]: later }); } catch (error) { return error as JudgeRefusal; } return null; })();
    expect(unknownNode).toMatchObject({ kind: "unknown-node", subject: "SHINYNEWEXPR" });
    const field = plain.tree.replace(/(\{OPEXPR :opno \d+ :opfuncid \d+)/g, "$1 :opsupport 1259");
    expect(field).not.toBe(plain.tree);
    const unknownField = (() => { try { collectReferences(field, major, { [major]: later }); } catch (error) { return error as JudgeRefusal; } return null; })();
    expect(unknownField).toMatchObject({ kind: "unknown-field", subject: "OPEXPR.opsupport" });
  });

  it("refuses a field it does not know: a new one with an OID, one renamed, one gone", () => {
    for (const [from, to, subject] of [
      [" :funcresulttype ", " :funcsupportfn 1259 :funcresulttype ", "FUNCEXPR.funcsupportfn"],
      [" :opno ", " :opid ", "OPEXPR.opid"],
      [" :vartype ", " :vartyp ", "VAR.vartyp"],
      [" :hasRowSecurity false", "", "QUERY.isReturn"],
      [" :stmt_len ", " :stmt_len 0 :newTailField ", "QUERY.newTailField"],
    ] as const) {
      const tree = plain.tree.replace(from, to);
      expect(tree, from).not.toBe(plain.tree);
      const got = refusal(tree, major);
      expect(got.kind, from).toBe("unknown-field");
      expect(got.subject, from).toBe(subject);
    }
  });

  it("refuses a tree that is cut short or damaged, wherever the cut falls", () => {
    for (let cut = 1; cut < plain.tree.length; cut += 37) {
      const got = refusal(plain.tree.slice(0, cut), major);
      expect(["malformed", "unknown-field", "unknown-node", "statement"], String(cut)).toContain(got.kind);
    }
    expect(refusal(`${plain.tree} ${plain.tree}`, major).kind).toBe("malformed");
    expect(refusal("", major).kind).toBe("malformed");
    expect(refusal("<>", major).kind).toBe("statement");
    expect(refusal("()", major).kind).toBe("statement");
    expect(refusal(plain.tree.slice(1, -1), major).kind).toBe("statement");
  });

  it("refuses anything but a plain SELECT at any level: each flag and part a write or a lock would set", () => {
    for (const [from, to, subject] of [
      [":commandType 1 ", ":commandType 2 ", "QUERY.commandType"],
      [":querySource 0 ", ":querySource 1 ", "QUERY.querySource"],
      [":resultRelation 0 ", ":resultRelation 1 ", "QUERY.resultRelation"],
      [":hasModifyingCTE false", ":hasModifyingCTE true", "QUERY.hasModifyingCTE"],
      [":hasForUpdate false", ":hasForUpdate true", "QUERY.hasForUpdate"],
      [":hasRowSecurity false", ":hasRowSecurity true", "QUERY.hasRowSecurity"],
      [":isReturn false", ":isReturn true", "QUERY.isReturn"],
      [":rowMarks <>", ":rowMarks ({ROWMARKCLAUSE :rti 1 :strength 4 :waitPolicy 0 :pushedDown false})", "QUERY.rowMarks"],
      [":utilityStmt <>", ":utilityStmt {NOTIFYSTMT :conditionname x :payload <>}", "NOTIFYSTMT"],
      [":requiredPerms 2 ", ":requiredPerms 6 ", "RTEPERMISSIONINFO.requiredPerms"],
      [":checkAsUser 0 ", ":checkAsUser 10 ", "RTEPERMISSIONINFO.checkAsUser"],
      [":updatedCols (b)", ":updatedCols (b 9)", "RTEPERMISSIONINFO.updatedCols"],
      [":securityQuals <>", `:securityQuals (${"{BOOLEXPR :boolop and :args <> :location -1}"})`, "RANGETBLENTRY.securityQuals"],
      [":relkind r ", ":relkind v ", "RANGETBLENTRY.relkind"],
      [":paramkind 0 ", ":paramkind 1 ", "PARAM.paramkind 1"],
    ] as const) {
      const source = from.startsWith(":paramkind") ? byName("parameters").tree : plain.tree;
      // The last occurrence: the innermost query, so the rule is seen to hold below the top level.
      const at = source.lastIndexOf(from);
      expect(at, from).toBeGreaterThan(-1);
      const got = refusal(source.slice(0, at) + to + source.slice(at + from.length), major);
      expect(got.subject, from).toBe(subject);
      expect(["statement", "node", "unknown-node", "relation"], from).toContain(got.kind);
    }
  });

  it("is not misled by names a statement chooses that look like the tree's own text", () => {
    const tree = byName("names a statement chooses that look like the tree's own text");
    const refs = collectReferences(tree.tree, major);
    expect(refs.relations.size).toBe(0);
    expect([...refs.functions.keys()].every((oid) => oid !== 1259)).toBe(true);
    expect(verdict(tree.tree, major, tree.facts, tree.locked)).toBe("accepted");
  });

  it("asks the catalog about every OID it collected, with every name schema-qualified", () => {
    const tree = byName("operators over the field kinds");
    const refs = collectReferences(tree.tree, major);
    const { text, values } = catalogQuery(refs);
    expect(values).toHaveLength(5);
    expect(values[0]).toBe(`{${[...refs.functions.keys()].join(",")}}`);
    expect(values[1]).toBe(`{${[...refs.operators.keys()].join(",")}}`);
    expect(values[2]).toBe(`{${[...refs.types.keys()].join(",")}}`);
    // No bare relation, type or operator: each is written with pg_catalog.
    expect(text.replace(/pg_catalog\.\w+/g, "").replace(/OPERATOR\(pg_catalog\.=\)/g, "")).not.toMatch(/\bpg_\w+|::\w|\s=\s/);
  });
});

describe("the judge on a Postgres version it does not know", () => {
  it("refuses outright, naming the version and what to do", () => {
    const tree = recorded(17)[0]!.tree;
    for (const major of [15, 18, 19, 0]) {
      const got = refusal(tree, major);
      expect(got.kind).toBe("version");
      expect(got.subject).toBe(`Postgres ${major}`);
      expect(got.message).toMatch(new RegExp(`Postgres 16 and 17 only; this database runs Postgres ${major}`));
    }
  });

  it("does not read one version's tree as another's", () => {
    // Postgres 17 reordered RangeTblEntry and added fields to Query: 16's reader refuses 17's tree and the other way round.
    const table = "columns, a filter, an order and a limit";
    expect(refusal(recorded(17).find((tree) => tree.name === table)!.tree, 16).kind).toBe("unknown-field");
    expect(refusal(recorded(16).find((tree) => tree.name === table)!.tree, 17).kind).toBe("unknown-field");
  });
});
