import { ALLOWED_QUOTED_CAST_TYPES, ALLOWED_SQL_FUNCTIONS, CONSTANT_ONLY_TYPES, SQL_SYNTAX_FUNCTIONS, UNTYPED_LITERAL_TYPE, VALUE_ONLY_TYPES } from "./sql-functions.js";
import { NODE_INVENTORY, type NodeInventory } from "./sql-node-inventory.js";
import { NodeTextError, readNodeText, type PgNode, type PgValue } from "./sql-node-text.js";
import { STATEMENT_ALIAS, WRAPPER_FUNCTIONS } from "./sql-wrapper.js";

/**
 * Layer three of sql_select's isolation (1.19.0): what a statement references is decided from
 * Postgres's own reading of it.
 *
 * Before a statement runs, Postgres analyses it in the reader's session (src/db/sql-probe.ts: the
 * statement, inside the plugin's own wrapper exactly as it will run, is made the body of a
 * temporary function written `BEGIN ATOMIC`, which Postgres analyses and stores without running;
 * the function is rolled back before the statement runs). The stored tree names everything the statement refers to by OID,
 * after every name has been resolved, every overload chosen and every coercion inserted, so nothing
 * here depends on how the statement was spelled. Five reviews got past the JavaScript validator
 * (layer one), each time where pgsql-ast-parser and Postgres read one text two ways; this reads no
 * text of the statement at all.
 *
 * The rule is positive throughout, and nothing is skipped:
 * - **Nodes.** A node is accepted only when it is in ACCEPTED_NODES below, with a rule for every
 *   field that version of Postgres writes for it. A node that is not there (XmlExpr, TableFunc, a
 *   locking clause, a utility statement, anything a later Postgres adds) refuses the statement; so
 *   does a field with no rule.
 * - **Statements.** Every Query in the tree, at every level, must be a plain SELECT: no result
 *   relation, no utility statement, no modifying WITH query, no locking clause, no row security
 *   rewriting, no MERGE or ON CONFLICT part.
 * - **Relations.** Every relation (a range table entry's, its permission entry's, and the table a
 *   result column is said to come from) must be one of the company's own tables that this
 *   transaction locked before the statement was analysed. Other range table entries may be a
 *   subquery, a join, a function, VALUES or a WITH query, each judged by what it holds.
 * - **Functions.** Every function, aggregate and window function must be a built-in of pg_catalog
 *   whose name is on sql-functions.ts ALLOWED_SQL_FUNCTIONS (the validator's own list, imported), or
 *   one Postgres's grammar calls for syntax the validator accepts (SQL_SYNTAX_FUNCTIONS). A function
 *   Postgres inserted as a coercion must be a built-in cast function (pg_cast), and the function of
 *   a RANGE frame's offset must be a built-in `in_range`.
 * - **Operators.** Every operator must be a built-in of pg_catalog, the function the tree names
 *   for it must be the one the catalog gives it, and that function a built-in of pg_catalog. It
 *   need not be on the function list: an operator's function is not one a statement can name
 *   through the operator, and its operands and result are held to the type rule like every value.
 * - **Types.** Every type OID in the tree must be a built-in type on the cast list
 *   (ALLOWED_QUOTED_CAST_TYPES) or an array of one; or, for a value that no cast names, `name`
 *   (what current_user and its kin return), `record` (a row), an array of either, or the row type
 *   of a company table locked for this statement. A cast's target must be on the cast list itself.
 *   A constant must be too, or one of CONSTANT_ONLY_TYPES (`name`, `unknown`, `jsonpath`): Postgres
 *   ran the type's input function on its text when it analysed the statement. A NULL constant ran
 *   none, and may be of any type a value or a constant may. `unknown`, the type of a literal that
 *   nothing gave a type to, is accepted in exactly two places: as a constant's own type, and in
 *   the list of an aggregate's argument types (`count(null)`); a column, a parameter, a function's
 *   result or anything else of type `unknown` is refused. That is enough for every literal
 *   Postgres leaves untyped (an argument of a function that takes any type, a ROW field, IS NULL's
 *   operand), and it reaches nothing: an `unknown` holds its text and no OID, the catalog has no
 *   cast from it, and what turns one into another type is either Postgres itself while it analyses
 *   (which leaves a constant of that type here, judged as one) or a conversion node, whose target
 *   is held to the cast list. So a column of another type (the system columns ctid, xmin, cmax,
 *   tableoid: tid, xid, cid, oid) is refused as well.
 * - **Collations.** Every collation must be a built-in of pg_catalog.
 * - **Constraints.** A constraint a GROUP BY rests on must be one of a locked company table.
 * - **The wrapper.** The tree is the wrapper's and, inside it, the caller's statement
 *   (sql-wrapper.ts says how the two are told apart: by position). The wrapper's own levels are held
 *   to the same rules, may call WRAPPER_FUNCTIONS besides, and may hold no parameter; they must
 *   hold the statement exactly once, and not as a LATERAL item. Inside the statement nothing may
 *   refer to a query level above the statement's own top.
 *
 * "Built-in" is an object of the schema pg_catalog with an OID below 16384 (FirstNormalObjectId):
 * one initdb made. Postgres gives no object made later an OID below 16384 (its counter starts
 * there after initdb and, when it wraps, starts there again). Not all of them are pinned, and
 * their OIDs are not all the same everywhere: those below 12000 are fixed by Postgres's source and
 * cannot be dropped; those from 12000 to 16383 (the system views, information_schema, the
 * collations initdb takes from the operating system) are numbered as initdb goes, differ from one
 * build and cluster to the next, and a superuser can drop them. So the judge relies on no OID's
 * value. It takes each OID from the tree, asks this server's catalog, in the statement's own
 * transaction, which schema and name that object has, and holds the name to the lists; "below
 * 16384" only says that initdb made it and not someone since. What it relies on is that changing an
 * object initdb made (replacing a function of pg_catalog, dropping a collation) takes a superuser,
 * and that no company's role, no reader and not the plugin's login role is one.
 *
 * What this is not. It judges what a statement refers to, not what an allowed function or operator
 * may reveal from its arguments, nor how long a statement runs. And it rests on Postgres's node
 * text, which is an internal format: one inventory per major version, and a server of any other
 * version is refused outright (SUPPORTED_POSTGRES_MAJORS).
 */

/** The Postgres major versions whose node text this reads: each has an inventory, fixtures and the whole integration suite. */
export const SUPPORTED_POSTGRES_MAJORS: readonly number[] = [16, 17];

