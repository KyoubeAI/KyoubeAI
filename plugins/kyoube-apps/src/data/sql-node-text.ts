import type { NodeInventory } from "./sql-node-inventory.js";

/**
 * A reader of Postgres's node text: what `nodeToString` writes, and so what `pg_proc.prosqlbody`
 * holds for a function written with `BEGIN ATOMIC`. sql_select's third layer (sql-judge.ts) reads
 * the tree Postgres analysed a statement into, and decides from it what the statement references.
 *
 * The text is not a published format. It is read here the way Postgres reads it back
 * (src/backend/nodes/read.c and readfuncs.c): by its own token rule, and node by node against the
 * list of fields that version of Postgres writes for that node, in order
 * (sql-node-inventory.ts, generated from Postgres's source). Nothing is searched for in the text,
 * and nothing is skipped: a token that is not the next field's name, a value that is not in the
 * form the field is written in, a node this version's inventory does not have, or text left over
 * fails the read. That matters because the text carries strings a statement chooses (an alias, a
 * column name), and a reader that looked for `:funcid` or for the next `:name` would take
 * `select 1 as ":funcid"` for a field; here a string field's value is one token, whatever it says.
 *
 * The token rule (read.c `pg_strtok`): tokens are separated by spaces, tabs and line feeds; `(`,
 * `)`, `{` and `}` are tokens on their own; a backslash takes the next character into the token
 * whatever it is. `<>` is the empty token (a null pointer, an absent string). A string a statement
 * chose is written with a backslash before each space, bracket, brace and backslash, and before a
 * first character that would read as something else (outfuncs.c `outToken`).
 */

/** Why a tree could not be read. `unknown-node` and `unknown-field` name what this reader does not know. */
export class NodeTextError extends Error {
  constructor(readonly kind: "malformed" | "unknown-node" | "unknown-field" | "too-deep", message: string, readonly subject?: string) {
    super(message);
    this.name = "NodeTextError";
  }
}

/** A node: its tag as Postgres writes it (`FUNCEXPR`), and its fields by name. */
export interface PgNode { readonly kind: "node"; readonly tag: string; readonly fields: Readonly<Record<string, PgValue>> }
/** A List: of nodes and values, of integers (`(i 1 2)`) or of OIDs (`(o 25 23)`). */
export interface PgList { readonly kind: "list"; readonly of: "node" | "int" | "oid"; readonly items: readonly PgValue[] }
/** A String node, as it stands in a list of names: `"amount"`. */
export interface PgString { readonly kind: "string"; readonly value: string }
/** A Bitmapset: `(b 9 10)`. */
export interface PgBitmap { readonly kind: "bitmap"; readonly members: readonly number[] }
/** A constant's value: its bytes are not read, only that they are there. */
export interface PgDatum { readonly kind: "datum"; readonly bytes: number }
/**
 * A field's value: null for `<>`; a boolean, a number (an integer, an OID, a float) or a string
 * (a character-string field, a one-character field, a bare word) for a scalar field; the rest for
 * a node field.
 */
export type PgValue = null | boolean | number | string | PgNode | PgList | PgString | PgBitmap | PgDatum;

/**
 * How a field is written (outfuncs.c's WRITE_ macros):
 * `b` true or false; `i` an integer (signed, unsigned, an enum, a location); `o` an OID; `c` one
 * character or `<>`; `f` a float; `s` a character string, `<>` or `""`; `n` a node, a list or
 * `<>`; `m` a Bitmapset; `d` a Const's value (`<>`, or a length and its bytes in brackets);
 * `w` a bare word (BoolExpr's operator).
 */
export type FieldKind = "b" | "i" | "o" | "c" | "f" | "s" | "n" | "m" | "d" | "w";
export interface FieldSpec { readonly name: string; readonly kind: FieldKind }

const FIELD_KINDS = new Set(["b", "i", "o", "c", "f", "s", "n", "m", "d", "w"]);

/** The fields a generated inventory string lists (`"relid:o inh:b"`), in order. */
export function parseFieldList(list: string): FieldSpec[] {
  if (list === "") return [];
  return list.split(" ").map((entry) => {
    const at = entry.lastIndexOf(":");
    const kind = entry.slice(at + 1);
    if (at <= 0 || !FIELD_KINDS.has(kind)) throw new Error(`the node inventory holds a field this reader has no form for: ${entry}`);
    return { name: entry.slice(0, at), kind: kind as FieldKind };
  });
}

/** How deep nodes and lists may nest. Postgres itself refuses a statement long before this (max_stack_depth). */
const MAX_DEPTH = 2000;

