/**
 * Ruling P4-R11: what `sql_select` may call.
 *
 * The company role runs the statement, and `pg_catalog` is implicitly first on every search_path,
 * so a bare `pg_read_file(...)` or `current_setting(...)` needs no schema prefix to resolve. The
 * table allowlist in `sql-select.ts` closes the relation half of that hole; this closes the
 * function half, the same way: an allowlist of bare names, never a blocklist of prefixes.
 *
 * The list is deliberately conservative — everything on it is a pure, well-known
 * scalar/aggregate/window builtin that reads only its own arguments. Nothing here reads the
 * catalog, the filesystem, a setting, a sequence, or the server's identity, and no `pg_*`
 * function is on it at all. A caller who needs to introspect uses `data_list_tables` /
 * `data_describe_table` instead. Adding a name here is a security decision: it must not be able
 * to reach anything outside the arguments it is handed.
 *
 * Two things this list does *not* govern, both verified against pgsql-ast-parser@12.0.2:
 *
 * 1. **The three SQL functions with grammar of their own.** `overlay(x placing y from a for b)`,
 *    `substring(x from a for b)` and `extract(field from x)` parse to `ExprOverlay`,
 *    `ExprSubstring` and `ExprExtract` — their own node types, not `call` nodes — so the check
 *    keyed on calls never sees them and cannot refuse them. That is safe rather than merely
 *    tolerated: all three are pure builtins that read only their arguments (exactly what the
 *    list is for), the arguments themselves are ordinary expressions visited like any other, and
 *    `collectNodes` in sql-select.ts fails the statement closed if a parser upgrade ever stops
 *    visiting a call or a cast inside one. All three names are on the list anyway, for their
 *    plain-call spellings (`substring(x, 1, 2)`, `overlay(x, y, 1, 2)`), which do parse as calls.
 *
 * 2. **`OPERATOR(schema.op)`.** It parses to a binary *operator* node carrying an `opSchema`,
 *    not to a call, so the rule that rejects a schema-qualified `pg_catalog.count(*)` does not
 *    reach it: `1 OPERATOR(pg_catalog.+) 2` is accepted. What contains it is that an operator
 *    resolves to an operator, never to an arbitrary function by name — and that both operands
 *    are ordinary expressions, so a catalog table or a disallowed function inside one is still
 *    rejected. Only a user-defined operator in a reachable schema could widen this, and nothing
 *    in this plugin's surface creates one.
 */
export const ALLOWED_SQL_FUNCTIONS: ReadonlySet<string> = new Set([
  // aggregates
  "count", "sum", "avg", "min", "max", "string_agg", "array_agg", "bool_and", "bool_or",
  // string
  "lower", "upper", "length", "char_length", "trim", "ltrim", "rtrim", "substring", "substr", "overlay",
  "left", "right", "replace", "concat", "concat_ws", "position", "strpos", "split_part",
  "initcap", "lpad", "rpad", "repeat", "reverse", "starts_with", "regexp_replace",
  "regexp_match", "regexp_matches", "to_char", "format",
  // math
  "abs", "round", "ceil", "ceiling", "floor", "trunc", "mod", "power", "sqrt", "exp", "ln",
  "log", "sign", "random", "greatest", "least", "width_bucket",
  // date / time
  "now", "current_date", "current_timestamp", "current_time", "date_trunc", "date_part",
  "extract", "age", "make_date", "make_timestamp", "to_date", "to_timestamp", "justify_days",
  "justify_hours", "justify_interval",
  // conditional
  "coalesce", "nullif", "num_nonnulls", "num_nulls",
  // type / JSON / array
  "to_jsonb", "to_json", "jsonb_build_object", "jsonb_build_array", "jsonb_array_length",
  "jsonb_typeof", "jsonb_array_elements", "jsonb_array_elements_text", "jsonb_each",
  "jsonb_each_text", "jsonb_object_keys", "jsonb_extract_path", "jsonb_extract_path_text",
  "row_to_json", "json_build_object", "array_length", "array_to_string", "string_to_array",
  "unnest", "generate_series", "cardinality", "array_position", "array_remove", "array_append",
  // misc
  "gen_random_uuid", "md5", "encode", "decode", "quote_literal", "quote_ident",
  // window functions
  "row_number", "rank", "dense_rank", "lag", "lead", "first_value", "last_value", "ntile",
  "percent_rank", "cume_dist", "nth_value",
]);

/**
 * SQL constructs that pgsql-ast-parser@12.0.2 happens to model as `call` nodes even though they
 * are not function calls: the quantified comparisons (`= ANY (...)`, `= ALL (...)`,
 * `= SOME (...)`), `EXISTS (...)`, and the `ROW(...)` constructor. All five are *reserved* words
 * in Postgres, so none of them can name a user- or catalog-defined function in an expression —
 * writing `any(...)` cannot smuggle a call past the allowlist above. Their arguments are visited
 * like any other expression, so a catalog table or a disallowed function inside one is still
 * rejected. Operators proper (`||`, `->>`, `like`, …) are not call nodes at all and never reach
 * this check.
 */
