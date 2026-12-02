/**
 * A generator of statements over Postgres's scoping rules, for the shape bound's property
 * (sql-shape-stored.spec.ts; 1.19.0, fix round 3). Reviews found the count wrong twice where a
 * name meant one FROM item to the count and another to Postgres: a subquery in FROM that is not
 * LATERAL counted as if it saw the items beside it (Postgres resolves `a.*` there to an outer
 * level), and a VALUES row counted by its items though `values (a.*)` is a whole table. So this
 * composes, at random depth, the things that decide which item a name is: stars (`*`, `a.*`) in
 * select lists, VALUES, ROW() and function arguments; aliases reused at every level, so that
 * inner and outer items, siblings and WITH queries share names; LATERAL and plain subqueries in
 * FROM; subqueries in conditions; recursive and plain WITH queries; UNION ALL; joins and commas.
 *
 * Every reference it writes is one Postgres can resolve where it stands (by the rules below), so
 * that most statements are valid and the count is tested, not the parser; those Postgres refuses
 * anyway prove nothing and are set aside by the test.
 *   - A select list, WHERE and a join's ON see the level's FROM items and the levels around it.
 *   - A subquery in FROM sees the levels around its level only; LATERAL, the items before it too.
 *   - A WITH query sees the levels around the statement it belongs to, and itself if recursive.
 */

/** A small, seeded generator of numbers in [0, 1): the same seed gives the same statements. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The company's tables the statements read, by name: 6, 15, 100 and 1,000 columns (sql-shape-stored.spec.ts makes them). */
export const SCOPING_TABLES = ["narrow", "orders", "wide", "huge"];
/** Aliases, few on purpose: inner and outer items, siblings and WITH queries keep meeting under one name. */
const NAMES = ["a", "b", "q", "v"];

export interface ScopingOptions {
  /** How deep subqueries go at most. */
  depth: number;
  /** How many times a repeated construct is repeated at most: the count must hold at every size up to where it refuses. */
  repeat: number;
  /**
   * With expressions (1.19.0, fix round 4): every level also reads `orders` (as o0, o1, …), and its
   * conditions and columns include expressions of every form the validator admits, composed at
   * random depth up to this (expressionOf).
   */
  expressions?: number;
}

/**
 * An expression of every form the validator admits (sql-shape.ts EXPRESSION_FORMS), composed at
 * random depth up to `depth`, over the `orders` items `refs` (its columns: customer uuid, ref text,
 * qty bigint, total numeric, paid boolean, due date, placed timestamptz, meta jsonb, tags text[],
 * site text). A review found that Postgres copies the left of BETWEEN and of an IN list before it
 * analyses it, so that nesting them doubles what it builds at every level: so besides composing
 * forms at random, one in four expressions nests one form in its own copied operand, up to `depth`
 * deep, and some constants are long. `kind` is the type wanted: a condition, a number or a text.
 */