const INTEGER = /^-?\d+$/;
const UNSIGNED = /^\d+$/;
/** What outDouble writes (shortest decimal), and what a Float node holds (the statement's own digits). */
const FLOAT = /^[-+]?(?:\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?|Infinity|inf|NaN|nan)$/;

class Reader {
  private at = 0;
  private depth = 0;
  private readonly specs = new Map<string, FieldSpec[]>();

  constructor(private readonly text: string, private readonly inventory: NodeInventory) {}

  /** The next token as written (backslashes kept), or null at the end of the text. */
  private token(): string | null {
    const { text } = this;
    let at = this.at;
    while (at < text.length && (text[at] === " " || text[at] === "\n" || text[at] === "\t")) at += 1;
    if (at >= text.length) {
      this.at = at;
      return null;
    }
    const start = at;
    const first = text[at]!;
    if (first === "(" || first === ")" || first === "{" || first === "}") at += 1;
    else {
      while (at < text.length) {
        const ch = text[at]!;
        if (ch === " " || ch === "\n" || ch === "\t" || ch === "(" || ch === ")" || ch === "{" || ch === "}") break;
        at += ch === "\\" && at + 1 < text.length ? 2 : 1;
      }
    }
    this.at = at;
    return text.slice(start, at);
  }

  private peek(): string | null {
    const saved = this.at;
    const token = this.token();
    this.at = saved;
    return token;
  }

  private need(): string {
    const token = this.token();
    if (token === null) throw new NodeTextError("malformed", "the tree ends in the middle of a node");
    return token;
  }

  private expect(wanted: string): void {
    const token = this.need();
    if (token !== wanted) throw new NodeTextError("malformed", `expected ${wanted}, found ${describe(token)}`);
  }

  private fieldsOf(tag: string, list: string | undefined): FieldSpec[] {
    if (list === undefined) throw new NodeTextError("unknown-node", `the tree holds a node this reader does not know: ${describe(tag)}`, tag.slice(0, 64));
    let specs = this.specs.get(list);
    if (!specs) {
      specs = parseFieldList(list);
      this.specs.set(list, specs);
    }
    return specs;
  }

  /** The whole text: one value and nothing after it. */
  readAll(): PgValue {
    const value = this.value();
    const rest = this.token();
    if (rest !== null) throw new NodeTextError("malformed", `text is left after the tree: ${describe(rest)}`);
    return value;
  }

  /** A node, a list, a Bitmapset, a String node, a bare number or boolean, or `<>`: what outNode writes. */
  private value(): PgValue {
    const token = this.need();
    if (token === "<>") return null;
    if (token === "{") return this.node();
    if (token === "(") return this.list();
    if (token === ")" || token === "}") throw new NodeTextError("malformed", `a value was expected, found ${token}`);
    if (token.startsWith('"')) {
      // A String node: outToken's text between double quotes, so one token that also ends with a quote.
      if (!closesWithQuote(token)) throw new NodeTextError("malformed", `a string in the tree is not closed: ${describe(token)}`);
      return { kind: "string", value: unescape(token.slice(1, -1)) };
    }
    if (token === "true") return true;
    if (token === "false") return false;
    if (INTEGER.test(token) || FLOAT.test(token)) return Number(token);
    throw new NodeTextError("malformed", `a value in the tree is in no form this reader knows: ${describe(token)}`);
  }

  private enter(): void {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw new NodeTextError("too-deep", `the statement nests more than ${MAX_DEPTH} levels deep`);
  }

  /** After `(`: a list of integers, of OIDs, a Bitmapset, or of nodes and values. */
  private list(): PgValue {
    this.enter();
    const marker = this.peek();
    let result: PgValue;
    if (marker === "i" || marker === "o" || marker === "b") {
      this.need();
      const numbers: number[] = [];
      for (;;) {
        const token = this.need();
        if (token === ")") break;
        if (!(marker === "i" ? INTEGER : UNSIGNED).test(token)) throw new NodeTextError("malformed", `a list of numbers holds ${describe(token)}`);
        numbers.push(Number(token));
      }
      result = marker === "b" ? { kind: "bitmap", members: numbers } : { kind: "list", of: marker === "i" ? "int" : "oid", items: numbers };
    } else {
      const items: PgValue[] = [];
      for (;;) {
        if (this.peek() === ")") {
          this.need();
          break;
        }
        items.push(this.value());
      }
      result = { kind: "list", of: "node", items };
    }
    this.depth -= 1;
    return result;
  }