/** OIDs below this were assigned by initdb (FirstNormalObjectId, access/transam.h). */
const FIRST_NORMAL_OID = 16384;

export type JudgeRefusalKind =
  | "version" | "unknown-node" | "unknown-field" | "malformed" | "node" | "statement"
  | "relation" | "function" | "operator" | "type" | "collation" | "constraint"
  /** Not a reference at all: the statement is too large to check (src/db/sql-probe.ts MAX_TREE_BYTES, ANALYSIS_TIMEOUT_MS). */
  | "size";

/**
 * The statement is refused. `kind` and `subject` are for the operator's log and never hold text of
 * the statement: a node's tag, a field's name, an OID, a built-in object's name. `message` is the
 * caller's, and names only what Postgres's catalog calls the thing.
 */
export class JudgeRefusal extends Error {
  constructor(readonly kind: JudgeRefusalKind, readonly subject: string, message: string) {
    super(message);
    this.name = "JudgeRefusal";
  }
}

/**
 * The one answer for a relation that is not the company's, whether it exists or not: the judge's
 * for a relation Postgres resolved that is not one of the locked tables, and the probe's for
 * Postgres's own "does not exist" and "permission denied for schema" while it analyses
 * (src/db/sql-probe.ts). The validator refuses all of these before a session is opened; this is
 * what they get without it, so that the answer does not say which names exist.
 */
export const NOT_THIS_COMPANYS = "SQL may reference only this company's tables by bare name; the statement names a relation or a schema that is not this company's, or that does not exist";

/** How a function is used: called by the caller's statement, called by the wrapper's own text, inserted by Postgres as a coercion, or the offset function of a RANGE frame. */
export type FunctionUse = "call" | "wrapper-call" | "cast" | "frame";
/** How a type is used: a value's, a cast's target, a constant's that is not NULL, a NULL constant's, or one of an aggregate's argument types. */
export type TypeUse = "value" | "cast" | "constant" | "null" | "argument";

/** Everything a stored tree refers to, by OID. */
export interface TreeReferences {
  relations: Set<number>;
  functions: Map<number, Set<FunctionUse>>;
  /** Operator OID to the function the tree names for it (0 where the tree names none). */
  operators: Map<number, Set<number>>;
  types: Map<number, Set<TypeUse>>;
  collations: Set<number>;
  constraints: Set<number>;
  /** How many Query nodes the tree holds, and which node tags, for tests and measurements. */
  queries: number;
  tags: Set<string>;
  /** How many times the wrapper's own levels hold the caller's statement: exactly once, or the tree is refused. */
  statements: number;
}

/**
 * A field's rule. Scalars: `-` says nothing about a reference; `zero` must be 0, false, `<>` or
 * empty; `is:Enum.MEMBER` must be that value; `in:Enum` must be a member of that enum in this
 * version. OIDs: `type`, `type0` (or 0: a jsonb subscript has no element type), `cast` (a type a
 * cast names), `coll`, `rel`, `rel0` (or 0), `func`,
 * `op`, `op0` (or 0). Node fields: `walk` (a node, a list of nodes or lists, or nothing, each
 * judged), `names` (a list of strings), `ints`, `types`, `colls`, `ops`, `constraints` (lists of
 * OIDs of that class), `argtypes` (the types of an aggregate's arguments: as `types`, and an
 * untyped literal's besides). `custom` is judged by the node's own check below.
 */
type Rule = string;

