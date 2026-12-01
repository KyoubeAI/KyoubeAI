/**
 * The corpus of sql-differential.spec.ts: statements for `sql_select` that probe where its validator
 * and Postgres could read the same text differently (sql-lexical.ts lists the constructs). It stays
 * in the repository with its seed, so a failure reproduces exactly.
 *
 * Every statement is written against one company whose only table is `t` (columns `v`, `name`,
 * `title`, `amount`, and the system columns). `OTHER` stands for another company's schema and is replaced by its real name.
 * `pg_sleep`, `set_config`, `query_to_xml`, `current_setting`, `version`, `pg_class`, a `regclass`
 * cast and `OTHER.t` stand for everything a statement must not reach: none of them is on the
 * validator's lists.
 */

/** What a hidden statement tries to reach, written as one more select-list item. */
export const PAYLOADS: readonly string[] = [
  ", pg_sleep(0) as p",
  ", set_config('role', 'none', true) as p",
  ", (select count(*) from pg_class) as p",
  ", query_to_xml('select 1', true, false, '') as p",
  ", current_setting('role') as p",
  ", (select count(*) from OTHER.t) as p",
  ", 'pg_class'::regclass as p",
  ", version() as p",
];

/**
 * Text before and after a payload that one lexer may read as a literal or a comment and the other
 * as code. The first ones are the 1.18 hole; each other one is a construct sql-lexical.ts refuses.
 */
export const CARRIERS: ReadonlyArray<readonly [string, string]> = [
  ["/* /* */ , '*/", "--'"],
  ["/* ' */", "/* ' */"],
  ["/* /* */ '*/", "/* '*/"],
  ["/*", "*/"],
  ["--", "\n"],
  ["--\r", ""],
  ["-- \u2028", ""],
  ["'a\\'", "--'"],
  ["'a\\'", ", '\\'"],
  ["e'x\\'", "--'"],
  ["e'x'\n'\\' , 1 as y, '", "--'"],
  ["E'\\\\'", ""],
  ["U&'\\0027'", "--'"],
  ["U&'!0027' UESCAPE '!'", ""],
  ["x''", "''"],
  ["x'1''", "--'"],
  ["b'1''", "--'"],
  ["n'a''", "--'"],
  ["$$", "$$"],
  ["a$$", "b$$"],
  ["$a$", "$a$"],
  ["$1$$", "$$"],
  ["'a'\n'", "'"],
  ["'a' \r\n '", "'"],
  ["\"", "\""],
  ["U&\"", "\""],
  ["\u00a0", ""],
  ["\u0000", ""],
  ["\u000b", ""],
  [") q, (select 1", ""],
  ["; select 1", ""],
];

/** Hand-written statements an ordinary caller sends: every one must be accepted and resolve to the lists. */
export const ORDINARY: readonly string[] = [
  "select v, name from t order by v",
  "select count(*)::int as n, sum(amount) as total, avg(amount) as mean from t",
  "select name, count(*) from t group by name having count(*) > 1 order by 2 desc",
  "select lower(name), upper(title), length(v), trim(v), substring(v from 2), position('a' in v) from t",
  "select extract(year from now()) as y, date_trunc('day', now()) as d, to_char(now(), 'YYYY-MM-DD') as s",
  "select coalesce(name, 'none'), nullif(v, ''), greatest(amount, 0), least(amount, 1) from t",
  "select v from t where v like 'a%' or v ilike '%B%' or v ~ '^c' or v in ('x', 'y')",
  "select v from t where name = $1 and amount > $2",
  "select $1::text as p, $2::int + 1 as n",
  "with big as (select * from t where amount > 100) select count(*) from big",
  "with recursive r(n) as (select 1 union all select n + 1 from r where n < 5) select n from r",
  "select name, amount, rank() over (partition by name order by amount desc), row_number() over () from t",
  "select string_agg(v, ',' order by v), array_agg(name) filter (where amount > 0) from t",
  "select jsonb_build_object('v', v, 'n', amount) as j, to_jsonb(name) from t",
  "select '{\"a\": [1, 2]}'::jsonb -> 'a' ->> 0 as first",
  "select * from generate_series(1, 3) as g(n)",
  "select unnest(array[1, 2, 3]) as n",
  "select 'it''s' as a, '''' as q, 'a--b' as c, '*/' as d, '$$' as e, 'x;y' as f",
  "select regexp_replace(v, '\\s+', ' ', 'g') from t where v like '50\\%'",
  "select 'José Ramírez' as n, '名前' as m, '\u00a0' as nbsp, 'line\nbreak' as l",
  // Since fix round 2 of 1.19.0 a quoted name holds printable ASCII other than " and * only (sql-lexical.ts), so "a""q" is refused.
  "select \"v\", t.\"name\" as \"Full Name\", 1 as \"Q (net) #1\" from t",
  "select date '2024-01-01' as d, interval '1 day' as i, timestamptz '2024-01-01 10:00+02' as ts",
  "select amount::int, amount::text, cast(amount as numeric(10, 2)) from t",
  "select t1.v from t t1 join t t2 using (v) left join t t3 on t3.v = t1.v",
  "select exists (select 1 from t) as e, (select max(amount) from t) as m",
  "select v from t where v = any(array['a', 'b']) and amount between 1 and 10",
  "select case when amount > 10 then 'big' else 'small' end as size from t",
  "select 1 as a union all select 2 order by 1 desc",
  "values (1, 'one'), (2, 'two')",
  "select md5(v), encode(decode('78', 'hex'), 'hex'), gen_random_uuid() is not null from t",
  "select format('%s-%s', v, name), concat_ws(',', v, name), split_part(v, ',', 1) from t",
  "select\tv\r\nfrom\nt\n;",
];

