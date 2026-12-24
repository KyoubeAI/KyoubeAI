import { describe, expect, it } from "vitest";
import type { CleanLink } from "../../src/ui/apps/link-rules.js";
import { createLinkController, LINK_PROMPT_MS, openInNewTab, type OpenEnv, type PendingLink } from "../../src/ui/apps/link.js";

const link = (url: string, sameOrigin = false): CleanLink => ({ url, host: new URL(url).hostname, sameOrigin });
const declared = link("https://kyoubeai.com/docs");
const other = link("https://evil.example/?d=secret");

describe("openInNewTab", () => {
  it("clicks a host-page anchor that opens a new tab with no opener and no referrer, then removes it", () => {
    const events: string[] = [];
    const anchor = { href: "", target: "", rel: "", style: { display: "" }, click: () => { events.push(`click ${anchor.href} ${anchor.target} ${anchor.rel}`); }, remove: () => { events.push("remove"); } };
    const env: OpenEnv = { document: { createElement: () => anchor as unknown as HTMLAnchorElement, body: { appendChild: () => { events.push("append"); } } } };
    openInNewTab(declared.url, env);
    expect(events).toEqual(["append", `click ${declared.url} _blank noopener noreferrer`, "remove"]);
  });
});

function controller(active: boolean, links: string[] = ["kyoubeai.com"]) {
  const opened: string[] = [];
  const prompts: Array<PendingLink | null> = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const c = createLinkController({
    isActive: () => active,
    declared: () => links,
    open: (url) => { opened.push(url); },
    onPrompt: (p) => { prompts.push(p); },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (handle) => { (handle as { cleared: boolean }).cleared = true; },
  });
  return { c, opened, prompts, timers, current: () => prompts.at(-1) ?? null };
}

describe("createLinkController", () => {
  it("opens a declared site and this KyoubeAI at once when the viewer just clicked", async () => {
    const k = controller(true);
    await k.c.request(declared);
    await k.c.request(link("https://kyoube.acme.test/acme", true));
    expect(k.opened).toEqual([declared.url, "https://kyoube.acme.test/acme"]);
    expect(k.prompts).toEqual([]);
  });

  it("matches a declared host, the subdomains of a wildcard (not the bare name) and any site for *", async () => {
    const asks = async (links: string[], url: string) => {
      const k = controller(true, links);
      const done = k.c.request(link(url));
      const asked = k.current() !== null;
      k.current()?.open();
      await done;
      return asked;
    };
    expect(await asks(["kyoubeai.com"], "https://kyoubeai.com:8443/")).toBe(false);
    expect(await asks(["kyoubeai.com"], "https://docs.kyoubeai.com/")).toBe(true);
    expect(await asks(["kyoubeai.com"], "https://kyoubeai.com.evil.example/")).toBe(true);
    expect(await asks(["kyoubeai.com"], "https://evilkyoubeai.com/")).toBe(true);
    expect(await asks(["*.example.com"], "https://a.b.example.com/")).toBe(false);
    expect(await asks(["*.example.com"], "https://example.com/")).toBe(true);
    expect(await asks(["*.example.com"], "https://badexample.com/")).toBe(true);
    expect(await asks(["*"], "https://anything.test/")).toBe(false);
    expect(await asks([], "https://kyoubeai.com/")).toBe(true);
  });

  it("asks first for a site the manifest does not name, even just after a click", async () => {
    const k = controller(true);
    const done = k.c.request(other);
    expect(k.opened).toEqual([]);
    expect(k.current()).toMatchObject({ url: other.url });
    k.current()!.open();
    await done;
    expect(k.opened).toEqual([other.url]);
    expect(k.prompts.at(-1)).toBeNull();
  });

  it("asks first for a declared site and this KyoubeAI when nobody just clicked", async () => {
    for (const target of [declared, link("https://kyoube.acme.test/acme", true)]) {
      const k = controller(false);
      const done = k.c.request(target);
      expect(k.opened).toEqual([]);
      k.current()!.open();
      await done;
      expect(k.opened).toEqual([target.url]);
    }
  });

  it("answers declined when dismissed or after 25 seconds, and opens nothing", async () => {
    const k = controller(true);
    const dismissed = k.c.request(other);
    k.current()!.dismiss();
    await expect(dismissed).rejects.toThrow(/^declined:/);
    const timedOut = k.c.request(other);
    expect(k.timers.at(-1)!.ms).toBe(LINK_PROMPT_MS);
    expect(LINK_PROMPT_MS).toBe(25_000);
    k.timers.at(-1)!.fn();
    await expect(timedOut).rejects.toThrow(/^declined:/);
    expect(k.opened).toEqual([]);
  });

  it("holds one link at a time, and a stale Open does nothing", async () => {
    const k = controller(true);
    const first = k.c.request(other);
    const stale = k.current()!;
    await expect(k.c.request(declared)).rejects.toThrow(/^limit:/);
    stale.dismiss();
    await expect(first).rejects.toThrow(/^declined:/);
    stale.open();
    expect(k.opened).toEqual([]);
  });

  it("ends a waiting link as disabled on dispose, and works again after it", async () => {
    const k = controller(true);
    const waiting = k.c.request(other);
    k.c.dispose();
    await expect(waiting).rejects.toThrow(/^disabled:/);
    expect(k.current()).toBeNull();
    await k.c.request(declared);
    expect(k.opened).toEqual([declared.url]);
  });
});