export function expressionOf(random: () => number, refs: readonly string[], depth: number, kind: "bool" | "num" | "text" = "bool", budget = { forms: 200 }): string {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const chance = (p: number): boolean => random() < p;
  const o = (): string => (refs.length > 0 ? pick(refs) : "");
  const col = (name: string, constant: string): string => (refs.length > 0 ? `${o()}.${name}` : constant);
  const longText = (): string => `'${"Qz7_".repeat(1 + Math.floor(random() ** 3 * 1200)).slice(0, 1 + Math.floor(random() ** 3 * 4800))}'`;
  const items = (make: () => string): string => Array.from({ length: 1 + Math.floor(random() ** 2 * 8) }, make).join(", ");
  const leaf = (k: "bool" | "num" | "text"): string => {
    if (k === "num") return pick([col("qty", "7"), col("total", "2.5"), "7", "-3", `extract(day from ${col("placed", "now()")})`]);
    if (k === "text") return pick([col("ref", "'r'"), col("site", "'s'"), "'abc'", chance(0.2) ? longText() : "'x'", `${col("meta", "'{}'::jsonb")} ->> 'k'`]);
    return pick([col("paid", "true"), "true", `${col("qty", "1")} > 1`, `${col("tags", "array['a']")} @> array['rush']`]);
  };
  // At most 200 forms in one expression (and `budget.forms` across the expressions that share it), whatever the depth: a
  // form holds up to nine operands, so depth alone would grow it exponentially.
  let forms = 200;
  const spent = (): boolean => (forms -= 1) < 0 || (budget.forms -= 1) < 0;
  const num = (d: number): string => {
    if (d <= 0 || spent()) return leaf("num");
    const n = (): string => num(d - 1);
    return pick([
      `(${n()} + ${n()})`, `(${n()} * ${n()})`, `- ${n()}`, `case when ${bool(d - 1)} then ${n()} else ${n()} end`, `case ${n()} when 1 then ${n()} when 2 then 3 else ${n()} end`,
      `nullif(${n()}, ${n()})`, `coalesce(${n()}, ${n()})`, `greatest(${n()}, ${n()})`, `least(${n()}, ${n()})`, `(select ${n()})`, `length(${text(d - 1)})`, `abs(${n()})`,
      `cast(${n()} as bigint)`, `array_length(array[${n()}, ${n()}], 1)`, `(array[${n()}, 1])[1]`, `num_nulls(${n()}, ${n()})`, `round(${n()}::numeric, 2)`,
    ]);
  };
  const text = (d: number): string => {
    if (d <= 0 || spent()) return leaf("text");
    const t = (): string => text(d - 1);
    return pick([`(${t()} || ${t()})`, `lower(${t()})`, `coalesce(${t()}, ${t()})`, `case when ${bool(d - 1)} then ${t()} else ${t()} end`, `substring(${t()} from 1 for 3)`, `cast(${num(d - 1)} as text)`, `nullif(${t()}, ${t()})`, `concat(${t()}, ${num(d - 1)})`]);
  };
  const bool = (d: number): string => {
    if (d <= 0 || spent()) return leaf("bool");
    const n = (): string => num(d - 1);
    const t = (): string => text(d - 1);
    const b = (): string => bool(d - 1);
    return pick([
      `${n()} between ${n()} and ${n()}`, `${n()} not between ${n()} and ${n()}`, `${n()} in (${items(n)})`, `${n()} not in (${items(n)})`, `${t()} in (${items(t)})`,
      `(${n()}, ${n()}) in ((${n()}, ${n()}), (1, 2))`, `(${n()}, ${t()}) not in ((1, 'a'), (2, 'b'), (3, 'c'))`, `${n()} = any (array[${items(n)}])`, `${n()} = all (array[${n()}])`,
      `${n()} in (select ${n()})`, `${n()} = any (select ${n()})`, `exists (select ${n()})`, `(${n()}, ${n()}) = (${n()}, ${n()})`, `(${n()}, ${n()}) < (${n()}, 1)`,
      `${t()} like ${t()}`, `${t()} not ilike ${t()}`, `${t()} ~ 'a'`, `(${b()} and ${b()})`, `(${b()} or ${b()})`, `not ${b()}`, `${n()} is null`, `(${b()}) is not true`,
      `${n()} >= ${n()}`, `${t()} = ${t()}`, `case when ${b()} then ${b()} else ${b()} end`, `coalesce(${b()}, ${b()})`,
    ]);
  };
  // One in four: one form nested in its own copied operand (or another of its operands), `depth` deep.
  if (kind === "bool" && chance(0.25)) {
    let inner = leaf("bool");
    const form = pick(["between", "between not", "in columns", "in constants", "row in", "case", "nullif", "and"]);
    const levels = 1 + Math.floor(random() * depth);
    let x = pick([col("qty", "7"), chance(0.3) ? `length(${longText()})` : col("total", "2.5")]);
    for (let i = 0; i < levels; i += 1) {
      switch (form) {
        case "between": x = `(case when ${x} between 1 and 2 then 1 else 0 end)`; inner = `${x} > 0`; break;
        case "between not": inner = `(${inner}) not between false and true`; break;
        case "in columns": x = `(case when ${x} in (${col("qty", "1")}, ${col("total", "2")}) then 1 else 0 end)`; inner = `${x} > 0`; break;
        case "in constants": x = `(case when ${x} in (1, 2, 3) then 1 else 0 end)`; inner = `${x} > 0`; break;
        case "row in": x = `(case when (${x}, 1) in ((1, 1), (2, 2)) then 1 else 0 end)`; inner = `${x} > 0`; break;
        case "case": x = `case ${x} when 1 then ${x} else 2 end`; inner = `${x} > 0`; break;
        case "nullif": x = `nullif(${x}, 1)`; inner = `${x} > 0`; break;
        default: inner = `(${inner} and ${inner})`;
      }
    }
    return inner;
  }
  const d = Math.floor(random() * (depth + 1));
  return kind === "num" ? num(d) : kind === "text" ? text(d) : bool(d);
}

