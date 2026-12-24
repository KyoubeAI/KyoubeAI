// tests/unit/ui-publish-links.spec.tsx
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { linksChanged, linksOf, PublishDisclosure, siteLabel, type PublishPreviewData } from "../../src/ui/apps/PublishDisclosure.js";

const preview = (list: Array<{ site: string; added: boolean }>, changed: boolean): PublishPreviewData => ({ version: 2, changed: false, provider: null, available: true, sets: [], links: { changed, list } });
const render = (data: PublishPreviewData) => renderToStaticMarkup(createElement(PublishDisclosure, { preview: data, appName: "Docs", confirmed: false, onConfirmedChange: () => {} }));

describe("the publish dialog for links", () => {
  it("names the sites in plain words and says where what is in the address goes", () => {
    const html = render(preview([{ site: "kyoubeai.com", added: false }, { site: "*.example.com", added: true }], true));
    expect(html).toContain("Sites it can open");
    expect(html).toContain("kyoubeai.com");
    expect(html).toContain("any subdomain of example.com");
    expect(html).toContain("(new in this version)");
    expect(html).toContain("What Docs puts in the address goes to that site.");
    expect(html).toContain("needs a person to publish it. Agents cannot.");
    expect(html).toContain("Docs may open these sites");
    expect(html).toContain('type="checkbox"');
  });

  it("says any website for *", () => {
    expect(siteLabel("*")).toBe("any website");
    const html = render(preview([{ site: "*", added: true }], true));
    expect(html).toContain("any website");
    expect(html).toContain("Docs may open any website");
  });

  it("lists unchanged sites without asking again", () => {
    const data = preview([{ site: "kyoubeai.com", added: false }], false);
    expect(linksChanged(data)).toBe(false);
    expect(render(data)).toContain("kyoubeai.com");
    expect(render(data)).not.toContain('type="checkbox"');
  });

  it("treats a preview from an older worker as no links", () => {
    const old: PublishPreviewData = { version: 1, changed: false, provider: null, available: true, sets: [] };
    expect(linksOf(old)).toEqual([]);
    expect(render(old)).not.toContain("Sites it can open");
  });
});