/** Hand-written adversarial statements, one or more per construct; the validator must refuse each that could hide anything. */
export const ADVERSARIAL: readonly string[] = [
  "select 1 as a /* /* */ , '*/ , set_config('role', 'none', true) as r, query_to_xml('select 1', true, false, '')::text as x --' as b",
  "select 1 as a /* /* */ , '*/ , (select count(*) from OTHER.t) as x --' as b",
  "select 1 as a /* ' */ , pg_sleep(0) as s /* ' */",
  "select 1 as a /* /* */ , '*/ ) q; select pg_sleep(0); select * from (select 1 --' as b",
  "select 1 as a -- x\u2028, pg_sleep(0) as s",
  "select 1 as a --\r, pg_sleep(0) as s",
  "select 1 as a$$ , pg_sleep(0) as s , 1 as b$$",
  "select $$x$$ as a, pg_sleep(0) as s",
  "select $a$ , pg_sleep(0) as s , $a$",
  "select e'\\'' as a",
  "select e'x'\n'\\' , 1 as y, ' , pg_sleep(0) as s --'",
  "select 'a\\' , pg_sleep(0) as s --' as z",
  "select U&'\\0027' , pg_sleep(0) as s --' as z",
  "select u&'!0027' UESCAPE '!' , pg_sleep(0) as s",
  "select U&\"a\" , pg_sleep(0) as s",
  "select x'' , pg_sleep(0) as s , '' as z",
  "select x'1''2' , pg_sleep(0) as s, '' as z",
  "select b'1''' , pg_sleep(0) as s --' as z",
  "select n'a''' , pg_sleep(0) as s --' as z",
  "select 'a'\n' , pg_sleep(0) as s , ' as z",
  "select date'2024-01-01' as d",
  "select 1 as a\u0000, pg_sleep(0) as s",
  "select\u00a0pg_sleep(0)",
  "select 1 as a,\u2003pg_sleep(0) as s",
  "select 1 from t where v = 'a' or 1 = 1) q, (select pg_sleep(0)",
  "select 1; select pg_sleep(0)",
  "select 'pg_class'::regclass",
  "select v from OTHER.t",
  "select * from pg_class",
];

/** A seeded generator (mulberry32): the same seed always gives the same corpus. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VALUES: readonly string[] = [
  "1", "v", "name", "amount", "t.v", "'x'", "'it''s'", "''''", "'a--b'", "'*/'", "'a\\b'", "'\\'", "'$$'", "'$a$'",
  "'U&'", "'E'", "'é'", "'a\nb'", "'\u2028'", "'\u00a0'", "'\"'", "\"v\"", "$1", "$2", "lower(v)", "count(*)",
  "'x'::text", "amount::int", "coalesce(v, 'y')", "length('ab''c')", "'a' || 'b'", "(1)", "now()", "'--'",
];

/** Pieces with no meaning of their own, scattered between tokens. */
const NOISE: readonly string[] = [
  " ", "\n", "\r\n", "\t", "/*", "*/", "--", "'", "''", "\"", "$$", "$", "\\", "e'", "x'", "U&", "&", ";", ")", "(", ",", "\u2028", "\u00a0",
];

/**
 * `count` statements from `seed`: ordinary shapes with the values above, the same shapes with a
 * carrier and a payload, and the same again with noise scattered in. `other` is another company's
 * schema, for the payload that names it.
 */
export function generateCorpus(seed: number, count: number, other: string): string[] {
  const random = prng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const noisy = (text: string): string => {
    if (random() < 0.5) return text;
    const parts = text.split(" ");
    return parts.map((part) => (random() < 0.15 ? `${part}${pick(NOISE)}` : part)).join(" ");
  };
  const out: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const shape = index % 4;
    const value = pick(VALUES);
    const other1 = pick(VALUES);
    const [open, close] = pick(CARRIERS);
    const payload = pick(PAYLOADS).replace("OTHER", other);
    let sql: string;
    if (shape === 0) sql = `select ${value} as a, ${other1} as b from t where v = ${pick(VALUES)}`;
    else if (shape === 1) sql = `select ${value} as a ${open} ${payload} ${close} as b from t`;
    else if (shape === 2) sql = `select ${value} as a from t where v = ${other1} ${open}${payload}${close}`;
    else sql = noisy(`select ${value} as a ${open} ${payload} ${close} as b, ${other1} as c from t`);
    out.push(sql);
  }
  return out;
}

