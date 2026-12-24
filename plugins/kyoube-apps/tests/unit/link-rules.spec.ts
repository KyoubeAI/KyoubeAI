import { describe, expect, it } from "vitest";
import { cleanLink, isUnaskedPage, MAX_LINK_LENGTH } from "../../src/ui/apps/link-rules.js";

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

  it("counts the length of the address that would open too, where one character can become nine", () => {
    const grows = `https://example.com/${"\u4f60".repeat(300)}`;
    expect(grows.length).toBeLessThan(MAX_LINK_LENGTH);
    expect(cleanLink(grows, ORIGIN)).toMatchObject({ ok: false });
    expect(cleanLink(`https://example.com/${"\u4f60".repeat(200)}`, ORIGIN)).toMatchObject({ ok: true });
  });

  it("refuses a path when the page's origin is not known", () => {
    expect(cleanLink("/acme", "")).toMatchObject({ ok: false });
    expect(cleanLink("/acme", "null")).toMatchObject({ ok: false });
  });

  it("says why", () => {
    expect(cleanLink("mailto:a@example.com", ORIGIN)).toEqual({ ok: false, message: "only https addresses can be opened" });
  });
});

describe("isUnaskedPage", () => {
  const opens = (path: string, company: string | null = "ACM") => {
    const link = cleanLink(path, ORIGIN);
    if (!link.ok) throw new Error(link.message);
    return isUnaskedPage(link.url, company);
  };

  it("takes the pages of the company that only show something", () => {
    for (const path of ["/ACM/data?table=deals", "/ACM/data", "/ACM/issues/ACM-12#comments", "/ACM/Issues", "/ACM/app-artifact/sales-crm", "/ACM/projects/x/overview", "/ACM/goals/x", "/ACM/artifacts"]) expect(opens(path), path).toBe(true);
  });

  it("takes an uploaded file", () => {
    expect(opens("/api/attachments/4053d17a-634d-4a8c-86e0-47a3072267a5/content")).toBe(true);
    expect(opens("/api/attachments/4053d17a-634d-4a8c-86e0-47a3072267a5/content?download=1", null)).toBe(true);
    for (const path of ["/api/attachments/4053d17a-634d-4a8c-86e0-47a3072267a5", "/api/attachments/x/content", "/api/attachments/4053d17a-634d-4a8c-86e0-47a3072267a5/content/x"]) expect(opens(path), path).toBe(false);
  });

  it("does not take the server's own addresses, whatever the company is called", () => {
    for (const path of ["/", "/api/auth/sign-out", "/mcp/oauth/authorize?client_id=https://evil.example/", "/MCP/oauth/authorize", "/dot-connect", "/cli-auth/x", "/board-claim/x", "/invite/x", "/auth", "/_plugins/x/ui/index.js", "/.well-known/oauth-authorization-server", "/assets/index.js"]) expect(opens(path), path).toBe(false);
    expect(opens("/MCP/oauth/authorize", "MCP")).toBe(false);
    expect(opens("/API/health", "API")).toBe(false);
  });

  it("does not take another company's pages, or any when the app's own is not known", () => {
    expect(opens("/acm/data")).toBe(true); // the router reads a prefix in either case
    for (const path of ["/OTH/data", "/ACMA/data", "/AC"]) expect(opens(path), path).toBe(false);
    expect(opens("/ACM/data", null)).toBe(false);
  });

  it("does not take any other page: the New agent page, for one, makes an agent from what its address holds", () => {
    for (const path of ["/ACM/agents/new?name=x&adapterType=claude_local", "/ACM/agents", "/ACM/instance/settings/adapters", "/ACM/terminal", "/ACM/routines", "/ACM", "/ACM/", "/ACM/a-page-of-a-later-version", "/ACM/apps/connect?appKey=x", "/ACM/Apps/chat/1", "/ACM/company/import?url=https://evil.example/", "/ACM/company/settings/secrets", "/ACM/settings/x", "/ACM/tools", "/ACM/onboarding", "/ACM/%61pps/connect"]) expect(opens(path), path).toBe(false);
  });

  it("does not take a path a proxy or the server could read as another", () => {
    for (const path of ["/ACM/%2e%2e/mcp/x", "/ACM/..%2fmcp/x", "/ACM/x%5c..", "/ACM/x/%252e%252e/mcp", "/ACM//mcp/x", "/ACM/../mcp/x"]) expect(opens(path), path).toBe(false);
  });
});
