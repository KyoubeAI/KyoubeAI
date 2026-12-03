/**
 * The measured catalogue behind sql_select's expanded size (src/data/sql-shape.ts; 1.19.0, fix
 * round 4). Every form of expression and every part of a statement the validator admits is written
 * here in a statement over one table, with each operand position marked `{type}`. Each position is
 * grown on its own, from K1 to K2 terms of that type, and Postgres is asked what it builds for the
 * statement as the probe has it built (PREPARE alone, then the function in the wrapper): the stored
 * tree's bytes, the backend's growth while it analyses, and the time.
 *
 *   - tests/integration/sql-expansion-measured.spec.ts measures it on the Postgres the suite runs on
 *     (16 and 17 in CI) and holds the expanded size to it; with KYOUBE_SQL_EXPANSION_OUT set it writes
 *     what it measured to tests/fixtures/sql-expansion-measured.json, one entry per major.
 *   - tests/unit/sql-expansion.spec.ts holds the validator's own allowlist to this catalogue (every
 *     form, every operand) and the expanded size to the measurements of both majors in that file.
 */
import pg from "pg";

/** The table the statements read, as `t a`: typed columns, then plain text ones. */
export const EXPANSION_TABLE = "t";
export const EXPANSION_COLUMNS: readonly string[] = ["id", "n", "m", "s", "b", "j", "arr", "d", "u", "x", "f0", "f1", "f2", "f3", "f4"];
export const EXPANSION_DDL = "CREATE TABLE t (id int, n int, m int, s text, b bool, j jsonb, arr int[], d timestamptz, u uuid, x numeric, f0 text, f1 text, f2 text, f3 text, f4 text)";
/**
 * How many bytes the backend may grow while it analyses, at most, for each byte of expanded size a
 * grown operand adds (an expression's analysis holds its raw tree, its analysed tree and copies of
 * parts of it; the stored text is the smallest of them). The most measured is in the fixture.
 */
export const ANALYSIS_MEMORY_PER_EXPANDED_BYTE = 16;
/** How many terms a grown operand has, small and large: the slope between is what one term costs. */
export const K1 = 16;
export const K2 = 512;

const rep = (n: number, f: (i: number) => string, sep: string): string => Array.from({ length: n }, (_, i) => f(i)).join(sep);
const sum = (k: number): string => `(${rep(k, () => "a.n", " + ")})`;
/** An operand of each type that grows by one term per k. */
export const GROW: Readonly<Record<string, (k: number) => string>> = {
  num: (k) => (k === 1 ? "a.n" : sum(k)),
  cnum: (k) => (k === 1 ? "1" : `(${rep(k, () => "1", " + ")})`),
  bool: (k) => (k === 1 ? "a.b" : `(${rep(k, () => "a.n = 1", " and ")})`),
  text: (k) => (k === 1 ? "a.s" : `(${rep(k, () => "a.s", " || ")})`),
  json: (k) => (k === 1 ? "a.j" : `(${rep(k, () => "a.j", " || ")})`),
  arr: (k) => (k === 1 ? "a.arr" : `(${rep(k, () => "a.arr", " || ")})`),
  ts: (k) => (k === 1 ? "a.d" : `(a.d + ${sum(k)} * interval '1 day')`),
  numeric: (k) => (k === 1 ? "a.x" : `(${rep(k, () => "a.x", " + ")})`),
  str: (k) => `'${"q".repeat(k * 8)}'`,
};
const S = (e: string): string => `select ${e} as x from t a`;
const W = (c: string): string => `select 1 as one from t a where ${c}`;