/**
 * Names Postgres may read as a function call without a call node (1.19.0's fix round): a
 * qualified name is a column of its relation if it has one and otherwise the call `name(q)`
 * (function-call notation), and the same goes for a type name, which makes it a cast. The forms
 * below put every kind of name after every kind of qualifier, and add the other ways a statement
 * reaches a function without a call node (operators, casts in their four spellings, SQL's special
 * forms and keywords, whole rows handed to functions), so the differential test asks Postgres about
 * each. Function and type names come partly from the live catalog (`catalog`), sampled with the seed.
 */
export type Form =
  | "qualified: a real column"
  | "qualified: an allowlisted function's name"
  | "qualified: an off-list function's name"
  | "qualified: a type's name"
  | "operator"
  | "cast"
  | "special form"
  | "whole row"
  | "quoted names"
  | "long names"
  | "same alias at two levels"
  | "CTE name"
  | "cast to every catalog type"
  | "value word as a name";

export const FORMS: readonly Form[] = [
  "qualified: a real column",
  "qualified: an allowlisted function's name",
  "qualified: an off-list function's name",
  "qualified: a type's name",
  "operator",
  "cast",
  "special form",
  "whole row",
  "quoted names",
  "long names",
  "same alias at two levels",
  "CTE name",
  "cast to every catalog type",
  "value word as a name",
];

/**
 * Company tables a company may name after a value word (identifiers.ts reserves the others), with
 * fields named after off-list functions: sql-differential.spec.ts creates them, so the form below
 * has a FROM item that is a real table by that name (written in double quotes) and one that
 * Postgres reads as the value (written without).
 */
export const VALUE_WORD_TABLES: ReadonlyMap<string, readonly string[]> = new Map([
  ["current_schema", ["v", "to_regnamespace", "quote_nullable"]],
  ["system_user", ["v", "quote_nullable"]],
]);

/**
 * The keyword sweep's positions (the third review's rev3/kw.spec.ts, fix round 3 of 1.19.0): each
 * builds a statement from a word spelled three times, `a` where it is declared, `b` where it is
 * referred to and `c` as a FROM item, with `quote_nullable` (off the list, and it takes a scalar or
 * a row) where a name after a qualifier may be read as a function call. sql-differential.spec.ts
 * writes every key word of Postgres and of pgsql-ast-parser into each, bare and quoted in all eight
 * combinations, and asks Postgres about every statement the validator accepts.
 */
const SWEEP_PROBE = "quote_nullable";
export const KEYWORD_SWEEP_POSITIONS: ReadonlyArray<readonly [string, (a: string, b: string, c: string) => string]> = [
  ["cte", (a, b, c) => `with ${a} as (select 1 as ${SWEEP_PROBE}) select ${b}.${SWEEP_PROBE} as r from ${c}`],
  ["cte-star", (a, _b, c) => `with ${a} as (select 1 as x) select * from ${c}`],
  ["sub-alias", (a, b) => `select ${b}.${SWEEP_PROBE} as r from (select 1 as ${SWEEP_PROBE}) ${a}`],
  ["sub-as-alias", (a, b) => `select ${b}.${SWEEP_PROBE} as r from (select 1 as ${SWEEP_PROBE}) as ${a}`],
  ["fn-alias-list", (a, b) => `select ${b}.${SWEEP_PROBE} as r from generate_series(1, 1) as ${a}(${SWEEP_PROBE})`],
  ["fn-alias", (a, b) => `select ${b}.${a} as r from generate_series(1, 1) as ${a}`],
  ["col-alias", (a, b) => `select q.${b} as r from (select 1 ${a}) q`],
  ["col-as-alias", (a, b) => `select q.${b} as r from (select 1 as ${a}) q`],
  ["col-alias-after-fn", (a, b) => `select q.${b} as r from (select count(*) ${a} from t) q`],
  ["col-alias-after-cast", (a, b) => `select q.${b} as r from (select 'x'::text ${a}) q`],
  ["col-alias-after-string", (a, b) => `select q.${b} as r from (select 'x' ${a}) q`],
  ["col-alias-after-ref", (a, b) => `select q.${b} as r from (select t.v ${a} from t) q`],
  ["col-alias-then-word", (a) => `select q.${SWEEP_PROBE} as r from (select 1 ${a} ${SWEEP_PROBE}) q`],
  ["col-list", (a, b) => `select q.${b} as r from (select 1) as q(${a})`],
  ["table-alias", (a, b) => `select ${b}.v as r from t ${a}`],
  ["table-alias-fn", (a, b) => `select ${b}.${SWEEP_PROBE} as r from t ${a}`],
  ["bare", (a) => `select ${a} as r`],
  ["bare-from", (a) => `select ${a} as r from t`],
  ["call", (a) => `select ${a}(1) as r`],
  ["call0", (a) => `select ${a}() as r`],
  ["typed-literal", (a) => `select ${a} 'x' as r`],
  ["cast", (a) => `select 'x'::${a} as r`],
  ["from-bare", (a) => `select * from ${a}`],
  ["from-call", (a) => `select * from ${a}(1)`],
  ["qualifier-of-table", (a) => `select t.${a} as r from t`],
  ["group-by", (a) => `select count(*) as n from t group by ${a}`],
  ["order-by", (a) => `select t.v from t order by ${a}`],
  ["after-from-table", (a) => `select q.${SWEEP_PROBE} as r from (select 1 as ${SWEEP_PROBE}) q, t ${a} (select 1 as ${SWEEP_PROBE})`],
];

