function pickTextFiles(files) {
    const out = {};
    for (const [filePath, content] of Object.entries(files)) {
        if (typeof content === "string") {
            out[filePath] = content;
        }
    }
    return out;
}
            const importedSkills = include.skills || include.agents
                ? await companySkills.importPackageFiles(targetCompany.id, pickTextFiles(plan.source.files), {
                    onConflict: resolveSkillConflictStrategy(mode, plan.collisionStrategy),
                })
                : [];
