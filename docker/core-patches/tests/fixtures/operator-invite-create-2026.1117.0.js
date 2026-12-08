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
    async function assertCanGenerateOpenClawInvitePrompt(req, companyId) {
        assertCompanyAccess(req, companyId);
        if (req.actor.type === "agent") {
            if (!req.actor.agentId)
                throw forbidden("Agent authentication required");
            const actorAgent = await agents.getById(req.actor.agentId);
            if (!actorAgent || actorAgent.companyId !== companyId) {
                throw forbidden("Agent key cannot access another company");
            }
            if (actorAgent.role !== "ceo") {
                throw forbidden("Only CEO agents can generate OpenClaw invite prompts");
            }
            return;
        }
        if (req.actor.type !== "board")
            throw unauthorized();
        if (isLocalImplicit(req))
            return;
        const allowed = await access.canUser(companyId, req.actor.userId, "users:invite");
        if (!allowed)
            throw forbidden("Permission denied");
    }
    async function createCompanyInviteForCompany(input) {
        const normalizedAgentMessage = typeof input.agentMessage === "string"
            ? input.agentMessage.trim() || null
            : null;
        const effectiveHumanRole = input.allowedJoinTypes === "agent"
            ? null
            : input.humanRole ?? "operator";
        if (effectiveHumanRole) {
            // An invitation must not delegate the membership powers its creator lacks.
            const roleGrants = grantsForHumanRole(effectiveHumanRole);
            for (const permissionKey of ["joins:approve", "users:manage_permissions"]) {
                if (roleGrants.some((grant) => grant.permissionKey === permissionKey)) {
                    await assertCompanyPermission(input.req, input.companyId, permissionKey);
                }
            }
        }
        const insertValues = {
            companyId: input.companyId,
            inviteType: "company_join",
            allowedJoinTypes: input.allowedJoinTypes,
            defaultsPayload: mergeInviteDefaults(input.defaultsPayload ?? null, normalizedAgentMessage, effectiveHumanRole),
            expiresAt: companyInviteExpiresAt(),
            invitedByUserId: input.req.actor.userId ?? null
        };
        let token = null;
        let created = null;
        for (let attempt = 0; attempt < INVITE_TOKEN_MAX_RETRIES; attempt += 1) {
            const candidateToken = createInviteToken();
            try {
                const row = await db
                    .insert(invites)
                    .values({
                    ...insertValues,
                    tokenHash: hashToken(candidateToken)
                })
                    .returning()
                    .then((rows) => rows[0]);
                token = candidateToken;
                created = row;
                break;
            }
            catch (error) {
                if (!isInviteTokenHashCollisionError(error)) {
                    throw error;
                }
            }
        }
        if (!token || !created) {
            throw conflict("Failed to generate a unique invite token. Please retry.");
        }
        return { token, created, normalizedAgentMessage };
    }
