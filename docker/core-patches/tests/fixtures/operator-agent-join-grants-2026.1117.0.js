export function grantsFromDefaults(defaultsPayload, key) {
    if (!defaultsPayload || typeof defaultsPayload !== "object")
        return [];
    const scoped = defaultsPayload[key];
    if (!scoped || typeof scoped !== "object")
        return [];
    const grants = scoped.grants;
    if (!Array.isArray(grants))
        return [];
    const validPermissionKeys = new Set(PERMISSION_KEYS);
    const result = [];
    for (const item of grants) {
        if (!item || typeof item !== "object")
            continue;
        const record = item;
        if (typeof record.permissionKey !== "string")
            continue;
        if (!validPermissionKeys.has(record.permissionKey))
            continue;
        result.push({
            permissionKey: record.permissionKey,
            scope: record.scope &&
                typeof record.scope === "object" &&
                !Array.isArray(record.scope)
                ? record.scope
                : null,
        });
    }
    return result;
}
export function agentJoinGrantsFromDefaults(defaultsPayload, agentId) {
    const grants = grantsFromDefaults(defaultsPayload, "agent");
    // Invitation approval replaces the whole grant set after agent creation.
    // Retain new-agent defaults, but never widen an explicitly scoped grant.
    for (const permissionKey of NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS) {
        if (!grants.some((grant) => grant.permissionKey === permissionKey)) {
            grants.push({ permissionKey, scope: newStandardAgentGrantScope(permissionKey, agentId) });
        }
    }
    return grants;
}
/** Direct grants for newly activated standard agents. Existing agents are not backfilled. */
export const NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS = [
    "agents:read",
    "agents:configure",
    "agents:suggest-changes",
    "skills:create",
    "skills:suggest-changes",
    "tools:manage_connections",
    "tools:manage_profiles",
    "tools:view_audit",
    "audit:view_agent_actions",
    "tools:use",
    "tools:manage_runtime",
    "inbox:manage",
    "tasks:assign",
    "tasks:assign_scope",
    "tasks:manage_active_checkouts",
];
export function newStandardAgentGrantScope(permissionKey, agentId) {
    if (permissionKey === "tasks:assign_scope")
        return { subtreeRootAgentId: agentId };
    if (permissionKey === "inbox:manage")
        return { responsibleUserOnly: true };
    return null;
}