/** Name → statement template; its positions are the `{type}` marks, in order. */
export const EXPANSION_FORMS: Readonly<Record<string, string>> = {
  // References and literals
  "ref select list": S("{num}"), "ref condition": W("{bool}"), "ref text": S("{text}"), "ref json": S("{json}"), "ref array": S("{arr}"), "ref timestamp": S("{ts}"),
  "ref numeric": S("{numeric}"), "constant sum": S("{cnum}"), "string constant": S("{str}"), "null": S("coalesce({num}, null)"), "boolean": W("{bool} and true"),
  "numeric constant": S("{num} + 1.5"), "parameter": S("{num} + $1::int8"), "keyword": S("current_date + {num}"),
  "star": "select a.* from t a where {bool}", "alias star in ROW": S("row(a.*) is null and {bool}"), "count(*)": "select count(*) as c from t a where {bool}",
  // BETWEEN
  "BETWEEN": W("{num} between {num} and {num}"), "NOT BETWEEN": W("{num} not between {num} and {num}"),
  // IN and NOT IN: a list, one item, a subquery
  "IN 1 column item": W("{num} in (a.m)"), "NOT IN 1 column item": W("{num} not in (a.m)"), "IN 2 column items": W("{num} in (a.m, a.m)"),
  "IN 4 column items": W("{num} in (a.m, a.m, a.m, a.m)"), "IN 8 column items": W("{num} in (a.m, a.m, a.m, a.m, a.m, a.m, a.m, a.m)"),
  "IN 1 constant": W("{num} in (1)"), "IN 2 constants": W("{num} in (1, 2)"), "IN 8 constants": W("{num} in (1, 2, 3, 4, 5, 6, 7, 8)"), "IN 2 + 2 mixed": W("{num} in (1, a.m, 2, a.m)"),
  "NOT IN 2 column items": W("{num} not in (a.m, a.m)"), "NOT IN 8 column items": W("{num} not in (a.m, a.m, a.m, a.m, a.m, a.m, a.m, a.m)"), "NOT IN 8 constants": W("{num} not in (1, 2, 3, 4, 5, 6, 7, 8)"),
  "IN item": W("a.n in ({num}, a.m)"), "NOT IN item": W("a.n not in ({num}, a.m)"), "IN one item": W("a.n in ({num})"), "NOT IN one item": W("a.n not in ({num})"),
  "row IN 1": W("({num}, a.m) in ((1, 2))"), "row IN 2": W("({num}, a.m) in ((1, 2), (3, 4))"), "row IN 4": W("({num}, a.m) in ((1, 2), (3, 4), (5, 6), (7, 8))"),
  "row IN 2 column items": W("({num}, a.m) in ((a.n, a.m), (a.n, a.m))"), "row NOT IN 4": W("({num}, a.m) not in ((1, 2), (3, 4), (5, 6), (7, 8))"), "row IN item": W("(a.n, a.m) in (({num}, 1), (2, 3))"),
  "IN subquery": W("{num} in (select {num})"), "NOT IN subquery": W("{num} not in (select {num})"),
  // ANY, ALL, SOME, EXISTS; comparisons of rows
  "= ANY array": W("{num} = any (array[{num}, 1])"), "= ALL array": W("{num} = all (array[{num}, 1])"), "= SOME array": W("{num} = some (array[{num}, 1])"),
  "= ANY subquery": W("{num} = any (select {num})"), "< ALL subquery": W("{num} < all (select {num})"),
  // (A row compared with a subquery, `(x, 1) = (select …)`, is not here: the parser refuses it.)
  "row = row": W("({num}, 1) = ({num}, 1)"), "row < row": W("({num}, 1) < ({num}, 1)"), "ROW() = ROW()": W("row({num}, 1) = row({num}, 1)"), "row <> row": W("({num}, 1) <> ({num}, 1)"),
  // NULLIF, CASE, COALESCE, GREATEST, LEAST, LIKE
  "NULLIF": S("nullif({num}, {num})"), "CASE simple": S("case {num} when {num} then {num} when 2 then 3 else {num} end"), "CASE searched": S("case when {bool} then {num} when a.n = 2 then 3 else {num} end"),
  "COALESCE": S("coalesce({num}, {num})"), "GREATEST": S("greatest({num}, {num})"), "LEAST": S("least({num}, {num})"),
  "LIKE": W("{text} like {text}"), "NOT LIKE": W("{text} not like {text}"), "ILIKE": W("{text} ilike {text}"), "NOT ILIKE": W("{text} not ilike {text}"),
  // Binary operators
  "AND": W("{bool} and {bool}"), "OR": W("{bool} or {bool}"),
  "=": W("{num} = {num}"), "!=": W("{num} != {num}"), "<>": W("{num} <> {num}"), ">": W("{num} > {num}"), ">=": W("{num} >= {num}"), "<": W("{num} < {num}"), "<=": W("{num} <= {num}"),
  "@> jsonb": W("{json} @> {json}"), "<@ jsonb": W("{json} <@ {json}"), "@> array": W("{arr} @> {arr}"), "<@ array": W("{arr} <@ {arr}"), "&& array": W("{arr} && {arr}"),
  "? jsonb": W("{json} ? {text}"), "?| jsonb": W("{json} ?| array[{text}]"), "?& jsonb": W("{json} ?& array[{text}]"), "#>> jsonb": S("{json} #>> array[{text}]"), "#- jsonb": S("{json} #- array[{text}]"),
  "~": W("{text} ~ {text}"), "~*": W("{text} ~* {text}"), "!~": W("{text} !~ {text}"), "!~*": W("{text} !~* {text}"), "@@": W("{text} @@ {text}"),
  "|| text": S("{text} || {text}"), "|| jsonb": S("{json} || {json}"), "|| array": S("{arr} || {arr}"),
  "+": S("{num} + {num}"), "-": S("{num} - {num}"), "*": S("{num} * {num}"), "/": S("{num} / {num}"), "%": S("{num} % {num}"), "^": S("{num} ^ {num}"),
  "|": S("{num} | {num}"), "&": S("{num} & {num}"), "#": S("{num} # {num}"), "<<": S("{num} << {num}"), ">>": S("{num} >> {num}"),
  "AT TIME ZONE": S("{ts} at time zone {text}"), "OPERATOR(pg_catalog.+)": S("{num} operator(pg_catalog.+) {num}"),
  // Unary operators
  "NOT": W("not {bool}"), "unary -": S("- {num}"), "unary +": S("+ {num}"), "IS NULL": W("{num} is null"), "IS NOT NULL": W("{num} is not null"),
  "IS TRUE": W("{bool} is true"), "IS FALSE": W("{bool} is false"), "IS NOT TRUE": W("{bool} is not true"), "IS NOT FALSE": W("{bool} is not false"), "ISNULL": W("{num} isnull"), "NOTNULL": W("{num} notnull"),
  // Casts, constructors, members
  "cast ::text": S("{num}::text"), "CAST AS bigint": S("cast({num} as bigint)"), "cast text to int": S("{text}::int"), "cast array": S("{arr}::text[]"), "cast jsonb to text": S("{json}::text"),
  "cast numeric": S("{num}::numeric"), "typed constant": S("{num} + 0 * extract(day from interval '1 day')"),
  "ARRAY[]": S("array[{num}, {num}]"), "ARRAY(select)": S("array(select {num})"), "array index": S("{arr}[{num}]"),
  "-> member": S("{json} -> 'k'"), "->> member": S("{json} ->> 'k'"), "row ()": S("({num}, {num})"), "ROW()": S("row({num}, {num})"),
  "EXTRACT": S("extract(year from {ts})"), "SUBSTRING from for": S("substring({text} from {num} for {num})"), "OVERLAY": S("overlay({text} placing {text} from {num} for {num})"),
  "position in": S("position({text} in {text})"),
  // Subqueries in expressions
  "scalar subquery": S("(select {num})"), "EXISTS": W("exists (select {num})"), "scalar UNION ALL": S("(select {num} union all select {num})"), "scalar UNION": S("(select {num} union select {num})"),
  "scalar WITH": S("(with q as (select {num} as y) select q.y + {num} from q)"),
  // Statements and their clauses
  "WHERE": W("{bool}"), "GROUP BY": "select 1 as one from t a group by {num}", "HAVING": "select 1 as one from t a group by a.n having {bool}", "ORDER BY": "select a.n from t a order by {num}",
  "ORDER BY select-list match": "select {num} as x from t a order by {num}",
  "LIMIT": "select a.n from t a limit {cnum}", "OFFSET": "select a.n from t a offset {cnum}", "DISTINCT": "select distinct {num} as x from t a", "DISTINCT ON": "select distinct on ({num}) a.n from t a",
  "JOIN ON": "select 1 as one from t a join t b on {bool}", "LEFT JOIN ON": "select 1 as one from t a left join t b on {bool}", "RIGHT JOIN ON": "select 1 as one from t a right join t b on {bool}",
  "FULL JOIN ON": "select 1 as one from t a full join t b on {bool}", "CROSS JOIN then WHERE": "select 1 as one from t a cross join t b where {bool}",
  "JOIN USING": "select 1 as one from t a join t b using (n) where {bool}",
  "FROM subquery": "select 1 as one from (select {num} as x from t a) q", "LATERAL subquery": "select 1 as one from t a, lateral (select {num} as x) q",
  "FROM function": "select 1 as one from generate_series(1, {cnum}) as g(x)", "LATERAL function": "select 1 as one from t a, lateral unnest(array[{num}]) as u(x)",
  "FROM function WITH ORDINALITY": "select 1 as one from generate_series(1, {cnum}) with ordinality as g(x, o)",
  "FROM VALUES": "select 1 as one from (values ({cnum})) as v(x)", "LATERAL VALUES": "select 1 as one from t a, lateral (values ({num})) as v(x)",
  "VALUES statement": "values ({cnum}, 1)", "VALUES 2 rows": "values ({cnum}), ({cnum})",
  "UNION ALL": "select {num} as x from t a union all select {num} from t a", "UNION": "select {num} as x from t a union select {num} from t a",
  "WITH body": "with q as (select {num} as x from t a) select q.x + 1 as y from q", "WITH main": "with q as (select 1 as x) select {num} as y from t a, q",
  "WITH referenced twice": "with q as (select {num} as x from t a) select q1.x from q q1, q q2",
  "WITH RECURSIVE first branch": "with recursive q(x) as (select {num} from t a union all select q.x + 1 from q where q.x < 3) select q.x as y from q",
  "WITH RECURSIVE second branch": "with recursive q(x) as (select 1 union all select q.x + {cnum} from q where q.x < 3) select q.x as y from q",
  "WITH RECURSIVE UNION": "with recursive q(x) as (select 1 union select q.x + {cnum} from q where q.x < 3) select q.x as y from q",
  "WITH RECURSIVE main": "with recursive q(x) as (select 1 union all select q.x + 1 from q where q.x < 3) select q.x + {cnum} as y from q",
  // Aggregates and windows
  "aggregate argument": "select sum({num}) as x from t a", "aggregate DISTINCT": "select count(distinct {num}) as x from t a", "aggregate ORDER BY": "select string_agg({text}, ',' order by {num}) as x from t a",
  "aggregate FILTER": "select count(*) filter (where {bool}) as x from t a", "window PARTITION BY": "select count(*) over (partition by {num}) as x from t a", "window ORDER BY": "select count(*) over (order by {num}) as x from t a",
};

