// Reading loosely typed values: the adapter's config, the core's run context and session params.

/** `value` trimmed when it is a string with more than whitespace in it, otherwise null. */
export function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** `value` when it is a plain object (not null, not an array), otherwise an empty one. */
export function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}
