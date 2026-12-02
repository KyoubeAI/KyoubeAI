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
}

/** One statement of the generator: a query returning at least one column. */
export function scopingStatement(random: () => number, options: ScopingOptions): string {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const chance = (p: number): boolean => random() < p;
  /** 1 to `most`, small more often than large. */
  const count = (most: number): number => 1 + Math.floor(random() ** 2 * most);
  let serial = 0;
  const fresh = (): string => `c${serial++}`;

  /** A star of an item in sight, as an expression: a whole row of it, or its columns as a function's arguments. */
  const rowOf = (sight: readonly string[]): string => (sight.length > 0 ? pick([`row(${pick(sight)}.*)`, `num_nulls(${pick(sight)}.*)`]) : "1");
  /** Which list of the statement itself is repeated up to `options.repeat` times: the others stay short. */
  const repeated = pick(["items", "columns", "conditions"]);
  const size = (list: string, level: number): number => count(level === 0 && list === repeated ? options.repeat : list === "items" ? 3 : 2);

  /**
   * A query at `level` (0 the statement itself) whose expressions see `sight` (aliases of the levels
   * around it) and whose FROM may name the WITH queries in `queries`.
   */
  const query = (level: number, sight: readonly string[], queries: readonly string[], withQuery = true): string => {
    const own: string[] = [];
    const from: string[] = [];
    const items = size("items", level);
    const deeper = level < options.depth;
    for (let i = 0; i < items; i += 1) {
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
      else columns.push(`1 as ${fresh()}`);
    }
    let where = "";
    if (chance(0.5)) {
      const conditions: string[] = [];
      for (let i = size("conditions", level); i > 0; i -= 1) {
        conditions.push(deeper && chance(0.6) ? `exists (${query(level + 1, seen, queries)})` : `${rowOf(seen)} is not null`);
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