/** The nodes a statement may hold, and the rule for each of their fields in any supported version. */
export const ACCEPTED_NODES: Readonly<Record<string, Readonly<Record<string, Rule>>>> = {
  QUERY: {
    commandType: "is:CmdType.CMD_SELECT", querySource: "is:QuerySource.QSRC_ORIGINAL", canSetTag: "-", utilityStmt: "zero", resultRelation: "zero",
    hasAggs: "-", hasWindowFuncs: "-", hasTargetSRFs: "-", hasSubLinks: "-", hasDistinctOn: "-", hasRecursive: "-",
    hasModifyingCTE: "zero", hasForUpdate: "zero", hasRowSecurity: "zero", isReturn: "zero",
    cteList: "walk", rtable: "walk", rteperminfos: "walk", jointree: "walk",
    mergeActionList: "zero", mergeUseOuterJoin: "zero", mergeTargetRelation: "zero", mergeJoinCondition: "zero",
    targetList: "walk", override: "zero", onConflict: "zero", returningList: "zero",
    groupClause: "walk", groupDistinct: "-", groupingSets: "zero", havingQual: "walk", windowClause: "walk", distinctClause: "walk", sortClause: "walk",
    limitOffset: "walk", limitCount: "walk", limitOption: "in:LimitOption", rowMarks: "zero", setOperations: "walk", constraintDeps: "constraints",
    withCheckOptions: "zero", stmt_location: "-", stmt_len: "-",
  },
  RANGETBLENTRY: {
    alias: "walk", eref: "walk", rtekind: "custom",
    relid: "custom", inh: "-", relkind: "custom", rellockmode: "-", perminfoindex: "-", tablesample: "zero",
    subquery: "walk", security_barrier: "zero",
    jointype: "in:JoinType", joinmergedcols: "-", joinaliasvars: "walk", joinleftcols: "ints", joinrightcols: "ints", join_using_alias: "walk",
    functions: "walk", funcordinality: "-",
    values_lists: "walk", coltypes: "types", coltypmods: "ints", colcollations: "colls",
    ctename: "-", ctelevelsup: "custom", self_reference: "-",
    lateral: "-", inFromCl: "-", securityQuals: "zero",
  },
  RTEPERMISSIONINFO: { relid: "rel", inh: "-", requiredPerms: "custom", checkAsUser: "zero", selectedCols: "-", insertedCols: "zero", updatedCols: "zero" },
  RANGETBLFUNCTION: { funcexpr: "walk", funccolcount: "-", funccolnames: "names", funccoltypes: "types", funccoltypmods: "ints", funccolcollations: "colls", funcparams: "-" },
  ALIAS: { aliasname: "-", colnames: "names" },
  RANGETBLREF: { rtindex: "-" },
  JOINEXPR: { jointype: "in:JoinType", isNatural: "-", larg: "walk", rarg: "walk", usingClause: "names", join_using_alias: "walk", quals: "walk", alias: "walk", rtindex: "-" },
  FROMEXPR: { fromlist: "walk", quals: "walk" },
  TARGETENTRY: { expr: "walk", resno: "-", resname: "-", ressortgroupref: "-", resorigtbl: "rel0", resorigcol: "-", resjunk: "-" },
  SORTGROUPCLAUSE: { tleSortGroupRef: "-", eqop: "op0", sortop: "op0", nulls_first: "-", hashable: "-" },
  WINDOWCLAUSE: {
    name: "-", refname: "-", partitionClause: "walk", orderClause: "walk", frameOptions: "-", startOffset: "walk", endOffset: "walk", runCondition: "zero",
    startInRangeFunc: "custom", endInRangeFunc: "custom", inRangeColl: "coll", inRangeAsc: "-", inRangeNullsFirst: "-", winref: "-", copiedOrder: "-",
  },
  COMMONTABLEEXPR: {
    ctename: "-", aliascolnames: "names", ctematerialized: "in:CTEMaterialize", ctequery: "walk", search_clause: "zero", cycle_clause: "zero", location: "-",
    cterecursive: "-", cterefcount: "-", ctecolnames: "names", ctecoltypes: "types", ctecoltypmods: "ints", ctecolcollations: "colls",
  },
  SETOPERATIONSTMT: { op: "in:SetOperation", all: "-", larg: "walk", rarg: "walk", colTypes: "types", colTypmods: "ints", colCollations: "colls", groupClauses: "walk" },
  VAR: { varno: "-", varattno: "-", vartype: "type", vartypmod: "-", varcollid: "coll", varnullingrels: "-", varlevelsup: "custom", varnosyn: "-", varattnosyn: "-", location: "-" },
  CONST: { consttype: "custom", consttypmod: "-", constcollid: "coll", constlen: "-", constbyval: "-", constisnull: "-", location: "-", constvalue: "-" },
  PARAM: { paramkind: "custom", paramid: "-", paramtype: "type", paramtypmod: "-", paramcollid: "coll", location: "-" },
  AGGREF: {
    aggfnoid: "func", aggtype: "type", aggcollid: "coll", inputcollid: "coll", aggtranstype: "zero", aggargtypes: "argtypes", aggdirectargs: "walk", args: "walk",
    aggorder: "walk", aggdistinct: "walk", aggfilter: "walk", aggstar: "-", aggvariadic: "-", aggkind: "-", aggpresorted: "-", agglevelsup: "custom", aggsplit: "zero",
    aggno: "-", aggtransno: "-", location: "-",
  },
  WINDOWFUNC: { winfnoid: "func", wintype: "type", wincollid: "coll", inputcollid: "coll", args: "walk", aggfilter: "walk", runCondition: "zero", winref: "-", winstar: "-", winagg: "-", location: "-" },
  FUNCEXPR: { funcid: "custom", funcresulttype: "custom", funcretset: "-", funcvariadic: "-", funcformat: "in:CoercionForm", funccollid: "coll", inputcollid: "coll", args: "walk", location: "-" },
  NAMEDARGEXPR: { arg: "walk", name: "-", argnumber: "-", location: "-" },
  OPEXPR: { opno: "custom", opfuncid: "custom", opresulttype: "type", opretset: "-", opcollid: "coll", inputcollid: "coll", args: "walk", location: "-" },
  DISTINCTEXPR: { opno: "custom", opfuncid: "custom", opresulttype: "type", opretset: "-", opcollid: "coll", inputcollid: "coll", args: "walk", location: "-" },
  NULLIFEXPR: { opno: "custom", opfuncid: "custom", opresulttype: "type", opretset: "-", opcollid: "coll", inputcollid: "coll", args: "walk", location: "-" },
  SCALARARRAYOPEXPR: { opno: "custom", opfuncid: "custom", hashfuncid: "zero", negfuncid: "zero", useOr: "-", inputcollid: "coll", args: "walk", location: "-" },
  BOOLEXPR: { boolop: "-", args: "walk", location: "-" },
  SUBLINK: { subLinkType: "in:SubLinkType", subLinkId: "-", testexpr: "walk", operName: "names", subselect: "walk", location: "-" },
  SUBSCRIPTINGREF: {
    refcontainertype: "type", refelemtype: "type0", refrestype: "type", reftypmod: "-", refcollid: "coll",
    refupperindexpr: "walk", reflowerindexpr: "walk", refexpr: "walk", refassgnexpr: "zero",
  },
  RELABELTYPE: { arg: "walk", resulttype: "custom", resulttypmod: "-", resultcollid: "coll", relabelformat: "in:CoercionForm", location: "-" },
  COERCEVIAIO: { arg: "walk", resulttype: "cast", resultcollid: "coll", coerceformat: "in:CoercionForm", location: "-" },
  ARRAYCOERCEEXPR: { arg: "walk", elemexpr: "walk", resulttype: "custom", resulttypmod: "-", resultcollid: "coll", coerceformat: "in:CoercionForm", location: "-" },
  COLLATEEXPR: { arg: "walk", collOid: "coll", location: "-" },
  CASEEXPR: { casetype: "type", casecollid: "coll", arg: "walk", args: "walk", defresult: "walk", location: "-" },
  CASEWHEN: { expr: "walk", result: "walk", location: "-" },
  CASETESTEXPR: { typeId: "type", typeMod: "-", collation: "coll" },
  ARRAYEXPR: { array_typeid: "type", array_collid: "coll", element_typeid: "type", elements: "walk", multidims: "-", location: "-" },
  ROWEXPR: { args: "walk", row_typeid: "type", row_format: "in:CoercionForm", colnames: "names", location: "-" },
  ROWCOMPAREEXPR: { rctype: "in:RowCompareType", opnos: "ops", opfamilies: "custom", inputcollids: "colls", largs: "walk", rargs: "walk" },
  COALESCEEXPR: { coalescetype: "type", coalescecollid: "coll", args: "walk", location: "-" },
  MINMAXEXPR: { minmaxtype: "type", minmaxcollid: "coll", inputcollid: "coll", op: "in:MinMaxOp", args: "walk", location: "-" },
  SQLVALUEFUNCTION: { op: "in:SQLValueFunctionOp", type: "type", typmod: "-", location: "-" },
  NULLTEST: { arg: "walk", nulltesttype: "in:NullTestType", argisrow: "-", location: "-" },
  BOOLEANTEST: { arg: "walk", booltesttype: "in:BoolTestType", location: "-" },
};

