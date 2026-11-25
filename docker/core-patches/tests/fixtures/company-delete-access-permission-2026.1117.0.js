    async function assertCompanyPermission(req, companyId, permissionKey) {
        assertCompanyAccess(req, companyId);
        if (req.actor.type === "agent") {
            if (!req.actor.agentId)
                throw forbidden();
            const allowed = await access.hasPermission(companyId, "agent", req.actor.agentId, permissionKey);
            if (!allowed)
                throw forbidden("Permission denied");
            return;
        }
        if (req.actor.type !== "board")
            throw unauthorized();
        if (isLocalImplicit(req))
            return;
        const allowed = await access.canUser(companyId, req.actor.userId, permissionKey);
        if (!allowed)
            throw forbidden("Permission denied");
    }
