
    async function assertCanMutateCompanySkills(req, companyId, action, resource = {}, database = db) {
        if (req.actor.type === "none") {
            throw unauthorized("Authentication required");
        }
        if (req.actor.type === "agent" && req.actor.companyId !== companyId) {
            throw forbidden("Agent key cannot access another company", { code: "skill_company_boundary_denied" });
        }
        assertCompanyAccess(req, companyId);
        const platformDecision = await accessService(database).decide({
            actor: req.actor,
            action: "skill_config:update",
            resource: { type: "company", companyId },
        });
        // Legacy missing-grant and suggest-change-consent denials are not platform
        // invariants for skills. The company skill policy is the governance layer;
        // authentication, company boundaries, and safety checks still fail closed.
        if (!platformDecision.allowed
            && !["deny_no_grant", "deny_missing_consent", "deny_missing_grant"].includes(platformDecision.reason)) {
            throw forbidden(platformDecision.explanation, {
                code: platformDecision.reason === "deny_company_boundary"
                    ? "skill_company_boundary_denied"
                    : "skill_actor_restricted",
                reason: "platform_invariant",
            });
        }
        const resolvedResource = typeof resource === "function" ? await resource() : await resource;
        const policyDecision = await companySkillPolicyService(database).evaluate({
            companyId,
            principal: await skillPolicyPrincipal(req, companyId, database),
            action,
            resource: resolvedResource,
        });
        if (!policyDecision.allowed) {
            throw forbidden("Skill action denied by company policy", toSkillPolicyDenialResponse(policyDecision));
        }
    }
