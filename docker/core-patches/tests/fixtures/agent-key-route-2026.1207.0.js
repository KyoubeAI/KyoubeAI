
    router.post("/agents/:id/keys", validate(createAgentKeySchema), async (req, res) => {
        assertBoard(req);
        assertBoardKeyCanManageAgentKeys(req);
        const id = req.params.id;
        const agent = await getAccessibleAgent(req, res, id);
        if (!agent) {
            return;
        }
        const key = await svc.createApiKey(id, req.body.name, req.body.scope, {
            responsibleUserId: req.actor.userId ?? null,
        });
        await logActivity(db, {
            companyId: agent.companyId,
            actorType: "user",
            actorId: req.actor.userId ?? "board",
            action: "agent.key_created",
            entityType: "agent",
            entityId: agent.id,
            details: {
                keyId: key.id,
                name: key.name,
                scope: key.scope,
                responsibleUserId: key.responsibleUserId,
            },
        });
        res.status(201).json(key);
    });