  /** After `{`: the tag, then each field this version writes for it, in order, then `}`. */
  private node(): PgNode {
    this.enter();
    const tag = this.need();
    if (!/^[A-Z_0-9]+$/.test(tag)) throw new NodeTextError("malformed", `a node's tag was expected, found ${describe(tag)}`);
    const fields: Record<string, PgValue> = Object.create(null) as Record<string, PgValue>;
    if (tag === "RANGETBLENTRY") {
      const { head, byKind, tail } = this.inventory.rte;
      this.fields(tag, this.fieldsOf(tag, head), fields);
      const kind = fields.rtekind;
      const forKind = typeof kind === "number" ? byKind[kind] : undefined;
      if (forKind === undefined) throw new NodeTextError("unknown-field", `the tree holds a range table entry of a kind this reader does not know: ${String(kind)}`, `RANGETBLENTRY.rtekind ${String(kind)}`);
      this.fields(tag, this.fieldsOf(tag, forKind), fields);
      this.fields(tag, this.fieldsOf(tag, tail), fields);
    } else {
      this.fields(tag, this.fieldsOf(tag, Object.hasOwn(this.inventory.nodes, tag) ? this.inventory.nodes[tag] : undefined), fields);
    }
    const end = this.need();
    if (end !== "}") {
      // A field after the last one this version writes for the node.
      throw new NodeTextError("unknown-field", `the tree holds a field this reader does not know in ${tag}: ${describe(end)}`, `${tag}.${end.replace(/^:/, "").slice(0, 64)}`);
    }
    this.depth -= 1;
    return { kind: "node", tag, fields };
  }

  private fields(tag: string, specs: readonly FieldSpec[], into: Record<string, PgValue>): void {
    for (const spec of specs) {
      const label = this.need();
      if (label !== `:${spec.name}`) {
        throw new NodeTextError("unknown-field", `the tree holds ${describe(label)} in ${tag} where this reader expects :${spec.name}`, `${tag}.${label.replace(/^:/, "").slice(0, 64)}`);
      }
      into[spec.name] = this.field(tag, spec);
    }
  }

  private field(tag: string, spec: FieldSpec): PgValue {
    const bad = (token: string): NodeTextError => new NodeTextError("malformed", `${tag}.${spec.name} holds ${describe(token)}`);
    switch (spec.kind) {
      case "n": {
        return this.value();
      }
      case "m": {
        const open = this.need();
        // outBitmapset always writes (b …); a null set too.
        if (open !== "(" || this.peek() !== "b") throw bad(open);
        const set = this.list();
        return set;
      }
      case "d": {
        const first = this.need();
        if (first === "<>") return null;
        if (!UNSIGNED.test(first)) throw bad(first);
        this.expect("[");
        let bytes = 0;
        for (;;) {
          const token = this.need();
          if (token === "]") break;
          if (!INTEGER.test(token)) throw bad(token);
          bytes += 1;
        }
        return { kind: "datum", bytes };
      }
      default:
    }
    const token = this.need();
    if (token === "(" || token === ")" || token === "{" || token === "}") throw bad(token);
    switch (spec.kind) {
      case "b":
        if (token === "true") return true;
        if (token === "false") return false;
        throw bad(token);
      case "i":
        if (!INTEGER.test(token)) throw bad(token);
        return Number(token);
      case "o":
        if (!UNSIGNED.test(token) || Number(token) > 0xffffffff) throw bad(token);
        return Number(token);
      case "f":
        if (!FLOAT.test(token)) throw bad(token);
        return Number(token);
      case "c": {
        if (token === "<>") return null;
        const char = unescape(token);
        if (char.length !== 1) throw bad(token);
        return char;
      }
      case "s":
        if (token === "<>") return null;
        if (token === '""') return "";
        return unescape(token);
      case "w":
        if (!/^[a-z]+$/.test(token)) throw bad(token);
        return token;
      default:
        throw bad(token);
    }
  }
}

/** Whether a token that opens with `"` ends with a `"` of its own, one no backslash took into the string. */
function closesWithQuote(token: string): boolean {
  let at = 1;
  while (at < token.length - 1) at += token[at] === "\\" ? 2 : 1;
  return at === token.length - 1 && token[at] === '"';
}

function unescape(token: string): string {
  return token.includes("\\") ? token.replace(/\\([\s\S])/g, "$1") : token;
}

/** A token as it may be quoted in a message or a log line: short, and never more than a name's worth of the statement. */
function describe(token: string): string {
  return JSON.stringify(token.length > 40 ? `${token.slice(0, 40)}…` : token);
}

/**
 * Reads `text` (a `prosqlbody`, or any node text) against one version's inventory. Throws
 * NodeTextError when the text is not exactly what that version writes.
 */
export function readNodeText(text: string, inventory: NodeInventory): PgValue {
  try {
    return new Reader(text, inventory).readAll();
  } catch (error) {
    // A statement nested deeper than this process's stack: refused like any other the reader cannot read.
    if (error instanceof RangeError) throw new NodeTextError("too-deep", "the statement nests too deep to be read");
    throw error;
  }
}