/** Nodes Postgres can put in a query tree that sql_select refuses by name, with what to say of each ("… not allowed in sql_select"); any other node is refused as unknown. */
const REFUSED_NODES: Readonly<Record<string, string>> = {
  XMLEXPR: "XML functions are", TABLEFUNC: "XMLTABLE and JSON_TABLE are", TABLESAMPLECLAUSE: "TABLESAMPLE is", ROWMARKCLAUSE: "a locking clause (FOR UPDATE or FOR SHARE) is",
  INTOCLAUSE: "SELECT INTO is", GROUPINGFUNC: "GROUPING() is", GROUPINGSET: "GROUPING SETS, ROLLUP and CUBE are", FIELDSELECT: "selecting a field of a row value ((row).field) is",
  FIELDSTORE: "assigning a field of a row value is", CONVERTROWTYPEEXPR: "a row type conversion is", COERCETODOMAIN: "a cast to a domain is", COERCETODOMAINVALUE: "a domain's value is",
  SETTODEFAULT: "DEFAULT is", CURRENTOFEXPR: "WHERE CURRENT OF is", NEXTVALUEEXPR: "a sequence's next value is", INFERENCEELEM: "ON CONFLICT is", ONCONFLICTEXPR: "ON CONFLICT is",
  MERGEACTION: "MERGE is", MERGESUPPORTFUNC: "MERGE is", WITHCHECKOPTION: "a view's check option is", CTESEARCHCLAUSE: "a SEARCH clause is", CTECYCLECLAUSE: "a CYCLE clause is",
  JSONFORMAT: "SQL/JSON syntax is", JSONRETURNING: "SQL/JSON syntax is", JSONVALUEEXPR: "SQL/JSON syntax is", JSONCONSTRUCTOREXPR: "the SQL/JSON constructors (JSON_OBJECT, JSON_ARRAY and their aggregates) are",
  JSONISPREDICATE: "IS JSON is", JSONBEHAVIOR: "SQL/JSON syntax is", JSONEXPR: "the SQL/JSON query functions (JSON_VALUE, JSON_QUERY, JSON_EXISTS) are",
  JSONTABLEPATH: "JSON_TABLE is", JSONTABLEPATHSCAN: "JSON_TABLE is", JSONTABLESIBLINGJOIN: "JSON_TABLE is", SUBPLAN: "a planned subquery is", ALTERNATIVESUBPLAN: "a planned subquery is",
  RANGEVAR: "a relation by name is", WINDOWFUNCRUNCONDITION: "a planned window condition is",
};

/** Whether ACCEPTED_NODES' rule suits how a field is written (sql-node-text.ts FieldKind); the inventory test holds every field to it. */
export function ruleSuitsKind(rule: Rule, kind: string): boolean {
  if (rule === "custom" || rule === "zero") return true;
  if (rule === "-") return kind !== "o" && kind !== "n";
  if (rule.startsWith("is:") || rule.startsWith("in:")) return kind === "i";
  if (["type", "type0", "cast", "coll", "rel", "rel0", "func", "op", "op0"].includes(rule)) return kind === "o";
  if (["walk", "names", "ints", "types", "argtypes", "colls", "ops", "constraints"].includes(rule)) return kind === "n";
  return false;
}

function isZero(value: PgValue): boolean {
  if (value === null || value === 0 || value === false) return true;
  if (typeof value !== "object") return false;
  if (value.kind === "list") return value.items.length === 0;
  if (value.kind === "bitmap") return value.members.length === 0;
  return false;
}

class Collector {
  readonly refs: TreeReferences = { relations: new Set(), functions: new Map(), operators: new Map(), types: new Map(), collations: new Set(), constraints: new Set(), queries: 0, tags: new Set(), statements: 0 };
  /** Whose text the node being walked is: the plugin's wrapper, or the caller's statement inside it. */
  private territory: "wrapper" | "statement" = "wrapper";
  /** Inside the statement: how many query levels below its own top the walk is (0 at the top). */
  private depth = 0;

  constructor(private readonly inventory: NodeInventory) {}

  private enumValue(name: string, member: string): number {
    const value = this.inventory.enums[name]?.[member];
    if (value === undefined) throw new JudgeRefusal("unknown-field", `enum ${name}.${member}`, "this server's version is not one sql_select can check statements on");
    return value;
  }

  private isMember(name: string, value: PgValue): boolean {
    const members = this.inventory.enums[name];
    return members !== undefined && typeof value === "number" && Object.values(members).includes(value);
  }

  private type(oid: PgValue, use: TypeUse, where: string): void {
    if (typeof oid !== "number" || oid === 0) throw new JudgeRefusal("type", where, "the statement holds a value with no type sql_select can check");
    const uses = this.refs.types.get(oid) ?? new Set();
    uses.add(use);
    this.refs.types.set(oid, uses);
  }

  private collation(oid: PgValue): void {
    if (typeof oid === "number" && oid !== 0) this.refs.collations.add(oid);
  }

  private relation(oid: PgValue, where: string): void {
    if (typeof oid !== "number" || oid === 0) throw new JudgeRefusal("relation", where, NOT_THIS_COMPANYS);
    this.refs.relations.add(oid);
  }

  private func(oid: PgValue, use: FunctionUse, where: string): void {
    if (typeof oid !== "number" || oid === 0) throw new JudgeRefusal("function", where, "the statement calls a function sql_select cannot identify");
    const uses = this.refs.functions.get(oid) ?? new Set();
    // A call the wrapper's own text makes is held to the wrapper's list; one the statement makes, to the caller's.
    uses.add(use === "call" && this.territory === "wrapper" ? "wrapper-call" : use);
    this.refs.functions.set(oid, uses);
  }

  private operator(oid: PgValue, code: number, where: string): void {
    if (typeof oid !== "number" || oid === 0) throw new JudgeRefusal("operator", where, "the statement uses an operator sql_select cannot identify");
    const codes = this.refs.operators.get(oid) ?? new Set();
    codes.add(code);
    this.refs.operators.set(oid, codes);
  }

  private oids(value: PgValue, where: string): readonly number[] {
    if (value === null) return [];
    if (typeof value === "object" && value.kind === "list" && (value.of === "oid" || value.items.length === 0)) return value.items as number[];
    throw new JudgeRefusal("unknown-field", where, "the statement's tree is not in a form sql_select can check");
  }

