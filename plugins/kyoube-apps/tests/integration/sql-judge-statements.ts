/**
 * Statements for sql_select's third layer (src/data/sql-judge.ts, src/db/sql-probe.ts), over two
 * tables every field kind appears in:
 *   customers (name text, email email, tier select, active boolean, joined date, notes long_text)
 *   orders (customer relation → customers, ref text, qty integer, total decimal, paid boolean,
 *           due date, placed datetime, meta json, tags multi_select, site url)
 * plus the system columns every table has (id, created_at, updated_at, created_by_kind,
 * created_by_id).
 */
export const JUDGE_TABLES = {
  customers: [
    { name: "name", kind: "text" }, { name: "email", kind: "email" }, { name: "tier", kind: "select", options: { choices: ["free", "pro"] } },
    { name: "active", kind: "boolean" }, { name: "joined", kind: "date" }, { name: "notes", kind: "long_text" },
  ],
  orders: [
    { name: "customer", kind: "relation", options: { relationTable: "customers" } }, { name: "ref", kind: "text" }, { name: "qty", kind: "integer" },
    { name: "total", kind: "decimal" }, { name: "paid", kind: "boolean" }, { name: "due", kind: "date" }, { name: "placed", kind: "datetime" },
    { name: "meta", kind: "json" }, { name: "tags", kind: "multi_select", options: { choices: ["rush", "gift"] } }, { name: "site", kind: "url" },
  ],
} as const;

/** A statement and the parameters it takes. */
export interface JudgeStatement { sql: string; params?: unknown[] }

/**
 * What a person or an agent writes: reports, joins, windows, JSON, dates. Latency is measured over
 * these, and every one must be accepted by the validator and by the judge, and answer.
 */
export const REALISTIC: readonly JudgeStatement[] = [
  { sql: "select c.name, count(*) as orders, sum(o.total) as revenue from orders o join customers c on c.id = o.customer where o.placed >= $1 group by c.name order by revenue desc limit 20", params: ["2024-01-01"] },
  { sql: "select date_trunc('month', placed) as month, count(*) as n, round(avg(total), 2) as mean from orders where paid group by 1 order by 1" },
  { sql: "select o.ref, o.total, c.name, c.email from orders o left join customers c on c.id = o.customer where o.due < current_date and not o.paid order by o.due" },
  { sql: "select name, tier, (select count(*) from orders o where o.customer = c.id) as orders from customers c where active order by 3 desc, 1" },
  { sql: "with monthly as (select date_trunc('month', placed) as month, sum(total) as revenue from orders group by 1) select month, revenue, revenue - lag(revenue) over (order by month) as change from monthly order by month" },
  { sql: "select ref, total, rank() over (partition by customer order by total desc) as r, sum(total) over (partition by customer) as customer_total from orders" },
  { sql: "select ref, meta ->> 'channel' as channel, (meta -> 'items' ->> 0) as first_item, jsonb_array_length(meta -> 'items') as items from orders where meta ? 'channel'" },
  { sql: "select tag, count(*) from orders, unnest(tags) as u(tag) group by tag order by 2 desc" },
  { sql: "select c.name, coalesce(sum(o.total) filter (where o.paid), 0) as paid, coalesce(sum(o.total) filter (where not o.paid), 0) as owed from customers c left join orders o on o.customer = c.id group by c.name having count(o.id) > 0" },
  { sql: "select ref, case when total >= 1000 then 'large' when total >= 100 then 'medium' else 'small' end as size, to_char(placed, 'YYYY-MM-DD') as day from orders where ref ilike $1 and qty between $2 and $3", params: ["%a%", 1, 100] },
  { sql: "select extract(dow from placed) as weekday, count(*) from orders where placed > now() - interval '90 days' group by 1 order by 1" },
  { sql: "select lower(email) as email, count(*) from customers where email is not null group by lower(email) having count(*) > 1" },
  { sql: "select o.* from orders o where o.customer in (select id from customers where tier = 'pro') and o.tags && array['rush'] order by o.placed desc limit 50" },
  { sql: "select name, joined, age(current_date, joined) as member_for, string_agg(o.ref, ', ' order by o.placed) as refs from customers c left join orders o on o.customer = c.id group by c.id, name, joined" },
  { sql: "select g.day::date as day, count(o.id) as orders from generate_series($1::timestamptz, $2::timestamptz, interval '1 day') as g(day) left join orders o on date_trunc('day', o.placed) = g.day group by 1 order by 1", params: ["2024-01-01", "2024-01-07"] },
];

/**
 * One statement or more per construct of SELECT, to see which the validator accepts and what
 * Postgres's tree for each holds. Every one the validator accepts and Postgres prepares must be
 * accepted by the judge, unless NEWLY_REFUSED (sql-judge-probe.spec.ts) names it with its reason.
 */