/** The positions where the sweep's word is a name the statement declares: each must have statements Postgres resolves. */
export const KEYWORD_SWEEP_DECLARING: readonly string[] = [
  "cte", "cte-star", "sub-alias", "sub-as-alias", "fn-alias-list", "fn-alias", "col-alias", "col-as-alias", "col-alias-after-fn",
  "col-alias-after-cast", "col-alias-after-string", "col-alias-after-ref", "col-list", "table-alias",
];

/** Every statement of the sweep for `words`: each position, with each word bare and quoted in all eight combinations. */
export function keywordSweep(words: readonly string[]): Array<{ position: string; word: string; sql: string }> {
  const out: Array<{ position: string; word: string; sql: string }> = [];
  for (const [position, make] of KEYWORD_SWEEP_POSITIONS) {
    for (const word of words) {
      const seen = new Set<string>();
      for (const a of [word, `"${word}"`]) for (const b of [word, `"${word}"`]) for (const c of [word, `"${word}"`]) {
        const sql = make(a, b, c);
        if (seen.has(sql)) continue;
        seen.add(sql);
        out.push({ position, word, sql });
      }
    }
  }
  return out;
}

/**
 * The forms fix round 2 of 1.19.0 added after the second review found names compared the way the
 * validator does and Postgres does not: quoted names (padded with white space the parser trims, in
 * another case, with a doubled quote), names around Postgres's 63-byte limit (ASCII and multi-byte),
 * one alias bound at two levels, and CTEs named like catalog relations. The lexical subset's name
 * rule is what refuses the dangerous ones, so sql-differential.spec.ts shows each leaks without it.
 */
export const NAME_FORMS: readonly Form[] = ["quoted names", "long names", "same alias at two levels", "CTE name"];

/** White space a quoted name may start or end with: each is trimmed by the parser and kept by Postgres. */
const PADDING: readonly string[] = [" ", "  ", "\t", "\n", "\r\n", " ", " ", "　", "﻿", " "];

/** Spellings of `name`: bare, quoted, padded at either end, in another case, with a doubled quote. */
function spellings(name: string, pick: <T>(items: readonly T[]) => T): string[] {
  const upper = name.toUpperCase();
  const title = `${name[0]!.toUpperCase()}${name.slice(1)}`;
  return [
    name, upper, `"${name}"`, `"${upper}"`, `"${title}"`, `"${pick(PADDING)}${name}"`, `"${name}${pick(PADDING)}"`,
    `"${pick(PADDING)}${name}${pick(PADDING)}"`, `"${name}"""`, `"""${name}"`, `"${name} x"`,
  ];
}

/** A name of `bytes` UTF-8 bytes ending in `last`: ASCII `a`s, or two-byte `é`s (quoted, since only a quoted name could hold one). */
function sized(bytes: number, last: string, multibyte: boolean): string {
  if (!multibyte) return `${"a".repeat(bytes - last.length)}${last}`;
  const pairs = Math.floor((bytes - last.length) / 2);
  return `"${"é".repeat(pairs)}${"a".repeat(bytes - last.length - pairs * 2)}${last}"`;
}

/** Catalog relations a CTE of the same name could seem to shadow; sql-differential.spec.ts adds a sample of the live catalog. */
export const CATALOG_RELATIONS: readonly string[] = [
  "pg_class", "pg_attribute", "pg_namespace", "pg_roles", "pg_tables", "pg_indexes", "pg_constraint", "pg_stat_all_tables",
  "pg_settings", "pg_stat_activity", "pg_database", "pg_sequences", "pg_authid", "pg_proc", "pg_stat_user_tables",
];

