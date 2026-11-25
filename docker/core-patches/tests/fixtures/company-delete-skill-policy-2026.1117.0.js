    async function assertCanAdministerPolicy(req, companyId) {
        assertSkillPolicyCompanyAccess(req, companyId);
        if (req.actor.type === "board") {
            if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin)
                return;
            if (await access.canUser(companyId, req.actor.userId, "users:manage_permissions"))
                return;
        }
        else if (req.actor.type === "agent"
            && req.actor.agentId
            && await access.hasPermission(companyId, "agent", req.actor.agentId, "users:manage_permissions")) {
            return;
        }
        throw forbidden("Skill policy administration authority required", {
            code: "skill_policy_admin_required",
            remediation: "Ask a company administrator to manage the skill policy.",
        });
    }