/** One statement of the generator: a query returning at least one column. */
export function scopingStatement(random: () => number, options: ScopingOptions): string {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const chance = (p: number): boolean => random() < p;
  /** 1 to `most`, small more often than large. */
  const count = (most: number): number => 1 + Math.floor(random() ** 2 * most);
  let serial = 0;
  const fresh = (): string => `c${serial++}`;
  // A statement of more than 50 FROM items is refused whole (sql-shape.ts MAX_FROM_ITEMS), and of more than 20,000 characters
  // before it is parsed: past these the generator stops nesting queries and composing expressions, which would otherwise
  // grow exponentially with the depth and take minutes to write a statement that is refused at once.
  let queriesLeft = 60;
  const budget = { forms: 1_500 };

  /** A star of an item in sight, as an expression: a whole row of it, or its columns as a function's arguments. */
  const rowOf = (sight: readonly string[]): string => (sight.length > 0 ? pick([`row(${pick(sight)}.*)`, `num_nulls(${pick(sight)}.*)`]) : "1");
  /** Which list of the statement itself is repeated up to `options.repeat` times: the others stay short. */
  const repeated = pick(["items", "columns", "conditions"]);
  const size = (list: string, level: number): number => count(level === 0 && list === repeated ? options.repeat : list === "items" ? 3 : 2);

  /**
   * A query at `level` (0 the statement itself) whose expressions see `sight` (aliases of the levels
   * around it) and whose FROM may name the WITH queries in `queries`.
   */
  /** The `orders` items in sight, for expressions. */
  const ordersIn = (aliases: readonly string[]): string[] => aliases.filter((alias) => /^o\d+$/.test(alias));
  const query = (level: number, sight: readonly string[], queries: readonly string[], withQuery = true): string => {
    const own: string[] = [];
    const from: string[] = [];
    if (options.expressions !== undefined) {
      from.push(`orders o${level}`);
      own.push(`o${level}`);
    }
    const items = size("items", level);
    queriesLeft -= 1;
    const deeper = level < options.depth && queriesLeft > 0;
    const first = from.length;
    for (let i = first; i < first + items; i += 1) {
      const alias = chance(0.5) ? pick(NAMES) : `${pick(NAMES)}${i}`;
      const kinds = ["table", "table", ...(queries.length > 0 ? ["query"] : []), ...(deeper ? ["subquery", "lateral", "lateral values", "values"] : ["lateral values"])];
      const kind = i === 0 ? pick(kinds.filter((each) => each !== "lateral" && each !== "lateral values")) : pick(kinds);
      let item: string;
      switch (kind) {
        case "query": item = `${pick(queries)} ${alias}`; break;
        // Not LATERAL: it sees the levels around this one, not the items beside it.
        case "subquery": item = `(${query(level + 1, sight, queries)}) ${alias}`; break;
        case "lateral": item = `lateral (${query(level + 1, [...sight, ...own], queries)}) ${alias}`; break;
        case "lateral values": {
          const seen = [...sight, ...own];
          item = `lateral (values (${seen.length > 0 ? `${pick(seen)}.*` : "1"})) ${alias}`;
          break;
        }
        case "values": item = `(values (${sight.length > 0 ? `${pick(sight)}.*` : "1"}), (${sight.length > 0 ? `${pick(sight)}.*` : "2"})) ${alias}`; break;
        default: item = `${pick(SCOPING_TABLES)} ${alias}`;
      }
      // A second item of the same name at one level is Postgres's error; it is renamed.
      const name = own.includes(alias) ? `${alias}_${i}` : alias;
      if (name !== alias) item = `${item.slice(0, item.length - alias.length)}${name}`;
      from.push(i === 0 ? item : chance(0.8) ? `join ${item} on ${chance(0.8) ? "true" : `${rowOf([...sight, ...own, name])} is not null`}` : `, ${item}`);
      own.push(name);
    }
    const seen = [...sight, ...own];
    const columns: string[] = [];
    for (let i = size("columns", level); i > 0; i -= 1) {
      const kind = pick(["star", "own star", "outer star", "row", "row", "constant", ...(deeper ? ["scalar"] : [])]);
      if (kind === "star") columns.push("*");
      else if (kind === "own star") columns.push(`${pick(own)}.*`);
      else if (kind === "outer star" && sight.length > 0) columns.push(`${pick(sight)}.*`);
      else if (kind === "row") columns.push(`${rowOf(seen)} as ${fresh()}`);
      else if (kind === "scalar") columns.push(`(select ${rowOf([...seen, "z"])} from ${pick(SCOPING_TABLES)} z limit 1) as ${fresh()}`);
      else if (options.expressions !== undefined && chance(0.5)) columns.push(`${expressionOf(random, ordersIn(seen), options.expressions, pick(["bool", "num", "text"]), budget)} as ${fresh()}`);
      else columns.push(`1 as ${fresh()}`);
    }
    let where = "";
    if (chance(0.5)) {
      const conditions: string[] = [];
      for (let i = size("conditions", level); i > 0; i -= 1) {
        if (options.expressions !== undefined && chance(0.5)) conditions.push(expressionOf(random, ordersIn(seen), options.expressions, "bool", budget));
        else conditions.push(deeper && chance(0.6) ? `exists (${query(level + 1, seen, queries)})` : `${rowOf(seen)} is not null`);
      }
      where = ` where ${conditions.join(" and ")}`;
    }
    let text = `select ${columns.join(", ")} from ${from.join(" ").replace(/ ,/g, ",")}${where}`;
    // Another branch of the same text: the same width, so UNION ALL is valid.
    if (chance(0.15)) text = `${text} union all ${text}`;
    if (withQuery && deeper && chance(0.3)) {
      // A WITH query, plain or recursive, named like the aliases; it sees the levels around this one, and itself if recursive.
      const name = pick(["a", "q", "w", "r"]);
      const recursive = chance(0.5);
      const body = query(level + 1, sight, queries, false);
      const bound = recursive ? `${body} union all select * from ${name} where false` : body;
      // The parser wants a recursive query's list of names; Postgres renames as many columns as it lists, and keeps the rest.
      return `with ${recursive ? `recursive ${name}(x)` : name} as (${bound}) ${query(level, sight, [...queries, name], false)}`;
    }
    return text;
  };
  return query(0, [], []);
}