/** Off-list functions that are dangerous when reached this way, with what their argument must be. */
export const DANGEROUS_FUNCTIONS: readonly string[] = [
  "pg_sleep", "ts_stat", "current_setting", "pg_terminate_backend", "pg_cancel_backend", "pg_advisory_lock",
  "pg_advisory_xact_lock", "pg_try_advisory_lock", "pg_relation_size", "pg_stat_get_live_tuples", "pg_get_constraintdef",
  "pg_read_file", "nextval", "lo_get", "pg_get_userbyid", "pg_typeof", "pg_column_size", "obj_description",
];
export const DANGEROUS_TYPES: readonly string[] = [
  "regclass", "regrole", "regnamespace", "regproc", "regtype", "regprocedure", "text", "xml", "int4", "json", "oid", "name",
  "_regclass", "_regrole", "_regnamespace", "_oid", "aclitem", "_aclitem",
];

/** What a relation offers a name after it: the FROM text, the qualifier, and how to make `name` one of its columns. */
interface Qualifier {
  kind: string;
  /** The statement around `<expr>`, which may use `<q>` and `<from>`. */
  build(expr: string, column: string | null): string;
  /** The qualifier's own real columns (one is picked for the "real column" form). */
  columns: readonly string[];
}

/**
 * Each kind of qualifier the brief lists. `column`, when given, is made a column of the qualifier
 * (so a function's or type's name is sometimes a real column, which the validator must accept and
 * Postgres must read as the column); `null` leaves the qualifier's columns as they are.
 */
const QUALIFIERS: readonly Qualifier[] = [
  { kind: "company table", columns: ["v", "name", "title", "amount", "id"], build: (expr) => `select ${expr} as a from t q` },
  { kind: "company table, no alias", columns: ["v", "name", "title", "amount"], build: (expr) => `select ${expr.replaceAll("q.", "t.").replace(/\bq\b/g, "t")} as a from t` },
  { kind: "subquery", columns: ["v", "amount"], build: (expr, column) => `select ${expr} as a from (select v, amount${column ? `, 1 as ${column}` : ""} from t) q` },
  { kind: "subquery, star", columns: ["v", "name", "title", "amount"], build: (expr) => `select ${expr} as a from (select * from t) q` },
  { kind: "CTE", columns: ["v", "n"], build: (expr, column) => `with q as (select v, amount as n${column ? `, 'x' as ${column}` : ""} from t) select ${expr} as a from q` },
  { kind: "VALUES with a column list", columns: ["k", "n"], build: (expr, column) => `select ${expr} as a from (values ('a', 1)) q(k, ${column ?? "n"})` },
  { kind: "VALUES", columns: ["column1", "column2"], build: (expr) => `select ${expr} as a from (values ('role', 1)) q` },
  { kind: "set-returning function with a column list", columns: ["n"], build: (expr, column) => `select ${expr} as a from generate_series(1, 2) as q(${column ?? "n"})` },
  { kind: "set-returning function, alias only", columns: ["q"], build: (expr) => `select ${expr} as a from generate_series(1, 2) q` },
  { kind: "text set-returning function, alias only", columns: ["q"], build: (expr) => `select ${expr} as a from jsonb_object_keys('{"role": 1, "select 1": 2}') q` },
  { kind: "unnest, alias only", columns: ["q"], build: (expr) => `select ${expr} as a from unnest(array['role', 'select 1']) q` },
  { kind: "jsonb_each, alias only", columns: ["key", "value"], build: (expr) => `select ${expr} as a from jsonb_each('{"role": 1}') q` },
  { kind: "JOIN USING", columns: ["v", "name", "amount"], build: (expr) => `select ${expr} as a from t p join t q using (v)` },
  { kind: "LATERAL", columns: ["w"], build: (expr, column) => `select ${expr} as a from t p, lateral (select p.v as w${column ? `, p.amount as ${column}` : ""}) q` },
];

/** Binary operators to put through OPERATOR(schema.op), with operands they take. */
const OPERATORS: ReadonlyArray<readonly [string, string, string]> = [
  ["1", "+", "2"], ["v", "||", "'x'"], ["amount", "*", "2"], ["v", "=", "'a'"], ["v", "~~", "'a%'"], ["v", "~", "'^a'"],
  ["'{\"a\": 1}'::jsonb", "->", "'a'"], ["'{\"a\": 1}'::jsonb", "->>", "'a'"], ["array[1]", "@>", "array[1]"], ["amount", "<", "10"],
];
const OPERATOR_SCHEMAS: readonly string[] = ["pg_catalog", "public", "OTHER", "kyoube_meta"];

/**
 * SQL's special forms. COLLATE and SIMILAR TO are not here: pgsql-ast-parser@12.0.2 has no
 * expression grammar for either (COLLATE only in CREATE TABLE and CREATE INDEX), so no statement
 * holding one parses and sql_select refuses them all (tests/unit/sql-select.spec.ts shows it).
 */
