        await assertCompanyPermission(req, companyId, "joins:approve");
        const existing = await db
            .select()
            .from(joinRequests)
            .where(and(eq(joinRequests.companyId, companyId), eq(joinRequests.id, requestId)))
            .then((rows) => rows[0] ?? null);
        if (!existing)
            throw notFound("Join request not found");
        if (existing.status !== "pending_approval")
            throw conflict("Join request is not pending");
        const invite = await db
            .select()
            .from(invites)
            .where(eq(invites.id, existing.inviteId))
            .then((rows) => rows[0] ?? null);
        if (!invite)
            throw notFound("Invite not found");
        let createdAgentId = existing.createdAgentId ?? null;
        if (existing.requestType === "human") {
            if (!existing.requestingUserId)
                throw conflict("Join request missing user identity");
            const membershipRole = resolveHumanInviteRole(invite.defaultsPayload);
            await access.ensureMembership(companyId, "user", existing.requestingUserId, membershipRole, "active");
            const grants = humanJoinGrantsFromDefaults(invite.defaultsPayload, membershipRole);
            await access.setPrincipalGrants(companyId, "user", existing.requestingUserId, grants, req.actor.userId ?? null);
        }
        else {
            assertLegacyAgentInviteAdapterType(existing.adapterType);
            const existingAgents = await agents.list(companyId);
            const managerId = resolveJoinRequestAgentManagerId(existingAgents);
            if (!managerId) {
                throw conflict("Join request cannot be approved because this company has no active CEO");
            }
            const agentName = deduplicateAgentName(existing.agentName ?? "New Agent", existingAgents.map((a) => ({
                id: a.id,
                name: a.name,
                status: a.status
            })));
            const created = await agentsLifecycle.requestHire(companyId, {
                name: agentName,
                role: "general",
                title: null,
                status: "idle",
                reportsTo: managerId,
                capabilities: existing.capabilities ?? null,
                adapterType: existing.adapterType ?? "process",
                adapterConfig: existing.agentDefaultsPayload &&
                    typeof existing.agentDefaultsPayload === "object"
                    ? existing.agentDefaultsPayload
                    : {},
                runtimeConfig: {},
                budgetMonthlyCents: 0,
                spentMonthlyCents: 0,
                permissions: {},
                lastHeartbeatAt: null,
                metadata: null
            });
            createdAgentId = created.id;
            await access.ensureMembership(companyId, "agent", created.id, "member", "active");
            const grants = agentJoinGrantsFromDefaults(invite.defaultsPayload, created.id);
            await access.setPrincipalGrants(companyId, "agent", created.id, grants, req.actor.userId ?? null);
        }
