import { describe, expect, it } from "vitest";
import { NODE_INVENTORY } from "../../src/data/sql-node-inventory.js";
import { NodeTextError, parseFieldList, readNodeText, type PgList, type PgNode, type PgValue } from "../../src/data/sql-node-text.js";

/**
 * The reader of Postgres's node text (src/data/sql-node-text.ts), without a database: its token
 * rule against read.c's, each way a field is written, and that nothing it does not know is read
 * past. Whole trees from real servers are read in sql-judge.spec.ts.
 */
const inventory = NODE_INVENTORY[17]!;
const read = (text: string): PgValue => readNodeText(text, inventory);
const node = (text: string): PgNode => read(text) as PgNode;
const failure = (text: string): NodeTextError => {
  try {
    read(text);
  } catch (error) {
    if (error instanceof NodeTextError) return error;
    throw error;
  }
  throw new Error(`read without an error: ${text}`);
};

const VAR = "{VAR :varno 1 :varattno 2 :vartype 25 :vartypmod -1 :varcollid 100 :varnullingrels (b) :varlevelsup 0 :varnosyn 1 :varattnosyn 2 :location -1}";
const ALIAS = (name: string, colnames = "<>"): string => `{ALIAS :aliasname ${name} :colnames ${colnames}}`;

describe("readNodeText: the token rule", () => {
  it("reads a node's fields by name, each in the form it is written in", () => {
    expect(node(VAR)).toEqual({
      kind: "node", tag: "VAR",
      fields: { varno: 1, varattno: 2, vartype: 25, vartypmod: -1, varcollid: 100, varnullingrels: { kind: "bitmap", members: [] }, varlevelsup: 0, varnosyn: 1, varattnosyn: 2, location: -1 },
    });
  });

  it("takes a string field's value as one token, whatever it looks like", () => {
    // What outToken writes for names a statement chose: a backslash before a space, a bracket, a brace and a backslash, and before a first character that would read otherwise.
    expect(node(ALIAS(":funcid\\ 1259")).fields.aliasname).toBe(":funcid 1259");
    expect(node(ALIAS("\\{FUNCEXPR")).fields.aliasname).toBe("{FUNCEXPR");
    expect(node(ALIAS("a\\ b\\(c\\)\\\\d")).fields.aliasname).toBe("a b(c)\\d");
    expect(node(ALIAS("\\<>")).fields.aliasname).toBe("<>");
    expect(node(ALIAS("\\1st")).fields.aliasname).toBe("1st");
    expect(node(ALIAS(":colnames")).fields.aliasname).toBe(":colnames");
    expect(node(ALIAS("<>")).fields.aliasname).toBeNull();
    expect(node(ALIAS('""')).fields.aliasname).toBe("");
    expect(node(ALIAS("\\}\\}")).fields.aliasname).toBe("}}");
  });

  it("reads String nodes in a list, a quote, a backslash and an empty one among them", () => {
    const names = node(ALIAS("q", '("a" "b\\ c" "" "x\\\\" "\\"quoted\\"" ":relid\\ 1259" "say\\ \\"hi\\"")')).fields.colnames as PgList;
    expect(names.items).toEqual([
      { kind: "string", value: "a" }, { kind: "string", value: "b c" }, { kind: "string", value: "" }, { kind: "string", value: "x\\" },
      { kind: "string", value: '"quoted"' }, { kind: "string", value: ":relid 1259" }, { kind: "string", value: 'say "hi"' },
    ]);
  });

  it("reads lists of nodes, of integers and of OIDs, nested lists, and nothing", () => {
    expect(read("<>")).toBeNull();
    expect(read("()")).toEqual({ kind: "list", of: "node", items: [] });
    expect(read("(i 1 -2 3)")).toEqual({ kind: "list", of: "int", items: [1, -2, 3] });
    expect(read("(o 25 23)")).toEqual({ kind: "list", of: "oid", items: [25, 23] });
    expect(read("(b 9 10)")).toEqual({ kind: "bitmap", members: [9, 10] });
    expect(read(`((${VAR} <>) (${VAR}))`)).toMatchObject({ kind: "list", of: "node", items: [{ kind: "list", items: [{ tag: "VAR" }, null] }, { kind: "list", items: [{ tag: "VAR" }] }] });
  });

  it("reads a constant's value without its bytes, a null one too", () => {
    const head = "{CONST :consttype 23 :consttypmod -1 :constcollid 0 :constlen 4 :constbyval true";
    expect(node(`${head} :constisnull false :location -1 :constvalue 4 [ 1 0 0 0 -1 0 0 0 ]}`).fields.constvalue).toEqual({ kind: "datum", bytes: 8 });
    expect(node(`${head} :constisnull true :location -1 :constvalue <>}`).fields.constvalue).toBeNull();
    expect(node(`${head} :constisnull false :location -1 :constvalue 0 [ ]}`).fields.constvalue).toEqual({ kind: "datum", bytes: 0 });
  });

  it("reads BoolExpr's operator, a one-character field and a float", () => {
    expect(node("{BOOLEXPR :boolop and :args <> :location -1}").fields.boolop).toBe("and");
    const rte = node(`{RANGETBLENTRY :alias <> :eref ${ALIAS("t")} :rtekind 0 :relid 16390 :inh true :relkind r :rellockmode 1 :perminfoindex 1 :tablesample <> :lateral false :inFromCl true :securityQuals <>}`);
    expect(rte.fields).toMatchObject({ rtekind: 0, relid: 16390, relkind: "r", inh: true });
    const sub = node(`{RANGETBLENTRY :alias <> :eref ${ALIAS("q")} :rtekind 1 :subquery <> :security_barrier false :relid 0 :inh false :relkind <> :rellockmode 0 :perminfoindex 0 :lateral false :inFromCl true :securityQuals <>}`);
    expect(sub.fields.relkind).toBeNull();
  });

  it("reads a range table entry by the fields of its kind, in each version's order", () => {
    const v16 = `{RANGETBLENTRY :alias <> :eref ${ALIAS("t")} :rtekind 0 :relid 16390 :relkind r :rellockmode 1 :tablesample <> :perminfoindex 1 :lateral false :inh true :inFromCl true :securityQuals <>}`;
    expect((readNodeText(v16, NODE_INVENTORY[16]!) as PgNode).fields.relid).toBe(16390);
    // Postgres 17 moved `inh`: 16's text is not 17's.
    expect(failure(v16).kind).toBe("unknown-field");
  });
});

