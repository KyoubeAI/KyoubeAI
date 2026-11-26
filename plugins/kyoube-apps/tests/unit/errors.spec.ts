import { describe, expect, it } from "vitest";
import { DataError, mapPgError } from "../../src/data/errors.js";

describe("mapPgError", () => {
  it("maps known Postgres SQLSTATE codes to the matching DataError code", () => {
    expect(mapPgError({ code: "23505", detail: "Key (name)=(x) already exists." })).toMatchObject({ code: "conflict" });
    expect(mapPgError({ code: "42P07", message: 'relation "x" already exists' })).toMatchObject({ code: "conflict" });
    expect(mapPgError({ code: "23514" })).toMatchObject({ code: "invalid" });
    expect(mapPgError({ code: "23502" })).toMatchObject({ code: "invalid" });
    expect(mapPgError({ code: "23503" })).toMatchObject({ code: "invalid" });
    expect(mapPgError({ code: "22P02" })).toMatchObject({ code: "invalid" });
    expect(mapPgError({ code: "42703" })).toMatchObject({ code: "not_found" });
    expect(mapPgError({ code: "42P01" })).toMatchObject({ code: "not_found" });
    expect(mapPgError({ code: "57014" })).toMatchObject({ code: "limit" });
    expect(mapPgError({ code: "42501" })).toMatchObject({ code: "forbidden" });
    expect(mapPgError({ code: "23505", detail: "boom" })).toBeInstanceOf(DataError);
  });

  it("names the constraint or column but never the offending value (P4-R15)", () => {
    const unique = mapPgError({
      code: "23505",
      message: 'duplicate key value violates unique constraint "contacts_email_idx"',
      detail: "Key (email)=(ada@example.com) already exists.",
      constraint: "contacts_email_idx",
      table: "contacts",
    })!;
    expect(unique.message).toContain("contacts_email_idx");
    expect(unique.message).not.toContain("ada@example.com");
    expect(unique.message).not.toContain("Key (email)");

    const check = mapPgError({
      code: "23514",
      message: 'new row for relation "deals" violates check constraint "deals_stage_choices"',
      detail: "Failing row contains (7f0c…, Secret deal, 9000, lost).",
      constraint: "deals_stage_choices",
    })!;
    expect(check.message).toContain("deals_stage_choices");
    expect(check.message).not.toContain("Secret deal");

    const notNull = mapPgError({ code: "23502", detail: "Failing row contains (1, null).", column: "title" })!;
    expect(notNull.message).toContain("title");
    expect(notNull.message).not.toContain("Failing row");

    // Nothing to name: the message stays generic rather than falling back to the driver's text.
    const cast = mapPgError({ code: "22P02", message: 'invalid input syntax for type uuid: "Ada"', detail: "…" })!;
    expect(cast.message).toBe("invalid: invalid value");
  });

  it("maps every data exception (class 22) to invalid with fixed text, never the driver's message, which can quote a value", () => {
    for (const [code, message] of [
      ["22008", 'date/time field value out of range: "2025-02-30"'],
      ["22003", 'value "10000000000000000000" is out of range for type bigint'],
      ["22012", "division by zero"],
      ["22P02", 'invalid input syntax for type integer: "Secret deal"'],
    ] as const) {
      expect(mapPgError({ code, message }), code).toMatchObject({ code: "invalid", message: "invalid: invalid value" });
      expect(mapPgError({ code, message }, { authoredSql: true }), code).toMatchObject({ code: "invalid", message: "invalid: invalid value" });
    }
  });

  it("gives sql_select's author the driver's message for a class-42 error, and only there", () => {
    const grouping = { code: "42803", message: 'column "deals.title" must appear in the GROUP BY clause or be used in an aggregate function' };
    expect(mapPgError(grouping, { authoredSql: true })).toMatchObject({ code: "invalid", message: `invalid: ${grouping.message}` });
    const missing = { code: "42703", message: 'column "nme" does not exist' };
    expect(mapPgError(missing, { authoredSql: true })).toMatchObject({ code: "invalid", message: 'invalid: column "nme" does not exist' });
    // A refusal by the database stays a refusal.
    expect(mapPgError({ code: "42501", message: "permission denied for table deals" }, { authoredSql: true })).toMatchObject({ code: "forbidden" });
    // Every other path keeps its class-42 handling.
    expect(mapPgError(grouping)).toBeNull();
    expect(mapPgError(missing)).toMatchObject({ code: "not_found", message: "not_found: not found" });
  });

  it("tells sql_select's author when params do not match the statement's $n, as the extended protocol reports it", () => {
    // Since 1.19.0 the statement always goes in the extended protocol, so a $1 with no params is
    // the server's bind-count error rather than "there is no parameter $1".
    const bind = { code: "08P01", message: 'bind message supplies 0 parameters, but prepared statement "" requires 1' };
    expect(mapPgError(bind, { authoredSql: true })).toMatchObject({ code: "invalid", message: `invalid: ${bind.message}` });
    expect(mapPgError(bind)).toBeNull();
    expect(mapPgError({ code: "08P01", message: "invalid message format" }, { authoredSql: true })).toBeNull();
  });

  it("returns null for unmapped Postgres codes and non-Postgres errors", () => {
    expect(mapPgError({ code: "40001" })).toBeNull(); // serialization_failure: real SQLSTATE, just not one we map
    expect(mapPgError(new Error("boom"))).toBeNull();
    expect(mapPgError(new DataError("conflict", "already a DataError"))).toBeNull();
    expect(mapPgError("nope")).toBeNull();
    expect(mapPgError(null)).toBeNull();
    expect(mapPgError(undefined)).toBeNull();
    expect(mapPgError({})).toBeNull();
  });
});