export const SQL_CALL_CONSTRUCTS: ReadonlySet<string> = new Set(["any", "all", "some", "exists", "row"]);

/**
 * The words Postgres's grammar reads as a value or a function call without parentheses (gram.y,
 * `func_expr_common_subexpr`), both as a bare expression and as a FROM item (`func_table`). None is
 * a plain name to Postgres where it is written without quotes (all are reserved but current_schema,
 * which is reserved for types and functions), so `from current_schema` is the value current_schema,
 * whatever a statement or a company names "current_schema". tests/integration/sql-value-keywords.spec.ts
 * asks Postgres which of its key words read so, and the answer must be this list.
 */
export const SQL_FUNCTION_KEYWORDS: ReadonlySet<string> = new Set([
  "current_date", "current_time", "current_timestamp", "localtime", "localtimestamp",
  "current_role", "current_user", "session_user", "system_user", "user", "current_catalog", "current_schema",
]);

/**
 * Every word Postgres reads as a value of its own where a name could stand: the value functions
 * above, and the constants true, false and null (gram.y `AexprConst`), which read so as a bare
 * expression. Asked of Postgres 16 and 17 by tests/integration/sql-value-keywords.spec.ts, over
 * every key word it has. sql_select refuses each as any name a statement declares, and refuses a
 * FROM item spelled as one without quotes (sql-columns.ts, `assertNoValueKeywordNames`).
 */
export const KEYWORDS_READ_AS_VALUES: ReadonlySet<string> = new Set([...SQL_FUNCTION_KEYWORDS, "true", "false", "null"]);

/**
 * Of those, the ones sql_select accepts: Postgres 16 and 17 evaluate each itself
 * (`SQLValueFunction` in the query tree, no function by name), and they read only the clock or the
 * session's own role, schema and database names (tests/integration/sql-differential.spec.ts asks
 * Postgres). `system_user` is a call to the function `system_user()`, which is not on the list, and
 * pgsql-ast-parser gives it as a plain name, so sql-columns.ts refuses it there unless the statement
 * writes it only in double quotes, where it is a column of that name.
 */
export const ALLOWED_SQL_VALUE_KEYWORDS: ReadonlySet<string> = new Set([
  "current_date", "current_time", "current_timestamp", "localtime", "localtimestamp",
  "current_role", "current_user", "session_user", "user", "current_catalog", "current_schema",
]);

/**
 * What sql_select may cast to (fix round 2 of 1.19.0): each spelling pgsql-ast-parser gives an
 * unquoted type name, with the type Postgres resolves it to (`pg_type.typname`, checked against a
 * real server by tests/integration/sql-differential.spec.ts). A cast runs the target type's input
 * or cast function, so a cast is a call the statement makes, and the list is positive, like the
 * function list: until 1.19.0 it was a blocklist of the OID alias types, which knew `regclass[]`
 * but not `_regclass`, the array type's own name, and so printed every relation's name
 * (`(array[n]::_regclass)::text`).
 *
 * On the list: the types of the company field kinds (text, bigint, numeric, boolean, date,
 * timestamptz, jsonb, uuid, and text[] as an array), and the scalar types the listed functions take
 * and return (the other integer and floating-point widths, varchar and char, time, timetz,
 * timestamp, interval, json, bytea). Each input function reads only the string it is given.
 * Arrays of these, by `[]` or `ARRAY`, at any depth, are allowed by the same rule
 * (`assertAllowedCastType`); the array types' own names (`_text`) are not, since `text[]` says it.
 *
 * Left off, each for its reason:
 * - the OID alias types (`regclass`, `regrole`, … and `regdatabase` in Postgres 18) and their
 *   arrays: their input and output functions look names up in the catalog;
 * - the `oid` family (`oid`, `xid`, `xid8`, `cid`, `tid`, `oidvector`, `int2vector`): catalog
 *   identifiers, and a step to the alias types (`array[1259]::_oid::_regclass`);
 * - `aclitem`: its input function looks role names up;
 * - `name` and `"char"`: catalog types (and `"char"` is not `char`, which is `bpchar`);
 * - `xml`: its input function runs an XML parser, and no field kind or listed function uses it;
 * - `jsonpath`: no listed function takes one, and the `@?` and `@@` operators read a string
 *   literal as one without a cast;
 * - `pg_*` types (`pg_lsn`, `pg_snapshot`, `pg_node_tree`, …), pseudo-types (`record`, `cstring`,
 *   `unknown`, `any*`, `void`, `internal`), text search types (`tsvector`, `tsquery`, `regconfig`),
 *   domains, ranges, composite types by name (a company table's row type among them), money (its
 *   format follows a server setting), and the bit-string, network and geometric types: none is a
 *   field kind's type or needed by a listed function;
 * - any type written with a schema, and a quoted name that is not one of the `typname`s below
 *   (`"Text"` and `"integer"` name no type; `"char"` names the catalog's one-byte type).
 * `float(p)` is `real` for p up to 24 and `double precision` above. pgsql-ast-parser reads
 * `time(p) with time zone` as `timestamp with time zone`; Postgres reads `timetz`; both are on the list.
 */