/** Every function on the list (src/data/sql-functions.ts), in the select list, with its operands marked. */
export const EXPANSION_CALLS: Readonly<Record<string, string>> = {
  count: "count({num})", sum: "sum({num})", avg: "avg({num})", min: "min({num})", max: "max({num})", string_agg: "string_agg({text}, {text})", array_agg: "array_agg({num})", bool_and: "bool_and({bool})", bool_or: "bool_or({bool})",
  lower: "lower({text})", upper: "upper({text})", length: "length({text})", char_length: "char_length({text})", trim: "trim({text})", ltrim: "ltrim({text}, {text})", rtrim: "rtrim({text})",
  substring: "substring({text}, {num}, {num})", substr: "substr({text}, {num})", overlay: "overlay({text}, {text}, {num}, {num})", left: "left({text}, {num})", right: "right({text}, {num})",
  replace: "replace({text}, {text}, {text})", concat: "concat({text}, {num})", concat_ws: "concat_ws({text}, {text}, {text})", strpos: "strpos({text}, {text})",
  split_part: "split_part({text}, {text}, {num})", initcap: "initcap({text})", lpad: "lpad({text}, {num}, {text})", rpad: "rpad({text}, {num}, {text})", repeat: "repeat({text}, {num})", reverse: "reverse({text})",
  starts_with: "starts_with({text}, {text})", regexp_replace: "regexp_replace({text}, {text}, {text})", regexp_match: "regexp_match({text}, {text})", regexp_matches: "regexp_matches({text}, {text})",
  to_char: "to_char({ts}, {text})", format: "format({text}, {num})", abs: "abs({num})", round: "round({numeric}, {num})", ceil: "ceil({numeric})", ceiling: "ceiling({numeric})", floor: "floor({numeric})", trunc: "trunc({numeric})",
  mod: "mod({num}, {num})", power: "power({num}, {num})", sqrt: "sqrt({num})", exp: "exp({num})", ln: "ln({num})", log: "log({num})", sign: "sign({num})", random: "random()", greatest: "greatest({num}, {num})", least: "least({num}, {num})",
  width_bucket: "width_bucket({num}, {num}, {num}, {num})", now: "now()", current_date: "current_date()", current_timestamp: "current_timestamp()", current_time: "current_time()",
  date_trunc: "date_trunc({text}, {ts})", date_part: "date_part({text}, {ts})", extract: "extract({text}, {ts})", age: "age({ts}, {ts})", make_date: "make_date({num}, {num}, {num})",
  make_timestamp: "make_timestamp({num}, {num}, {num}, {num}, {num}, {num})", to_date: "to_date({text}, {text})", to_timestamp: "to_timestamp({text}, {text})",
  justify_days: "justify_days({num} * interval '1 day')", justify_hours: "justify_hours({num} * interval '1 hour')", justify_interval: "justify_interval({num} * interval '1 day')",
  coalesce: "coalesce({num}, {num})", nullif: "nullif({num}, {num})", num_nonnulls: "num_nonnulls({num}, {num})", num_nulls: "num_nulls({num}, {num})",
  to_jsonb: "to_jsonb({num})", to_json: "to_json({num})", jsonb_build_object: "jsonb_build_object({text}, {num})", jsonb_build_array: "jsonb_build_array({num}, {num})", jsonb_array_length: "jsonb_array_length({json})",
  jsonb_typeof: "jsonb_typeof({json})", jsonb_array_elements: "jsonb_array_elements({json})", jsonb_array_elements_text: "jsonb_array_elements_text({json})", jsonb_each: "jsonb_each({json})", jsonb_each_text: "jsonb_each_text({json})",
  jsonb_object_keys: "jsonb_object_keys({json})", jsonb_extract_path: "jsonb_extract_path({json}, {text})", jsonb_extract_path_text: "jsonb_extract_path_text({json}, {text})", row_to_json: "row_to_json(row({num}, 1))",
  json_build_object: "json_build_object({text}, {num})", array_length: "array_length({arr}, {num})", array_to_string: "array_to_string({arr}, {text})", string_to_array: "string_to_array({text}, {text})", unnest: "unnest({arr})",
  generate_series: "generate_series({num}, {num})", cardinality: "cardinality({arr})", array_position: "array_position({arr}, {num})", array_remove: "array_remove({arr}, {num})", array_append: "array_append({arr}, {num})",
  gen_random_uuid: "gen_random_uuid()", md5: "md5({text})", encode: "encode({text}::bytea, {text})", decode: "decode({text}, {text})", quote_literal: "quote_literal({text})", quote_ident: "quote_ident({text})",
  row_number: "row_number() over (order by {num})", rank: "rank() over (order by {num})", dense_rank: "dense_rank() over (order by {num})", lag: "lag({num}, {num}) over ()", lead: "lead({num}, {num}) over ()",
  first_value: "first_value({num}) over ()", last_value: "last_value({num}) over ()", ntile: "ntile({num}) over ()", percent_rank: "percent_rank() over (order by {num})", cume_dist: "cume_dist() over (order by {num})", nth_value: "nth_value({num}, {num}) over ()",
  any: "{num} = any (array[{num}])", all: "{num} = all (array[{num}])", some: "{num} = some (array[{num}])", exists: "exists (select {num})", row: "row({num}, {num})",
};

