    /**
     * POST /api/plugins/tools/execute
     *
     * Execute a plugin-contributed tool by its namespaced name.
     *
     * This is the primary endpoint used by the agent service to invoke
     * plugin tools during an agent run.
     *
     * Request body:
     * - `tool`: Fully namespaced tool name (e.g., "acme.linear:search-issues")
     * - `parameters`: Parameters matching the tool's declared JSON Schema
     * - `runContext`: Agent run context with agentId, runId, companyId, projectId
     *
     * Response: `ToolExecutionResult`
     * Errors:
     * - 400 if request validation fails
     * - 404 if tool is not found
     * - 501 if tool dispatcher is not configured
     * - 502 if the plugin worker is unavailable or the RPC call fails
     */
    router.post("/plugins/tools/execute", async (req, res) => {
        assertBoardOrAgent(req);
        if (!toolDeps) {
            res.status(501).json({ error: "Plugin tool dispatch is not enabled" });
            return;
        }
        const body = req.body;
        if (!body) {
            res.status(400).json({ error: "Request body is required" });
            return;
        }
        const { tool, parameters, runContext: requestedRunContext } = body;
        // Validate required fields
        if (!tool || typeof tool !== "string") {
            res.status(400).json({ error: '"tool" is required and must be a string' });
            return;
        }
        if (!requestedRunContext || typeof requestedRunContext !== "object") {
            res.status(400).json({ error: '"runContext" is required and must be an object' });
            return;
        }
        if (!requestedRunContext.agentId || !requestedRunContext.runId || !requestedRunContext.companyId) {
            res.status(400).json({
                error: '"runContext" must include agentId, runId, and companyId',
            });
            return;
        }
        const requestedProjectId = requestedRunContext.projectId;
        if (requestedProjectId != null && typeof requestedProjectId !== "string") {
            res.status(400).json({ error: '"runContext.projectId" must be a string when present' });
            return;
        }
        // A run can have no project. Plugins then get an empty projectId, the same
        // value the tool gateway sends, so both paths give plugins one contract.
        const runContext = { ...requestedRunContext, projectId: requestedProjectId ?? "" };
        assertCompanyAccess(req, runContext.companyId);
        const scopeError = await validateToolRunContextScope(runContext);
        if (scopeError) {
            res.status(403).json({ error: scopeError });
            return;
        }
        if (req.actor.type === "agent" && toolGatewayDeps) {
            try {
                const result = await toolGatewayDeps.toolGateway.executePluginTool({
                    actor: {
                        type: "agent",
                        agentId: req.actor.agentId,
                        companyId: req.actor.companyId,
                        runId: req.actor.runId ?? null,
                    },
                    tool,
                    parameters: parameters ?? {},
                    runContext,
                });
                res.json(result);
            }
            catch (err) {
                if (err instanceof ToolGatewayHttpError) {
                    res.status(err.status).json({ error: err.message, reasonCode: err.reasonCode, ...err.details });
                    return;
                }
                const message = err instanceof Error ? err.message : String(err);
                if (message.includes("not running") || message.includes("worker")) {
                    res.status(502).json({ error: message });
                }
                else {
                    res.status(500).json({ error: message });
                }
            }
            return;
        }
        // Verify the tool exists
        const registeredTool = toolDeps.toolDispatcher.getTool(tool);
        if (!registeredTool) {
            res.status(404).json({ error: `Tool "${tool}" not found` });
            return;
        }
        try {
            const result = await toolDeps.toolDispatcher.executeTool(tool, parameters ?? {}, runContext);
            res.json(result);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            // Distinguish between "worker not running" (502) and other errors (500)
            if (message.includes("not running") || message.includes("worker")) {
                res.status(502).json({ error: message });
            }
            else {
                res.status(500).json({ error: message });
            }
        }
    });
