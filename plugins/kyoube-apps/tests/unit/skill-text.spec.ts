import { describe, expect, it } from "vitest";
import appsSkillMarkdown from "../../src/skills/kyoube-apps.md";
import decisionsSkillMarkdown from "../../src/skills/kyoube-decisions.md";
import dataSkillMarkdown from "../../src/skills/kyoube-data.md";
import { normalizeSkillText, skillTextHash } from "../../src/skills/skill-text.js";
import { SHIPPED_SKILL_TEXTS } from "../../src/skills/shipped-texts.js";
import { refreshSkillTexts, type ManagedSkills } from "../../src/skills/refresh.js";

const CURRENT: Record<string, string> = {
  "kyoube-data": dataSkillMarkdown,
  "kyoube-apps": appsSkillMarkdown,
  "kyoube-decisions": decisionsSkillMarkdown,
};

describe("normalizeSkillText", () => {
  it("reads a stored text as the plugin's own, though the core rewrote key, name and slug and the line ends", () => {
    const declared = "---\nname: kyoube-data\ndescription: Use the data.\n---\n\n# Kyoube Data\n\nBody.\n";
    const stored = '---\r\nname: "kyoube-data--1a2b"\r\ndescription: Use the data.\r\nkey: "plugin/kyoube-apps/kyoube-data"\r\nslug: "kyoube-data--1a2b"\r\n---\r\n\r\n# Kyoube Data\r\n\r\nBody.\r\n';
    expect(normalizeSkillText(stored)).toBe(normalizeSkillText(declared));
  });

  it("keeps every other change, in the front matter or the body", () => {
    const declared = "---\nname: kyoube-data\ndescription: Use the data.\n---\n\nBody.\n";
    expect(normalizeSkillText(declared.replace("Use the data.", "Use our data."))).not.toBe(normalizeSkillText(declared));
    expect(normalizeSkillText(declared.replace("Body.", "Body, edited."))).not.toBe(normalizeSkillText(declared));
  });
});

describe("SHIPPED_SKILL_TEXTS", () => {
  it("holds the text each skill ships now, so the next change to it can recognise this one", () => {
    for (const [key, markdown] of Object.entries(CURRENT)) {
      expect(SHIPPED_SKILL_TEXTS[key], `${key}: run node plugins/kyoube-apps/scripts/skill-text-hashes.mjs`).toContain(skillTextHash(markdown));
    }
  });

  it("holds the texts an install made in September and October 2026 still has", () => {
    expect(SHIPPED_SKILL_TEXTS["kyoube-data"]).toContain("81a042a17a407f05154b4dac71fcf9c33c97b404d167d0300b9abf44a03f4651");
    expect(SHIPPED_SKILL_TEXTS["kyoube-apps"]).toContain("e5b352cd9f544f34d2835616ba7aff97ebe2f243c87d250a9ce533939769a6e6");
    expect(SHIPPED_SKILL_TEXTS["kyoube-decisions"]).toContain("2fdf4bf30e78084731012e6d27e63d48d152a573a14b4cd681e460f1083228e8");
  });
});

const OLD = "---\nname: kyoube-data\ndescription: Old.\n---\n\nThe September text.\n";
const NOW = "---\nname: kyoube-data\ndescription: New.\n---\n\nThe December text.\n";

function fakeManaged(markdownByKey: Record<string, string | null>, failReset: string[] = [], unsaved: string[] = []) {
  const resets: string[] = [];
  const managed: ManagedSkills = {
    async get(skillKey) {
      const markdown = markdownByKey[skillKey];
      const currentVersionId = unsaved.includes(skillKey) ? null : "v1";
      return { skill: markdown === null || markdown === undefined ? null : { markdown, currentVersionId } };
    },
    async reset(skillKey) {
      if (failReset.includes(skillKey)) throw new Error("company context required");
      resets.push(skillKey);
      markdownByKey[skillKey] = NOW;
      return { skill: { markdown: NOW, currentVersionId: "v2" } };
    },
  };
  return { managed, resets };
}

describe("refreshSkillTexts", () => {
  const options = { declared: { "kyoube-data": NOW }, shipped: { "kyoube-data": [skillTextHash(OLD), skillTextHash(NOW)] } };

  it("resets a skill whose text is one this plugin shipped before to the text it ships now", async () => {
    const { managed, resets } = fakeManaged({ "kyoube-data": OLD });
    expect(await refreshSkillTexts(managed, "c1", options)).toEqual({ "kyoube-data": "refreshed" });
    expect(resets).toEqual(["kyoube-data"]);
  });

  it("leaves a skill that already has the text it ships now", async () => {
    const stored = NOW.replace("name: kyoube-data", 'name: "kyoube-data--1a2b"\nkey: "plugin/kyoube-apps/kyoube-data"');
    const { managed, resets } = fakeManaged({ "kyoube-data": stored });
    expect(await refreshSkillTexts(managed, "c1", options)).toEqual({ "kyoube-data": "current" });
    expect(resets).toEqual([]);
  });

  it("never resets a text that matches nothing this plugin shipped: someone here edited it", async () => {
    const { managed, resets } = fakeManaged({ "kyoube-data": OLD.replace("The September text.", "Our own rules for the tables.") });
    expect(await refreshSkillTexts(managed, "c1", options)).toEqual({ "kyoube-data": "edited" });
    expect(resets).toEqual([]);
  });

  it("leaves an older text that has no saved version yet, so the old text is never lost from the skill's versions", async () => {
    const { managed, resets } = fakeManaged({ "kyoube-data": OLD }, [], ["kyoube-data"]);
    expect(await refreshSkillTexts(managed, "c1", options)).toEqual({ "kyoube-data": "unsaved" });
    expect(resets).toEqual([]);
  });

  it("says a skill the company does not have yet is missing, and leaves installing it to the install", async () => {
    const { managed, resets } = fakeManaged({ "kyoube-data": null });
    expect(await refreshSkillTexts(managed, "c1", options)).toEqual({ "kyoube-data": "missing" });
    expect(resets).toEqual([]);
  });

  it("reports a reset that fails and goes on with the next skill", async () => {
    const { managed, resets } = fakeManaged({ "kyoube-data": OLD, "kyoube-apps": OLD }, ["kyoube-data"]);
    const both = {
      declared: { "kyoube-data": NOW, "kyoube-apps": NOW },
      shipped: { "kyoube-data": [skillTextHash(OLD)], "kyoube-apps": [skillTextHash(OLD)] },
    };
    expect(await refreshSkillTexts(managed, "c1", both)).toEqual({ "kyoube-data": "failed", "kyoube-apps": "refreshed" });
    expect(resets).toEqual(["kyoube-apps"]);
  });
});