/** Every statement of the catalogue by its name: the forms, then each function as `call <name>`. */
export function expansionCatalogue(): Record<string, string> {
  const all: Record<string, string> = { ...EXPANSION_FORMS };
  for (const [name, call] of Object.entries(EXPANSION_CALLS)) all[`call ${name}`] = S(call);
  return all;
}

/** The types of a template's positions, in order. */
export function positionsOf(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!);
}

/** The template with position `at` grown to `k` terms (or replaced by `marker`) and every other position at one term. */
export function fill(template: string, at: number, k: number, marker?: string): string {
  let index = -1;
  return template.replace(/\{(\w+)\}/g, (_, type: string) => {
    index += 1;
    if (index === at && marker !== undefined) return marker;
    return GROW[type]!(index === at ? k : 1);
  });
}

/** What Postgres does with one statement, as sql_select's probe has it analysed. */
export interface Measured {
  /** Octets of the stored tree's text (prosqlbody), what the judge reads. */
  bytes: number;
  /** The backend's most growth while it analyses: VmHWM after a step less VmRSS before it, the larger of the two steps. */
  memory: number;
  /** Both steps' time, in ms. */
  ms: number;
  wal: number;
  dependencies: number;
}

const STATUS = "SELECT substring(s from 'VmHWM:\\s+(\\d+)')::int8 * 1024 AS hwm, substring(s from 'VmRSS:\\s+(\\d+)')::int8 * 1024 AS rss FROM pg_catalog.pg_read_file('/proc/self/status') s";
const WRAP = (sql: string): string => `SELECT * FROM (\n${sql}\n) AS kyoube_q LIMIT 1001`;