export const ALLOWED_CAST_TYPES: ReadonlyMap<string, string> = new Map([
  ["text", "text"], ["varchar", "varchar"], ["character varying", "varchar"], ["char", "bpchar"], ["character", "bpchar"], ["bpchar", "bpchar"],
  ["smallint", "int2"], ["int2", "int2"], ["int", "int4"], ["integer", "int4"], ["int4", "int4"], ["bigint", "int8"], ["int8", "int8"],
  ["numeric", "numeric"], ["decimal", "numeric"], ["dec", "numeric"],
  ["real", "float4"], ["float4", "float4"], ["double precision", "float8"], ["float8", "float8"], ["float", "float8"],
  ["boolean", "bool"], ["bool", "bool"], ["date", "date"],
  ["time", "time"], ["time without time zone", "time"], ["time with time zone", "timetz"], ["timetz", "timetz"],
  ["timestamp", "timestamp"], ["timestamp without time zone", "timestamp"], ["timestamp with time zone", "timestamptz"], ["timestamptz", "timestamptz"],
  ["interval", "interval"], ["json", "json"], ["jsonb", "jsonb"], ["uuid", "uuid"], ["bytea", "bytea"],
]);

/** A quoted type name is looked up as written, so it must be one of the `typname`s themselves. */
export const ALLOWED_QUOTED_CAST_TYPES: ReadonlySet<string> = new Set(ALLOWED_CAST_TYPES.values());

/**
 * Functions Postgres's grammar calls for syntax the validator accepts without a call of that name:
 * `x AT TIME ZONE y` is timezone(y, x), `trim(both from x)` is btrim(x), `x LIKE y ESCAPE z` is
 * x ~~ like_escape(y, z), `x SIMILAR TO y` is x ~ similar_to_escape(y), and
 * `(a, b) OVERLAPS (c, d)` is overlaps(a, b, c, d). Each reads only its arguments. A statement
 * cannot call one by name (the validator's list is ALLOWED_SQL_FUNCTIONS); sql_select's judge,
 * which sees the function Postgres resolved and not the spelling, accepts these as well
 * (sql-judge.ts), and so does the differential test's oracle.
 */
export const SQL_SYNTAX_FUNCTIONS: ReadonlySet<string> = new Set(["timezone", "btrim", "like_escape", "similar_to_escape", "overlaps"]);

/**
 * Types a value may have in a statement though sql_select may not cast to them (sql-judge.ts): what
 * the allowed functions, the value words and Postgres's own row handling produce beyond the cast
 * list. `name` is the type of current_user, current_role, session_user, user, current_catalog and
 * current_schema; `record` is a row (ROW(…), a subquery's or a function's whole row). A company
 * table's own row type is allowed by the judge too, by the table and not by name.
 * tests/integration/sql-judge-types.spec.ts derives the set from the catalog: over the cast list and
 * these, no allowed function and no built-in operator returns a type outside them.
 */
export const VALUE_ONLY_TYPES: ReadonlySet<string> = new Set(["name", "record"]);

/**
 * Types a constant may have beyond the cast list. Postgres runs a type's input function on a
 * constant's text when it analyses the statement, so each of these must have one that reads only
 * that text and reaches no object:
 * - `unknown`: a string or NULL that nothing gave a type to. Postgres leaves one so where a
 *   function takes any type (`concat(x, null)`, `jsonb_build_object('k', null)`, `count('x')`), in a
 *   ROW and under IS NULL. Its input function copies the bytes. Nothing turns an `unknown` into
 *   another type but a conversion Postgres writes into the tree, and the judge holds that
 *   conversion's target to the cast list (sql-judge.ts): the catalog has no cast from `unknown`.
 * - `name`: `current_user = 'x'` makes 'x' a name.
 * - `jsonpath`: `meta @@ '$.a == 1'` makes the string a path. Its input function parses the path
 *   and looks nothing up; a path reads only the jsonb value it is applied to (members, elements,
 *   arithmetic, comparisons, `like_regex`, the type conversion methods): it names no table, no
 *   function and no setting, and its regular expressions are interruptible like `~`'s. Only as a
 *   constant: a cast to jsonpath stays off the cast list.
 */
export const CONSTANT_ONLY_TYPES: ReadonlySet<string> = new Set(["name", "unknown", "jsonpath"]);

/**
 * The type of a literal that nothing gave a type to, where it is not a constant's own type: the
 * list of an aggregate's argument types (`count(null)`). sql-judge.ts says where it is accepted.
 */
export const UNTYPED_LITERAL_TYPE = "unknown";
