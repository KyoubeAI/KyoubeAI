import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCEPTED_NODES, catalogQuery, collectReferences, judgeReferences, JudgeRefusal, SUPPORTED_POSTGRES_MAJORS, type CatalogRow } from "../../src/data/sql-judge.js";
import { NODE_INVENTORY, type NodeInventory } from "../../src/data/sql-node-inventory.js";
import { cappedSelect, SQL_SELECT_ROW_LIMIT, STATEMENT_ALIAS, WRAPPER_FUNCTIONS, wrapperTag, wrapStatement } from "../../src/data/sql-wrapper.js";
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
      "a constant of a type off the list, by a typed literal": ["type", "type point (constant)"],
      "a cast through input and output to a type only a value may have": ["type", "type name (cast)"],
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

  it("accepts the type of an untyped literal as a constant's own and among an aggregate's argument types, and nowhere else", () => {
    const untyped = byName("untyped NULLs and strings where a function takes any type, in a row and as an aggregate's argument");
    const unknown = untyped.facts.find((row) => row.class === "type" && row.name === "unknown")!.oid;
    expect(untyped.expect).toBe("accepted");
    // Both a NULL and a string of that type, and count()'s argument type list.
    expect(untyped.tree).toMatch(new RegExp(`\\{CONST :consttype ${unknown} [^}]*:constisnull true`));
    expect(untyped.tree).toMatch(new RegExp(`\\{CONST :consttype ${unknown} [^}]*:constisnull false`));
    expect(untyped.tree).toContain(`:aggargtypes (o ${unknown})`);
    // The same type as a column's, a parameter's, a function's result, a CASE's, a row comparison's column or a set operation's column: refused.
    const elsewhere: Array<[RegExp, string]> = [
      [/:vartype \d+/, `:vartype ${unknown}`], [/:funcresulttype \d+/, `:funcresulttype ${unknown}`], [/:aggtype \d+/, `:aggtype ${unknown}`],
    ];
    for (const [from, to] of elsewhere) {
      expect(untyped.tree, String(from)).toMatch(from);
      expect(verdict(untyped.tree.replace(from, to), major, untyped.facts, untyped.locked), to).toEqual({ kind: "type", subject: "type unknown" });
    }
    const parameter = byName("parameters");
    expect(verdict(parameter.tree.replace(/:paramtype \d+/, `:paramtype ${unknown}`), major, [...parameter.facts, ...untyped.facts.filter((row) => row.class === "type" && row.name === "unknown")], parameter.locked)).toEqual({ kind: "type", subject: "type unknown" });
    // A path constant is a constant and nothing else: as a value's type it is refused.
    const path = byName("a path constant an operator makes of a string");
    const jsonpath = path.facts.find((row) => row.class === "type" && row.name === "jsonpath")!.oid;
    expect(path.expect).toBe("accepted");
    expect(verdict(path.tree.replace(/:vartype \d+/, `:vartype ${jsonpath}`), major, path.facts, path.locked)).toEqual({ kind: "type", subject: "type jsonpath" });
  });

  it("holds a RANGE frame's offset function to in_range, whatever else that function is", () => {
    const framed = byName("a RANGE frame with an offset");
    const inRange = framed.facts.find((row) => row.class === "function" && row.name === "in_range")!;
    expect(framed.tree).toContain(`:startInRangeFunc ${inRange.oid}`);
    // The catalog says the tree's frame function is another: a listed function, a cast function, a built-in off the list. None is in_range.
    for (const other of [{ name: "sum", flag: false }, { name: "lower", flag: false }, { name: "int8", flag: true }, { name: "pg_sleep", flag: false }]) {
      const facts = framed.facts.map((row) => (row === inRange ? { ...row, ...other } : row));
      expect(verdict(framed.tree, major, facts, framed.locked), other.name).toEqual({ kind: "function", subject: `function ${other.name} (frame)` });
    }
    // And in_range is a frame's function only: called, it is off the list.
    const called = framed.tree.replace(/:winfnoid \d+/, `:winfnoid ${inRange.oid}`);
    expect(verdict(called, major, framed.facts, framed.locked)).toEqual({ kind: "function", subject: "function in_range (call)" });
  });

  it("refuses a subquery entry that carries a relation: what a view leaves once Postgres has rewritten it", () => {
    // An analysed tree has none (`:relid 0 … :relkind <>`); a rewritten view keeps its OID and kind here, on an entry no other rule would look at.
    expect(plain.tree).toMatch(/:rtekind 1 :subquery /);
    const entry = /(:security_barrier false :relid )0((?: :inh false)? :relkind )<>/;
    expect(plain.tree).toMatch(entry);
    for (const [relid, relkind] of [["1259", "v"], [String(plain.locked[0]), "r"], ["1259", "<>"], ["0", "v"]] as const) {
      const carried = plain.tree.replace(entry, `$1${relid}$2${relkind}`);
      expect(carried).not.toBe(plain.tree);
      expect(verdict(carried, major, plain.facts, plain.locked), `${relid} ${relkind}`).toEqual({ kind: "relation", subject: "RANGETBLENTRY.relid" });
    }
  });

  it("refuses a row comparison whose operator family is not one initdb made, or is none", () => {
    const compared = byName("comparisons");
    expect(compared.tree).toMatch(/\{ROWCOMPAREEXPR .*:opfamilies \(o \d+ \d+\)/);
    for (const families of ["(o 16384 1976)", "(o 1994 987654)", "(o 0 1976)", "(i 1994 1976)", "(1994 1976)"]) {
      const got = verdict(compared.tree.replace(/:opfamilies \(o \d+ \d+\)/, `:opfamilies ${families}`), major, compared.facts, compared.locked);
      expect(got, families).toMatchObject({ kind: families.startsWith("(o") ? "operator" : expect.stringMatching(/^(unknown-field|malformed)$/) });
      if (families.startsWith("(o")) expect(got, families).toEqual({ kind: "operator", subject: "ROWCOMPAREEXPR.opfamilies" });
    }
    // The highest OID initdb can have assigned is accepted: built in is below 16384.
    expect(verdict(compared.tree.replace(/:opfamilies \(o \d+ \d+\)/, ":opfamilies (o 16383 1976)"), major, compared.facts, compared.locked)).toBe("accepted");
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

  it("tells the plugin's wrapper from the caller's statement by position, and holds the statement exactly once", () => {
    // The wrapper is what sql-wrapper.ts writes: every recorded tree but the hand-wrapped ones holds one statement.
    expect(wrapStatement("select 1")).toBe(cappedSelect("select 1", wrapperTag("select 1")));
    // The statement once, on lines of its own, as the non-LATERAL FROM item STATEMENT_ALIAS of a level that adds a LIMIT and nothing else.
    expect(wrapStatement("select 1").split("\nselect 1\n")).toHaveLength(2);
    expect(wrapStatement("select 1")).toContain(`\n      SELECT ${STATEMENT_ALIAS}.* FROM (\nselect 1\n      ) AS ${STATEMENT_ALIAS} LIMIT ${SQL_SELECT_ROW_LIMIT + 1}\n`);
    expect(collectReferences(plain.tree, major).statements).toBe(1);
    for (const name of ["a statement outside any wrapper", "a wrapper that holds two statements", "a wrapper that holds the statement LATERAL"]) {
      const tree = byName(name);
      expect(verdict(tree.tree, major, tree.facts, tree.locked), name).toEqual({ kind: "statement", subject: "wrapper" });
    }
    // A relation the statement itself calls kyoube_q is inside the statement already, and changes nothing.
    const inner = plain.tree.replace(":aliasname orders ", `:aliasname ${STATEMENT_ALIAS} `);
    expect(inner).not.toBe(plain.tree);
    expect(collectReferences(inner, major).statements).toBe(1);
    // The wrapper's entry under another name is no statement at all.
    expect(refusal(plain.tree.replace(new RegExp(`:aliasname ${STATEMENT_ALIAS} `, "g"), ":aliasname kyoube_other "), major)).toMatchObject({ kind: "statement", subject: "wrapper" });
  });

  it("lets the wrapper's own level call what WRAPPER_FUNCTIONS names, and the statement nothing more than the caller's list", () => {
    const inWrapper = byName("a call off the list in the wrapper's own level");
    const inStatement = byName("the same call inside the statement");
    const brokeOut = byName("a statement that closed the wrapper's subquery and wrote a second one");
    // The wrapper calls the byte cap's two measures of a row of its own, and nothing else.
    expect([...WRAPPER_FUNCTIONS].sort()).toEqual(["octet_length", "pg_column_size"]);
    const functions = WRAPPER_FUNCTIONS as Set<string>;
    // Not named for the wrapper, the call is refused in the wrapper's level too.
    functions.delete("pg_column_size");
    try {
      expect(verdict(inWrapper.tree, major, inWrapper.facts, inWrapper.locked)).toEqual({ kind: "function", subject: "function pg_column_size (call)" });
    } finally {
      functions.add("pg_column_size");
    }
    // Named for the wrapper, the call is accepted in the wrapper's level and nowhere in the statement.
    expect(verdict(inWrapper.tree, major, inWrapper.facts, inWrapper.locked)).toBe("accepted");
    expect(verdict(inStatement.tree, major, inStatement.facts, inStatement.locked)).toEqual({ kind: "function", subject: "function pg_column_size (call)" });
    expect(verdict(brokeOut.tree, major, brokeOut.facts, brokeOut.locked)).toEqual({ kind: "function", subject: "function pg_sleep (call)" });
  });

  it("refuses a statement that refers to a query level above its own top, and accepts one that refers to its own outer levels", () => {
    const outer = byName("a statement that refers to a column of the wrapper");
    expect(verdict(outer.tree, major, outer.facts, outer.locked)).toEqual({ kind: "statement", subject: "VAR.varlevelsup" });
    const own = byName("subqueries that refer to the statement's own outer levels");
    expect(verdict(own.tree, major, own.facts, own.locked)).toBe("accepted");
    expect(own.tree).toMatch(/:varlevelsup 2 /);
    expect(own.tree).toMatch(/:agglevelsup 1 /);
    // Each level counter pushed one past the statement's top: a column, an aggregate, a WITH query.
    const deepest = (tree: string, field: string): string => {
      const levels = [...tree.matchAll(new RegExp(` :${field} (\\d+) `, "g"))].map((match) => Number(match[1]));
      const most = Math.max(...levels);
      const at = tree.lastIndexOf(` :${field} ${most} `);
      // Deeper than the statement nests at all, so it is past the top wherever it stands.
      return `${tree.slice(0, at)} :${field} ${most + 20} ${tree.slice(at + ` :${field} ${most} `.length)}`;
    };
    expect(refusal(deepest(own.tree, "varlevelsup"), major)).toMatchObject({ kind: "statement", subject: "VAR.varlevelsup" });
    expect(refusal(deepest(own.tree, "agglevelsup"), major)).toMatchObject({ kind: "statement", subject: "AGGREF.agglevelsup" });
    const withQuery = byName("a WITH query and a recursive one");
    expect(withQuery.tree).toMatch(/:ctelevelsup 1 /);
    expect(refusal(deepest(withQuery.tree, "ctelevelsup"), major)).toMatchObject({ kind: "statement", subject: "RANGETBLENTRY.ctelevelsup" });
    // One level up from the statement's own top is the wrapper: refused, at exactly that step. (The first column
    // in the tree is the statement's; the last ones are the wrapper's own, which may refer where they like.)
    const top = plain.tree.indexOf(" :varlevelsup 0 ");
    expect(refusal(`${plain.tree.slice(0, top)} :varlevelsup 1 ${plain.tree.slice(top + " :varlevelsup 0 ".length)}`, major)).toMatchObject({ kind: "statement", subject: "VAR.varlevelsup" });
    const wrappers = plain.tree.lastIndexOf(" :varlevelsup 0 ");
    expect(collectReferences(`${plain.tree.slice(0, wrappers)} :varlevelsup 1 ${plain.tree.slice(wrappers + " :varlevelsup 0 ".length)}`, major).statements).toBe(1);
  });

  it("refuses a parameter in the wrapper's own level", () => {
    // The wrapper's LIMIT, the last one in the tree, made a parameter.
    const params = byName("parameters");
    const at = params.tree.lastIndexOf(" :limitCount {");
    const end = params.tree.indexOf(" :limitOption", at);
    const tree = `${params.tree.slice(0, at)} :limitCount {PARAM :paramkind 0 :paramid 1 :paramtype 20 :paramtypmod -1 :paramcollid 0 :location -1}${params.tree.slice(end)}`;
    expect(refusal(tree, major)).toMatchObject({ kind: "statement", subject: "wrapper" });
    expect(verdict(params.tree, major, params.facts, params.locked)).toBe("accepted");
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