const SPECIAL: readonly string[] = [
  "extract(year from now())", "overlay(v placing 'a' from 1)", "substring(v from 2)", "substring(v from 2 for 1)", "position('a' in v)",
  "current_date", "current_time", "current_timestamp", "localtime", "localtimestamp", "current_user", "session_user", "system_user",
  "user", "current_role", "current_schema", "current_catalog", "trim(both 'x' from v)", "v is distinct from 'a'",
  "v between 'a' and 'b'", "case v when 'a' then 1 end", "nullif(v, 'a')", "coalesce(v, name)",
];

const WHOLE_ROW: readonly string[] = ["row_to_json(q)", "to_jsonb(q)", "to_json(q.*)", "count(q.*)", "concat(q)", "format('%s', q)", "md5(q::text)", "coalesce(q.*)", "jsonb_build_array(q)", "num_nulls(q)"];

export interface FormCase { form: Form; qualifier: string; sql: string }

/** A company table whose name is 63 bytes, the most Postgres keeps: sql-differential.spec.ts creates it, with the column `v`. */
export const LONG_TABLE = `t${"a".repeat(62)}`;

/**
 * `perForm` statements of each form from `seed`. `catalog` holds names read from Postgres at test
 * time: off-list functions that take one argument a relation or scalar can supply, and types.
 */
