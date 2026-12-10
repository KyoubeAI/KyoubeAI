import { describe, expect, it } from "vitest";
import { CoreApiError, type CompanySkill, type CompanySummary } from "../src/core-api.js";
import { ensureSkillVersions, needsVersion, SKILL_VERSION_LABEL } from "../src/skill-versions.js";

const skill = (slug: string, sourceType: string, currentVersionId: string | null): CompanySkill => ({
  id: `id-${slug}`, slug, key: `k/${slug}`, name: slug, sourceType, currentVersionId, sourceLocator: null,
});

describe("needsVersion", () => {
  it("is true for a catalog, GitHub, skills.sh or URL skill with no saved version", () => {
    for (const sourceType of ["catalog", "github", "skills_sh", "url"]) {
      expect(needsVersion(skill("s", sourceType, null))).toBe(true);
    }
  });

  it("is false once the skill has a saved version", () => {
    expect(needsVersion(skill("s", "catalog", "v1"))).toBe(false);
  });

  it("is false for a folder skill, which runs from its folder, and a Paperclip-managed one, which this route cannot save", () => {
    expect(needsVersion(skill("s", "local_path", null))).toBe(false);
    expect(needsVersion(skill("s", "managed", null))).toBe(false);
  });
});

function fakeClient(libraries: Record<string, CompanySkill[]>, save: (companyId: string, skillId: string, label: string) => Promise<{ id: string }>) {
  const companies: CompanySummary[] = Object.keys(libraries).map((id) => ({ id, name: `Co ${id}` }));
  return {
    listCompanies: async () => companies,
    listCompanySkills: async (companyId: string) => libraries[companyId] ?? [],
    createSkillVersion: save,
  };
}

describe("ensureSkillVersions", () => {
  it("saves a version of every skill that needs one, in every company, and says which", async () => {
    const saved: string[] = [];
    const lines: string[] = [];
    const client = fakeClient(
      {
        c1: [skill("kyoube-data", "catalog", null), skill("brand-voice", "local_path", null), skill("paperclip", "local_path", "v0")],
        c2: [skill("humanizer", "github", null), skill("kyoube-apps", "catalog", "v1")],
      },
      async (companyId, skillId, label) => { saved.push(`${companyId}/${skillId}/${label}`); return { id: "v" }; },
    );
    const outcome = await ensureSkillVersions(client, { log: (line) => lines.push(line) });
    expect(saved).toEqual([`c1/id-kyoube-data/${SKILL_VERSION_LABEL}`, `c2/id-humanizer/${SKILL_VERSION_LABEL}`]);
    expect(outcome.saved.map(({ company, slug }) => `${company.id}:${slug}`)).toEqual(["c1:kyoube-data", "c2:humanizer"]);
    expect(outcome.failed).toEqual([]);
    expect(lines).toEqual([
      "kyoube: saved a version of 2 skills that had none, so agents get them again from their next run: Co c1 (kyoube-data), Co c2 (humanizer)",
    ]);
  });

  it("says nothing when every skill already has what it needs", async () => {
    const lines: string[] = [];
    const client = fakeClient({ c1: [skill("kyoube-data", "catalog", "v1")] }, async () => { throw new Error("not called"); });
    const outcome = await ensureSkillVersions(client, { log: (line) => lines.push(line) });
    expect(outcome).toEqual({ saved: [], failed: [] });
    expect(lines).toEqual([]);
  });

  it("reports a skill it could not save and still saves the rest, without throwing", async () => {
    const lines: string[] = [];
    const client = fakeClient(
      { c1: [skill("humanizer", "github", null), skill("kyoube-data", "catalog", null)] },
      async (_companyId, skillId) => {
        if (skillId === "id-humanizer") throw new CoreApiError(502, { error: "fetch failed" }, "core API 502: fetch failed");
        return { id: "v" };
      },
    );
    const outcome = await ensureSkillVersions(client, { log: (line) => lines.push(line) });
    expect(outcome.saved.map(({ slug }) => slug)).toEqual(["kyoube-data"]);
    expect(outcome.failed.map(({ slug }) => slug)).toEqual(["humanizer"]);
    expect(lines[0]).toBe(
      "kyoube: could not save a version of humanizer in Co c1, so its agents run without it: core API 502: fetch failed. Run kyoube ensure-plugins to try again",
    );
    expect(lines[1]).toBe("kyoube: saved a version of 1 skill that had none, so agents get them again from their next run: Co c1 (kyoube-data)");
  });

  it("goes on to the next company when one company's library cannot be read", async () => {
    const lines: string[] = [];
    const client = {
      listCompanies: async () => [{ id: "c1", name: "Co c1" }, { id: "c2", name: "Co c2" }],
      listCompanySkills: async (companyId: string) => {
        if (companyId === "c1") throw new Error("connect ECONNREFUSED");
        return [skill("kyoube-data", "catalog", null)];
      },
      createSkillVersion: async () => ({ id: "v" }),
    };
    const outcome = await ensureSkillVersions(client, { log: (line) => lines.push(line) });
    expect(outcome.saved.map(({ company }) => company.id)).toEqual(["c2"]);
    expect(lines[0]).toBe("kyoube: could not read the skill library of Co c1 to check its skills' versions: connect ECONNREFUSED");
  });
});
