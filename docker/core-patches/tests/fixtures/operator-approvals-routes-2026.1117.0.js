    router.post("/approvals/:id/approve", validate(resolveApprovalSchema), async (req, res) => {
        assertBoard(req);
        const id = req.params.id;
        if (!(await requireApprovalAccess(req, id))) {
            res.status(404).json({ error: "Approval not found" });
            return;
        }
    router.post("/approvals/:id/reject", validate(resolveApprovalSchema), async (req, res) => {
        assertBoard(req);
        const id = req.params.id;
        if (!(await requireApprovalAccess(req, id))) {
            res.status(404).json({ error: "Approval not found" });
            return;
        }
