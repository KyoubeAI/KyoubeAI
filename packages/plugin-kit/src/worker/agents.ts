function plain(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Whether the core's metadata marks an agent as one of its bundled agents, by the core's own rule
 * (readBuiltInAgentMarker, server/src/services/built-in-agent-metadata.ts): a non-blank key and a
 * featureKeys list of non-blank strings. The core refuses to add or change a marker it would read,
 * so an agent cannot give itself one and drop out of the top-agent count; a looser check would let
 * it. docker/core-patches/ask-level.mjs keeps its own copy: the core loads it, not a plugin.
 */
export function isBuiltInAgent(metadata: unknown): boolean {
  const marker = plain(plain(metadata)?.paperclipBuiltInAgent);
  if (marker === null || typeof marker.key !== "string" || marker.key.trim() === "") return false;
  const { featureKeys } = marker;
  return Array.isArray(featureKeys) && featureKeys.filter((key) => typeof key === "string" && key.trim() !== "").length === featureKeys.length;
}

/** Whether a permission grant covers everything: no scope, or an empty one. */
export function isUnscoped(grant: { scope?: Record<string, unknown> | null }): boolean {
  return grant.scope == null || Object.keys(grant.scope).length === 0;
}
