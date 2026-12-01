import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALLOWED_QUOTED_CAST_TYPES, ALLOWED_SQL_FUNCTIONS, CONSTANT_ONLY_TYPES, SQL_SYNTAX_FUNCTIONS, VALUE_ONLY_TYPES } from "../../src/data/sql-functions.js";

/**
 * The types sql_select's judge lets a value have (src/data/sql-judge.ts), derived from this server's
 * catalog and not only written down: starting from the cast list and the two types beyond it
 * (sql-functions.ts VALUE_ONLY_TYPES: name and record), and arrays of them, no function a statement
 * may call and no built-in operator returns a type outside that set. So a value of another type
 * can come only from a column of that type (a system column), which the judge refuses.
 *
 * And what those functions and operators are, as far as the catalog says: compiled into the
 * server or written in SQL over such functions, none run as another role, and the ones that are
 * not immutable are the ones listed here, each for a reason (the session's time zone and date
 * style, the output functions of the values they are handed, the clock, randomness, and one that
 * reads the text search configuration).
 */
const ADMIN_URL = process.env.KYOUBE_TEST_DATABASE_URL;
let admin: pg.Client;
beforeAll(async () => {
  if (!ADMIN_URL) throw new Error("KYOUBE_TEST_DATABASE_URL is required for integration tests (see scripts/dev-db.sh)");
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
});
afterAll(async () => { await admin?.end(); });

/** The types a value may have, as a CTE: the lists' types, their arrays, and the pseudo-types Postgres resolves to one of them at each call. */
const VALUE_TYPES_CTE =
  "WITH named AS (SELECT t.oid, t.typarray FROM pg_type t WHERE t.typnamespace = 'pg_catalog'::regnamespace AND t.typname = ANY($1::text[])), " +
  "ok AS (SELECT oid FROM named UNION SELECT typarray FROM named WHERE typarray <> 0 " +
  "UNION SELECT oid FROM pg_type WHERE typnamespace = 'pg_catalog'::regnamespace AND typname IN ('anyelement', 'anyarray', 'anynonarray', 'anycompatible', 'anycompatiblearray', 'anycompatiblenonarray', 'any'))";
const VALUE_TYPE_NAMES = [...ALLOWED_QUOTED_CAST_TYPES, ...VALUE_ONLY_TYPES];