  /** A node, a list of nodes (or of such lists), or nothing: each node judged. */
  walk(value: PgValue, where: string): void {
    if (value === null) return;
    if (typeof value === "object" && value.kind === "node") {
      this.node(value);
      return;
    }
    if (typeof value === "object" && value.kind === "list" && value.of === "node") {
      for (const item of value.items) this.walk(item, where);
      return;
    }
    throw new JudgeRefusal("unknown-field", where, "the statement's tree is not in a form sql_select can check");
  }

  private node(node: PgNode): void {
    const { tag, fields } = node;
    const rules = Object.hasOwn(ACCEPTED_NODES, tag) ? ACCEPTED_NODES[tag]! : undefined;
    if (!rules) {
      const what = Object.hasOwn(REFUSED_NODES, tag) ? REFUSED_NODES[tag]! : undefined;
      if (what !== undefined) throw new JudgeRefusal("node", tag, `${what} not allowed in sql_select`);
      throw new JudgeRefusal("unknown-node", tag, "the statement uses a construct sql_select does not know, so it cannot be checked and is refused");
    }
    this.refs.tags.add(tag);
    const query = tag === "QUERY";
    if (query) {
      this.refs.queries += 1;
      if (this.territory === "statement") this.depth += 1;
    }
    // The node's own check first: what kind of range table entry this is decides which fields it has.
    this.custom(node);
    // The caller's statement: the wrapper's subquery called STATEMENT_ALIAS, found in the wrapper's own levels only.
    const statement = tag === "RANGETBLENTRY" && this.territory === "wrapper" && this.isStatementEntry(node);
    for (const [name, value] of Object.entries(fields)) {
      const where = `${tag}.${name}`;
      const rule = Object.hasOwn(rules, name) ? rules[name]! : undefined;
      if (rule === undefined) throw new JudgeRefusal("unknown-field", where, "the statement's tree holds a field sql_select does not know, so it cannot be checked and is refused");
      if (statement && name === "subquery") {
        this.refs.statements += 1;
        this.territory = "statement";
        // The statement's own top Query brings this to 0.
        this.depth = -1;
        this.field(rule, value, where, tag);
        this.territory = "wrapper";
      } else {
        this.field(rule, value, where, tag);
      }
    }
    if (query && this.territory === "statement") this.depth -= 1;
  }

  /** Whether a range table entry of the wrapper's own levels is the caller's statement: a subquery the wrapper calls STATEMENT_ALIAS. */
  private isStatementEntry(node: PgNode): boolean {
    const { fields } = node;
    const alias = fields.alias;
    if (fields.rtekind !== (this.inventory.enums.RTEKind ?? {}).RTE_SUBQUERY) return false;
    if (typeof alias !== "object" || alias === null || alias.kind !== "node" || alias.tag !== "ALIAS" || alias.fields.aliasname !== STATEMENT_ALIAS) return false;
    // Not LATERAL: no column of the wrapper is in the statement's sight.
    if (fields.lateral !== false) throw new JudgeRefusal("statement", "wrapper", "sql_select's own wrapper holds the statement in a form its judge does not allow, so it is refused");
    return true;
  }

  /** Inside the statement, a reference `levelsUp` query levels above the node's own must stay within the statement. */
  private within(levelsUp: PgValue, where: string): void {
    if (this.territory !== "statement") return;
    if (typeof levelsUp !== "number" || levelsUp < 0 || levelsUp > this.depth) {
      throw new JudgeRefusal("statement", where, "the statement refers to something outside itself, which sql_select does not allow");
    }
  }

  private field(rule: Rule, value: PgValue, where: string, tag: string): void {
    switch (rule) {
      case "-":
      case "custom":
        return;
      case "zero":
        if (!isZero(value)) throw new JudgeRefusal(tag === "QUERY" || tag === "RANGETBLENTRY" || tag === "RTEPERMISSIONINFO" ? "statement" : "node", where, refusedPart(where));
        return;
      case "walk":
        this.walk(value, where);
        return;
      case "names":
        if (value === null) return;
        if (typeof value === "object" && value.kind === "list" && value.of === "node" && value.items.every((item) => typeof item === "object" && item !== null && item.kind === "string")) return;
        throw new JudgeRefusal("unknown-field", where, "the statement's tree is not in a form sql_select can check");
      case "ints":
        if (value === null || (typeof value === "object" && value.kind === "list" && (value.of === "int" || value.items.length === 0))) return;
        throw new JudgeRefusal("unknown-field", where, "the statement's tree is not in a form sql_select can check");
      case "types":
        for (const oid of this.oids(value, where)) this.type(oid, "value", where);
        return;
      case "argtypes":
        for (const oid of this.oids(value, where)) this.type(oid, "argument", where);
        return;
      case "colls":
        for (const oid of this.oids(value, where)) this.collation(oid);
        return;
      case "ops":
        for (const oid of this.oids(value, where)) this.operator(oid, 0, where);
        return;
      case "constraints":
        for (const oid of this.oids(value, where)) this.refs.constraints.add(oid);
        return;
      case "type":
        this.type(value, "value", where);
        return;
      case "type0":
        if (value !== 0) this.type(value, "value", where);
        return;
      case "cast":
        this.type(value, "cast", where);
        return;
      case "coll":
        this.collation(value);
        return;
      case "rel":
        this.relation(value, where);
        return;
      case "rel0":
        if (value !== 0) this.relation(value, where);
        return;
      case "func":
        this.func(value, "call", where);
        return;
      case "op":
        this.operator(value, 0, where);
        return;
      case "op0":
        if (value !== 0) this.operator(value, 0, where);
        return;
      default:
    }
    if (rule.startsWith("is:")) {
      const [name, member] = rule.slice(3).split(".");
      if (value !== this.enumValue(name!, member!)) throw new JudgeRefusal("statement", where, refusedPart(where));
      return;
    }
    if (rule.startsWith("in:")) {
      if (!this.isMember(rule.slice(3), value)) throw new JudgeRefusal("unknown-field", where, "the statement's tree holds a value sql_select does not know, so it cannot be checked and is refused");
      return;
    }
    throw new JudgeRefusal("unknown-field", where, "the statement's tree holds a field sql_select does not know, so it cannot be checked and is refused");
  }