/**
 * Measures `sql` in a session of its own as a superuser (it reads the backend's /proc/self/status),
 * with search_path at `schema`: PREPARE, then CREATE FUNCTION … BEGIN ATOMIC <wrapped> END in a
 * transaction that is rolled back. The backend's peak is reset before each step (Linux clear_refs).
 */
export async function measureExpansion(url: string, schema: string, sql: string): Promise<Measured | { error: string }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const args = /\$1\b/.test(sql) ? "(int8)" : "()";
  try {
    await client.query(`SET search_path TO "${schema}", pg_temp; SET statement_timeout = 60000`);
    await client.query("BEGIN READ WRITE");
    const step = async (text: string): Promise<{ ms: number; memory: number }> => {
      await client.query("COPY (SELECT 5) TO '/proc/self/clear_refs'");
      const before = (await client.query<{ rss: string }>(STATUS)).rows[0]!;
      const started = performance.now();
      await client.query({ text, queryMode: "extended" } as pg.QueryConfig);
      const ms = performance.now() - started;
      const after = (await client.query<{ hwm: string }>(STATUS)).rows[0]!;
      return { ms, memory: Math.max(0, Number(after.hwm) - Number(before.rss)) };
    };
    const prepare = await step(`PREPARE kyoube_probe${args === "()" ? "" : args} AS ${sql}`);
    await client.query("DEALLOCATE kyoube_probe");
    const lsn = (await client.query<{ l: string }>("SELECT pg_current_wal_insert_lsn()::text AS l")).rows[0]!.l;
    const create = await step(`CREATE FUNCTION pg_temp.kyoube_probe${args} RETURNS void LANGUAGE sql BEGIN ATOMIC ${WRAP(sql)}\n; END`);
    const row = (await client.query<{ bytes: number; deps: number; wal: string }>(
      "SELECT octet_length(p.prosqlbody::text)::int AS bytes, (SELECT count(*) FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid)::int AS deps, " +
        `pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '${lsn}')::text AS wal FROM pg_proc p WHERE p.proname = 'kyoube_probe' AND p.pronamespace = pg_my_temp_schema()`,
    )).rows[0]!;
    return { bytes: row.bytes, memory: Math.max(prepare.memory, create.memory), ms: prepare.ms + create.ms, wal: Number(row.wal), dependencies: row.deps };
  } catch (error) {
    return { error: String((error as Error).message).slice(0, 160) };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}