describe("the types a value may have in sql_select", () => {
  it("are the cast list, name and record: no allowed function returns anything else from values of those types", async () => {
    const rows = (await admin.query<{ fn: string; result: string }>(
      `${VALUE_TYPES_CTE} SELECT p.oid::regprocedure::text AS fn, p.prorettype::regtype::text AS result FROM pg_proc p ` +
        "WHERE p.pronamespace = 'pg_catalog'::regnamespace AND p.proname = ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM unnest(p.proargtypes::oid[]) a WHERE a NOT IN (SELECT oid FROM ok)) " +
        "AND p.prorettype NOT IN (SELECT oid FROM ok) ORDER BY 1", [VALUE_TYPE_NAMES, [...ALLOWED_SQL_FUNCTIONS, ...SQL_SYNTAX_FUNCTIONS]],
    )).rows;
    expect(rows).toEqual([]);
    // Not vacuous: several hundred overloads are reachable from values of those types.
    const reachable = (await admin.query<{ n: number }>(
      `${VALUE_TYPES_CTE} SELECT count(*)::int AS n FROM pg_proc p WHERE p.pronamespace = 'pg_catalog'::regnamespace AND p.proname = ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM unnest(p.proargtypes::oid[]) a WHERE a NOT IN (SELECT oid FROM ok))`,
      [VALUE_TYPE_NAMES, [...ALLOWED_SQL_FUNCTIONS, ...SQL_SYNTAX_FUNCTIONS]],
    )).rows[0]!.n;
    expect(reachable).toBeGreaterThan(250);
  });

  it("and no built-in operator returns anything else from operands of those types", async () => {
    const rows = (await admin.query<{ op: string; result: string }>(
      `${VALUE_TYPES_CTE} SELECT o.oid::regoperator::text AS op, o.oprresult::regtype::text AS result FROM pg_operator o WHERE o.oprnamespace = 'pg_catalog'::regnamespace ` +
        "AND (o.oprleft = 0 OR o.oprleft IN (SELECT oid FROM ok)) AND (o.oprright = 0 OR o.oprright IN (SELECT oid FROM ok)) AND o.oprresult NOT IN (SELECT oid FROM ok) ORDER BY 1", [VALUE_TYPE_NAMES],
    )).rows;
    expect(rows).toEqual([]);
  });

  it("are produced by functions and operators compiled into the server or written in SQL, none run as another role, and not immutable only where listed", async () => {
    const functions = (await admin.query<{ name: string; volatile: string; language: string; definer: boolean }>(
      `${VALUE_TYPES_CTE} SELECT DISTINCT p.proname::text AS name, p.provolatile::text AS volatile, l.lanname::text AS language, p.prosecdef AS definer FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang ` +
        "WHERE p.pronamespace = 'pg_catalog'::regnamespace AND p.proname = ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM unnest(p.proargtypes::oid[]) a WHERE a NOT IN (SELECT oid FROM ok))",
      [VALUE_TYPE_NAMES, [...ALLOWED_SQL_FUNCTIONS, ...SQL_SYNTAX_FUNCTIONS]],
    )).rows;
    expect([...new Set(functions.map((row) => row.language))].sort()).toEqual(["internal", "sql"]);
    expect(functions.filter((row) => row.definer)).toEqual([]);
    // Volatile: randomness only. (Postgres 17 adds random(min, max).)
    expect([...new Set(functions.filter((row) => row.volatile === "v").map((row) => row.name))].sort()).toEqual(["gen_random_uuid", "random"]);
    const operators = (await admin.query<{ name: string; volatile: string; language: string; definer: boolean }>(
      `${VALUE_TYPES_CTE} SELECT DISTINCT p.proname::text AS name, p.provolatile::text AS volatile, l.lanname::text AS language, p.prosecdef AS definer FROM pg_operator o JOIN pg_proc p ON p.oid = o.oprcode JOIN pg_language l ON l.oid = p.prolang ` +
        "WHERE o.oprnamespace = 'pg_catalog'::regnamespace AND (o.oprleft = 0 OR o.oprleft IN (SELECT oid FROM ok)) AND (o.oprright = 0 OR o.oprright IN (SELECT oid FROM ok))", [VALUE_TYPE_NAMES],
    )).rows;
    expect(operators.length).toBeGreaterThan(400);
    expect([...new Set(operators.map((row) => row.language))].sort()).toEqual(["internal", "sql"]);
    expect(operators.filter((row) => row.definer || row.volatile === "v")).toEqual([]);
    // Stable, not immutable: comparisons and arithmetic across timestamp with time zone (the session's
    // time zone), text joined to any value (that value's output function), and `text @@ text`, a text
    // search match under the server's default text search configuration (SECURITY.md, "What remains").
    const stable = operators.filter((row) => row.volatile === "s").map((row) => row.name).sort();
    expect(stable.filter((name) => !/timestamptz/.test(name))).toEqual(["anytextcat", "textanycat", "ts_match_tt"]);
  });

  it("gives a constant only a type whose input function is compiled into the server and reads its text", async () => {
    const rows = (await admin.query<{ type: string; input: string; language: string }>(
      "SELECT t.typname::text AS type, p.proname::text AS input, l.lanname::text AS language FROM pg_type t JOIN pg_proc p ON p.oid = t.typinput JOIN pg_language l ON l.oid = p.prolang " +
        "WHERE t.typnamespace = 'pg_catalog'::regnamespace AND t.typname = ANY($1::text[])", [[...ALLOWED_QUOTED_CAST_TYPES, ...CONSTANT_ONLY_TYPES]],
    )).rows;
    expect(rows).toHaveLength(new Set([...ALLOWED_QUOTED_CAST_TYPES, ...CONSTANT_ONLY_TYPES]).size);
    expect(rows.filter((row) => row.language !== "internal")).toEqual([]);
    // None of them is one of the lookups: the OID alias types' and aclitem's input functions are what the cast list keeps out.
    expect(rows.map((row) => row.input).filter((name) => /^reg|acl/.test(name))).toEqual([]);
  });
});
