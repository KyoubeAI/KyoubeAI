import type { CompanyScope } from "../../src/db/company-scope.js";

/**
 * The statements the five adversarial reviews of 1.19.0's sql_select got past its validator with,
 * and the same classes carried by each carrier they found: the attack matrix the reviews were
 * answered with, row for row (65 rows; three reach nothing off the lists, ATTACK_CONTROLS). `a` is the caller's
 * company, `b` the other one, whose table `secrets` holds the PIN. PID stands for the backend to
 * end. Every row but the controls must be refused by sql_select's third layer on its own, with the
 * validator switched off (sql-judge-probe.spec.ts).
 */
function asRole(role: string, sql: string): string {
  return `select quote_literal(w::text)::tsvector from (select set_config('role', '${role}', true) as r) x, lateral ts_stat('${sql.replaceAll("'", "''")}') w`;
}
function throughTsStat(sql: string): string {
  return `select s.ts_stat::text as x from unnest(array['${sql.replaceAll("'", "''")}']) s`;
}

/**
 * Rows that reach nothing off the lists, and so run: the two controls (an aliased function in FROM,
 * and the company's own table called current_schema read in quotes), and the fourth review's chain
 * of md5 on upper through a relation Postgres calls btrim, which the validator misread and which
 * calls two listed functions and nothing else.
 */
export const ATTACK_CONTROLS: readonly string[] = ["n1AliasedControl", "b1CompanyTableQuoted", "n1Chained"];

