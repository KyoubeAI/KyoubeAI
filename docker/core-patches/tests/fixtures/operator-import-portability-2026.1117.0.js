
        if (options?.assertCanCreateAgents && plan.preview.plan.agentPlans.some((entry) => entry.action === "create")) {
            await options.assertCanCreateAgents();
        }
        if (mode === "agent_safe"
            && (plan.preview.plan.companyAction === "update"
                || plan.preview.plan.agentPlans.some((entry) => entry.action === "update")
                || plan.preview.plan.projectPlans.some((entry) => entry.action === "update"))) {
            throw unprocessable("Safe import routes only allow create or skip actions.");
        }
