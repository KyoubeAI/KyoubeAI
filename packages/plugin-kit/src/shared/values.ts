// Checks on plain values, with no imports: both entries export them, the browser's and the worker's.

/** A UUID in the canonical 8-4-4-4-12 shape, either case. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An object literal or `Object.create(null)`: not an array, not null, and no class instance (a Date, a Map…). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}
