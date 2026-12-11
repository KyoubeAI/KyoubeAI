    const pingInterval = setInterval(() => {
        for (const socket of wss.clients) {
            if (!aliveByClient.get(socket)) {
                socket.terminate();
                continue;
            }
            aliveByClient.set(socket, false);
            socket.ping();
        }
    }, 30000);
    wss.on("connection", (socket, req) => {
        const context = req.paperclipUpgradeContext;
        if (!context) {
            socket.close(1008, "missing context");
            return;
        }
        const access = authorizationService(db);
        async function visibleEvent(event, reads) {
            if (event.payload.entityType === "case" && (typeof event.payload.entityId !== "string"
                || !(await canActorReadCase(db, context.actor, { id: event.payload.entityId, companyId: event.companyId }))))
                return null;
            if (context.actor.source === "local_implicit") {
                if (event.type === "activity.logged" && event.payload.entityType === "issue") {
                    const identity = await readActivityIdentity(event);
                    const details = event.payload.details && typeof event.payload.details === "object" && !Array.isArray(event.payload.details)
                        ? event.payload.details : {};
                    return { ...event, payload: { ...event.payload,
                            ...(event.payload.action === "issue.comment_added" ? { details: { ...details,
                                    changes: undefined,
                                    issueTitle: "issueTitle" in identity ? identity.issueTitle : undefined,
                                    bodySnippet: "notificationDetails" in identity ? identity.notificationDetails?.bodySnippet : undefined } } : {}),
                            taskIdentityChanged: issueActivityChangesTaskIdentity(event.payload.action, event.payload.details),
                            ...identity,
                            ...await recentSubtaskParents(db, context.actor, event.companyId, event.payload, reads) } };
                }
                if (event.type === "heartbeat.run.status" || event.type === "heartbeat.run.queued") {
                    return { ...event, payload: { ...event.payload,
                            ...await recentSubtaskParents(db, context.actor, event.companyId, event.payload, reads) } };
                }
                return event;
            }
            const principalActive = await sharedDeliveryRead(reads, "principal", async () => {
                if (context.apiKeyId) {
                    const active = await db.select({ id: agentApiKeys.id }).from(agentApiKeys)
                        .where(and(eq(agentApiKeys.id, context.apiKeyId), isNull(agentApiKeys.revokedAt))).limit(1);
                    return active.length > 0;
                }
                const membership = await db.select({ id: companyMemberships.id }).from(companyMemberships)
                    .where(and(eq(companyMemberships.companyId, context.companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, context.actorId), eq(companyMemberships.status, "active"))).limit(1);
                const admin = context.actor.source !== "cloud_tenant" && await db.select({ id: instanceUserRoles.id }).from(instanceUserRoles)
                    .where(and(eq(instanceUserRoles.userId, context.actorId), eq(instanceUserRoles.role, "instance_admin"))).limit(1).then(rows => rows.length > 0);
                return membership.length > 0 || admin;
            });
            if (!principalActive)
                return null;
            const payload = event.payload;
            const issueId = typeof payload.issueId === "string" ? payload.issueId
                : payload.entityType === "issue" && typeof payload.entityId === "string" ? payload.entityId : null;
            const runId = typeof payload.runId === "string" ? payload.runId
                : payload.entityType === "heartbeat_run" && typeof payload.entityId === "string" ? payload.entityId : null;
            if (event.type === "heartbeat.run.event" || event.type === "heartbeat.run.log" || event.type === "heartbeat.run.tool_progress") {
                const allowed = await sharedDeliveryRead(reads, "transcript-scope", async () => (await access.decide({
                    actor: context.actor, action: "company_scope:read",
                    resource: { type: "company", companyId: event.companyId }
                })).allowed);
                if (!allowed)
                    return null;
            }
            const readBindings = [];
            let navigationTask;
            if (issueId) {
                readBindings.push({ companyId: event.companyId, scopeKind: "issue", issueId });
            }
            if (runId) {
                const run = await sharedDeliveryRead(reads, `run:${runId}`, async () => (await db.select({
                    companyId: heartbeatRuns.companyId,
                    scopeKind: heartbeatRuns.scopeKind,
                    issueId: heartbeatRuns.issueId,
                    // Reuse this narrow binding for navigation hints after authorization.
                    parentId: issues.parentId,
                }).from(heartbeatRuns).leftJoin(issues, and(eq(issues.id, heartbeatRuns.issueId), eq(issues.companyId, heartbeatRuns.companyId)))
                    .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, event.companyId))))[0]);
                if (!run)
                    return null;
                readBindings.push(run);
                if (run.issueId)
                    navigationTask = { id: run.issueId, parentId: run.parentId };
            }
            if (!(await sharedDeliveryRead(reads, `read:${issueId ?? ""}:${runId ?? ""}`, async () => (await getHeartbeatRunReadDecisions(db, access, context.actor, readBindings)).every(Boolean))))
                return null;
            if (["company_skill", "company_skill_source"].includes(String(payload.entityType)) && typeof payload.entityId === "string") {
                try {
                    const skills = skillAccessService(db, context.actor);
                    if (payload.entityType === "company_skill")
                        await skills.assertSkill(event.companyId, payload.entityId);
                    else
                        await skills.assertSource(event.companyId, payload.entityId);
                }
                catch {
                    return null;
                }
            }
            if (payload.entityType === "project" && typeof payload.entityId === "string") {
                const [project] = await db.select({ id: projects.id }).from(projects)
                    .where(and(eq(projects.id, payload.entityId), eq(projects.companyId, event.companyId))).limit(1);
                if (!project || !(await access.decide({ actor: context.actor, action: "project:read",
                    resource: { type: "project", companyId: event.companyId, projectId: project.id } })).allowed)
                    return null;
            }
            if (event.type.startsWith("heartbeat.run.")) {
                if (!runId)
                    return null;
                return event.type === "heartbeat.run.status" || event.type === "heartbeat.run.queued"
                    ? { ...event, payload: { ...event.payload, ...await recentSubtaskParents(db, context.actor, event.companyId, payload, reads, navigationTask) } }
                    : event;
            }
            if (event.type === "agent.session.goal.changed")
                return issueId ? event : null;
            if (event.type === "activity.logged")
                return { ...event, payload: {
                        action: payload.action, entityType: payload.entityType, entityId: payload.entityId,
                        // A handoff can attach the first case to a task. Its already-authorized
                        // task identity lets an empty cases panel refresh without exposing content.
                        ...(payload.entityType === "case" && String(payload.action).startsWith("case.handoff_") && issueId ? { issueId } : {}),
                        // A closed boolean derived from details, so task pickers can tell a
                        // created, deleted, hidden or renamed task from routine progress.
                        ...(payload.entityType === "issue"
                            ? { taskIdentityChanged: issueActivityChangesTaskIdentity(payload.action, payload.details) }
                            : {}),
                        ...(issueId ? await readActivityIdentity(event) : {}),
                        ...await recentSubtaskParents(db, context.actor, event.companyId, payload, reads),
                    } };
            if (event.type === "agent.status")
                return { ...event, payload: { agentId: payload.agentId, status: payload.status } };
            if (event.type === "agent.runtime_state.updated")
                return { ...event, payload: { agentId: payload.agentId } };
            if (event.type === "external_object.updated")
                return { ...event, payload: { externalObjectId: payload.externalObjectId } };
            // Only the id: reading the checklist itself goes through the board-only API.
            if (event.type === "agent_setup_progress.updated")
                return { ...event, payload: { progressId: payload.progressId } };
            // Safe, content-free gate status notification (no private issue titles/ids);
            // the browser refetches `/api/companies/:companyId/cloud-inference/status`.
            if (event.type === "cloud_trial.status.updated") {
                return {
                    ...event,
                    payload: {
                        ...(typeof payload.status === "string" ? { status: payload.status } : {}),
                        ...(payload.gateReason === null || typeof payload.gateReason === "string"
                            ? { gateReason: payload.gateReason }
                            : {}),
                        ...(typeof payload.llmBlocked === "boolean" ? { llmBlocked: payload.llmBlocked } : {}),
                        ...(typeof payload.heldIssueCount === "number" ? { heldIssueCount: payload.heldIssueCount } : {}),
                        ...(typeof payload.migratedCount === "number" ? { migratedCount: payload.migratedCount } : {}),
                    },
                };
            }
            if (event.type.startsWith("plugin."))
                return event;
            return null;
        }
        const delivery = createLiveEventDelivery({ socket, authorize: async (event, reads) => {
                const visible = await visibleEvent(event, reads);
                if (!visible || visible.type !== "heartbeat.run.event")
                    return visible;
                const payload = visible.payload.payload;
                if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("prpEvent" in payload))
                    return visible;
                return redactRunEvent(visible, reads);
            },
            decorate: async (visible) => {
                let toastEligible = false;
                try {
                    toastEligible = await taskToastEligible(db, visible, context.actor.type === "board" ? context.actor.userId ?? null : null);
                }
                catch (err) {
                    logger.warn({ err, companyId: context.companyId }, "task toast eligibility failed");
                }
                return { ...visible, toastEligible };
            },
            onError: err => logger.warn({ err, companyId: context.companyId }, "live event authorization failed"),
        });
        const unsubscribe = subscribeCompanyLiveEvents(context.companyId, event => delivery.enqueue(event));
        const unsubscribeInvalidation = opts.subscribeInvalidation?.(context.companyId, delivery.requestResync);
        socket.on("message", (data, isBinary) => {
            if (isBinary) {
                socket.close(1003, "text messages required");
                return;
            }
            delivery.receive(data.toString());
        });
        cleanupByClient.set(socket, () => { unsubscribe(); unsubscribeInvalidation?.(); delivery.dispose(); });
        aliveByClient.set(socket, true);
        socket.on("pong", () => {
            aliveByClient.set(socket, true);
        });
        socket.on("close", () => {
            const cleanup = cleanupByClient.get(socket);
            if (cleanup)
                cleanup();
            cleanupByClient.delete(socket);
            aliveByClient.delete(socket);
        });
        socket.on("error", (err) => {
            logger.warn({ err, companyId: context.companyId }, "live websocket client error");
        });
    });
