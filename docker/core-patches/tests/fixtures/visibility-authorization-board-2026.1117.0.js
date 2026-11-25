            if (input.actor.source === "cloud_tenant" && input.actor.userId) {
                const membership = await getActiveMembership(companyId, "user", input.actor.userId);
                if (membership) {
                    if (input.action === "agent:read" ||
                        input.action === "company_scope:read" ||
                        input.action === "decision_queue:read" ||
                        input.action === "issue:read" ||
                        input.action === "project:read") {
                        return allow({
                            action: input.action,
                            reason: "allow_company_member",
                            explanation: "Allowed by active cloud tenant company membership.",
                        });
                    }
                    if ((input.action === "issue:comment" ||
                        input.action === "issue:mutate" ||
                        input.action === "decision_queue:manage" ||
                        input.action === "decision_triage:manage") &&
                        membership.membershipRole !== "viewer") {
                        return allow({
                            action: input.action,
                            reason: "allow_company_member",
                            explanation: "Allowed by active cloud tenant company membership.",
                        });
                    }
                }
            }
            if (!input.actor.userId) {
                return deny({
                    action: input.action,
                    reason: "deny_unauthenticated",
                    explanation: "Board user id is required.",
                });
            }
            if (isConnectionManagementAction(input.action) && input.resource.type === "connection_management") {
                const membership = await getActiveMembership(companyId, "user", input.actor.userId);
                if (!membership || (!input.resource.readOnly && input.action !== "connections:read" && membership.membershipRole === "viewer")) {
                    return deny({ action: input.action, reason: "deny_missing_membership", explanation: "Connection management requires an active, eligible company membership." });
                }
                if (input.resource.readOnly || input.action === "connections:read") {
                    return allow({ action: input.action, reason: "allow_company_member", explanation: "Management metadata is visible to active company members, subject to resource visibility." });
                }
                if (input.resource.selfServiceUserId === input.actor.userId &&
                    ["connections:read", "connections:configure", "connections:profiles"].includes(input.action)) {
                    return allow({ action: input.action, reason: "allow_self", explanation: "Allowed by personal account or connection creator authority." });
                }
                if (input.action === "connections:profiles" && input.resource.selfServiceAgentInstalls) {
                    return decidePrincipalGrant({ companyId, principalType: "user", principalId: input.actor.userId,
                        action: input.action, permissionKey: "agents:configure", scope: input.scope });
                }
                const userPermission = input.action === "connections:gateway" ? "tools:admin"
                    : input.action === "connections:profiles" && input.resource.operation.includes("/delegations") ? "tools:manage_connections"
                        : permissionKey;
                const granted = await decidePrincipalGrant({ companyId, principalType: "user", principalId: input.actor.userId,
                    action: input.action, permissionKey: userPermission, scope: input.scope });
                // Existing human setup tests are available to connection managers. The
                // acting agent still needs tools:use and normal execution policy.
                if (!granted.allowed && granted.reason === "deny_missing_grant" && input.action === "connections:test") {
                    return decidePrincipalGrant({ companyId, principalType: "user", principalId: input.actor.userId,
                        action: input.action, permissionKey: "tools:manage_connections", scope: input.scope });
                }
                if (!granted.allowed && granted.reason === "deny_missing_grant" && input.action === "connections:profiles" &&
                    ["owner", "admin"].includes(membership.membershipRole ?? "")) {
                    return decidePrincipalGrant({ companyId, principalType: "user", principalId: input.actor.userId,
                        action: input.action, permissionKey: "tools:admin", scope: input.scope });
                }
                return granted;
            }
            if (taskAssignmentAction) {
                if (!(await assignmentTargetIsInCompany(input.resource))) {
                    return deny({
                        action: input.action,
                        reason: "deny_company_boundary",
                        explanation: "Task assignment target agent is not active in the target company.",
                    });
                }
                const policyEffect = await requestedAssignmentPolicy();
                taskAssignmentPolicyEffect = policyEffect;
                const policyDeny = await denyForAssignmentPolicyIfNeeded(policyEffect);
                if (policyDeny)
                    return policyDeny;
                const membership = await getActiveMembership(companyId, "user", input.actor.userId);
                if (policyEffect.kind === "none" && membership && membership.membershipRole !== "viewer") {
                    return allow({
                        action: input.action,
                        reason: "allow_simple_company_member",
                        explanation: "Allowed by simple mode company-wide task assignment default.",
                    });
                }
            }
