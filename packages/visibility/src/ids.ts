// How ids are read wherever need-to-know checks one: the policy loader (which the plugins import
// too), the core's decision and the route gate. No dependencies on purpose: this file is bundled
// into the core's dependency-free decision module.

const HEX32_RE = /^[0-9a-f]{32}$/i;

/**
 * The canonical spelling (lower case, 8-4-4-4-12) of a ref that is a UUID however it is written:
 * upper case, in braces, with its hyphens elsewhere or none. Postgres reads every one of those as
 * the same UUID, so a core route that hands the ref to the database finds that row. Null for
 * anything else, a task identifier such as `PAP-17` included.
 */
export function toCanonicalUuid(ref: string): string | null {
  if (typeof ref !== "string") return null;
  const hex = ref.replace(/[{}-]/g, "");
  if (!HEX32_RE.test(hex)) return null;
  const lower = hex.toLowerCase();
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
