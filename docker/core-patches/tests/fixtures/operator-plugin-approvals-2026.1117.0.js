            async decide(params) {
                const companyId = ensureCompanyId(params.companyId);
                await ensurePluginAvailableForCompany(companyId);
                const existing = await approvalSvc.getById(params.approvalId);
                if (!existing || existing.companyId !== companyId) {
                    throw new Error(`Approval "${params.approvalId}" not found`);
                }
                // Deciding an approval is a board-user action (the web app's approval
                // decision routes are board-only). Re-verify active membership at apply
                // time; never trust the plugin-supplied identity.
                if (!params.actorUserId) {
                    throw new Error("actorUserId is required to decide an approval on behalf of a board user");
                }
                await requireActiveHumanMember(companyId, params.actorUserId);
                const { approval, applied } = params.action === "approve"
                    ? await approvalSvc.approve(params.approvalId, params.actorUserId, params.decisionNote ?? null)
                    : await approvalSvc.reject(params.approvalId, params.actorUserId, params.decisionNote ?? null);
