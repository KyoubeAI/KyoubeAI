function normalizePackageFileMap(files) {
    const out = {};
    for (const [rawPath, content] of Object.entries(files)) {
        const nextPath = normalizePortablePath(rawPath);
        if (!nextPath)
            continue;
        out[nextPath] = content;
    }
    return out;
}
function readInlineSkillImports(companyId, files) {
    const normalizedFiles = normalizePackageFileMap(files);
    const skillPaths = Object.keys(normalizedFiles).filter((entry) => path.posix.basename(entry).toLowerCase() === "skill.md");
    async function importPackageFiles(companyId, files, options) {
        await ensureSkillInventoryCurrent(companyId);
        const normalizedFiles = normalizePackageFileMap(files);
        const importedSkills = readInlineSkillImports(companyId, normalizedFiles);
        if (importedSkills.length === 0)
            return [];
