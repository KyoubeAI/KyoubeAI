import { describe, expect, it } from "vitest";
import manifest, { APPS_SKILL_KEY } from "../../src/manifest.js";

describe("kyoube-apps skill for links", () => {
  const apps = manifest.skills!.find((skill) => skill.skillKey === APPS_SKILL_KEY)!.markdown;

  it("teaches the call, the check for an older KyoubeAI, the manifest field and the refusals", () => {
    for (const phrase of [
      "## Opening links", "kyoube.ui.openLink(url)", 'typeof kyoube.ui.openLink !== "function"', "preventDefault()",
      '"links": ["kyoubeai.com"', "linksConfirmed", "declined", "don't retry", "5 links per 10 seconds",
    ]) {
      expect(apps).toContain(phrase);
    }
  });
});
