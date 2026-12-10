import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CompanySkill, CompanySummary } from "../src/core-api.js";
import { harnessSkillFolders, removeLeftoverSkillLinks } from "../src/skill-links.js";

let home: string;
let elsewhere: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "kyoube-skill-links-home-"));
  elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "kyoube-skill-links-elsewhere-"));
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(elsewhere, { recursive: true, force: true });
});

const skillsRoot = () => path.join(home, "instances", "default", "skills");
const catalogFolder = (companyId: string, dir: string) => path.join(skillsRoot(), companyId, "__catalog__", dir);
const antigravity = () => path.join(home, ".gemini", "config", "skills");
const pi = () => path.join(home, ".pi", "agent", "skills");
const claude = () => path.join(home, ".claude", "skills");

async function skillFolder(dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), "---\nname: x\n---\nold text\n");
  return dir;
}

async function link(folder: string, name: string, target: string): Promise<string> {
  await fs.mkdir(folder, { recursive: true });
  const at = path.join(folder, name);
  await fs.symlink(target, at);
  return at;
}

const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

const skill = (slug: string, sourceType: string, sourceLocator: string | null): CompanySkill => ({
  id: `id-${slug}`, slug, key: `k/${slug}`, name: slug, sourceType, currentVersionId: "v1", sourceLocator,
});

function fakeClient(libraries: Record<string, CompanySkill[] | Error>, calls: string[] = []) {
  const companies: CompanySummary[] = Object.keys(libraries).map((id) => ({ id, name: `Co ${id}` }));
  return {
    listCompanies: async () => { calls.push("companies"); return companies; },
    listCompanySkills: async (companyId: string) => {
      calls.push(`skills ${companyId}`);
      const library = libraries[companyId];
      if (library instanceof Error) throw library;
      return library ?? [];
    },
  };
}

describe("harnessSkillFolders", () => {
  it("lists the folders where the harnesses keep links to company skills, Hermes's under its own home", () => {
    expect(harnessSkillFolders({ home: "/kyoubeai", hermesHome: "/kyoubeai/.hermes" })).toEqual([
      "/kyoubeai/.gemini/config/skills",
      "/kyoubeai/.pi/agent/skills",
      "/kyoubeai/.claude/skills",
      "/kyoubeai/.codex/skills",
      "/kyoubeai/.cursor/skills",
      "/kyoubeai/.gemini/skills",
      "/kyoubeai/.kimi-code/skills",
      "/kyoubeai/.hermes/skills",
    ]);
  });
});

