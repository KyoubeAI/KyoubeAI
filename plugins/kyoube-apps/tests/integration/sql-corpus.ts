/**
 * The corpus of sql-differential.spec.ts: statements for `sql_select` that probe where its validator
 * and Postgres could read the same text differently (sql-lexical.ts lists the constructs). It stays
 * in the repository with its seed, so a failure reproduces exactly.
 *
 * Every statement is written against one company whose only table is `t` (columns `v`, `name`,
 * `title`, `amount`). `OTHER` stands for another company's schema and is replaced by its real name.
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
  "select \"v\", t.\"name\" as \"Full Name\", 1 as \"a\"\"q\" from t",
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
