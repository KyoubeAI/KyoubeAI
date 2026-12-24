import { describe, expect, it } from "vitest";
import { cleanLink, MAX_LINK_LENGTH } from "../../src/ui/apps/link-rules.js";

const ORIGIN = "https://kyoube.acme.test";

describe("cleanLink", () => {
  it("normalises an https address and names its host", () => {
    expect(cleanLink("HTTPS://KyoubeAI.com/Docs?q=a b#top", ORIGIN)).toEqual({ ok: true, url: "https://kyoubeai.com/Docs?q=a%20b#top", host: "kyoubeai.com", sameOrigin: false });
    expect(cleanLink("https://example.com:8443/x", ORIGIN)).toMatchObject({ url: "https://example.com:8443/x", host: "example.com", sameOrigin: false });
    expect(cleanLink("https://bücher.example/", ORIGIN)).toMatchObject({ url: "https://xn--bcher-kva.example/", host: "xn--bcher-kva.example" });
  });

  it("reads a path starting with one slash as a page of this KyoubeAI", () => {
    expect(cleanLink("/acme/data?table=deals", ORIGIN)).toEqual({ ok: true, url: `${ORIGIN}/acme/data?table=deals`, host: "kyoube.acme.test", sameOrigin: true });
    expect(cleanLink(`${ORIGIN}/acme`, ORIGIN)).toMatchObject({ ok: true, sameOrigin: true });
  });

  it("lets only this KyoubeAI's own address use the protocol it has", () => {
    const local = "http://localhost:3100";
    expect(cleanLink("/acme/data", local)).toMatchObject({ ok: true, url: `${local}/acme/data`, sameOrigin: true });
    expect(cleanLink(`${local}/acme`, local)).toMatchObject({ ok: true, sameOrigin: true });
    expect(cleanLink("http://localhost:3101/acme", local)).toMatchObject({ ok: false });
    expect(cleanLink("http://example.com/", local)).toMatchObject({ ok: false });
    // The same host over plain http is another origin than an https page's.
    expect(cleanLink("http://kyoube.acme.test/", ORIGIN)).toMatchObject({ ok: false });
  });

  it("refuses every other scheme", () => {
    for (const url of ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,<p>", `blob:${ORIGIN}/1`, "http://example.com/", "mailto:a@example.com", "tel:123", "file:///etc/passwd", "ftp://example.com/", "about:blank"]) {
      expect(cleanLink(url, ORIGIN), url).toMatchObject({ ok: false });
    }
  });

  it("refuses a protocol-relative address, a relative one and a username or password", () => {
    for (const url of ["//evil.example/x", "evil.example", "docs/page", "./x", "?q=1", "#top", " /x", "https://user@example.com/", "https://user:pass@example.com/", "https://:pass@example.com/", "https://", "https://exa mple.com/"]) {
      expect(cleanLink(url, ORIGIN), url).toMatchObject({ ok: false });
    }
  });

  it("refuses control characters, backslashes, the wrong type and the wrong length", () => {
    for (const url of ["https://example.com/\na", "https://exa\tmple.com/", "/\t/evil.example", "https://example.com/\u0000", "https://example.com/\u007f", "https://example.com/\u0085", "/\\evil.example", "https:\\\\example.com", "", undefined, null, 7, { toString: () => "https://example.com/" }]) {
      expect(cleanLink(url, ORIGIN), String(JSON.stringify(url))).toMatchObject({ ok: false });
    }
    const longest = `https://example.com/${"a".repeat(MAX_LINK_LENGTH - "https://example.com/".length)}`;
    expect(cleanLink(longest, ORIGIN)).toMatchObject({ ok: true });
    expect(cleanLink(`${longest}a`, ORIGIN)).toMatchObject({ ok: false });
  });

  it("refuses a path when the page's origin is not known", () => {
    expect(cleanLink("/acme", "")).toMatchObject({ ok: false });
    expect(cleanLink("/acme", "null")).toMatchObject({ ok: false });
  });

  it("says why", () => {
    expect(cleanLink("mailto:a@example.com", ORIGIN)).toEqual({ ok: false, message: "only https addresses can be opened" });
  });
});