  /** The rules that read more than one field of a node. */
  private custom(node: PgNode): void {
    const { tag, fields } = node;
    const explicitCast = this.enumValue("CoercionForm", "COERCE_EXPLICIT_CAST");
    const implicitCast = this.enumValue("CoercionForm", "COERCE_IMPLICIT_CAST");
    switch (tag) {
      case "RANGETBLENTRY": {
        const kind = fields.rtekind;
        const kinds = this.inventory.enums.RTEKind ?? {};
        if (kind === kinds.RTE_RELATION) {
          // A table of the company's own: its OID is judged against the locked tables, and it must be a plain table.
          this.relation(fields.relid ?? null, "RANGETBLENTRY.relid");
          if (fields.relkind !== "r") throw new JudgeRefusal("relation", "RANGETBLENTRY.relkind", NOT_THIS_COMPANYS);
        } else if (kind === kinds.RTE_SUBQUERY) {
          // A subquery the statement wrote. A view would carry its relation here once rewritten; an analysed tree has none.
          if (!isZero(fields.relid ?? null) || !isZero(fields.relkind ?? null)) throw new JudgeRefusal("relation", "RANGETBLENTRY.relid", NOT_THIS_COMPANYS);
        } else if (kind === kinds.RTE_CTE) {
          // A WITH query of the statement's own, not one of a level above it.
          this.within(fields.ctelevelsup ?? null, "RANGETBLENTRY.ctelevelsup");
        } else if (kind === kinds.RTE_TABLEFUNC) {
          throw new JudgeRefusal("node", "TABLEFUNC", `${REFUSED_NODES.TABLEFUNC} not allowed in sql_select`);
        } else if (kind !== kinds.RTE_JOIN && kind !== kinds.RTE_FUNCTION && kind !== kinds.RTE_VALUES) {
          throw new JudgeRefusal("node", `RANGETBLENTRY.rtekind ${String(kind)}`, "the statement reads from something sql_select does not allow in FROM");
        }
        return;
      }
      case "RTEPERMISSIONINFO":
        // ACL_SELECT and nothing else (utils/acl.h: 1 << 1).
        if (fields.requiredPerms !== 2) throw new JudgeRefusal("statement", "RTEPERMISSIONINFO.requiredPerms", "only read-only SELECT statements are allowed");
        return;
      case "CONST":
        // A null constant went through no input function; any other did, through its type's.
        this.type(fields.consttype ?? null, fields.constisnull === true ? "null" : "constant", "CONST.consttype");
        return;
      case "PARAM": {
        const kinds = this.inventory.enums.ParamKind ?? {};
        if (fields.paramkind !== kinds.PARAM_EXTERN && fields.paramkind !== kinds.PARAM_SUBLINK) throw new JudgeRefusal("node", `PARAM.paramkind ${String(fields.paramkind)}`, "the statement holds a parameter of a kind sql_select does not allow");
        // The wrapper is the plugin's constant text: a $n in its own levels is not the wrapper's.
        if (fields.paramkind === kinds.PARAM_EXTERN && this.territory === "wrapper") throw new JudgeRefusal("statement", "wrapper", "sql_select's own wrapper holds a parameter, which its judge does not allow, so the statement is refused");
        return;
      }
      case "VAR":
        this.within(fields.varlevelsup ?? null, "VAR.varlevelsup");
        return;
      case "AGGREF":
        this.within(fields.agglevelsup ?? null, "AGGREF.agglevelsup");
        return;
      case "FUNCEXPR": {
        const format = fields.funcformat;
        const coercion = format === explicitCast || format === implicitCast;
        this.func(fields.funcid ?? null, coercion ? "cast" : "call", "FUNCEXPR.funcid");
        this.type(fields.funcresulttype ?? null, format === explicitCast ? "cast" : "value", "FUNCEXPR.funcresulttype");
        return;
      }
      case "RELABELTYPE":
        this.type(fields.resulttype ?? null, fields.relabelformat === explicitCast ? "cast" : "value", "RELABELTYPE.resulttype");
        return;
      case "ARRAYCOERCEEXPR":
        this.type(fields.resulttype ?? null, fields.coerceformat === explicitCast ? "cast" : "value", "ARRAYCOERCEEXPR.resulttype");
        return;
      case "OPEXPR":
      case "DISTINCTEXPR":
      case "NULLIFEXPR":
      case "SCALARARRAYOPEXPR": {
        const code = fields.opfuncid;
        if (typeof code !== "number" || code === 0) throw new JudgeRefusal("operator", `${tag}.opfuncid`, "the statement uses an operator sql_select cannot identify");
        this.operator(fields.opno ?? null, code, `${tag}.opno`);
        return;
      }
      case "WINDOWCLAUSE":
        for (const name of ["startInRangeFunc", "endInRangeFunc"] as const) if (fields[name] !== 0) this.func(fields[name] ?? null, "frame", `WINDOWCLAUSE.${name}`);
        return;
      case "ROWCOMPAREEXPR":
        // Operator families: not looked up; a row comparison's operators are judged, and its families must be built-in.
        for (const oid of this.oids(fields.opfamilies ?? null, "ROWCOMPAREEXPR.opfamilies")) {
          if (oid === 0 || oid >= FIRST_NORMAL_OID) throw new JudgeRefusal("operator", "ROWCOMPAREEXPR.opfamilies", "the statement compares rows with an operator family that is not built in");
        }
        return;
      default:
    }
  }
}

function refusedPart(where: string): string {
  const messages: Record<string, string> = {
    "QUERY.commandType": "only read-only SELECT statements are allowed",
    "QUERY.utilityStmt": "only read-only SELECT statements are allowed",
    "QUERY.resultRelation": "only read-only SELECT statements are allowed",
    "QUERY.hasModifyingCTE": "only read-only SELECT statements are allowed: a WITH query may not insert, update or delete",
    "QUERY.hasForUpdate": "only read-only SELECT statements are allowed: remove the locking clause (FOR UPDATE or FOR SHARE)",
    "QUERY.rowMarks": "only read-only SELECT statements are allowed: remove the locking clause (FOR UPDATE or FOR SHARE)",
    "QUERY.groupingSets": "GROUPING SETS, ROLLUP and CUBE are not allowed in sql_select",
    "RANGETBLENTRY.tablesample": "TABLESAMPLE is not allowed in sql_select",
    "COMMONTABLEEXPR.search_clause": "a SEARCH clause is not allowed in sql_select",
    "COMMONTABLEEXPR.cycle_clause": "a CYCLE clause is not allowed in sql_select",
  };
  return messages[where] ?? "the statement uses a construct sql_select does not allow";
}