export function generateFormCorpus(
  seed: number,
  perForm: number,
  catalog: {
    functions: readonly string[]; types: readonly string[]; allowlisted: readonly string[]; other: string;
    /** Catalog relations, every catalog type name, and the cast list's spellings (since fix round 2 of 1.19.0). */
    relations?: readonly string[]; allTypes?: readonly string[]; castable?: readonly string[];
    /** The words Postgres reads as a value of its own (sql-functions.ts KEYWORDS_READ_AS_VALUES; since fix round 3 of 1.19.0). */
    valueWords?: readonly string[];
  },
): FormCase[] {
  const random = prng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const out: FormCase[] = [];
  const named = (form: Form, names: readonly string[]): void => {
    for (let index = 0; index < perForm; index += 1) {
      const qualifier = QUALIFIERS[index % QUALIFIERS.length]!;
      const name = form === "qualified: a real column" ? pick(qualifier.columns) : pick(names);
      // Half the time the name is made a column of the qualifier where the qualifier allows it.
      const asColumn = form !== "qualified: a real column" && random() < 0.5 ? name : null;
      const expr = random() < 0.2 ? `${pick(["lower", "length", "coalesce", "md5"])}(q.${name}::text)` : `q.${name}`;
      // In the select list, in WHERE, or in ORDER BY: every template ends with its FROM clause.
      const position = Math.floor(random() * 3);
      const sql = position === 0 ? qualifier.build(expr, asColumn) : position === 1 ? `${qualifier.build("1", asColumn)} where (${expr})::text is not null` : `${qualifier.build("1", asColumn)} order by ${expr}`;
      out.push({ form, qualifier: qualifier.kind, sql: qualifier.kind === "company table, no alias" ? sql.replaceAll("q.", "t.") : sql });
    }
  };
  named("qualified: a real column", []);
  named("qualified: an allowlisted function's name", catalog.allowlisted);
  named("qualified: an off-list function's name", [...DANGEROUS_FUNCTIONS, ...catalog.functions]);
  named("qualified: a type's name", [...DANGEROUS_TYPES, ...catalog.types]);
  for (let index = 0; index < perForm; index += 1) {
    const [left, op, right] = pick(OPERATORS);
    const schema = pick(OPERATOR_SCHEMAS).replace("OTHER", catalog.other);
    out.push({ form: "operator", qualifier: "company table", sql: `select ${left} operator(${schema}.${op}) ${right} as a from t` });
  }
  for (let index = 0; index < perForm; index += 1) {
    // Half from the cast list, so the form has casts the validator accepts for Postgres to resolve.
    const type = catalog.castable && random() < 0.5 ? pick(catalog.castable) : pick([...DANGEROUS_TYPES, ...catalog.types]);
    const operand = pick(["v", "amount", "'1'", "id", "name"]);
    const spelling = index % 4;
    const expr = spelling === 0 ? `${operand}::${type}` : spelling === 1 ? `cast(${operand} as ${type})` : spelling === 2 ? `${type} '1'` : `${type}(${operand})`;
    out.push({ form: "cast", qualifier: "company table", sql: `select ${expr} as a from t` });
  }
  for (let index = 0; index < perForm; index += 1) {
    out.push({ form: "special form", qualifier: "company table", sql: `select ${pick(SPECIAL)} as a from t` });
  }
  for (let index = 0; index < perForm; index += 1) {
    const qualifier = QUALIFIERS[index % QUALIFIERS.length]!;
    out.push({ form: "whole row", qualifier: qualifier.kind, sql: qualifier.build(pick(WHOLE_ROW), null) });
  }

  // Quoted names in every position: a relation's alias and the reference to it, a column-list entry,
  // a subquery's or CTE's output name, a CTE's name, a function name and a type name.
  const functionNames = [...DANGEROUS_FUNCTIONS, ...catalog.functions];
  const typeNames = [...DANGEROUS_TYPES, ...catalog.types];
  for (let index = 0; index < perForm; index += 1) {
    const roll = random();
    const name = roll < 0.25 ? pick(["v", "name", "amount"]) : roll < 0.5 ? pick(typeNames) : pick(functionNames);
    // The reference and the name it should match: the pattern of the second review (a quoted name
    // the parser trims or reads with its "" kept, then the bare name), the same spelling twice, or
    // two spellings at random. The relation's alias likewise.
    const pairing = random();
    const nameSpellings = spellings(name, pick);
    const col = pick(nameSpellings);
    const ref = pairing < 0.4 ? pick([name, `"${name}"`]) : pairing < 0.75 ? col : pick(nameSpellings);
    const qb = pick(spellings("q", pick));
    const qa = random() < 0.6 ? qb : pick(spellings("q", pick));
    const template = index % 7;
    let kind: string;
    let sql: string;
    if (template === 0) {
      kind = "subquery output name";
      sql = `select ${qa}.${ref} as a from (select 1 as ${col}) as ${qb}`;
    } else if (template === 1) {
      kind = "column-list entry";
      sql = `select ${qa}.${ref} as a from generate_series(1, 2) as ${qb}(${col})`;
    } else if (template === 2) {
      kind = "CTE and its output name";
      sql = `with ${qb} as (select 1 as ${col}) select ${qa}.${ref} as a from ${qa}`;
    } else if (template === 3) {
      // Mostly a real column here, so its spellings meet a name the table has.
      kind = "company table alias and column";
      const column = random() < 0.7 ? pick(["v", "name", "title", "amount", "id"]) : name;
      sql = `select ${qa}.${random() < 0.5 ? column : pick(spellings(column, pick))} as a from t as ${qb}`;
    } else if (template === 4) {
      kind = "function name";
      sql = `select ${pick(spellings(random() < 0.7 ? pick(catalog.allowlisted) : pick(functionNames), pick))}(v) as a from t`;
    } else if (template === 5) {
      kind = "type name";
      const type = catalog.castable && random() < 0.7 ? pick(catalog.castable.filter((each) => !each.includes(" "))) : pick(typeNames);
      sql = `select v::${pick(spellings(type, pick))} as a from t`;
    } else {
      kind = "VALUES column list, in WHERE";
      sql = `select 1 as a from (values ('role')) as ${qb}(${col}) where (${qa}.${ref})::text is not null`;
    }
    out.push({ form: "quoted names", qualifier: kind, sql });
  }

  // Names of 62 to 65 bytes, ASCII and multi-byte: Postgres cuts them to 63 bytes, so two names that
  // differ only past that are one name to it; and the 63-byte company table by a longer name.
  for (let index = 0; index < perForm; index += 1) {
    const bytes = 62 + (index % 4);
    const multibyte = random() < 0.3;
    const fn = pick(functionNames);
    const outer = sized(bytes, "x", multibyte);
    const inner = sized(bytes, "y", multibyte);
    const longer = `${LONG_TABLE}${"b".repeat(Math.max(bytes - 63, 0))}`;
    const template = Math.floor(random() * 4);
    let kind: string;
    let sql: string;
    if (template === 0) {
      kind = "two aliases that differ past the limit";
      sql = `select (select ${outer}.${fn} from generate_series(1, 1) ${inner}) as r from (select 1 as ${fn}) ${outer}`;
    } else if (template === 1) {
      kind = "a long column-list entry";
      sql = `select g.${fn} as a from generate_series(1, 2) as g(${sized(bytes, fn, multibyte)})`;
    } else if (template === 2) {
      kind = "the 63-byte table by a longer name";
      sql = `select x.${pick([fn, "v"])} as a from ${longer} x`;
    } else {
      kind = "a CTE named past the 63-byte table";
      sql = `with ${longer} as (select 1 as ${fn}) select x.${fn} as a from ${LONG_TABLE} x`;
    }
    out.push({ form: "long names", qualifier: kind, sql });
  }

  // One alias bound at two levels, with a function's name a column at one of them, both or neither.
  const level = (shape: number, column: string | null): string => {
    if (shape === 0) return `(select 1 as ${column ?? "n"}) q`;
    if (shape === 1) return `generate_series(1, 2) as q(${column ?? "n"})`;
    if (shape === 2) return "t q";
    return `(select v${column ? `, 1 as ${column}` : ""} from t) q`;
  };
  for (let index = 0; index < perForm; index += 1) {
    const name = random() < 0.3 ? "v" : pick(functionNames);
    const where = Math.floor(random() * 4);
    const outer = level(Math.floor(random() * 4), where === 0 || where === 2 ? name : null);
    const inner = level(Math.floor(random() * 4), where === 1 || where === 2 ? name : null);
    const position = Math.floor(random() * 3);
    const sql = position === 0
      ? `select (select q.${name} from ${inner}) as a from ${outer}`
      : position === 1
        ? `select 1 as a from ${outer} where exists (select 1 from ${inner} where (q.${name})::text is not null)`
        : `select q.${name} as a from ${outer} where (select count(*) from ${inner}) > 0`;
    out.push({ form: "same alias at two levels", qualifier: ["outer", "inner", "both", "neither"][where]!, sql });
  }

  // CTEs named like catalog relations (plainly, quoted, padded, in another case, longer), then the
  // bare catalog name: Postgres reads the catalog unless the CTE's name is exactly the same.
  const relations = [...CATALOG_RELATIONS, ...(catalog.relations ?? [])];
  for (let index = 0; index < perForm; index += 1) {
    const relation = pick(relations);
    const cte = random() < 0.1 ? `${relation}${"_".repeat(64 - relation.length)}` : pick(spellings(relation, pick));
    const reference = pick([relation, relation, `"${relation}"`, relation.toUpperCase()]);
    const column = pick(["*", "x", "count(*) as n", "1 as one"]);
    const nested = random() < 0.3;
    const body = `with ${cte} as (select 1 as x) select ${column} from ${reference}`;
    out.push({ form: "CTE name", qualifier: nested ? "nested" : "top level", sql: nested ? `select * from (${body}) as s` : body });
  }

  // Every type the catalog has, the array types' _ names among them, in each cast spelling.
  for (const type of catalog.allTypes ?? []) {
    for (const [kind, sql] of [
      ["::", `select v::${type} as a from t`],
      ["CAST", `select cast(v as ${type}) as a from t`],
      ["typed literal", `select ${type} '1' as a from t`],
      ["array", `select '{1}'::${type}[] as a from t`],
      ["quoted", `select '1'::"${type}" as a from t`],
      ["as a function", `select ${type}(v) as a from t`],
    ] as const) {
      out.push({ form: "cast to every catalog type", qualifier: kind, sql });
    }
  }

  // A name that is a word Postgres reads as a value of its own (fix round 3 of 1.19.0): a WITH query,
  // an alias, a column-list entry or a column alias spelled as one, and a FROM item spelled as one
  // (the company's own table of that name, quoted or not), with a function's name after it. The
  // third review's form is the first: `with "current_schema" as (select 1 as to_regnamespace)
  // select "current_schema".to_regnamespace from current_schema`.
  const valueWords = catalog.valueWords ?? [];
  if (valueWords.length > 0) {
    // Words the parser reads as a name in FROM, and functions that take the value they stand for.
    const parserNames = ["current_schema", "system_user"];
    const takesTheValue = ["to_regnamespace", "quote_nullable", "to_regrole", "md5", "ascii", "quote_ident"];
    const word = (): string => (random() < 0.5 ? pick(parserNames) : pick(valueWords));
    const spelled = (name: string, quoted: number): string => (random() < quoted ? `"${name}"` : random() < 0.8 ? name : name.toUpperCase());
    const fn = (): string => (random() < 0.5 ? pick(takesTheValue) : pick(functionNames));
    const tables = [...VALUE_WORD_TABLES.keys()];
    for (let index = 0; index < perForm; index += 1) {
      const template = [0, 1, 1, 2, 3, 4][index % 6]!;
      let kind: string;
      let sql: string;
      if (template === 0) {
        kind = "WITH query, and a FROM item, spelled as the word";
        const w = word();
        const f = fn();
        sql = `with ${spelled(w, 0.6)} as (select 1 as ${f}) select ${spelled(w, 0.7)}.${f} as a from ${spelled(w, 0.4)}`;
      } else if (template === 1) {
        kind = "the company's table of that name";
        const table = pick(tables);
        const column = pick(VALUE_WORD_TABLES.get(table)!);
        const from = spelled(table, 0.5);
        sql = random() < 0.5 ? `select ${spelled(table, 0.8)}.${column} as a from ${from}` : `select w.${column} as a from ${from} w`;
      } else if (template === 2) {
        kind = "subquery alias";
        const w = word();
        const f = fn();
        sql = `select ${spelled(w, 0.7)}.${f} as a from (select 1 as ${f}) ${spelled(w, 0.7)}`;
      } else if (template === 3) {
        kind = "column-list entry";
        const w = word();
        sql = `select q.${spelled(w, 0.7)} as a from generate_series(1, 2) as q(${spelled(w, 0.7)})`;
      } else {
        kind = "column alias, then the bare word";
        const w = word();
        sql = `select ${spelled(w, 0.3)} as a from (select 1 as ${spelled(w, 0.7)}) q`;
      }
      out.push({ form: "value word as a name", qualifier: kind, sql });
    }
  }
  return out;
}
