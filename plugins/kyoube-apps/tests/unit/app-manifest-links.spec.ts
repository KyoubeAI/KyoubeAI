// tests/unit/app-manifest-links.spec.ts
import { describe, expect, it } from "vitest";
import { linkChanges, linksChanged, MAX_APP_LINKS, validateAppManifest } from "../../src/apps/manifest.js";

const base = { name: "Pay", slug: "pay", tables: [{ name: "tickets" }] };
const withLinks = (links: unknown) => validateAppManifest({ ...base, links });

describe("links in the manifest", () => {
  it("keeps host names, wildcards and * in lower case", () => {
    expect(withLinks(["KyoubeAI.com", "*.Example.com", "*", "localhost", "xn--bcher-kva.example"]).links)
      .toEqual(["kyoubeai.com", "*.example.com", "*", "localhost", "xn--bcher-kva.example"]);
  });
  it("leaves a manifest without links as before", () => {
    expect(validateAppManifest(base)).not.toHaveProperty("links");
    expect(withLinks([])).not.toHaveProperty("links");
  });
  it("rejects a protocol, a port, a path, other wildcards and anything that is not a host name", () => {
    for (const bad of ["https://kyoubeai.com", "kyoubeai.com:443", "kyoubeai.com/docs", "kyoubeai.com/", "//kyoubeai.com", "user@kyoubeai.com", "*kyoubeai.com", "www.*.com", "*.", "*.com", "*.*.example.com", "**", ".example.com", "example.com.", "-a.com", "a-.com", "a..com", "exa mple.com", "bücher.example", "a_b.com", "", `${"a".repeat(64)}.com`, `${"a.".repeat(127)}com`, 7]) {
      expect(() => withLinks([bad]), String(bad)).toThrow("invalid");
    }
    expect(() => withLinks("kyoubeai.com")).toThrow("invalid");
  });
  it("rejects a duplicate, whatever its case, and more than 20", () => {
    expect(() => withLinks(["a.com", "A.com"])).toThrow('duplicate link "a.com"');
    const many = Array.from({ length: MAX_APP_LINKS + 1 }, (_, i) => `s${i}.example.com`);
    expect(MAX_APP_LINKS).toBe(20);
    expect(() => withLinks(many)).toThrow("invalid");
    expect(withLinks(many.slice(0, MAX_APP_LINKS)).links).toHaveLength(MAX_APP_LINKS);
  });
});

describe("linkChanges", () => {
  const m = (links?: string[]) => (links ? withLinks(links) : validateAppManifest(base));
  const added = (before: string[] | undefined, after: string[]) => linkChanges(before ? m(before) : null, m(after)).filter((c) => c.added).map((c) => c.site);
  it("marks a site the published version does not take in", () => {
    expect(added(undefined, ["a.com"])).toEqual(["a.com"]);
    expect(added(["a.com"], ["a.com", "b.com"])).toEqual(["b.com"]);
    expect(added(["a.com"], ["*.a.com"])).toEqual(["*.a.com"]);
    expect(added(["*.a.com"], ["a.com"])).toEqual(["a.com"]);
    expect(added(["*.a.com"], ["*"])).toEqual(["*"]);
    expect(added(["a.com"], ["*"])).toEqual(["*"]);
  });
  it("never counts removing, narrowing or reordering", () => {
    expect(added(["a.com", "b.com"], ["b.com"])).toEqual([]);
    expect(added(["a.com", "b.com"], ["b.com", "a.com"])).toEqual([]);
    expect(added(["*.a.com"], ["docs.a.com", "*.eu.a.com"])).toEqual([]);
    expect(added(["*"], ["a.com", "*.b.com"])).toEqual([]);
    expect(linksChanged(m(["a.com"]), m())).toBe(false);
    expect(linksChanged(m(["a.com"]), m(["a.com"]))).toBe(false);
    expect(linksChanged(null, m(["a.com"]))).toBe(true);
  });
});