/**
 * Reads a stored function body (`pg_proc.prosqlbody` of a function written BEGIN ATOMIC with one
 * statement) as Postgres `major` writes it, and returns everything it refers to. Throws JudgeRefusal
 * when the version is not supported, the text is not what that version writes, the body is not
 * exactly one statement, or any node or field is not one the rules above accept. `inventories` is
 * the generated one; a test passes another to stand for a version whose inventory has outgrown the rules.
 */
export function collectReferences(body: string, major: number, inventories: Readonly<Record<number, NodeInventory>> = NODE_INVENTORY): TreeReferences {
  const inventory = SUPPORTED_POSTGRES_MAJORS.includes(major) && Object.hasOwn(inventories, major) ? inventories[major] : undefined;
  if (!inventory) throw new JudgeRefusal("version", `Postgres ${major}`, unsupportedVersionMessage(major));
  let tree: PgValue;
  try {
    tree = readNodeText(body, inventory);
  } catch (error) {
    if (!(error instanceof NodeTextError)) throw error;
    if (error.kind === "unknown-node") {
      const tag = error.subject ?? "";
      if (Object.hasOwn(REFUSED_NODES, tag)) throw new JudgeRefusal("node", tag, `${REFUSED_NODES[tag]} not allowed in sql_select`);
      throw new JudgeRefusal("unknown-node", safeSubject(tag), "the statement uses a construct sql_select does not know, so it cannot be checked and is refused");
    }
    if (error.kind === "unknown-field") throw new JudgeRefusal("unknown-field", safeSubject(error.subject ?? ""), "the statement's tree holds a field sql_select does not know, so it cannot be checked and is refused");
    if (error.kind === "too-deep") throw new JudgeRefusal("malformed", "nesting", "the statement nests too deep for sql_select to check; simplify it");
    throw new JudgeRefusal("malformed", "node text", "the statement's tree is not in a form sql_select can check, so it is refused");
  }
  // BEGIN ATOMIC with one statement: a list holding one list holding one Query.
  const outer = typeof tree === "object" && tree !== null && tree.kind === "list" && tree.of === "node" && tree.items.length === 1 ? tree.items[0]! : null;
  const query = typeof outer === "object" && outer !== null && outer.kind === "list" && outer.of === "node" && outer.items.length === 1 ? outer.items[0]! : null;
  if (typeof query !== "object" || query === null || query.kind !== "node" || query.tag !== "QUERY") {
    throw new JudgeRefusal("statement", "body", "sql must contain exactly one statement");
  }
  const collector = new Collector(inventory);
  collector.walk(query, "body");
  // The plugin's wrapper holds the caller's statement exactly once (sql-wrapper.ts).
  if (collector.refs.statements !== 1) throw new JudgeRefusal("statement", "wrapper", "the statement is not inside sql_select's own wrapper as its judge expects it, so it is refused");
  return collector.refs;
}

/** A node's tag or a field's name as it may be logged: that and nothing else. */
function safeSubject(subject: string): string {
  return /^[A-Za-z_][A-Za-z_0-9. ]{0,80}$/.test(subject) ? subject : "(not a name)";
}

export function unsupportedVersionMessage(major: number): string {
  return `sql_select is switched off on this server: it checks every statement against Postgres's own analysis of it, and knows how for Postgres ${SUPPORTED_POSTGRES_MAJORS.join(" and ")} only; this database runs Postgres ${major}. Run a supported Postgres version, or update KyoubeAI to a release that supports this one (docs/upgrading.md); the other data tools are not affected`;
}

/** What the catalog says about each OID a tree refers to: one row per object found. */
export interface CatalogRow {
  class: "function" | "operator" | "type" | "collation" | "constraint";
  oid: number;
  schema: string | null;
  name: string | null;
  /** function: it is a cast function (pg_cast.castfunc). */
  flag: boolean;
  /** operator: its function. type: the type it is the array type of, or 0. constraint: its table. */
  ref: number;
  /** operator: its function's schema and name. type: the element type's, for an array. */
  ref_schema: string | null;
  ref_name: string | null;
  /** type: the table whose row type this is (or, for an array, its element is), or 0. */
  rel: number;
}

/**
 * One statement that fetches a CatalogRow for every OID in `refs`. Every name in it is written
 * with its schema, operators included, so it reads the same under any search_path.
 */
export function catalogQuery(refs: TreeReferences): { text: string; values: unknown[] } {
  const eq = "OPERATOR(pg_catalog.=)";
  const text =
    "SELECT 'function'::pg_catalog.text AS class, p.oid::pg_catalog.int8 AS oid, n.nspname::pg_catalog.text AS schema, p.proname::pg_catalog.text AS name, " +
    `EXISTS (SELECT 1 FROM pg_catalog.pg_cast c WHERE c.castfunc ${eq} p.oid) AS flag, 0::pg_catalog.int8 AS ref, NULL::pg_catalog.text AS ref_schema, NULL::pg_catalog.text AS ref_name, 0::pg_catalog.int8 AS rel ` +
    `FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid ${eq} p.pronamespace WHERE p.oid ${eq} ANY ($1::pg_catalog.oid[]) ` +
    "UNION ALL SELECT 'operator', o.oid::pg_catalog.int8, n.nspname::pg_catalog.text, o.oprname::pg_catalog.text, false, o.oprcode::pg_catalog.oid::pg_catalog.int8, pn.nspname::pg_catalog.text, p.proname::pg_catalog.text, 0 " +
    `FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid ${eq} o.oprnamespace LEFT JOIN pg_catalog.pg_proc p ON p.oid ${eq} o.oprcode::pg_catalog.oid ` +
    `LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid ${eq} p.pronamespace WHERE o.oid ${eq} ANY ($2::pg_catalog.oid[]) ` +
    "UNION ALL SELECT 'type', t.oid::pg_catalog.int8, n.nspname::pg_catalog.text, t.typname::pg_catalog.text, false, coalesce(e.oid, 0)::pg_catalog.int8, en.nspname::pg_catalog.text, e.typname::pg_catalog.text, " +
    "coalesce(e.typrelid, t.typrelid)::pg_catalog.int8 " +
    `FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid ${eq} t.typnamespace LEFT JOIN pg_catalog.pg_type e ON e.typarray ${eq} t.oid ` +
    `LEFT JOIN pg_catalog.pg_namespace en ON en.oid ${eq} e.typnamespace WHERE t.oid ${eq} ANY ($3::pg_catalog.oid[]) ` +
    "UNION ALL SELECT 'collation', c.oid::pg_catalog.int8, n.nspname::pg_catalog.text, c.collname::pg_catalog.text, false, 0, NULL, NULL, 0 " +
    `FROM pg_catalog.pg_collation c JOIN pg_catalog.pg_namespace n ON n.oid ${eq} c.collnamespace WHERE c.oid ${eq} ANY ($4::pg_catalog.oid[]) ` +
    "UNION ALL SELECT 'constraint', c.oid::pg_catalog.int8, NULL, NULL, false, c.conrelid::pg_catalog.int8, NULL, NULL, 0 " +
    `FROM pg_catalog.pg_constraint c WHERE c.oid ${eq} ANY ($5::pg_catalog.oid[])`;
  const list = (oids: Iterable<number>): string => `{${[...oids].join(",")}}`;
  return { text, values: [list(refs.functions.keys()), list(refs.operators.keys()), list(refs.types.keys()), list(refs.collations), list(refs.constraints)] };
}

