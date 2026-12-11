
                const authActor = {
                    type: "board",
                    userId,
                    isInstanceAdmin: access.isInstanceAdmin,
                    companyIds: access.companyIds,
                    memberships: access.memberships,
                    source: "session",
                };
                const authz = authorizationService(tx);
                const createDecision = await authz.decide({
                    actor: authActor,
                    action: "agents:create",
                    resource: { type: "company", companyId: targetCompanyId },
                });
                if (!createDecision.allowed) {
                    throw forbidden(createDecision.explanation ?? "Missing permission: agents:create", { code: "forbidden", reason: createDecision.reason });
                }
                const existingCompanyAgents = await tx
                    .select()
                    .from(agents)
                    .where(and(eq(agents.companyId, targetCompanyId), ne(agents.status, "terminated")));
                const lowerTarget = requestedName.toLowerCase();
                let agent = existingCompanyAgents.find((row) => row.name.trim().toLowerCase() === lowerTarget ||
                    deriveAgentUrlKey(row.name, row.id).toLowerCase() === lowerTarget);
                if (agent) {
                    if (agent.status === "pending_approval") {
                        throw conflict("Agent is pending board approval and cannot receive an API key until approved.", { code: "board_approval_required" });
                    }
                    const configureDecision = await authz.decide({
                        actor: authActor,
                        action: "agent_config:update",
                        resource: { type: "agent", companyId: targetCompanyId, agentId: agent.id },
                    });
                    if (!configureDecision.allowed) {
                        throw forbidden(configureDecision.explanation ??
                            "Missing permission to manage the target agent", { code: "forbidden", reason: configureDecision.reason });
                    }
                }
                else {
                    if (targetCompany.requireBoardApprovalForNewAgents) {
                        throw conflict("Direct agent creation requires board approval. Use POST /api/companies/:companyId/agent-hires to create a pending hire approval.", { code: "board_approval_required" });
                    }
                    agent = await createHeadlessAgentInTransaction(tx, {
                        companyId: targetCompanyId,
                        name: requestedName,
                        role: normalizeAgentRole(challenge.requestedAgentRole),
                        createdByUserId: userId,
                    });
                }
                const [createdAgentKey] = await tx
                    .insert(agentApiKeys)
                    .values({
                    agentId: agent.id,
                    companyId: targetCompanyId,
                    name: challenge.pendingKeyName,
                    keyHash: challenge.pendingKeyHash,
                    responsibleUserId: userId,
                })
                    .returning();
