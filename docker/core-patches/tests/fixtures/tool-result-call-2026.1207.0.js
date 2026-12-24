        if (body.method === "tools/call") {
            const params = body.params ?? {};
            const name = typeof params.name === "string" ? params.name : "";
            if (!name) {
                res.status(400).json({ jsonrpc: "2.0", id, error: { code: -32602, message: "params.name is required" } });
                return;
            }
            const contextMethods = {
                paperclip_list_resources: "resources/list",
                paperclip_read_resource: "resources/read",
                paperclip_list_prompts: "prompts/list",
                paperclip_get_prompt: "prompts/get",
            };
            const contextMethod = contextMethods[name];
            if (contextMethod) {
                const result = await cancellableRequest(req, res, (signal) => toolGateway.executeContextForNamedGateway({
                    ...locator,
                    bearerToken: token,
                    method: contextMethod,
                    params: (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments))
                        ? params.arguments
                        : {},
                    callerHeaders: headers,
                    signal,
                }));
                res.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false } });
                return;
            }
            const result = await cancellableRequest(req, res, (signal) => toolGateway.executeTool({
                signal,
                sessionToken: token,
                gatewayId: locator.gatewayId ?? null,
                gatewayPublicId: locator.gatewayPublicId ?? null,
                tool: name,
                parameters: params.arguments ?? {},
                callerHeaders: req.headers,
            }));
            const resultRecord = result.result && typeof result.result === "object" && !Array.isArray(result.result)
                ? result.result
                : null;
            const contentText = typeof resultRecord?.content === "string"
                ? resultRecord.content
                : JSON.stringify(resultRecord?.data ?? result.result ?? null);
            res.json({
                jsonrpc: "2.0",
                id,
                result: {
                    content: [{ type: "text", text: contentText }],
                    structuredContent: resultRecord?.data ?? null,
                    isError: false,
                },
            });
            return;
        }
