import type { CompanySkill, CompanySummary, CoreClient } from "./core-api.js";

/** The label the core shows on a version this step saved. */
export const SKILL_VERSION_LABEL = "Saved by KyoubeAI at start";

/**
 * The skills that core 2026.1117 gives an agent only from a saved version: those installed from
 * the core's catalog (the Kyoube skills among them), GitHub, skills.sh or a URL. A folder skill
 * (`local_path`) runs from its folder, and a Paperclip-managed one always has a version.
 */
const RUN_FROM_A_SAVED_VERSION = new Set(["catalog", "github", "skills_sh", "url"]);

/**
 * Whether a skill has no saved version where the core needs one. The core leaves such a skill
 * out of every agent run ("This installation has no committed version"), so an agent that was
 * given it runs without it, and nothing on the agent's page says so.
 */
export function needsVersion(skill: CompanySkill): boolean {
  return skill.currentVersionId === null && RUN_FROM_A_SAVED_VERSION.has(skill.sourceType);
}

export interface SkillVersionsOutcome {
  saved: Array<{ company: CompanySummary; slug: string }>;
  failed: Array<{ company: CompanySummary; slug: string; error: string }>;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Saves a version of every skill that needs one, in every company. A skill installed before
 * core 2026.1117 (KyoubeAI 1.19) and never edited since has none, and the core converts such a
 * skill only on a hosting migration that a Docker upgrade never takes. Saving a version is the
 * core's own "save a version", which keeps the skill's files as they are. Runs on every
 * `ensure-plugins` pass, where it finds nothing to do once each skill has one. Failures are
 * reported, never thrown: the plugins and the other skills are fine, and the next pass tries again.
 */
export async function ensureSkillVersions(
  client: Pick<CoreClient, "listCompanies" | "listCompanySkills" | "createSkillVersion">,
  deps: { log: (line: string) => void },
): Promise<SkillVersionsOutcome> {
  const outcome: SkillVersionsOutcome = { saved: [], failed: [] };
  for (const company of await client.listCompanies()) {
    const label = company.name || company.id;
    let skills: CompanySkill[];
    try {
      skills = await client.listCompanySkills(company.id);
    } catch (error) {
      deps.log(`kyoube: could not read the skill library of ${label} to check its skills' versions: ${message(error)}`);
      continue;
    }
    for (const skill of skills.filter(needsVersion)) {
      try {
        await client.createSkillVersion(company.id, skill.id, SKILL_VERSION_LABEL);
        outcome.saved.push({ company, slug: skill.slug });
      } catch (error) {
        outcome.failed.push({ company, slug: skill.slug, error: message(error) });
        deps.log(
          `kyoube: could not save a version of ${skill.slug} in ${label}, so its agents run without it: ${message(error)}. ` +
            "Run kyoube ensure-plugins to try again",
        );
      }
    }
  }
  if (outcome.saved.length > 0) {
    const count = outcome.saved.length === 1 ? "1 skill" : `${outcome.saved.length} skills`;
    deps.log(`kyoube: saved a version of ${count} that had none, so agents get them again from their next run: ${byCompany(outcome.saved)}`);
  }
  return outcome;
}

/** `Acme (kyoube-data, humanizer), Beta (kyoube-apps)`, in the order the skills were met. */
export function byCompany(entries: Array<{ company: CompanySummary; slug: string }>): string {
  const groups = new Map<string, { label: string; slugs: string[] }>();
  for (const { company, slug } of entries) {
    const group = groups.get(company.id) ?? { label: company.name || company.id, slugs: [] };
    group.slugs.push(slug);
    groups.set(company.id, group);
  }
  return [...groups.values()].map(({ label, slugs }) => `${label} (${slugs.join(", ")})`).join(", ");
}
