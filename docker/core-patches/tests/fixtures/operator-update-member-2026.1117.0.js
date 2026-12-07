    async function updateMember(companyId, memberId, data) {
        return memberAccessTransaction(async (tx) => {
            await tx.execute(sql `
        select ${companyMemberships.id}
        from ${companyMemberships}
        where ${companyMemberships.companyId} = ${companyId}
          and ${companyMemberships.principalType} = 'user'
          and ${companyMemberships.status} = 'active'
          and ${companyMemberships.membershipRole} = 'owner'
        for update
      `);
            const existing = await tx
                .select()
                .from(companyMemberships)
                .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
                .for("update")
                .then((rows) => rows[0] ?? null);
            if (!existing)
                return null;
            const nextMembershipRole = data.membershipRole !== undefined ? data.membershipRole : existing.membershipRole;
            const nextStatus = data.status ?? existing.status;
            if (nextStatus === "active" && (existing.principalType === "agent" || nextMembershipRole !== "viewer")
                && (existing.status !== "active" || existing.principalType === "user" && existing.membershipRole === "viewer"))
                await notifyMuseContactVerification(tx, { companyId, ...(existing.principalType === "user" ? { operatorId: existing.principalId } : { agentId: existing.principalId }) });
            if (existing.principalType === "user" && nextStatus === "active" && nextMembershipRole !== "viewer"
                && (existing.status !== "active" || existing.membershipRole === "viewer")) {
                await notifyChatCompanyAuthorityChange(tx, { companyId });
            }
            if (existing.principalType === "user" &&
                existing.status === "active" &&
                existing.membershipRole === "owner" &&
                (nextStatus !== "active" || nextMembershipRole !== "owner")) {
                const activeOwnerCount = await tx
                    .select({ id: companyMemberships.id })
                    .from(companyMemberships)
                    .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.status, "active"), eq(companyMemberships.membershipRole, "owner")))
                    .then((rows) => rows.length);
                if (activeOwnerCount <= 1) {
                    throw conflict("Cannot remove the last active owner");
                }
            }
            const now = new Date();
            if (existing.principalType === "user" &&
                existing.status !== "suspended" &&
                nextStatus === "suspended") {
                await sweepMemberConnectionAccess(tx, companyId, existing.principalId, now);
            }
            return tx
                .update(companyMemberships)
                .set({
                membershipRole: nextMembershipRole,
                status: nextStatus,
                updatedAt: now,
            })
                .where(eq(companyMemberships.id, existing.id))
                .returning()
                .then((rows) => rows[0] ?? existing);
        });
    }
