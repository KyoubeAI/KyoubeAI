export function humanJoinGrantsFromDefaults(defaultsPayload, membershipRole) {
    const grants = grantsFromDefaults(defaultsPayload, "human");
    if (grants.length === 0)
        return grantsForHumanRole(membershipRole);
    if (!grants.some((grant) => grant.permissionKey === "commentary:view")) {
        grants.push({ permissionKey: "commentary:view", scope: null });
    }
    return grants;
}