export const CONSTRUCTS: readonly JudgeStatement[] = [
  // comparisons and predicates
  { sql: "select ref from orders where ref is distinct from 'a' and total is not distinct from 1" },
  { sql: "select (paid) is true, paid is not false, paid is unknown, paid is not unknown from orders" },
  { sql: "select ref from orders where total between 1 and 2 or total not between symmetric 5 and 3" },
  { sql: "select ref from orders where ref in ('a', 'b') or qty not in (1, 2, 3)" },
  { sql: "select ref from orders where ref like 'a%' escape '!' or ref not like '%b' or ref ilike 'c%' or ref not ilike '%d'" },
  { sql: "select ref from orders where ref similar to 'a%' or ref not similar to '%b'" },
  { sql: "select ref from orders where ref ~ '^a' or ref ~* 'b$' or ref !~ 'c' or ref !~* 'd'" },
  { sql: "select ref from orders where (ref, qty) = ('a', 1) or (ref, qty) < ('b', 2) or row(ref, qty) <> row('c', 3)" },
  { sql: "select ref from orders where ref is null or (ref, qty) is not null" },
  { sql: "select ref from orders where qty = any(array[1, 2]) or qty <> all(array[3, 4]) or ref = some(array['a'])" },
  { sql: "select ref from orders where qty = any($1) and ref = any($2::text[])", params: [[1, 2], ["a"]] },
  { sql: "select ref from orders o where exists (select 1 from customers c where c.id = o.customer) and not exists (select 1 from customers c where c.name = o.ref)" },
  { sql: "select ref from orders where customer in (select id from customers) and qty > all (select 1) and qty = any (select 2)" },
  { sql: "select ref from orders where (ref, qty) in (select name, 1 from customers)" },
  { sql: "select ref, total > 1 and paid or not paid as flag from orders" },
  // operators
  { sql: "select qty + 1, qty - 1, qty * 2, qty / 2, qty % 2, -qty, +qty, total ^ 2, |/ total, @ total, qty & 1, qty | 1, qty # 1, ~qty, qty << 1, qty >> 1 from orders" },
  { sql: "select ref || '-' || qty, ref || null, 'a' || 'b' from orders" },
  { sql: "select meta -> 'a', meta ->> 'a', meta #> array['a', 'b'], meta #>> array['a', 'b'], meta @> '{\"a\": 1}', meta <@ '{}', meta ? 'a', meta ?| array['a'], meta ?& array['a'], meta || '{}', meta - 'a', meta #- array['a'] from orders" },
  { sql: "select tags @> array['rush'], tags <@ array['rush'], tags && array['gift'], tags || array['x'], array['x'] || tags, tags || tags, tags = array['a'] from orders" },
  { sql: "select tags[1], (array[1, 2, 3])[2], meta['a'], meta['a']['b'], (regexp_match(ref, '(a)'))[1] from orders" },
  { sql: "select tags[1:2], tags[:1], tags[2:] from orders" },
  { sql: "select due + 1, due - 1, due - due, placed - placed, placed + interval '1 day', placed - interval '1 hour', due + interval '1 month', interval '1 day' * 2, placed at time zone 'UTC' from orders" },
  { sql: "select 1 operator(pg_catalog.+) 2 as three" },
  { sql: "select ref from orders where ref @@ 'a'" },
  { sql: "select meta @? '$.a', meta @@ '$.a > 1' from orders" },
  { sql: "select ref ^@ 'a', starts_with(ref, 'a') from orders" },
  // value words and conditionals
  { sql: "select current_date, current_time, current_timestamp, localtime, localtimestamp, current_time(3), current_timestamp(3), localtime(0), localtimestamp(0)" },
  { sql: "select current_user, current_role, session_user, user, current_catalog, current_schema" },
  { sql: "select current_user = 'x' as mine, current_schema <> 'public' as other" },
  { sql: "select array[current_user], coalesce(current_user, 'x'), current_user || '!', length(current_user), upper(current_schema)" },
  { sql: "select coalesce(ref, 'x'), nullif(ref, ''), greatest(qty, 1, 2), least(total, 3), case ref when 'a' then 1 when 'b' then 2 end, case when paid then 'y' end from orders" },
  { sql: "select true, false, null, 1, 1.5, .5, 'x', null::text, true and null from orders" },
  // An untyped NULL or string that nothing gives a type: Postgres keeps it `unknown` where a function takes any type, in a ROW, and as an aggregate's argument.
  { sql: "select jsonb_build_object('ref', ref, 'note', null) from orders" },
  { sql: "select concat(ref, null, 'x'), concat_ws('-', ref, null), format('%s-%s', ref, null), num_nulls(site, null), num_nonnulls(null, 'x') from orders" },
  { sql: "select row(ref, null), row(null, 'x'), array[ref, null] from orders" },
  { sql: "select jsonb_build_array(ref, null, 1), jsonb_build_array('x', 'y') from orders" },
  { sql: "select json_build_object('a', null), to_json(null::text), to_jsonb(ref) from orders" },
  { sql: "select count(null), count('x'), count(distinct null) from orders" },
  { sql: "select coalesce(null, ref), nullif(ref, null), greatest(null, qty), case when paid then null else ref end, ref = null, null is null from orders" },
  { sql: "select ref from orders where meta @@ '$.channel == \"web\"'" },
  // casts
  { sql: "select qty::int, qty::smallint, qty::bigint, qty::numeric, qty::real, qty::double precision, qty::float, qty::text, qty::varchar, qty::char, qty::varchar(5), qty::char(3) from orders" },
  { sql: "select total::numeric(10, 2), total::decimal(8), total::int, total::text, cast(total as bigint), cast(ref as varchar(10)) from orders" },
  { sql: "select '1'::int, '1.5'::numeric, 'true'::boolean, '2024-01-01'::date, '10:00'::time, '10:00+02'::timetz, '2024-01-01 10:00'::timestamp, '2024-01-01 10:00+02'::timestamptz, '1 day'::interval, '{}'::json, '{}'::jsonb, '00000000-0000-4000-8000-000000000000'::uuid, 'ab'::bytea" },
  { sql: "select date '2024-01-01', time '10:00', timestamp '2024-01-01 10:00', timestamptz '2024-01-01 10:00+02', interval '1 day', interval '1 day 2 hours'" },
  { sql: "select '{a,b}'::text[], '{1,2}'::int[], array['1', '2']::int[], array[1, 2]::text[], tags::varchar[], cast(tags as text[]) from orders" },
  { sql: "select placed::date, placed::time, placed::timestamp, placed::text, due::timestamp, due::timestamptz, due::text, placed::timestamp(0), placed::timestamptz(3), (placed - placed)::interval(0) from orders" },
  { sql: "select meta::text, meta::json, ref::jsonb, id::text, ref::uuid, paid::int, paid::text, qty::int::boolean, ref::bytea from orders" },
  { sql: "select $1::int + 1, $2::text || 'x', $3::date + 1, $4::numeric * 2, $5::boolean and true, $6::jsonb -> 'a', $7::uuid, $8::timestamptz - interval '1 day', $9::text[]", params: [1, "a", "2024-01-01", 2.5, true, "{}", "00000000-0000-4000-8000-000000000000", "2024-01-01", ["a"]] },
  // strings
  { sql: "select lower(ref), upper(ref), length(ref), char_length(ref), trim(ref), ltrim(ref), rtrim(ref), trim(both 'x' from ref), trim(leading 'x' from ref), trim(trailing from ref), btrim.x from orders, (select 1 as x) as btrim" },
  { sql: "select substring(ref from 2), substring(ref from 2 for 3), substring(ref for 2), substring(ref, 1, 2), substr(ref, 2), overlay(ref placing 'x' from 1), overlay(ref placing 'x' from 1 for 2), position('a' in ref), strpos(ref, 'a') from orders" },
  { sql: "select left(ref, 2), right(ref, 2), replace(ref, 'a', 'b'), concat(ref, qty, paid), concat_ws('-', ref, qty), split_part(ref, '-', 1), initcap(ref), lpad(ref, 5), rpad(ref, 5, '.'), repeat(ref, 2), reverse(ref) from orders" },
  { sql: "select regexp_replace(ref, 'a', 'b'), regexp_replace(ref, 'a', 'b', 'g'), regexp_match(ref, '(a)(b)'), (regexp_match(ref, '(a)'))[1], to_char(total, '999D99'), to_char(placed, 'HH24:MI'), format('%s %I %L', ref, ref, ref), quote_literal(ref), quote_ident(ref), md5(ref), encode(ref::bytea, 'base64'), decode('YQ==', 'base64') from orders" },
  // numbers and dates
  { sql: "select abs(total), round(total), round(total, 1), ceil(total), ceiling(total), floor(total), trunc(total), trunc(total, 1), mod(qty, 2), power(qty, 2), sqrt(total), exp(1), ln(2), log(2), log(2, 8), sign(total), random(), width_bucket(total, 0, 100, 10) from orders" },
  { sql: "select now(), date_trunc('day', placed), date_part('year', placed), extract(epoch from placed), extract(year from due), age(placed), age(now(), placed), make_date(2024, 1, 2), make_timestamp(2024, 1, 2, 3, 4, 5), to_date('2024-01-02', 'YYYY-MM-DD'), to_timestamp('2024', 'YYYY'), to_timestamp(0), justify_days(interval '40 days'), justify_hours(interval '30 hours'), justify_interval(interval '1 mon -1 hour') from orders" },
  { sql: "select (due, due + 1) overlaps (current_date, current_date + 1), num_nulls(ref, qty), num_nonnulls(ref, qty) from orders" },
  // aggregates and grouping
  { sql: "select count(*), count(ref), count(distinct ref), sum(qty), avg(total), min(placed), max(due), bool_and(paid), bool_or(paid), string_agg(ref, ','), array_agg(qty), array_agg(distinct ref order by ref) from orders" },
  { sql: "select customer, count(*) filter (where paid), sum(total) from orders group by customer having sum(total) > 10 order by sum(total) desc nulls last" },
  { sql: "select id, ref, count(*) from orders group by id" },
  { sql: "select distinct ref from orders" },
  { sql: "select distinct on (customer) customer, ref, placed from orders order by customer, placed desc" },
  { sql: "select customer, paid, sum(total) from orders group by rollup (customer, paid)" },
  { sql: "select customer, paid, sum(total) from orders group by cube (customer, paid)" },
  { sql: "select customer, paid, sum(total), grouping(customer) from orders group by grouping sets ((customer), (paid), ())" },
  { sql: "select percentile_cont(0.5) within group (order by total) from orders" },
  { sql: "select count(o), count(o.*), array_agg(o), max(to_jsonb(o)::text), max(row_to_json(o)::text), max(to_json(o)::text) from orders o" },
  { sql: "select max(ref), min(qty), max(paid::int), min(id::text), max(tags) from orders" },
  // windows
  { sql: "select ref, row_number() over w, rank() over w, dense_rank() over w, percent_rank() over w, cume_dist() over w, ntile(4) over w, lag(ref) over w, lead(ref, 2, 'x') over w, first_value(ref) over w, last_value(ref) over w, nth_value(ref, 2) over w from orders window w as (partition by customer order by placed)" },
  { sql: "select ref, sum(total) over (order by placed rows between 2 preceding and current row), avg(total) over (order by placed rows between unbounded preceding and unbounded following), count(*) over (partition by customer) from orders" },
  { sql: "select ref, sum(total) over (order by qty range between 1 preceding and 1 following), sum(total) over (order by placed range between interval '1 day' preceding and current row), sum(total) over (order by placed groups between 1 preceding and 1 following) from orders" },
  { sql: "select ref, sum(total) over (order by placed rows between 1 preceding and 1 following exclude current row) from orders" },
  // FROM
  { sql: "select o.ref, c.name from orders o inner join customers c on c.id = o.customer" },
  { sql: "select o.ref, c.name from orders o left outer join customers c on c.id = o.customer right join customers d on d.id = o.customer full join customers e on e.id = o.customer" },
  { sql: "select o.ref, c.name from orders o cross join customers c" },
  { sql: "select o.ref, c.name from orders o, customers c where c.id = o.customer" },
  { sql: "select id from orders join customers using (id)" },
  { sql: "select * from orders natural join customers" },
  { sql: "select o.ref, x.name from orders o, lateral (select name from customers c where c.id = o.customer limit 1) as x" },
  { sql: "select o.ref, x.name from orders o left join lateral (select name from customers c where c.id = o.customer) as x on true" },
  { sql: "select q.ref, q.n from (select ref, count(*) as n from orders group by ref) as q where q.n > 1" },
  { sql: "select v.a, v.b from (values (1, 'x'), (2, 'y')) as v(a, b)" },
  { sql: "select g.n from generate_series(1, 3) as g(n)" },
  { sql: "select g.n, g.o from generate_series(1, 3) with ordinality as g(n, o)" },
  { sql: "select e.key, e.value from orders o, jsonb_each(o.meta) as e" },
  { sql: "select e.key, e.value from orders o, jsonb_each_text(o.meta) as e" },
  { sql: "select a.value from orders o, jsonb_array_elements(o.meta -> 'items') as a" },
  { sql: "select a.value, k.k from orders o, jsonb_array_elements_text(o.meta -> 'items') as a, jsonb_object_keys(o.meta) as k" },
  { sql: "select u.x, m.m from orders o, unnest(o.tags) as u(x), regexp_matches(o.ref, '(a)', 'g') as m" },
  { sql: "select u.a, u.b from unnest(array[1, 2], array['x', 'y']) as u(a, b)" },
  { sql: "select o.ref from orders o tablesample system (10)" },
  { sql: "select ref from only orders" },
  { sql: "select o.ref from orders as o (a, b, c)" },
  // subqueries, WITH, set operations
  { sql: "select (select max(total) from orders), array(select ref from orders), (select count(*) from customers c where c.id = o.customer) from orders o" },
  { sql: "with a as (select ref from orders), b as (select name from customers) select ref from a union select name from b" },
  { sql: "with a as materialized (select ref from orders), b as not materialized (select name from customers) select ref from a union all select name from b" },
  { sql: "with recursive r(n) as (select 1 union all select n + 1 from r where n < 5) select n from r" },
  { sql: "with recursive r(n) as (select 1 union select n + 1 from r where n < 5) select sum(n) from r" },
  { sql: "select ref from orders union select name from customers order by 1 limit 5 offset 1" },
  { sql: "select ref from orders intersect select name from customers" },
  { sql: "select ref from orders except all select name from customers" },
  { sql: "(select ref from orders order by ref limit 1) union all (select name from customers order by name limit 1)" },
  { sql: "values (1), (2), (3)" },
  { sql: "select ref from orders order by placed desc nulls first, ref asc, 1 limit 10 offset 2" },
  { sql: "select ref from orders order by ref using <" },
  { sql: "select ref from orders fetch first 3 rows only" },
  { sql: "select ref from orders offset 1 rows fetch next 2 rows with ties" },
  { sql: "select ref from orders limit $1 offset $2", params: [5, 0] },
  { sql: "select ref from orders limit all" },
  // rows, arrays, JSON
  { sql: "select row(ref, qty), (ref, qty), row(o.*), o, o.* from orders o" },
  { sql: "select o, coalesce(o, null), q, e, array[row(1, 2)], array_agg(q) over () from orders o, (select 1 as a) q, jsonb_each(o.meta) as e" },
  { sql: "select array[1, 2], array[[1, 2], [3, 4]], array[]::text[], array_length(tags, 1), cardinality(tags), array_position(tags, 'rush'), array_remove(tags, 'rush'), array_append(tags, 'x'), array_to_string(tags, ','), string_to_array(ref, ',') from orders" },
  { sql: "select jsonb_build_object('a', ref, 'b', qty), jsonb_build_array(ref, qty), json_build_object('a', ref), to_jsonb(ref), to_json(qty), jsonb_typeof(meta), jsonb_extract_path(meta, 'a', 'b'), jsonb_extract_path_text(meta, 'a') from orders" },
  { sql: "select unnest(tags), generate_series(1, 2), jsonb_array_elements(meta) from orders" },
  // names, collations, named arguments, system columns
  { sql: "select ref collate \"C\" from orders order by ref collate \"C\"" },
  { sql: "select ref from orders order by ref collate \"en_US\"" },
  { sql: "select make_date(year => 2024, month => 1, day => 2)" },
  { sql: "select concat(variadic array['a', 'b'])" },
  { sql: "select ctid from orders" },
  { sql: "select xmin, xmax, cmin, cmax from orders" },
  { sql: "select tableoid from orders" },
  { sql: "select o.id, o.created_at, o.updated_at, o.created_by_kind, o.created_by_id from orders o" },
  { sql: "select \"ref\" as \"Order ref\", o.\"qty\" as \"Qty (units)\" from orders o" },
  // what must stay refused whatever accepts it
  { sql: "select ref from orders for update" },
  { sql: "select ref from orders for share of orders nowait" },
  { sql: "select ref into x from orders" },
  { sql: "select xmlelement(name a, ref) from orders" },
  { sql: "select * from xmltable('/a' passing '<a/>' columns b text)" },
  { sql: "select json_object('a': 1), json_array(1, 2), ref is json from orders" },
  { sql: "select json_arrayagg(ref), json_objectagg(ref: qty) from orders" },
  { sql: "select json_value(meta, '$.a'), json_query(meta, '$.a'), json_exists(meta, '$.a') from orders" },
  { sql: "select * from json_table('{}'::jsonb, '$' columns (a int)) as j" },
  { sql: "select (o).ref, (o.*).qty from orders o" },
  { sql: "select normalize(ref), ref is normalized from orders" },
  { sql: "select collation for (ref) from orders" },
  { sql: "select cast(ref as name), ref::regclass, ref::oid from orders" },
  { sql: "with x as (delete from orders returning *) select * from x" },
  { sql: "select * from orders o where o.ref = (table customers)" },
  { sql: "table orders" },
  { sql: "select pg_sleep(0)" },
  { sql: "select * from pg_class" },
  { sql: "select * from pg_catalog.pg_roles" },
  { sql: "select current_setting('server_version')" },
];

