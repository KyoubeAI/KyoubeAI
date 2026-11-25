// How ids are read wherever need-to-know checks one: the policy loader (which the plugins import
// too), the core's decision and the route gate. No dependencies on purpose: this file is bundled
// into the core's dependency-free decision module.

/**
 * A UUID as Postgres's uuid input reads it (utils/adt/uuid.c string_to_uuid, the same in 16 and 17):
 * 32 hex digits in either case, with at most one hyphen after any group of four but the last, the
 * whole optionally in one pair of braces. No white space, no brace alone.
 */
const PG_UUID_RE = /^(?:\{[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}\}|[0-9a-f]{4}(?:-?[0-9a-f]{4}){7})$/i;

/**
 * The canonical spelling (lower case, 8-4-4-4-12) of a ref that is a UUID as Postgres reads one:
 * upper case, in braces, with some or all of its hyphens left out, or with one after any group of
 * four digits. A core route that hands the ref to the database finds that row; the core's own UUID
 * tests (isUuidLike, a zod uuid) take a subset of these, after trimming, as the gate trims a path's
 * ref before it asks. Null for anything else, which no core route reads as that row (Postgres refuses
 * it, 22P02), a task identifier such as `PAP-17` included.
 */
export function toCanonicalUuid(ref: string): string | null {
  if (typeof ref !== "string" || !PG_UUID_RE.test(ref)) return null;
  const lower = ref.replace(/[{}-]/g, "").toLowerCase();
  return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
}

/**
 * A company id as the database and the policy files spell it, in lower case. The core may hand
 * over one from a request in another case, which Postgres reads as the same company. Anything
 * that is not a string is returned as it is.
 */
export function lowerCased<T>(companyId: T): T {
  return (typeof companyId === "string" ? companyId.toLowerCase() : companyId) as T;
}
