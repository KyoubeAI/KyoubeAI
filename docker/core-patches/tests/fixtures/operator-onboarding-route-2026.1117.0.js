    router.post("/companies/:companyId/onboarding-seed", validate(applyOnboardingSeedSchema), async (req, res) => {
        const companyId = req.params.companyId;
        assertCompanyAccess(req, companyId);
        // The audit entry is written inside `apply`'s own transaction, so it
        // commits with the seed or not at all. A logging failure therefore rolls
        // the seed back and surfaces as a 500 — which is the *recoverable*
        // outcome, because Cloud's retry then finds no stored revision, re-applies
        // and re-logs. Handling it here instead, as this route used to, could only
        // pick which half to lose: 500 and the retry reports `changed: false` and
        // never logs; 200 and Cloud stops retrying with the entry still absent.
        const result = await svc.apply(companyId, req.body, getActorInfo(req));
        res.status(200).json({
            companyId,
            revision: result.revision,
            applied: true,
            changed: result.changed,
            goalId: result.goalId,
            agentId: result.agentId,
            issueId: result.issueId,
        });
    });