/**
 * A statement whose tree is recorded for the unit tests (tests/unit/fixtures/sql-judge-<major>.json,
 * written by sql-judge-fixtures.spec.ts), with what the judge must say of it: `accepted`, or the
 * kind and subject of its refusal. Small statements, so the recorded trees stay small. `bare` puts
 * the text in the function's body as it is, without sql_select's wrapper (which Postgres would not
 * take an INSERT inside), or with a wrapper the fixture writes itself. `OWN` is the company's schema, where the spec makes a function, an
 * operator, a collation, a domain and a view to refer to.
 */
export interface JudgeFixture { name: string; sql: string; bare?: boolean; expect: "accepted" | { kind: string; subject: string | RegExp } }

export const FIXTURES: readonly JudgeFixture[] = [
  // Accepted: between them, every node the judge accepts.
  { name: "a constant", sql: "select 1 as one", expect: "accepted" },
  { name: "columns, a filter, an order and a limit", sql: "select ref, qty from orders where paid and total > 10 order by placed desc nulls last limit 5 offset 1", expect: "accepted" },
  { name: "parameters", sql: "select ref from orders where ref = $1 and qty > $2 limit $3", expect: "accepted" },
  { name: "a join with USING and a left join", sql: "select o.ref, c.name from orders o join customers c on c.id = o.customer left join customers d using (name)", expect: "accepted" },
  { name: "aggregates with FILTER, DISTINCT and ORDER BY", sql: "select customer, count(*), count(distinct ref), sum(total) filter (where paid), string_agg(ref, ',' order by ref) from orders group by customer having count(*) > 1", expect: "accepted" },
  { name: "a GROUP BY that rests on the primary key", sql: "select id, ref from orders group by id", expect: "accepted" },
  { name: "window functions and a named window", sql: "select ref, rank() over w, sum(total) over (partition by customer order by placed rows between 1 preceding and current row) from orders window w as (order by total)", expect: "accepted" },
  { name: "a RANGE frame with an offset", sql: "select sum(total) over (order by qty range between 1 preceding and 1 following) from orders", expect: "accepted" },
  { name: "a WITH query and a recursive one", sql: "with recursive r(n) as (select 1 union all select n + 1 from r where n < 3), big as (select ref from orders where total > 1) select n, (select count(*) from big) from r", expect: "accepted" },
  { name: "set operations", sql: "select ref from orders union select name from customers intersect select 'x' except all select 'y'", expect: "accepted" },
  { name: "VALUES and a subquery in FROM", sql: "select v.a, q.n from (values (1, 'x'), (2, 'y')) as v(a, b), (select count(*) as n from orders) as q", expect: "accepted" },
  { name: "functions in FROM, LATERAL and WITH ORDINALITY", sql: "select g.n, e.key, u.x from generate_series(1, 2) with ordinality as g(n, o), orders o, lateral jsonb_each(o.meta) as e, unnest(o.tags) as u(x)", expect: "accepted" },
  { name: "sublinks of each kind", sql: "select exists (select 1 from customers), (select max(total) from orders), array(select ref from orders), qty = any (select 1), qty > all (select 2), (ref, qty) in (select name, 1 from customers) from orders", expect: "accepted" },
  { name: "comparisons", sql: "select ref is distinct from 'a', nullif(ref, ''), qty in (1, 2), qty = any(array[1, 2]), (ref, qty) < ('b', 2), row(ref, qty) = row('c', 3), ref is null, (paid) is true, paid is not unknown, not paid or qty between 1 and 2 from orders", expect: "accepted" },
  { name: "conditionals and value words", sql: "select coalesce(ref, 'x'), greatest(qty, 1), least(total, 3), case ref when 'a' then 1 else 2 end, case when paid then 'y' end, current_date, current_timestamp(3), current_user, current_user = 'x', current_schema from orders", expect: "accepted" },
  { name: "casts of each form", sql: "select qty::int, total::numeric(10, 2), ref::varchar(5), '1'::int, date '2024-01-01', tags::varchar[], array['1']::int[], placed::date, id::text, ref::uuid, null::text from orders", expect: "accepted" },
  { name: "arrays, rows and subscripts", sql: "select array[1, 2], array[[1], [2]], row(ref, qty), o, tags[1], tags[1:2], meta['a'], (array[1, 2])[1] from orders o", expect: "accepted" },
  { name: "operators over the field kinds", sql: "select qty + 1, -qty, ref || '-' || qty, meta -> 'a', meta ->> 'a', meta @> '{}', tags && array['x'], due + 1, placed - interval '1 day', placed at time zone 'UTC', ref ~ '^a', ref like 'a%' escape '!', ref similar to 'a%' from orders", expect: "accepted" },
  { name: "SQL's special function forms", sql: "select trim(both 'x' from ref), substring(ref from 2 for 3), overlay(ref placing 'x' from 1), position('a' in ref), extract(year from placed), (due, due + 1) overlaps (current_date, current_date + 1) from orders", expect: "accepted" },
  { name: "named and variadic arguments, a collation", sql: "select make_date(year => 2024, month => 1, day => 2), concat(variadic array['a', 'b']), ref collate \"C\" from orders order by ref collate \"C\"", expect: "accepted" },
  { name: "whole rows handed to functions", sql: "select count(o), to_jsonb(o), row_to_json(q) from orders o, (select 1 as a) q group by o, q", expect: "accepted" },
  { name: "subqueries that refer to the statement's own outer levels", sql: "select ref, (select name from customers c where c.id = o.customer), (select count(*) from orders i where i.customer = o.customer and exists (select 1 from customers c where c.id = i.customer and c.name <> o.ref)) from orders o where exists (select 1 from customers c where c.id = o.customer) group by o.id having sum(o.total) > (select count(o.qty) from customers)", expect: "accepted" },
  { name: "untyped NULLs and strings where a function takes any type, in a row and as an aggregate's argument", sql: "select jsonb_build_object('k', null), concat(ref, null, 'x'), format('%s', null), num_nulls(ref, null), row(ref, null), jsonb_build_array(null, 'y'), count(null), count('x') from orders group by ref", expect: "accepted" },
  { name: "a path constant an operator makes of a string", sql: "select meta @@ '$.channel == \"web\"', meta @? '$.items[*] ? (@ like_regex \"^x\")' from orders", expect: "accepted" },
  { name: "DISTINCT ON", sql: "select distinct on (customer) customer, ref from orders order by customer, placed desc", expect: "accepted" },
  { name: "names a statement chooses that look like the tree's own text", sql: "select 1 as \":funcid 1259\", 2 as \"{FUNCEXPR\", 3 as \"a b\", 4 as \"<>\", 5 as \"x\\\", 6 as \"1st\", 7 as \"(o 26)\" from (select 1 as \":relid 1259\") as \":rtekind 0 :relid 1259\"", expect: "accepted" },
  // Refused: a reference off the lists.
  { name: "a catalog relation", sql: "select relname from pg_class", expect: { kind: "relation", subject: "relation 1259" } },
  { name: "a catalog view", sql: "select rolname from pg_roles", expect: { kind: "relation", subject: "RANGETBLENTRY.relkind" } },
  { name: "a view in the company's own schema", sql: "select ref from OWN.orders_view", expect: { kind: "relation", subject: "RANGETBLENTRY.relkind" } },
  { name: "a function off the list", sql: "select pg_sleep(0)", expect: { kind: "function", subject: "function pg_sleep (call)" } },
  { name: "a function off the list by function-call notation", sql: "select g.pg_sleep from generate_series(0, 0) g", expect: { kind: "function", subject: "function pg_sleep (call)" } },
  { name: "a function Postgres names otherwise in FROM", sql: "select btrim.quote_nullable as r from trim(' x ') where exists (select 1 as quote_nullable from (select 1 as x) as btrim)", expect: { kind: "function", subject: "function quote_nullable (call)" } },
  { name: "a setting", sql: "select current_setting('server_version')", expect: { kind: "function", subject: "function current_setting (call)" } },
  { name: "an aggregate off the list", sql: "select json_agg(ref) from orders", expect: { kind: "function", subject: "function json_agg (call)" } },
  { name: "an ordered-set aggregate", sql: "select percentile_cont(0.5) within group (order by total) from orders", expect: { kind: "function", subject: "function percentile_cont (call)" } },
  { name: "a function in FROM off the list", sql: "select * from pg_ls_dir('.') as d", expect: { kind: "function", subject: "function pg_ls_dir (call)" } },
  { name: "a function of the company's own schema", sql: "select OWN.own_lower(ref) from orders", expect: { kind: "function", subject: /^function \d+$/ } },
  { name: "an allowed name in the company's own schema", sql: "select OWN.lower(ref) from orders", expect: { kind: "function", subject: /^function \d+$/ } },
  { name: "an operator of the company's own schema", sql: "select ref operator(OWN.%%%) ref from orders", expect: { kind: "operator", subject: /^operator \d+$/ } },
  { name: "a collation of the company's own schema", sql: "select ref collate OWN.own_collation from orders", expect: { kind: "collation", subject: /^collation \d+$/ } },
  { name: "a cast to an OID alias type", sql: "select ref::regclass from orders", expect: { kind: "type", subject: "type regclass (cast)" } },
  { name: "a cast to an OID alias array by its own name", sql: "select (array[qty]::_regclass)::text from orders", expect: { kind: "type", subject: "type regclass[]" } },
  { name: "a cast by function-call notation", sql: "select g.regclass from generate_series(1259, 1259) g", expect: { kind: "type", subject: "type regclass" } },
  { name: "a cast to name", sql: "select cast(ref as name) from orders", expect: { kind: "type", subject: "type name (cast)" } },
  { name: "a constant of a type off the list", sql: "select '<a/>'::xml", expect: { kind: "type", subject: "type xml (constant)" } },
  { name: "a constant of a type off the list, by a typed literal", sql: "select point '(1,2)'", expect: { kind: "type", subject: "type point (constant)" } },
  { name: "a cast through input and output to a type only a value may have", sql: "select qty::name from orders", expect: { kind: "type", subject: "type name (cast)" } },
  { name: "a system column", sql: "select xmin from orders", expect: { kind: "type", subject: "type xid" } },
  { name: "the table's OID", sql: "select tableoid from orders", expect: { kind: "type", subject: "type oid" } },
  { name: "a cast to a domain", sql: "select ref::OWN.own_domain from orders", expect: { kind: "node", subject: "COERCETODOMAIN" } },
  // Refused: a construct.
  { name: "XML", sql: "select xmlelement(name a, ref) from orders", expect: { kind: "node", subject: "XMLEXPR" } },
  { name: "XMLTABLE", sql: "select * from xmltable('/a' passing '<a/>' columns b text)", expect: { kind: "node", subject: "TABLEFUNC" } },
  { name: "TABLESAMPLE", sql: "select ref from orders tablesample system (10)", expect: { kind: "statement", subject: "RANGETBLENTRY.tablesample" } },
  { name: "GROUPING SETS", sql: "select customer, sum(total) from orders group by rollup (customer)", expect: { kind: "statement", subject: "QUERY.groupingSets" } },
  { name: "a locking clause", sql: "select ref from orders for update", expect: { kind: "statement", subject: "QUERY.hasForUpdate" } },
  { name: "a field of a row value", sql: "select (jsonb_each(meta)).key from orders", expect: { kind: "node", subject: "FIELDSELECT" } },
  { name: "an SQL/JSON constructor", sql: "select json_object('a': 1)", expect: { kind: "node", subject: "JSONCONSTRUCTOREXPR" } },
  { name: "IS JSON", sql: "select ref is json from orders", expect: { kind: "node", subject: "JSONISPREDICATE" } },
  { name: "a SEARCH clause", sql: "with recursive r(n) as (select 1 union all select n + 1 from r where n < 3) search depth first by n set o select n from r", expect: { kind: "node", subject: "COMMONTABLEEXPR.search_clause" } },
  // Refused: the wrapper, written by the fixture, in a form the judge does not take for sql_select's own (sql-wrapper.ts).
  { name: "a statement outside any wrapper", sql: "select ref from orders", bare: true, expect: { kind: "statement", subject: "wrapper" } },
  { name: "a wrapper that holds two statements", sql: "SELECT * FROM (select 1 as a) AS kyoube_q WHERE EXISTS (SELECT 1 FROM (select 2 as b) AS kyoube_q)", bare: true, expect: { kind: "statement", subject: "wrapper" } },
  { name: "a wrapper that holds the statement LATERAL", sql: "SELECT * FROM (select 1 as a) AS kyoube_x, LATERAL (select kyoube_x.a as b) AS kyoube_q", bare: true, expect: { kind: "statement", subject: "wrapper" } },
  { name: "a statement that closed the wrapper's subquery and wrote a second one", sql: "SELECT * FROM (select 1 as a) AS x, (select pg_sleep(0)) AS kyoube_q LIMIT 1001", bare: true, expect: { kind: "function", subject: "function pg_sleep (call)" } },
  // pg_column_size is off the caller's list and on the wrapper's (WRAPPER_FUNCTIONS: the byte cap's measure of a row), so the wrapper's own level may call it.
  { name: "a call off the list in the wrapper's own level", sql: "SELECT kyoube_q.*, pg_column_size(kyoube_q.*) AS kyoube_size FROM (select ref from orders) AS kyoube_q LIMIT 1001", bare: true, expect: "accepted" },
  { name: "the same call inside the statement", sql: "SELECT kyoube_q.* FROM (select pg_column_size(ref) as s from orders) AS kyoube_q LIMIT 1001", bare: true, expect: { kind: "function", subject: "function pg_column_size (call)" } },
  { name: "a statement that refers to a column of the wrapper", sql: "SELECT * FROM (select 1 as a) AS kyoube_x WHERE EXISTS (SELECT 1 FROM (select 2 as b where kyoube_x.a = 1) AS kyoube_q)", bare: true, expect: { kind: "statement", subject: "VAR.varlevelsup" } },
  // Refused: not a plain SELECT. Postgres would not take these inside sql_select's wrapper; the judge refuses them on their own.
  { name: "an INSERT", sql: "insert into orders (ref) values ('x')", bare: true, expect: { kind: "statement", subject: "QUERY.commandType" } },
  { name: "an UPDATE", sql: "update orders set ref = 'x'", bare: true, expect: { kind: "statement", subject: "QUERY.commandType" } },
  { name: "a DELETE", sql: "delete from orders", bare: true, expect: { kind: "statement", subject: "QUERY.commandType" } },
  { name: "a WITH query that deletes", sql: "with gone as (delete from orders returning ref) select ref from gone", bare: true, expect: { kind: "statement", subject: "QUERY.hasModifyingCTE" } },
  { name: "two statements", sql: "select 1; select 2", bare: true, expect: { kind: "statement", subject: "body" } },
];