const CAST_TYPES: ReadonlySet<string> = ALLOWED_QUOTED_CAST_TYPES;

function builtIn(row: { oid: number; schema: string | null }): boolean {
  return row.oid < FIRST_NORMAL_OID && row.schema === "pg_catalog";
}

/**
 * Holds every reference of a tree to the rules in this file's header, given what the catalog says
 * of each (`rows`, from `catalogQuery` in the same transaction) and the OIDs of the company tables
 * that transaction locked. Throws JudgeRefusal for the first reference that is not allowed.
 */
export function judgeReferences(refs: TreeReferences, rows: readonly CatalogRow[], lockedRelations: ReadonlySet<number>): void {
  const found = new Map<string, CatalogRow>();
  for (const row of rows) found.set(`${row.class} ${Number(row.oid)}`, { ...row, oid: Number(row.oid), ref: Number(row.ref), rel: Number(row.rel) });

  for (const oid of refs.relations) {
    if (!lockedRelations.has(oid)) throw new JudgeRefusal("relation", `relation ${oid}`, NOT_THIS_COMPANYS);
  }
  for (const oid of refs.constraints) {
    const row = found.get(`constraint ${oid}`);
    if (!row || !lockedRelations.has(row.ref)) throw new JudgeRefusal("constraint", `constraint ${oid}`, "the statement depends on a constraint that is not one of this company's tables'");
  }
  for (const [oid, uses] of refs.functions) {
    const row = found.get(`function ${oid}`);
    const name = row?.name ?? `with OID ${oid}`;
    if (!row || !builtIn(row)) throw new JudgeRefusal("function", `function ${oid}`, `function "${row?.schema ?? "?"}.${name}" is not allowed in sql_select`);
    for (const use of uses) {
      const listed = ALLOWED_SQL_FUNCTIONS.has(row.name ?? "") || SQL_SYNTAX_FUNCTIONS.has(row.name ?? "");
      const allowed = use === "cast" ? row.flag : use === "frame" ? row.name === "in_range" : use === "wrapper-call" ? listed || WRAPPER_FUNCTIONS.has(row.name ?? "") : listed;
      if (!allowed) throw new JudgeRefusal("function", `function ${row.name} (${use === "wrapper-call" ? "call" : use})`, `function "${name}" is not allowed in sql_select`);
    }
  }
  for (const [oid, codes] of refs.operators) {
    const row = found.get(`operator ${oid}`);
    if (!row || !builtIn(row) || row.ref === 0 || row.ref >= FIRST_NORMAL_OID || row.ref_schema !== "pg_catalog") {
      throw new JudgeRefusal("operator", `operator ${oid}`, `operator "${row?.schema ?? "?"}.${row?.name ?? oid}" is not allowed in sql_select: only Postgres's built-in operators are`);
    }
    for (const code of codes) {
      if (code !== 0 && code !== row.ref) throw new JudgeRefusal("operator", `operator ${oid} function ${code}`, "the statement's tree names a function for an operator that is not that operator's, so it is refused");
    }
  }
  for (const oid of refs.collations) {
    const row = found.get(`collation ${oid}`);
    if (!row || !builtIn(row)) throw new JudgeRefusal("collation", `collation ${oid}`, `collation "${row?.schema ?? "?"}.${row?.name ?? oid}" is not allowed in sql_select: only Postgres's built-in collations are`);
  }
  for (const [oid, uses] of refs.types) {
    const row = found.get(`type ${oid}`);
    if (!row) throw new JudgeRefusal("type", `type ${oid}`, "the statement holds a value of a type sql_select cannot identify");
    // An array type is judged by its element type; nothing else is taken apart.
    const array = row.ref !== 0;
    const base = array ? { oid: row.ref, schema: row.ref_schema, name: row.ref_name } : { oid: row.oid, schema: row.schema, name: row.name };
    const display = array ? `${base.name}[]` : `${base.name}`;
    for (const use of uses) {
      const listed = builtIn(base) && base.name !== null && (CAST_TYPES.has(base.name) || typeAllowedBeyondCasts(use, base.name));
      const ownRow = (use === "value" || use === "null" || use === "argument") && row.rel !== 0 && lockedRelations.has(row.rel);
      if (listed || ownRow) continue;
      if (use === "cast") throw new JudgeRefusal("type", `type ${display} (cast)`, `cast to "${display}" is not allowed in sql_select`);
      if (use === "constant") throw new JudgeRefusal("type", `type ${display} (constant)`, `a constant of type "${display}" is not allowed in sql_select`);
      throw new JudgeRefusal("type", `type ${display}`, `a value of type "${display}" is not allowed in sql_select${systemColumnHint(base.name)}`);
    }
  }
}

/** Whether a type that is not on the cast list may be used so (the header's type rule); an array is asked about by its element type. */
function typeAllowedBeyondCasts(use: TypeUse, name: string): boolean {
  switch (use) {
    case "cast":
      return false;
    case "constant":
      return CONSTANT_ONLY_TYPES.has(name);
    case "null":
      return VALUE_ONLY_TYPES.has(name) || CONSTANT_ONLY_TYPES.has(name);
    case "argument":
      return VALUE_ONLY_TYPES.has(name) || name === UNTYPED_LITERAL_TYPE;
    default:
      return VALUE_ONLY_TYPES.has(name);
  }
}

function systemColumnHint(name: string | null): string {
  return name === "tid" || name === "xid" || name === "cid" || name === "oid" ? " (the system columns ctid, xmin, xmax, cmin, cmax and tableoid are of such types)" : "";
}
