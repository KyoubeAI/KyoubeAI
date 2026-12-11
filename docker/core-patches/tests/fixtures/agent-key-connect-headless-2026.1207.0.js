
            const authz = authorizationService(tx);
            const createDecision = await authz.decide({
                actor: req.actor,
                action: "agents:create",
                resource: { type: "company", companyId },
            });
            if (!createDecision.allowed) {
                throw forbidden(createDecision.explanation ?? "Missing permission: agents:create", { code: "forbidden", reason: createDecision.reason });
            }
            const targetLower = trimmedName.toLowerCase();
            const existingAgents = await tx
                .select()
                .from(agents)
                .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));
            let agent = existingAgents.find((a) => a.name.trim().toLowerCase() === targetLower ||
                deriveAgentUrlKey(a.name, a.id).toLowerCase() === targetLower);
            if (agent) {
                if (agent.status === "pending_approval") {
                    throw conflict("Agent is pending board approval and cannot receive an API key until approved.", { code: "board_approval_required" });
                }
                const configureDecision = await authz.decide({
                    actor: req.actor,
                    action: "agent_config:update",
                    resource: { type: "agent", companyId, agentId: agent.id },
                });
                if (!configureDecision.allowed) {
                    throw forbidden(configureDecision.explanation ??
                        "Missing permission to manage the target agent", { code: "forbidden", reason: configureDecision.reason });
                }
            }
            else {
                if (company.requireBoardApprovalForNewAgents) {
                    throw conflict("Direct agent creation requires board approval. Use POST /api/companies/:companyId/agent-hires to create a pending hire approval.", { code: "board_approval_required" });
                }
                agent = await createHeadlessAgentInTransaction(tx, {
                    companyId,
                    name: trimmedName,
                    role: normalizeAgentRole(input.role),
                    createdByUserId: req.actor.userId ?? null,
                });
            }
            const rawToken = createHeadlessAgentToken();
            const keyHash = hashAgentToken(rawToken);
            const responsibleUserId = req.actor.userId && req.actor.userId !== "local-board"
                ? req.actor.userId
                : company.defaultResponsibleUserId ?? "local-board";
            const keyName = `cli-${trimmedName}-${new Date().toISOString().replaceAll(":", "-")}`;
            const expiresAt = input.ttlSec !== undefined ? new Date(Date.now() + input.ttlSec * 1000) : null;
            const [keyRow] = await tx
                .insert(agentApiKeys)
                .values({
                agentId: agent.id,
                companyId,
                name: keyName,
                keyHash,
                responsibleUserId,
                expiresAt,
            })
                .returning();