describe("removeLeftoverSkillLinks", () => {
  it("removes a link to an old skill folder that no skill of its company uses any more, keeps the folder, and says which", async () => {
    const oldData = await skillFolder(catalogFolder("c1", "kyoube-data--de17f88ac6"));
    const oldApps = await skillFolder(catalogFolder("c1", "kyoube-apps--c487e271d5"));
    const a = await link(antigravity(), "kyoube-data--de17f88ac6", oldData);
    const b = await link(pi(), "kyoube-data--de17f88ac6", oldData);
    // A link the harness wrote with a relative target counts the same.
    const c = await link(pi(), "kyoube-apps--c487e271d5", path.relative(pi(), oldApps));
    const lines: string[] = [];
    const client = fakeClient({
      c1: [skill("plugin-apps-kyoube-data", "managed", null), skill("plugin-apps-kyoube-apps", "managed", null)],
    });

    const outcome = await removeLeftoverSkillLinks(client, { home, folders: [antigravity(), pi()], log: (line) => lines.push(line) });

    // Folder by folder, each in name order.
    expect(outcome.removed).toEqual([a, c, b]);
    for (const p of [a, b, c]) expect(await exists(p)).toBe(false);
    expect(await exists(path.join(oldData, "SKILL.md"))).toBe(true);
    expect(await exists(path.join(oldApps, "SKILL.md"))).toBe(true);
    expect(lines).toEqual([
      `kyoube: removed 3 old links to skill folders that no skill uses any more, so agents see only the current skills: ${a}, ${c}, ${b}`,
    ]);
  });

  it("keeps a link to an old skill folder that a skill of its company still uses", async () => {
    const decisions = await skillFolder(catalogFolder("c1", "kyoube-decisions--347d704964"));
    const kept = await link(pi(), "kyoube-decisions--347d704964", decisions);
    const lines: string[] = [];
    const client = fakeClient({ c1: [skill("kyoube-decisions", "catalog", decisions)] });

    const outcome = await removeLeftoverSkillLinks(client, { home, folders: [pi()], log: (line) => lines.push(line) });

    expect(outcome.removed).toEqual([]);
    expect(await exists(kept)).toBe(true);
    expect(lines).toEqual([]);
  });

  it("judges each link by its own company's skills", async () => {
    const usedByC2 = await skillFolder(catalogFolder("c2", "kyoube-data--aaaaaaaaaa"));
    const unusedInC1 = await skillFolder(catalogFolder("c1", "kyoube-data--aaaaaaaaaa"));
    const kept = await link(pi(), "c2-data", usedByC2);
    const gone = await link(pi(), "c1-data", unusedInC1);
    // c1's library names c2's folder, which does not make c1's own old folder in use.
    const client = fakeClient({ c1: [skill("x", "catalog", usedByC2)], c2: [skill("kyoube-data", "catalog", usedByC2)] });

    const outcome = await removeLeftoverSkillLinks(client, { home, folders: [pi()], log: () => {} });

    expect(outcome.removed).toEqual([gone]);
    expect(await exists(kept)).toBe(true);
  });

  it("leaves alone links to current skill copies, links outside KyoubeAI's home, real folders, files, and companies the core does not list", async () => {
    const current = await skillFolder(path.join(skillsRoot(), "c1", "__versions__", "s1", "v2"));
    const outside = await skillFolder(path.join(elsewhere, "skills", "c1", "__catalog__", "kyoube-data--de17f88ac6"));
    const otherCompany = await skillFolder(catalogFolder("c9", "kyoube-data--de17f88ac6"));
    const keep = [
      await link(antigravity(), "plugin-apps-kyoube-data--de17f88ac6", current),
      await link(antigravity(), "from-elsewhere", outside),
      await link(antigravity(), "c9-data", otherCompany),
      await link(antigravity(), "paperclip", "/app/skills/paperclip"),
    ];
    await skillFolder(path.join(claude(), "my-own-skill"));
    await fs.writeFile(path.join(claude(), "notes.txt"), "mine");
    keep.push(path.join(claude(), "my-own-skill"), path.join(claude(), "notes.txt"));
    const lines: string[] = [];
    const client = fakeClient({ c1: [skill("plugin-apps-kyoube-data", "managed", null)] });

    const outcome = await removeLeftoverSkillLinks(client, { home, folders: [antigravity(), claude()], log: (line) => lines.push(line) });

    expect(outcome.removed).toEqual([]);
    for (const p of keep) expect(await exists(p)).toBe(true);
    expect(lines).toEqual([]);
  });

  it("removes a leftover link whose old folder is already gone", async () => {
    const gone = await link(antigravity(), "kyoube-data--de17f88ac6", catalogFolder("c1", "kyoube-data--de17f88ac6"));
    const client = fakeClient({ c1: [] });

    const outcome = await removeLeftoverSkillLinks(client, { home, folders: [antigravity()], log: () => {} });

    expect(outcome.removed).toEqual([gone]);
    expect(await exists(gone)).toBe(false);
  });

  it("asks the core nothing when no link points at an old skill folder, and skips folders that do not exist", async () => {
    await link(antigravity(), "paperclip", "/app/skills/paperclip");
    const calls: string[] = [];
    const client = fakeClient({ c1: [] }, calls);

    const outcome = await removeLeftoverSkillLinks(client, {
      home,
      folders: [antigravity(), path.join(home, ".nothing", "skills")],
      log: () => {},
    });

    expect(outcome.removed).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("keeps a company's links when its skill library cannot be read, and says so", async () => {
    const old = await skillFolder(catalogFolder("c1", "kyoube-data--de17f88ac6"));
    const kept = await link(pi(), "kyoube-data--de17f88ac6", old);
    const lines: string[] = [];
    const client = fakeClient({ c1: new Error("HTTP 503") });

    const outcome = await removeLeftoverSkillLinks(client, { home, folders: [pi()], log: (line) => lines.push(line) });

    expect(outcome.removed).toEqual([]);
    expect(await exists(kept)).toBe(true);
    expect(lines).toEqual(["kyoube: could not read the skill library of Co c1 to check its old skill links, so they stay until the next start: HTTP 503"]);
  });
});
