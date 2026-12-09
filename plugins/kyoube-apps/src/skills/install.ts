import type { PluginContext } from "@paperclipai/plugin-sdk";
import manifest, { APPS_SKILL_KEY, DATA_SKILL_KEY, DECISIONS_SKILL_KEY } from "../manifest.js";
import { refreshSkillTexts } from "./refresh.js";
import { SHIPPED_SKILL_TEXTS } from "./shipped-texts.js";

/** Per skill key, the text this plugin ships now. */
const DECLARED_TEXTS: Record<string, string> = Object.fromEntries(
  (manifest.skills ?? []).map((skill) => [skill.skillKey, skill.markdown ?? ""]),
);

export interface SkillInstaller {
  /** Imports the three skills into a company's library, one caller at a time per company. */
  install(companyId: string): Promise<unknown>;
  /**
   * `install`, then brings each skill whose text this plugin shipped before up to the text it
   * ships now (src/skills/refresh.ts), in the same turn. Only the start's `skills.install` route
   * runs it: `kyoube ensure-plugins` saves a version of each skill first, so the old text stays
   * in the skill's history.
   */
  installAndRefresh(companyId: string): Promise<Record<string, unknown>>;
  /** `install` once per company for this worker's life; a failure is logged, never thrown, and tried again next time. */
  ensureOnce(companyId: string): Promise<void>;
  /** The companies `ensureOnce` will not install again. */
  readonly installed: Set<string>;
}

/**
 * The managed skills. All three are imported into a company's skill library (never enabled
 * on an agent — that stays a per-agent choice on the agent's Skills tab).
 * `reconcile` is idempotent, so every path that calls it may repeat it: the
 * board-only `skills.install` route (`kyoube ensure-plugins`, each
 * container start), the first `data.access` read for a company, the
 * `company.created` event, and the Data-access page's button. All of them
 * run inside a host-issued invocation scoped to the company, which is what
 * the host requires for `skills.managed.reconcile` — the worker's own
 * start-up code has no such scope and cannot do this.
 */
export function createSkillInstaller(ctx: PluginContext): SkillInstaller {
  const reconcileSkills = async (companyId: string) => ({
    data: await ctx.skills.managed.reconcile(DATA_SKILL_KEY, companyId),
    apps: await ctx.skills.managed.reconcile(APPS_SKILL_KEY, companyId),
    decisions: await ctx.skills.managed.reconcile(DECISIONS_SKILL_KEY, companyId),
  });
  const refreshTexts = (companyId: string) =>
    refreshSkillTexts(ctx.skills.managed, companyId, {
      declared: DECLARED_TEXTS,
      shipped: SHIPPED_SKILL_TEXTS,
      onError: (message, meta) => ctx.logger.warn(message, meta),
    });
  // One caller at a time per company. A new company is reached by several
  // of the paths above at once (the event, the sidebar's reads, the route);
  // two reconciles that both find a skill missing both import it, and the
  // host refuses the second ("A company skill with slug … already exists",
  // core 2026.1117.0, logged as an error). Each caller waits for the one
  // before it to settle and then makes its own calls, in its own
  // invocation, by which time they are no-ops.
  const installing = new Map<string, Promise<unknown>>();
  const installSkills = async <T>(companyId: string, work: (companyId: string) => Promise<T>): Promise<T> => {
    const before = installing.get(companyId);
    const mine = (async () => {
      if (before) await before.catch(() => undefined);
      return work(companyId);
    })();
    installing.set(companyId, mine);
    try {
      return await mine;
    } finally {
      if (installing.get(companyId) === mine) installing.delete(companyId);
    }
  };
  const skillsInstalled = new Set<string>();
  const ensureSkillsOnce = async (companyId: string) => {
    if (skillsInstalled.has(companyId)) return;
    try {
      await installSkills(companyId, reconcileSkills);
      skillsInstalled.add(companyId);
    } catch (error) {
      // The read or event that triggered this must still succeed; the next
      // touch of the company tries again.
      ctx.logger.warn("Kyoube skill install failed for a company", { companyId, error: String(error) });
    }
  };
  return {
    install: (companyId) => installSkills(companyId, reconcileSkills),
    installAndRefresh: (companyId) =>
      installSkills(companyId, async (id) => ({ ...(await reconcileSkills(id)), texts: await refreshTexts(id) })),
    ensureOnce: ensureSkillsOnce,
    installed: skillsInstalled,
  };
}
