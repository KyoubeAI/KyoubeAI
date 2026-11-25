    router.patch("/companies/:companyId/members/:memberId/role-and-grants", validate(updateCompanyMemberWithPermissionsSchema), async (req, res) => {
        const companyId = req.params.companyId;
        const memberId = req.params.memberId;
        await assertCompanyPermission(req, companyId, "users:manage_permissions");
        const memberToUpdate = await access.getMemberById(companyId, memberId);
        if (!memberToUpdate)
            throw notFound("Member not found");
        await assertCanManageCompanyMember(req, access, companyId, memberToUpdate);
