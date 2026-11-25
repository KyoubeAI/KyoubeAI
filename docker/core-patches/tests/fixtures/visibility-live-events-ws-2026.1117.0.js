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
        async function visibleEvent(event) {
            if (event.payload.entityType === "case" && (typeof event.payload.entityId !== "string"
                || !(await canActorReadCase(db, context.actor, { id: event.payload.entityId, companyId: event.companyId }))))
                return null;
            if (context.actor.source === "local_implicit") {
                if (event.type === "activity.logged" && event.payload.entityType === "issue") {
                    return { ...event, payload: { ...event.payload,
                            taskIdentityChanged: issueActivityChangesTaskIdentity(event.payload.action, event.payload.details),
                            ...await activityToastIdentity(db, event.companyId, event.payload) } };
                }
                return event;
            }
            if (context.apiKeyId) {
                const active = await db.select({ id: agentApiKeys.id }).from(agentApiKeys)
                    .where(and(eq(agentApiKeys.id, context.apiKeyId), isNull(agentApiKeys.revokedAt))).limit(1);
                if (!active.length)
                    return null;
            }
            else {
                const membership = await db.select({ id: companyMemberships.id }).from(companyMemberships)
                    .where(and(eq(companyMemberships.companyId, context.companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, context.actorId), eq(companyMemberships.status, "active"))).limit(1);
                const admin = context.actor.source !== "cloud_tenant" && await db.select({ id: instanceUserRoles.id }).from(instanceUserRoles)
                    .where(and(eq(instanceUserRoles.userId, context.actorId), eq(instanceUserRoles.role, "instance_admin"))).limit(1).then(rows => rows.length > 0);
                if (!membership.length && !admin)
                    return null;
            }
            const payload = event.payload;
            const issueId = typeof payload.issueId === "string" ? payload.issueId
                : payload.entityType === "issue" && typeof payload.entityId === "string" ? payload.entityId : null;
            const runId = typeof payload.runId === "string" ? payload.runId
                : payload.entityType === "heartbeat_run" && typeof payload.entityId === "string" ? payload.entityId : null;
            if (event.type === "heartbeat.run.event" || event.type === "heartbeat.run.log") {
                const decision = await access.decide({ actor: context.actor, action: "company_scope:read",
                    resource: { type: "company", companyId: event.companyId } });
                if (!decision.allowed)
                    return null;
            }
            const readBindings = [];
            if (issueId) {
                readBindings.push({ companyId: event.companyId, scopeKind: "issue", issueId });
            }
            if (runId) {
                const [run] = await db.select({
                    companyId: heartbeatRuns.companyId,
                    scopeKind: heartbeatRuns.scopeKind,
                    issueId: heartbeatRuns.issueId,
                }).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, event.companyId)));
                if (!run)
                    return null;
                readBindings.push(run);
            }
            if ((await getHeartbeatRunReadDecisions(db, access, context.actor, readBindings)).some(allowed => !allowed))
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
            if (event.type.startsWith("heartbeat.run."))
                return runId ? event : null;
            if (event.type === "agent.session.goal.changed")
                return issueId ? event : null;
            // Company-wide invalidations carry no task-derived content. Authorized
            // clients obtain details through viewer-filtered HTTP reads.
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
                        // The task read check above authorizes attribution, but not arbitrary details.
                        ...(issueId ? await activityToastIdentity(db, event.companyId, payload) : {}),
                    } };
            if (event.type === "agent.status")
                return { ...event, payload: { agentId: payload.agentId, status: payload.status } };
            if (event.type === "agent.runtime_state.updated")
                return { ...event, payload: { agentId: payload.agentId } };
            if (event.type === "external_object.updated")
                return { ...event, payload: { externalObjectId: payload.externalObjectId } };
            if (event.type.startsWith("plugin."))
                return event;
            return null;
        }
        const delivery = createLiveEventDelivery({ socket, authorize: async (event) => {
                const visible = await visibleEvent(event);
                if (!visible || visible.type !== "heartbeat.run.event")
                    return visible;
                const payload = visible.payload.payload;
                if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("prpEvent" in payload))
                    return visible;
                return redactRunEvent(visible);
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