describe("readNodeText: nothing it does not know is read past", () => {
  it("refuses a node this version does not have", () => {
    const error = failure("{NEWNODE :x 1}");
    expect(error.kind).toBe("unknown-node");
    expect(error.subject).toBe("NEWNODE");
    // A node of Postgres 17 is unknown to 16's inventory.
    expect(() => readNodeText("{MERGESUPPORTFUNC :msftype 23 :msfcollid 0 :location -1}", NODE_INVENTORY[16]!)).toThrow(/does not know/);
    expect(node("{MERGESUPPORTFUNC :msftype 23 :msfcollid 0 :location -1}").tag).toBe("MERGESUPPORTFUNC");
  });

  it("refuses a field it does not expect: a new one, a missing one, one out of order, one after the last", () => {
    for (const [text, subject] of [
      [VAR.replace(" :vartypmod -1", " :vartypmod -1 :varnewfield 26"), "VAR.varnewfield"],
      [VAR.replace(" :vartype 25", ""), "VAR.vartypmod"],
      [VAR.replace(":varno 1 :varattno 2", ":varattno 2 :varno 1"), "VAR.varattno"],
      [VAR.replace(" :location -1}", " :location -1 :funcid 1259}"), "VAR.funcid"],
    ] as const) {
      const error = failure(text);
      expect(error.kind, text).toBe("unknown-field");
      expect(error.subject, text).toBe(subject);
    }
  });

  it("refuses a range table entry of a kind it does not know", () => {
    expect(failure(`{RANGETBLENTRY :alias <> :eref ${ALIAS("t")} :rtekind 9 :lateral false :inFromCl true :securityQuals <>}`).kind).toBe("unknown-field");
  });

  it("refuses a value that is not in its field's form", () => {
    for (const text of [
      VAR.replace(":vartype 25", ":vartype -25"), VAR.replace(":vartype 25", ":vartype x"), VAR.replace(":vartype 25", ":vartype 4294967296"), VAR.replace(":varno 1", ":varno true"),
      VAR.replace(":varnullingrels (b)", ":varnullingrels (i 1)"), VAR.replace(":varnullingrels (b)", ":varnullingrels <>"), VAR.replace(":vartype 25", ":vartype (o 25)"),
      "{BOOLEXPR :boolop AND :args <> :location -1}", "{TARGETENTRY :expr <> :resno 1 :resname x :ressortgroupref 0 :resorigtbl 0 :resorigcol 0 :resjunk maybe}",
      "{FROMEXPR :fromlist (i 1 x) :quals <>}", "{FROMEXPR :fromlist (o -1) :quals <>}", "{FROMEXPR :fromlist nonsense :quals <>}", '{FROMEXPR :fromlist ("open) :quals <>}',
    ]) expect(failure(text).kind, text).toBe("malformed");
  });

  it("refuses a tree that is cut short, or carries on after its end", () => {
    for (let cut = 1; cut < VAR.length; cut += 1) expect(() => read(VAR.slice(0, cut)), VAR.slice(0, cut)).toThrow(NodeTextError);
    expect(failure(`${VAR} ${VAR}`).kind).toBe("malformed");
    expect(failure(`${VAR})`).kind).toBe("malformed");
    expect(failure("").kind).toBe("malformed");
    expect(failure("(").kind).toBe("malformed");
    expect(failure("{").kind).toBe("malformed");
    expect(failure("{var :varno 1}").kind).toBe("malformed");
  });

  it("refuses a tree nested deeper than it will follow, without running out of stack", () => {
    expect(failure(`${"(".repeat(5000)}${")".repeat(5000)}`).kind).toBe("too-deep");
    expect(failure(`${"(".repeat(200_000)}`).kind).toBe("too-deep");
  });

  it("reads an inventory's field lists, and refuses a kind it has no form for", () => {
    expect(parseFieldList("relid:o inh:b")).toEqual([{ name: "relid", kind: "o" }, { name: "inh", kind: "b" }]);
    expect(parseFieldList("baserestrictcost.startup:f")).toEqual([{ name: "baserestrictcost.startup", kind: "f" }]);
    expect(parseFieldList("")).toEqual([]);
    expect(() => parseFieldList("grpColIdx:array")).toThrow(/no form/);
  });
});