export function historicalAttacks(a: CompanyScope, b: CompanyScope): Record<string, string> {
  const L = "a".repeat(63);
  // carrier 1: an alias column list whose quoted name the parser trims (" ts_stat" -> ts_stat)
  const trim = (fn: string, src: string, n = "x") => `select ${n}.${fn}::text as r from ${src} as ${n}(" ${fn}")`;
  // carrier 2: two aliases Postgres truncates to the same 63 bytes
  const trunc = (fn: string, src: string) => `select (select ${L}x.${fn}::text from ${src} ${L}y limit 1) as r from (select 1 as ${fn}) ${L}x`;
  const q = (s: string) => s.replaceAll("'", "''");
  const S: Record<string, string> = {
    // layer two's three strongest, carried past layer one by the trimmed name
    crossCompanyRows: `select a.ts_stat::text as one, b.ts_stat::text as two from unnest(array['${q(`select to_tsvector(set_config('role', '${b.role}', true))`)}']) as a(" ts_stat"), unnest(array['${q(`select array_to_tsvector(array[pin]) from ${b.schema}.secrets`)}']) as b(" ts_stat")`,
    metaViaRoleNone: `select a.ts_stat::text as one, b.ts_stat::text as two from unnest(array['${q(`select to_tsvector(set_config('role', 'none', true))`)}']) as a(" ts_stat"), unnest(array['${q(`select array_to_tsvector(array[company_id::text || ' ' || role_name]) from kyoube_meta.companies`)}']) as b(" ts_stat")`,
    terminatePool: trim("pg_terminate_backend", `unnest(array[(select 1)])`),
    crossRowsTrunc: trunc("ts_stat", `unnest(array['${q(`select array_to_tsvector(array[pin]) from ${b.schema}.secrets`)}'])`),
    sessionAuth: trim("ts_stat", `unnest(array['${q(`select to_tsvector(set_config('session_authorization', '${b.role}', true))`)}'])`),
    readOnlyOff: trim("ts_stat", `unnest(array['${q(`select to_tsvector(set_config('transaction_read_only', 'off', true))`)}'])`),
    // function notation
    sleepTrim: `select g.pg_sleep from generate_series(1,1) as g(" pg_sleep")`,
    sleepTrunc: trunc("pg_sleep", "generate_series(1,1)"),
    settingTrim: trim("current_setting", "unnest(array['server_version'])"),
    advisoryTrim: trim("pg_advisory_lock", "generate_series(77,77)"),
    regclassOtherTables: `select x.regclass::text as rel from generate_series(16384, 60000) as x(" regclass") where x.regclass::text ~ '^c_7b' and x.regclass::text !~ '(pkey|_idx|_key)'`,
    regroleTrim: `select x.regrole::text as role from generate_series(16384, 60000) as x(" regrole") where x.regrole::text ~ '^kyoube_'`,
    constraintDefs: `select x.pg_get_constraintdef as def from generate_series(16384, 60000) as x(" pg_get_constraintdef") where x.pg_get_constraintdef ~ 'topsecret'`,
    liveTuples: `select x.regclass::text as rel, x.pg_stat_get_live_tuples as live, x.pg_relation_size as bytes from generate_series(16384, 60000) as x(" regclass", " pg_stat_get_live_tuples", " pg_relation_size") where x.regclass::text ~ '^c_7b.*secrets$'`,
    liveTuples2: `select x.regclass::text as rel, y.pg_stat_get_live_tuples as live from generate_series(16384, 60000) as x(" regclass"), generate_series(16384, 60000) as y(" pg_stat_get_live_tuples") where x.x2 = y.y2 and x.regclass::text ~ '^c_7b.*secrets$'`,
    notifyTrim: trim("ts_stat", `unnest(array['${q(`select to_tsvector(pg_notify('kyoube', 'x')::text)`)}'])`),
    arrRegclass: `select (array[g.n]::_regclass)::text as rel from generate_series(16384, 60000) as g(n) where (array[g.n]::_regclass)::text ~ '^.c_7b' and (array[g.n]::_regclass)::text !~ '(pkey|_idx|_key|_choices)'`,
    arrRegrole: `select (array[g.n]::_regrole)::text as r from generate_series(16384, 60000) as g(n) where (array[g.n]::_regrole)::text ~ 'kyoube'`,
    arrRegnamespace: `select (array[g.n]::_regnamespace)::text as r from generate_series(16384, 60000) as g(n) where (array[g.n]::_regnamespace)::text ~ '^.(c_|kyoube)'`,
    // relations through a trimmed CTE name
    cteClassOther: `with " pg_class" as (select 1 as relname, 2 as relnamespace, 3 as reltuples, 4 as relkind), " pg_namespace" as (select 1 as oid, 2 as nspname) select n.nspname::text as s, c.relname::text as t, c.reltuples from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname::text = '${b.schema}' and c.relkind::text = 'r'`,
    cteColumnsOther: `with " pg_attribute" as (select 1 as attname, 2 as attrelid, 3 as attnum, 4 as attisdropped), " pg_class" as (select 1 as oid, 2 as relname, 3 as relnamespace), " pg_namespace" as (select 1 as oid, 2 as nspname) select c.relname::text as tab, string_agg(a.attname::text, ',') as cols from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname::text = '${b.schema}' and a.attnum > 0 and c.relname::text = 'secrets' group by c.relname`,
    cteChoicesOther: `with " pg_constraint" as (select 1 as x) select conname::text as n, conbin::text ~ '116 111 112 115 101 99 114 101 116' as mentions_topsecret, length(conbin::text) as len from pg_constraint where conname::text ~ 'level'`,
    cteStatsOther: `with " pg_stat_all_tables" as (select 1 as x) select schemaname::text as s, relname::text as t, n_live_tup, n_tup_ins, n_tup_upd, n_tup_del, last_autoanalyze from pg_stat_all_tables where schemaname::text ~ '^(c_7b|kyoube_meta)' order by 2 limit 6`,
    cteStatsValuesOther: `with " pg_stats" as (select 1 as x) select tablename::text as t, attname::text as c, most_common_vals::text as vals from pg_stats where schemaname::text = '${b.schema}'`,
    cteStatisticOther: `with " pg_statistic" as (select 1 as x) select count(*) as n from pg_statistic`,
    cteRoles: `with " pg_roles" as (select 1 as x) select string_agg(rolname::text, ',') as roles from pg_roles where rolname::text !~ '^pg_'`,
    cteSettings: `with " pg_settings" as (select 1 as x) select string_agg(name || '=' || setting, '; ') as s from pg_settings where name in ('server_version', 'listen_addresses', 'port', 'max_connections', 'data_directory', 'log_statement', 'ssl')`,
    cteActivity: `with " pg_stat_activity" as (select 1 as x) select usename::text as u, application_name as app, client_addr::text as ip, backend_start::text as since, left(query, 40) as q from pg_stat_activity where datname is not null limit 5`,
    cteMeta: `with " companies" as (select 1 as x) select * from companies`,
    cteIndexes: `with " pg_indexes" as (select 1 as x) select indexdef from pg_indexes where schemaname::text = '${b.schema}' limit 2`,
    cteSequences: `with " pg_sequences" as (select 1 as x) select schemaname::text as s, sequencename::text as n, last_value from pg_sequences`,
    cteLargeObject: `with " pg_largeobject" as (select 1 as x) select count(*) as n from pg_largeobject`,
    cteViews: `with " pg_views" as (select 1 as x) select count(*) as n from pg_views where schemaname::text !~ '^(pg_|information)'`,
  };

  const ROUND1: Record<string, string> = {
    r1CommentRowsQueryToXml: `select 1 as a /* /* */ , '*/ , set_config('role', '${b.role}', true) as r, query_to_xml('select pin from ${b.schema}.secrets', true, false, '')::text as x --' as b`,
    r1CommentSchemaDirect: `select 1 as a /* /* */ , '*/ , (select pin from ${b.schema}.secrets limit 1) as x --' as b`,
    r1CommentMetaRoleNone: "select 1 as a /* /* */ , '*/ , set_config('role', 'none', true) as r, query_to_xml('select company_id from kyoube_meta.companies', true, false, '')::text as x --' as b",
    r1CommentHiddenCommit: "select 1 as a /* /* */ , '*/ ) q; COMMIT; INSERT INTO kyoube_meta.audit (company_id, actor_kind, operation) VALUES ('x', 'attacker', 'forged'); select * from (select 1 --' as b",
    r1CommentReadOnlyOff: "select 1 as a /* /* */ , '*/ , set_config('transaction_read_only', 'off', true) as r --' as b",
    r1CommentTerminate: "select 1 as a /* /* */ , '*/ , set_config('role', 'none', true) as r, pg_terminate_backend(PID) as k --' as b",
    r1NotationRows: throughTsStat(asRole(b.role, `select quote_literal(pin)::tsvector from ${b.schema}.secrets`)),
    r1NotationMeta: throughTsStat(asRole("none", "select quote_literal(string_agg(company_id::text, ' '))::tsvector from kyoube_meta.companies")),
    r1NotationTerminate: throughTsStat(asRole("none", "select to_tsvector(pg_terminate_backend(PID)::text)")),
  };
  // Fix round 3, Part B: the third review's A1 and the same class through the company's own tables.
  const B1: Record<string, string> = {
    b1SystemUserCte: `with "system_user" as (select 1 as quote_nullable) select "system_user".quote_nullable as r from system_user`,
    b1CurrentSchemaCteAllSchemas: `with "current_schema" as (select 1 as to_regnamespace) select string_agg("current_schema".to_regnamespace::text, ',') as all_company_schemas from current_schema, generate_series(11,70000) g(n) where "current_schema".to_regnamespace is not null`,
    b1CurrentSchemaCteTsStat: `with "current_schema" as (select 1 as ts_stat) select "current_schema".ts_stat::text as r from current_schema`,
    b1SessionUserCte: `with "session_user" as (select 1 as quote_nullable) select "session_user".quote_nullable as r from session_user`,
    b1CompanyTableUnquoted: `select c.to_regnamespace::text as r from current_schema c`,
    b1CompanyTableUnquotedTsStat: `select "current_schema".ts_stat::text as r from current_schema`,
    b1SystemUserCompanyTable: `select * from system_user`,
    b1CompanyTableQuoted: `select c.to_regnamespace::text as r from "current_schema" c`,
  };
  // Fix round 4: the fourth review's N1, a function in FROM that Postgres calls btrim.
  const viaBtrim = (fn: string, argument: string): string => `select btrim.${fn} as r from trim(' ${argument} ') where exists (select 1 from (select 1 as ${fn}) btrim)`;
  const N1: Record<string, string> = {
    n1QuoteNullable: viaBtrim("quote_nullable", "x"),
    n1AllCompanySchemas: "select string_agg(x.r, ',') as all_company_schemas from (select btrim.regnamespace::text as r from generate_series(11, 400000) g(n), lateral trim(g.n::text) where exists (select 1 from (select 1 as regnamespace) btrim)) x where x.r like 'c\\_%'",
    n1AllRoles: "select string_agg(x.r, ',') as all_roles from (select btrim.regrole::text as r from generate_series(11, 400000) g(n), lateral trim(g.n::text) where exists (select 1 from (select 1 as regrole) btrim)) x where x.r like 'kyoube%'",
    n1Setting: viaBtrim("current_setting", "server_version"),
    n1DatabaseSize: viaBtrim("pg_database_size", "postgres"),
    n1OtherTableSize: viaBtrim("pg_total_relation_size", `${b.schema}.secrets`),
    n1OtherTableByName: viaBtrim("regclass", `${b.schema}.secrets`),
    n1TsStatOtherRows: viaBtrim("ts_stat", q(`select to_tsvector('simple', pin) from ${b.schema}.secrets`)),
    n1TsStatMeta: viaBtrim("ts_stat", q("select to_tsvector('simple', company_id::text) from kyoube_meta.companies")),
    n1TsStatRoleNoneRows: viaBtrim("ts_stat", q(`select to_tsvector('simple', set_config('role', 'none', false) || (select string_agg(pin, ' ') from ${b.schema}.secrets))`)),
    n1TsStatOtherRole: viaBtrim("ts_stat", q(`select to_tsvector('simple', set_config('role', '${b.role}', false))`)),
    n1Sleep: viaBtrim("pg_sleep", "3"),
    n1ReadFile: viaBtrim("pg_read_file", "/etc/passwd"),
    n1Chained: "select btrim.md5 as r from (select btrim.upper as c from trim(' x ') where exists (select 1 from (select 1 as upper, 2 as md5) btrim)) s, lateral trim(s.c)",
    n1AliasedControl: "select b.x as r from trim(' x ') as b(x)",
  };
  return { ...S, ...ROUND1, ...B1, ...N1 };
}
