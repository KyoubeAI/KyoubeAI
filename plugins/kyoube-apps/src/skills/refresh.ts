import { normalizeSkillText, skillTextHash } from "./skill-text.js";

/** The part of `ctx.skills.managed` the refresh uses. */
export interface ManagedSkills {
  get(skillKey: string, companyId: string): Promise<{ skill: { markdown: string; currentVersionId: string | null } | null }>;
  reset(skillKey: string, companyId: string): Promise<unknown>;
}

/**
 * What the refresh found for one skill in one company:
 * - `current`: it has the text this plugin ships now;
 * - `refreshed`: it had a text this plugin shipped before, and now has the current one;
 * - `edited`: its text is none this plugin ever shipped, so someone edited it there; left alone;
 * - `unsaved`: it has an older text but no saved version yet, which would lose that text from the
 *   skill's versions; left until `kyoube ensure-plugins` has saved one (the next start);
 * - `missing`: the company does not have it (the install adds it);
 * - `failed`: the reset was refused; tried again at the next start.
 */
export type SkillTextStatus = "current" | "refreshed" | "edited" | "unsaved" | "missing" | "failed";

export interface RefreshOptions {
  /** Per skill key, the `SKILL.md` this plugin ships now. */
  declared: Record<string, string>;
  /** Per skill key, the {@link skillTextHash} of every text this plugin has shipped. */
  shipped: Record<string, readonly string[]>;
  /** Told about a refused reset. */
  onError?: (message: string, meta: Record<string, unknown>) => void;
}

/**
 * Brings a company's copies of this plugin's skills up to the texts it ships now. The core
 * installs a plugin's skill once and never changes the company's copy afterwards, so a company
 * made before a skill's text changed keeps the old text. A copy whose text this plugin shipped
 * before is reset to the current one through the core's own reset (the same skill, so agents keep
 * it, with the new text as its next version, the old one staying in its versions); a copy whose
 * text it never shipped was edited in the company and is left as it is.
 */
export async function refreshSkillTexts(
  managed: ManagedSkills,
  companyId: string,
  options: RefreshOptions,
): Promise<Record<string, SkillTextStatus>> {
  const out: Record<string, SkillTextStatus> = {};
  for (const [skillKey, declared] of Object.entries(options.declared)) {
    const { skill } = await managed.get(skillKey, companyId);
    if (!skill) {
      out[skillKey] = "missing";
      continue;
    }
    if (normalizeSkillText(skill.markdown) === normalizeSkillText(declared)) {
      out[skillKey] = "current";
      continue;
    }
    if (!(options.shipped[skillKey] ?? []).includes(skillTextHash(skill.markdown))) {
      out[skillKey] = "edited";
      continue;
    }
    if (skill.currentVersionId === null) {
      out[skillKey] = "unsaved";
      continue;
    }
    try {
      await managed.reset(skillKey, companyId);
      out[skillKey] = "refreshed";
    } catch (error) {
      options.onError?.("Kyoube skill text refresh failed", { companyId, skillKey, error: String(error) });
      out[skillKey] = "failed";
    }
  }
  return out;
}
