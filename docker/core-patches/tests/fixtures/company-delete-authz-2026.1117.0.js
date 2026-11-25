export function assertCompanyAccess(req, companyId) {
    assertAuthenticated(req);
    if (req.actor.type === "agent" && req.actor.companyId !== companyId) {
        throw forbidden("Agent key cannot access another company");
    }
    if (req.actor.type === "agent" && req.actor.onBehalfOfUserId?.trim()) {
        const membership = req.actor.onBehalfOfMemberships?.find((item) => item.companyId === companyId && item.status === "active");
        if (!membership) {
            throwOrShadowResponsibleUserCompanyAccessDeny(req, companyId, "RESPONSIBLE_USER_UNAVAILABLE", "Responsible user is unavailable for this company");
            return;
        }
        const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";
        const isSafeMethod = ["GET", "HEAD", "OPTIONS"].includes(method);
        if (!isSafeMethod && membership.membershipRole === "viewer") {
            throwOrShadowResponsibleUserCompanyAccessDeny(req, companyId, "RESPONSIBLE_USER_UNAUTHORIZED", "Responsible user is not authorized for write access");
        }
    }
    if (req.actor.type === "board" && req.actor.source !== "local_implicit") {
        const allowedCompanies = req.actor.companyIds ?? [];
        if (!allowedCompanies.includes(companyId)) {
            throw forbidden("User does not have access to this company");
        }
        const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";
        const isSafeMethod = ["GET", "HEAD", "OPTIONS"].includes(method);
        if (!isSafeMethod && !req.actor.isInstanceAdmin && Array.isArray(req.actor.memberships)) {
            const membership = req.actor.memberships.find((item) => item.companyId === companyId);
            if (!membership || membership.status !== "active") {
                throw forbidden("User does not have active company access");
            }
            if (membership.membershipRole === "viewer") {
                throw forbidden("Viewer access is read-only");
            }
        }
    }
}
