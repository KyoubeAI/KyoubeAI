import fs from "node:fs/promises";
import path from "node:path";
import type { KyoubeConfig } from "./config.js";
import type { CompanySkill, CompanySummary, CoreClient } from "./core-api.js";

/**
 * The folders where the harnesses keep links to company skills: KyoubeAI's Antigravity adapter,
 * then the core's adapters (core 2026.1117: pi-local, claude-local and opencode-local, codex-local,
 * cursor-local, gemini-local, kimi-local, hermes).
 */
export function harnessSkillFolders(config: Pick<KyoubeConfig, "home" | "hermesHome">): string[] {
  const { home, hermesHome } = config;
  return [
    path.join(home, ".gemini", "config", "skills"),
    path.join(home, ".pi", "agent", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".codex", "skills"),
    path.join(home, ".cursor", "skills"),
    path.join(home, ".gemini", "skills"),
    path.join(home, ".kimi-code", "skills"),
    path.join(hermesHome, "skills"),
  ];
}

/** `<home>/…/skills/<companyId>/__catalog__/<folder>`: a company skill's folder in the core's catalog. */
const CATALOG_FOLDER = /\/skills\/([^/]+)\/__catalog__\/[^/]+$/;

interface CatalogLink {
  at: string;
  target: string;
  companyId: string;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The links in `folder` that point at a company skill's catalog folder inside KyoubeAI's home. */
async function catalogLinks(folder: string, home: string): Promise<CatalogLink[]> {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
  const out: CatalogLink[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isSymbolicLink()) continue;
    const at = path.join(folder, entry.name);
    const raw = await fs.readlink(at).catch(() => null);
    if (!raw) continue;
    const target = path.resolve(folder, raw);
    const relative = path.relative(home, target);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const match = CATALOG_FOLDER.exec(target);
    if (match) out.push({ at, target, companyId: match[1]! });
  }
  return out;
}

/**
 * Removes the harnesses' links to a company skill's old catalog folder that no skill of that
 * company uses any more. The core names a link after the skill's slug (`<slug>--<hash of its
 * key>`), and a harness unlinks only a name it still knows, so a skill whose slug changed (1.21.3
 * gives the Kyoube skills installed before 1.19 the name a newer install gives them) leaves its
 * old link behind, and an agent of that harness is given the old text next to the current one.
 * Only links are removed, never the folders they point at, and only links into KyoubeAI's own
 * home for a company the core lists. Failures are reported, never thrown: the next start tries
 * again.
 */
export async function removeLeftoverSkillLinks(
  client: Pick<CoreClient, "listCompanies" | "listCompanySkills">,
  deps: { home: string; folders: string[]; log: (line: string) => void },
): Promise<{ removed: string[] }> {
  const links: CatalogLink[] = [];
  for (const folder of deps.folders) links.push(...(await catalogLinks(folder, deps.home)));
  if (links.length === 0) return { removed: [] };

  const wanted = new Set(links.map((link) => link.companyId));
  const inUse = new Map<string, Set<string>>();
  for (const company of (await client.listCompanies()).filter((c: CompanySummary) => wanted.has(c.id))) {
    let skills: CompanySkill[];
    try {
      skills = await client.listCompanySkills(company.id);
    } catch (error) {
      deps.log(
        `kyoube: could not read the skill library of ${company.name || company.id} to check its old skill links, ` +
          `so they stay until the next start: ${message(error)}`,
      );
      continue;
    }
    inUse.set(company.id, new Set(skills.flatMap((s) => (s.sourceLocator ? [path.resolve(s.sourceLocator)] : []))));
  }

  const removed: string[] = [];
  for (const link of links) {
    const used = inUse.get(link.companyId);
    if (!used || used.has(link.target)) continue;
    try {
      await fs.unlink(link.at);
      removed.push(link.at);
    } catch (error) {
      deps.log(`kyoube: could not remove the old skill link ${link.at}: ${message(error)}`);
    }
  }
  if (removed.length > 0) {
    const count = removed.length === 1 ? "1 old link" : `${removed.length} old links`;
    deps.log(
      `kyoube: removed ${count} to skill folders that no skill uses any more, so agents see only the current skills: ${removed.join(", ")}`,
    );
  }
  return { removed };
}
