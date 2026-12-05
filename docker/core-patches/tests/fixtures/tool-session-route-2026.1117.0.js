
    router.post("/tool-gateway/sessions", async (req, res) => {
        try {
            assertBoardOrAgent(req);
            const actor = getActorInfo(req);
            const body = (req.body ?? {});
            const companyId = req.actor.type === "agent" ? req.actor.companyId : body.companyId;
            const agentId = req.actor.type === "agent" ? req.actor.agentId : body.agentId;
            const runId = req.actor.type === "agent" ? (req.actor.runId ?? body.runId) : body.runId;
            if (!companyId || !agentId || !runId) {
                res.status(400).json({ error: "companyId, agentId, and runId are required" });
                return;
            }
            assertCompanyAccess(req, companyId);
            const session = await toolGateway.createSession({
                companyId,
                agentId,
                runId,
                issueId: body.issueId ?? null,
                projectId: body.projectId ?? null,
                ttlMs: body.ttlMs,
                actorType: actor.actorType,
                actorId: actor.actorId,
            });
            res.status(201).json({
                sessionId: session.id,
                token: session.token,
                expiresAt: session.expiresAt.toISOString(),
                toolsUrl: "/api/tool-gateway/tools",
                callUrl: "/api/tool-gateway/tools/call",
            });
        }
        catch (err) {
            sendGatewayError(res, err);
        }
    });