/** What planning a statement costs, as the reader has it run: EXPLAIN of the wrapped statement, JIT off. */
export interface Planned {
  /** EXPLAIN's Planning Time, in ms. */
  ms: number;
  /** The backend's most growth while it plans and explains: VmHWM after less VmRSS before. EXPLAIN's text is in it too (counted high). */
  memory: number;
}

/**
 * Plans `sql` in a session of its own as a superuser, with search_path at `schema`: EXPLAIN (SUMMARY) of the text
 * the reader runs (the statement in its wrapper), under the planner settings the reader sets (jit, enable_mergejoin, geqo_threshold, geqo_effort).
 */
export async function measurePlanning(url: string, schema: string, sql: string, timeoutMs = 60_000): Promise<Planned | { error: string }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${schema}", pg_temp; SET statement_timeout = ${timeoutMs}; SET jit = off; SET enable_mergejoin = off; SET geqo_threshold = 8; SET geqo_effort = 1`);
    await client.query("COPY (SELECT 5) TO '/proc/self/clear_refs'");
    const before = (await client.query<{ rss: string }>(STATUS)).rows[0]!;
    const plan = await client.query<{ "QUERY PLAN": string }>({ text: `EXPLAIN (SUMMARY ON, COSTS OFF) ${WRAP(sql)}`, queryMode: "extended" } as pg.QueryConfig);
    const after = (await client.query<{ hwm: string }>(STATUS)).rows[0]!;
    const line = plan.rows.map((row) => row["QUERY PLAN"]).find((text) => text.startsWith("Planning Time:")) ?? "";
    return { ms: Number(/([\d.]+) ms/.exec(line)?.[1] ?? Number.NaN), memory: Math.max(0, Number(after.hwm) - Number(before.rss)) };
  } catch (error) {
    return { error: String((error as Error).message).slice(0, 160) };
  } finally {
    await client.end().catch(() => {});
  }
}
