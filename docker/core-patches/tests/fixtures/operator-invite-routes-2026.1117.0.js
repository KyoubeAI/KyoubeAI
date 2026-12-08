    router.post("/companies/:companyId/invites", validate(createCompanyInviteSchema), async (req, res) => {
        const companyId = req.params.companyId;
        await assertCompanyPermission(req, companyId, "users:invite");
        const { token, created, normalizedAgentMessage } = await createCompanyInviteForCompany({
            req,
            companyId,
            allowedJoinTypes: req.body.allowedJoinTypes,
            humanRole: req.body.humanRole ?? null,
            defaultsPayload: req.body.defaultsPayload ?? null,
            agentMessage: req.body.agentMessage ?? null
        });
        await logActivity(db, {
            companyId,
            actorType: req.actor.type === "agent" ? "agent" : "user",
            actorId: req.actor.type === "agent"
                ? req.actor.agentId ?? "unknown-agent"
                : req.actor.userId ?? "board",
            action: "invite.created",
            entityType: "invite",
            entityId: created.id,
            details: {
                inviteType: created.inviteType,
                allowedJoinTypes: created.allowedJoinTypes,
                expiresAt: created.expiresAt.toISOString(),
                humanRole: extractInviteHumanRole(created),
                hasAgentMessage: Boolean(normalizedAgentMessage)
            }
        });
        const companyBranding = await getInviteCompanyBranding(created.companyId, token);
        const inviteSummary = toInviteSummaryResponse(req, token, created, companyBranding, opts.authPublicBaseUrl);
        res.status(201).json({
            ...created,
            token,
            invitePath: inviteSummary.invitePath,
            inviteUrl: inviteSummary.inviteUrl,
            companyName: companyBranding.name,
            onboardingTextPath: inviteSummary.onboardingTextPath,
            onboardingTextUrl: inviteSummary.onboardingTextUrl,
            inviteMessage: inviteSummary.inviteMessage
        });
    });
    router.post("/companies/:companyId/openclaw/invite-prompt", validate(createOpenClawInvitePromptSchema), async (req, res) => {
        const companyId = req.params.companyId;
        await assertCanGenerateOpenClawInvitePrompt(req, companyId);
        const { token, created, normalizedAgentMessage } = await createCompanyInviteForCompany({
            req,
            companyId,
            allowedJoinTypes: "agent",
            humanRole: null,
            defaultsPayload: null,
            agentMessage: req.body.agentMessage ?? null
        });
        await logActivity(db, {
            companyId,
            actorType: req.actor.type === "agent" ? "agent" : "user",
            actorId: req.actor.type === "agent"
                ? req.actor.agentId ?? "unknown-agent"
                : req.actor.userId ?? "board",
            action: "invite.openclaw_prompt_created",
            entityType: "invite",
            entityId: created.id,
            details: {
                inviteType: created.inviteType,
                allowedJoinTypes: created.allowedJoinTypes,
                expiresAt: created.expiresAt.toISOString(),
                hasAgentMessage: Boolean(normalizedAgentMessage)
            }
        });
        const companyBranding = await getInviteCompanyBranding(created.companyId, token);
        const inviteSummary = toInviteSummaryResponse(req, token, created, companyBranding, opts.authPublicBaseUrl);
        res.status(201).json({
            ...created,
            token,
            invitePath: inviteSummary.invitePath,
            inviteUrl: inviteSummary.inviteUrl,
            companyName: companyBranding.name,
            onboardingTextPath: inviteSummary.onboardingTextPath,
            onboardingTextUrl: inviteSummary.onboardingTextUrl,
            inviteMessage: inviteSummary.inviteMessage
        });
    });
