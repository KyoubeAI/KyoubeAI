            const contentText = typeof resultRecord?.content === "string"
                ? resultRecord.content
                : JSON.stringify(resultRecord?.data ?? result.result ?? null);
            const structuredContent = resultRecord?.data && typeof resultRecord.data === "object" && !Array.isArray(resultRecord.data)
                ? resultRecord.data
                : undefined;
            res.json({
                jsonrpc: "2.0",
                id,
                result: {
                    content: [{ type: "text", text: contentText }],
                    ...(structuredContent ? { structuredContent } : {}),
                    isError: false,
                },
            });
            return;
