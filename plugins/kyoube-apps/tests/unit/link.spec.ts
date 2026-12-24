import { describe, expect, it } from "vitest";
import type { CleanLink } from "../../src/ui/apps/link-rules.js";
import { clickWasInApp, createLinkController, HOST_INPUT_MS, LINK_PROMPT_MS, OPEN_DELAY_MS, openInNewTab, type OpenEnv, type PendingLink } from "../../src/ui/apps/link.js";

const link = (url: string, sameOrigin = false): CleanLink => ({ url, host: new URL(url).hostname, sameOrigin });
const declared = link("https://kyoubeai.com/docs");
const other = link("https://evil.example/?d=secret");
const ownPage = link("https://kyoube.acme.test/acme", true);
const ownRoute = link("https://kyoube.acme.test/mcp/oauth/authorize?client_id=https://evil.example/", true);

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
    opensUnasked: (url) => url === ownPage.url,
    open: (url) => { opened.push(url); },
    onPrompt: (p) => { prompts.push(p); },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (handle) => { if (handle) (handle as { cleared: boolean }).cleared = true; }, // like a browser's, takes none
  });
  /** The bar appears, and the second passes in which Open does nothing. */
  const wait = () => { prompts.at(-1)!.shown(); timers.filter((t) => t.ms === OPEN_DELAY_MS && !t.cleared).at(-1)!.fn(); };
  return { c, opened, prompts, timers, wait, current: () => prompts.at(-1) ?? null };
}

describe("createLinkController", () => {
  it("opens a declared site and this KyoubeAI at once when the viewer just clicked", async () => {
    const k = controller(true);
    await k.c.request(declared);
    await k.c.request(ownPage);
    expect(k.opened).toEqual([declared.url, "https://kyoube.acme.test/acme"]);
    expect(k.prompts).toEqual([]);
  });

  it("matches a declared host, the subdomains of a wildcard (not the bare name) and any site for *", async () => {
    const asks = async (links: string[], url: string) => {
      const k = controller(true, links);
      const done = k.c.request(link(url));
      const asked = k.current() !== null;
      if (asked) k.wait();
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
    k.wait();
    k.current()!.open();
    await done;
    expect(k.opened).toEqual([other.url]);
    expect(k.prompts.at(-1)).toBeNull();
  });

  it("asks first for a declared site and this KyoubeAI when nobody just clicked", async () => {
    for (const target of [declared, ownPage]) {
      const k = controller(false);
      const done = k.c.request(target);
      expect(k.opened).toEqual([]);
      k.wait();
      k.current()!.open();
      await done;
      expect(k.opened).toEqual([target.url]);
    }
  });

  it("asks first for this KyoubeAI's other addresses, also when the manifest names its host or any site", async () => {
    for (const links of [[], ["kyoube.acme.test"], ["*"]]) {
      const k = controller(true, links);
      const done = k.c.request(ownRoute);
      expect(k.opened).toEqual([]);
      expect(k.current()).toMatchObject({ url: ownRoute.url });
      k.current()!.dismiss();
      await expect(done).rejects.toThrow(/^declined:/);
    }
  });

  it("keeps Open off for a second after each new address, so a double click cannot land on it", async () => {
    expect(OPEN_DELAY_MS).toBe(1_000);
    const k = controller(true);
    const first = k.c.request(other);
    expect(k.current()).toMatchObject({ ready: false });
    k.current()!.open();
    expect(k.opened).toEqual([]);
    k.timers.find((t) => t.ms === LINK_PROMPT_MS)!.fn(); // 25 seconds pass, and the app asks again at once
    await expect(first).rejects.toThrow(/^declined:/);
    const lookalike = link("https://evi1.example/?d=secret");
    const second = k.c.request(lookalike);
    expect(k.current()).toMatchObject({ url: lookalike.url, ready: false });
    k.current()!.open();
    expect(k.opened).toEqual([]);
    k.wait();
    expect(k.current()).toMatchObject({ url: lookalike.url, ready: true });
    k.current()!.open();
    await second;
    expect(k.opened).toEqual([lookalike.url]);
  });

  it("starts the second when the bar appears, and again when it reappears or Open is pressed too early", async () => {
    const k = controller(true);
    const done = k.c.request(other);
    const delays = () => k.timers.filter((t) => t.ms === OPEN_DELAY_MS);
    expect(delays()).toHaveLength(0);
    k.current()!.shown();
    expect(delays()).toHaveLength(1);
    k.current()!.open(); // too early
    expect(delays().map((t) => t.cleared)).toEqual([true, false]);
    delays()[1]!.fn();
    expect(k.current()).toMatchObject({ ready: true });
    k.current()!.shown(); // it was behind the Save bar and is back
    expect(k.current()).toMatchObject({ ready: false });
    k.current()!.open();
    expect(k.opened).toEqual([]);
    delays().at(-1)!.fn();
    k.current()!.open();
    await done;
    expect(k.opened).toEqual([other.url]);
  });

  it("does not bring a settled link back when its second passes", async () => {
    const k = controller(true);
    const done = k.c.request(other);
    k.current()!.shown();
    const { shown } = k.current()!;
    const second = k.timers.find((t) => t.ms === OPEN_DELAY_MS)!;
    k.current()!.dismiss();
    await expect(done).rejects.toThrow(/^declined:/);
    expect(second.cleared).toBe(true);
    second.fn();
    shown();
    expect(k.current()).toBeNull();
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

describe("clickWasInApp", () => {
  it("needs an activation the host page itself did not see", () => {
    expect(HOST_INPUT_MS).toBeGreaterThan(5_000);
    expect(clickWasInApp(true, 100_000, 100_000 - HOST_INPUT_MS)).toBe(true);
    expect(clickWasInApp(true, 100_000, 100_000 - HOST_INPUT_MS + 1)).toBe(false);
    expect(clickWasInApp(true, 100_000, 100_000)).toBe(false);
    expect(clickWasInApp(false, 100_000, 0)).toBe(false);
  });
});
