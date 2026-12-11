import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SECTIONS } from "../anchors.mjs";
import { TEXT_RULES } from "../rules.mjs";
import { THEME_ASSET, ThemeError, overriddenTokens, runTheme, sectionRoutes, selectSidebar } from "../theme.mjs";
import { BUNDLE, CORE_CSS, INDEX_HTML, OTHER_CHUNKS } from "./fixtures/core-2026.1207.0.mjs";

const THEME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The chunk of core 2026.1207.0 that holds the classic sidebar (the fixture's BUNDLE). */
const SIDEBAR_CHUNK = "index-DlZpmlP0.js";
const quiet = () => {};

let root;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "kyoube-theme-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** A core tree with the real 2026.1207.0 excerpts, optionally edited to simulate an upstream change. */
async function coreTree({ bundle = BUNDLE, css = CORE_CSS, html = INDEX_HTML, extraChunks = {} } = {}) {
  const assets = path.join(root, "ui", "dist", "assets");
  await mkdir(assets, { recursive: true });
  await writeFile(path.join(root, "ui", "dist", "index.html"), html);
  await writeFile(path.join(assets, SIDEBAR_CHUNK), bundle);
  await writeFile(path.join(assets, "index-BKwCYne_.css"), css);
  for (const [name, text] of Object.entries({ ...OTHER_CHUNKS, ...extraChunks })) await writeFile(path.join(assets, name), text);
}

/** An edit applied to every chunk of the fixture core, so a text rule or anchor cannot be satisfied by another chunk. */
const editAll = (edit) => ({ bundle: edit(BUNDLE), extraChunks: Object.fromEntries(Object.entries(OTHER_CHUNKS).map(([name, text]) => [name, edit(text)])) });
const readAllJs = async () => {
  const dir = path.join(root, "ui", "dist", "assets");
  return (await Promise.all((await readdir(dir)).filter((name) => name.endsWith(".js")).map((name) => readFile(path.join(dir, name), "utf8")))).join(";");
};
const read = (rel) => readFile(path.join(root, rel), "utf8");
const count = (text, literal) => text.split(literal).length - 1;

describe("runTheme on core 2026.1207.0", () => {
  it("finds the core's toast viewport, which the phone toast cap relies on", async () => {
    await coreTree();
    const result = await runTheme({ root, themeDir: THEME_DIR, log: quiet });
    const { ANCHORS } = await import("../anchors.mjs");
    expect(ANCHORS.map((anchor) => anchor.id)).toEqual(expect.arrayContaining(["toast-viewport", "toast-list"]));
    expect(result.anchors).toBe(ANCHORS.length);
  });

  it("applies every text rule exactly as declared and reports it", async () => {
    await coreTree();
    const lines = [];
    const result = await runTheme({ root, themeDir: THEME_DIR, report: true, log: (line) => lines.push(line) });
    expect(result.rules).toHaveLength(TEXT_RULES.length);
    for (const rule of TEXT_RULES) expect(result.rules).toContain(`${rule.id} ${rule.expect}/${rule.expect}`);
    expect(lines.join("\n")).toMatch(/theme: anchors \d+\/\d+; sidebar sections top=10, work=6, org=4/);
  });

  it("renames Dashboard to Home in both sidebars and the core's last Apps breadcrumbs to Plugins", async () => {
    await coreTree();
    await runTheme({ root, themeDir: THEME_DIR, log: quiet });
    const bundle = await readAllJs();
    // Both sidebars (streamlined and legacy) are renamed; the mobile bar's "Home" links to a path it works out.
    expect(count(bundle, 'to:"/dashboard",label:"Home"')).toBe(2);
    expect(bundle).not.toContain('to:"/dashboard",label:"Dashboard"');
    expect(bundle).toContain('[{label:"Home"}]');
    expect(count(bundle, '{label:"Plugins",href:"/apps"}')).toBe(3);
    expect(bundle).not.toContain('{label:"Apps",href:"/apps"}');
    expect(bundle).not.toContain('{label:"Connectors",href:"/apps"}');
    expect(bundle).toMatch(/[\w$]+\(\[\{label:[\w$]+\.displayName\?\?[\w$]+\.pluginDisplayName\}\]\)/);
    expect(bundle).not.toContain('{label:"System plugins",href:"/company/settings/instance/plugins"}');
  });

  it("renames only the Home page's breadcrumb, not the Responsibilities page's, which is not Home", async () => {
    // Core 2026.1207.0's Responsibilities page (behind the core's experimental Responsibilities switch) sets the same breadcrumb.
    const responsibilities = 'tn(),(0,m.useEffect)(()=>{a([{label:"Dashboard"}])},[a]);const le=G({queryKey:O.responsibilities.overview(s??"__none__",{includeLetGo:r,ownerUserId:t}),queryFn:n(()=>Q.overview(s,{includeLetGo:r,ownerUserId:t}),"queryFn"),enabled:!!s})';
    await coreTree({ extraChunks: { "Responsibilities-iGu8tc-B.js": responsibilities } });
    const result = await runTheme({ root, themeDir: THEME_DIR, log: quiet });
    expect(result.rules).toContain("home-breadcrumb 1/1");
    expect(await read("ui/dist/assets/Responsibilities-iGu8tc-B.js")).toBe(responsibilities);
    expect(await read("ui/dist/assets/Dashboard-BdtSNT5w.js")).toContain('i([{label:"Home"}])},[i]);const k=j.dashboard(t)');
  });

  it("makes dark the default and links the theme after the core stylesheet with the boot flag", async () => {
    await coreTree();
    await runTheme({ root, themeDir: THEME_DIR, log: quiet });
    const html = await read("ui/dist/index.html");
    expect(html).toContain('const fallback = "dark";');
    const core = html.indexOf('/assets/index-BKwCYne_');
    const theme = html.indexOf(`/assets/${THEME_ASSET}`);
    expect(core).toBeGreaterThan(-1);
    expect(theme).toBeGreaterThan(core);
    expect(count(html, THEME_ASSET)).toBe(1);
    expect(html).toContain('root.setAttribute("data-kyoube-shell", "studio")');
    expect(await read(`ui/dist/assets/${THEME_ASSET}`)).toBe(await readFile(path.join(THEME_DIR, "theme.css"), "utf8"));
    const fonts = await readdir(path.join(root, "ui", "dist", "fonts", "kyoube"));
    expect(fonts).toEqual(expect.arrayContaining(["OFL.txt", "InstrumentSerif-Regular-latin.woff2", "InstrumentSerif-Italic-latin.woff2"]));
  });

  it("changes nothing on a dry run", async () => {
    await coreTree();
    await runTheme({ root, themeDir: THEME_DIR, dryRun: true, log: quiet });
    expect(await read("ui/dist/index.html")).toBe(INDEX_HTML);
    expect(await read(`ui/dist/assets/${SIDEBAR_CHUNK}`)).toBe(BUNDLE);
  });

  it("refuses to run twice on the same tree", async () => {
    await coreTree();
    await runTheme({ root, themeDir: THEME_DIR, log: quiet });
    await expect(runTheme({ root, themeDir: THEME_DIR, log: quiet })).rejects.toThrow(/already links kyoube-theme\.css/);
  });
});

describe("runTheme when the core changes", () => {
  async function failureFor(edit) {
    await coreTree(edit);
    const error = await runTheme({ root, themeDir: THEME_DIR, log: quiet }).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(ThemeError);
    // Nothing is written when a check fails.
    expect(await read("ui/dist/index.html")).toBe(edit.html ?? INDEX_HTML);
    return error.message;
  }

  it("names a text rule whose target moved", async () => {
    const message = await failureFor(editAll((text) => text.replaceAll('to:"/dashboard",label:"Dashboard"', 'to:"/dashboard",label:"Overview"')));
    expect(message).toContain('text rule "home-sidebar-label" matched 0 time(s)');
  });

  it("names a text rule that matches more often than declared", async () => {
    const message = await failureFor({ bundle: `${BUNDLE};x([{label:"Dashboard"}])},[x]);const y=z.dashboard(w),` });
    expect(message).toContain('text rule "home-breadcrumb" matched 2 time(s)');
  });

  it("names a hook the skin relies on", async () => {
    const message = await failureFor(editAll((text) => text.replaceAll("} avatar`", "} portrait`")));
    expect(message).toContain('anchor "agent-avatar-label"');
  });

  it("stops when the hidden Org section gains a link", async () => {
    const bundle = BUNDLE.replace('label:"Org",collapsible', 'label:"Org",collapsible:x,y:[{to:"/reports",label:"Reports"}],z');
    const message = await failureFor({ bundle });
    expect(message).toContain('sidebar section "org" changed: added [/reports]');
  });

  it("only reports a new link in a section the skin keeps", async () => {
    await coreTree({ bundle: BUNDLE.replace('label:"Work",collapsible', 'label:"Work",collapsible:x,y:[{to:"/reports",label:"Reports"}],z') });
    const lines = [];
    await runTheme({ root, themeDir: THEME_DIR, report: true, log: (line) => lines.push(line) });
    expect(lines.join("\n")).toContain("work=7 (new: /reports)");
  });

  describe("with more than one sidebar chunk (core 2026.1117 and later ship three)", () => {
    const top = SECTIONS[0];
    const org = SECTIONS.find((section) => section.id === "org");
    const from = BUNDLE.indexOf(top.start);
    // A stale sidebar: Top and Work only, cut before Org; "Dashboard" renamed so no text rule counts it twice.
    const staleTopAndWork = BUNDLE.slice(from, BUNDLE.indexOf(org.start)).replace('label:"Dashboard"', 'label:"Dash"');
    const staleAll = BUNDLE.slice(from, BUNDLE.indexOf(org.end) + org.end.length).replace('label:"Dashboard"', 'label:"Dash"');
    const noChats = (text) => text.replaceAll('to:"/chats"', 'to:"/gone"');
    const STALE = "Layout.production-AAAA.js";

    it("verifies the real sidebar and names its file when an older chunk that sorts first lacks a link", async () => {
      await coreTree({ extraChunks: { [STALE]: noChats(staleAll) } });
      const lines = [];
      const result = await runTheme({ root, themeDir: THEME_DIR, report: true, log: (line) => lines.push(line) });
      expect(result.sidebarFile).toBe(path.join("ui", "dist", "assets", SIDEBAR_CHUNK));
      expect(lines.join("\n")).toContain(`verified in ${result.sidebarFile}`);
    });

    it("fails when the real sidebar loses /chats although a stale chunk still has it", async () => {
      const message = await failureFor({ bundle: noChats(BUNDLE), extraChunks: { [STALE]: staleTopAndWork } });
      expect(message).toContain('sidebar section "top" no longer links [/chats]');
    });

    it("stops when two chunks both match every section, naming them", async () => {
      const message = await failureFor({ extraChunks: { [STALE]: staleAll } });
      expect(message).toContain("more than one place");
      expect(message).toContain(path.join("ui", "dist", "assets", STALE));
      expect(message).toContain(path.join("ui", "dist", "assets", SIDEBAR_CHUNK));
    });

    it("stops when a second full copy of the sidebar sits in the same file", async () => {
      const message = await failureFor({ bundle: `${BUNDLE};${staleAll}` });
      expect(message).toContain("more than one place");
      expect(message).toContain("(copy 1)");
      expect(message).toContain("(copy 2)");
    });

    it("still fails when the real sidebar loses /chats and an older copy in the same file keeps it", async () => {
      const message = await failureFor({ bundle: `${noChats(BUNDLE)};${staleTopAndWork}` });
      expect(message).toContain('sidebar section "top" no longer links [/chats]');
    });
  });

  it("names a token the core stopped declaring", async () => {
    const message = await failureFor({ css: CORE_CSS.replace(/--sidebar-border:[^;}]*;?/, "") });
    expect(message).toContain("the core no longer declares --sidebar-border");
  });

  it("stops when index.html lost the dark-default anchor", async () => {
    const message = await failureFor({ html: INDEX_HTML.replace('const fallback = prefersDark ? "dark" : "light";', "const fallback = pick();") });
    expect(message).toContain('text rule "dark-by-default" matched 0 time(s)');
  });
});

describe("helpers", () => {
  it("lists the routes between two literals", () => {
    expect(sectionRoutes('a label:"X" {to:"/one"} {to:"/two"} END {to:"/three"}', 'label:"X"', "END")).toEqual(["/one", "/two"]);
    expect(sectionRoutes("nothing here", 'label:"X"', "END")).toBeNull();
  });

  describe("selectSidebar", () => {
    const section = (id, start, end, expected, mode = "contains") => ({ id, start, end, expected, mode });
    const SECS = [section("a", 'A[', "]A", ["/one", "/two"]), section("b", 'B[', "]B", ["/three"])];
    const chunk = (...routes) => `A[{to:"/one"}{to:"/two"}]A B[${routes.map((r) => `{to:"${r}"}`).join("")}]B`;

    it("returns the one file in which every section matches", () => {
      const picked = selectSidebar([{ file: "old.js", text: 'A[{to:"/one"}]A' }, { file: "real.js", text: chunk("/three") }], SECS);
      expect(picked.problems).toEqual([]);
      expect(picked.file).toBe("real.js");
      expect(picked.sections.map((r) => r.routes)).toEqual([["/one", "/two"], ["/three"]]);
    });

    it("refuses to choose between two files that both match", () => {
      const picked = selectSidebar([{ file: "a.js", text: chunk("/three") }, { file: "b.js", text: chunk("/three") }], SECS);
      expect(picked.file).toBeNull();
      expect(picked.problems.join()).toContain("more than one place (a.js, b.js)");
    });

    it("reports the closest file when none matches, so a stale one cannot cover for the real one", () => {
      const picked = selectSidebar([{ file: "stale.js", text: "nothing" }, { file: "real.js", text: chunk("/other") }], SECS);
      expect(picked.file).toBe("real.js");
      expect(picked.problems.join()).toContain('sidebar section "b" no longer links [/three]');
    });

    it("counts extra links against an exact section only", () => {
      const exact = [section("a", 'A[', "]A", ["/one"], "exact")];
      const loose = [section("a", 'A[', "]A", ["/one"], "contains")];
      const texts = [{ file: "two.js", text: 'A[{to:"/one"}{to:"/x"}{to:"/y"}]A' }, { file: "one.js", text: 'A[{to:"/one"}{to:"/x"}]A' }];
      expect(selectSidebar(texts, exact).file).toBe("one.js");
      expect(selectSidebar(texts, exact).problems.join()).toContain("added [/x]");
      // Contains-mode extras are no difference at all, so both match and the choice is ambiguous.
      expect(selectSidebar(texts, loose).problems.join()).toContain("more than one place");
    });

    it("tells the copies apart when a file holds two sidebars, and uses the one that matches", () => {
      const text = `A[{to:"/one"}]A B[{to:"/three"}]B ${chunk("/three")}`;
      const picked = selectSidebar([{ file: "both.js", text }], SECS);
      expect(picked.problems).toEqual([]);
      expect(picked.file).toBe("both.js (copy 2)");
    });

    it("refuses to choose between two copies in one file that both match", () => {
      const picked = selectSidebar([{ file: "dup.js", text: `${chunk("/three")} ${chunk("/three")}` }], SECS);
      expect(picked.file).toBeNull();
      expect(picked.problems.join()).toContain("dup.js (copy 1), dup.js (copy 2)");
    });
  });

  it("reads the sidebar sections the fixture was cut from", () => {
    // Routes in order of first appearance: Top names /issues twice (the combined Inbox-and-Tasks link and the plain one).
    for (const section of SECTIONS) expect([...new Set(sectionRoutes(BUNDLE, section.start, section.end))]).toEqual(section.expected);
  });

  it("collects the core tokens theme.css overrides, not its own", () => {
    const tokens = overriddenTokens(":root{--background:#fff;--kyoube-accent:#0f766e;/* --commented:1 */}.dark{--background:#000}");
    expect(tokens).toEqual(["--background"]);
  });
});

describe("theme.css", () => {
  const cssPromise = readFile(path.join(THEME_DIR, "theme.css"), "utf8");
  const GATE = ':is(:root[data-kyoube-shell="studio"] aside:has(> nav button > svg.lucide-square-pen), aside:has([data-kyoube-studio="team"]))';
  // The toast cap is gated on the boot flag, which stays set while the Studio
  // roster is on the page (boot.js clears it after 6 s otherwise).
  const TOAST_GATE = ':root[data-kyoube-shell="studio"] aside[aria-live="polite"][aria-atomic="false"]';
  const AGENT_HEADER_GATE = ':root[data-kyoube-shell="studio"] .agent-settings-content > header';

  it("shows at most the two newest toasts on a phone, and leaves where they sit to the core", async () => {
    const css = (await cssPromise).replace(/\/\*[\s\S]*?\*\//g, "");
    const media = css.slice(css.indexOf("@media (max-width: 639px)"));
    expect(media).toContain(`${TOAST_GATE} > ol > :nth-child(n+3) { display: none; }`);
    // Since core 2026.1207 the toast viewport sits above the bottom tab bar and inside the screen's edges by itself.
    expect(css).not.toMatch(new RegExp(`${TOAST_GATE.replace(/[[\]().*+?^$|\\]/g, "\\$&")} \\{`));
  });

  /** Splits a selector list on its top-level commas (not those inside :is(), :has(), attribute values). */
  function splitSelectors(list) {
    const parts = [];
    let depth = 0;
    let quote = null;
    let start = 0;
    for (let i = 0; i < list.length; i += 1) {
      const ch = list[i];
      if (quote) { if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(" || ch === "[") depth += 1;
      else if (ch === ")" || ch === "]") depth -= 1;
      else if (ch === "," && depth === 0) { parts.push(list.slice(start, i)); start = i + 1; }
    }
    parts.push(list.slice(start));
    return parts;
  }

  function rules(css) {
    const flat = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const out = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    for (const match of flat.matchAll(re)) out.push({ selector: match[1].trim(), body: match[2] });
    return out;
  }

  it("gates every rule that hides or moves core UI on Studio being present", async () => {
    const css = await cssPromise;
    const offenders = rules(css)
      .filter((rule) => /(?<![\w-])display\s*:\s*none|(?<![\w-])order\s*:/.test(rule.body))
      .filter((rule) => !rule.selector.startsWith("@"))
      .flatMap((rule) => splitSelectors(rule.selector))
      .map((selector) => selector.trim())
      .filter((selector) => selector.length > 0)
      .filter((selector) => !selector.includes(GATE) && !selector.includes('[data-kyoube-studio="home"]') && !selector.includes("[data-kyoube-page]") && !selector.includes("[data-kyoube-nav") && !selector.includes(TOAST_GATE) && !selector.includes(AGENT_HEADER_GATE));
    expect(offenders).toEqual([]);
  });

  it("sets every colour it sets in light mode again for dark mode", async () => {
    const css = (await cssPromise).replace(/\/\*[\s\S]*?\*\//g, "");
    const block = (name) => {
      const start = css.indexOf(`${name} {`);
      return css.slice(start, css.indexOf("}", start));
    };
    const names = (text) => [...text.matchAll(/(--[a-z0-9-]+)\s*:\s*(#|rgb|color-mix)/g)].map((m) => m[1]);
    const light = names(block(":root")).filter((name) => !name.startsWith("--agent-"));
    const dark = new Set(names(block(".dark")));
    expect(light.filter((name) => !dark.has(name))).toEqual([]);
  });

  it("recolours the core's human-message bubble through its own token, in both modes", async () => {
    const css = (await cssPromise).replace(/\/\*[\s\S]*?\*\//g, "");
    const block = (name) => {
      const start = css.indexOf(`${name} {`);
      return css.slice(start, css.indexOf("}", start));
    };
    expect(block(":root")).toMatch(/--liveness-blue:\s*#0f766e;/);
    expect(block(".dark")).toMatch(/--liveness-blue:\s*#0f766e;/);
  });

  /** Whether an element (class string, has children) matches a compound selector made of .class, [class*="x"] and :empty. */
  function matchesCompound(compound, element) {
    const classes = element.className.split(/\s+/);
    for (const token of compound.match(/\.[\w-]+|\[class\*="[^"]+"\]|:empty/g) ?? []) {
      if (token === ":empty") { if (element.children) return false; }
      else if (token.startsWith("[")) { if (!element.className.includes(token.slice(9, -2))) return false; }
      else if (!classes.includes(token.slice(1))) return false;
    }
    return true;
  }

  it("recolours the core's Live chips and counts by the pulsing blue dot they all hold, never by a bare blue utility", async () => {
    const css = (await cssPromise).replace(/\/\*[\s\S]*?\*\//g, "");
    const live = rules(css).filter((rule) => !rule.selector.startsWith("@") && /blue-|animate-pulse|tc-live-ping/.test(rule.selector));
    expect(live.length).toBeGreaterThanOrEqual(5);
    // The core colours these with Tailwind blue classes (--liveness-blue reaches only the message bubbles), so each
    // selector must be tied to a pulsing BLUE dot: a rule keyed on "text-blue-*" alone would recolour unrelated text.
    const selectors = live.flatMap((rule) => splitSelectors(rule.selector)).map((selector) => selector.trim());
    expect(selectors.filter((selector) => !/(animate-pulse|tc-live-ping)/.test(selector))).toEqual([]);
    // Wherever a rule names the pulse, it names a blue, empty dot: a skeleton wrapper, or the running tool icon (below), is not one.
    for (const selector of selectors) for (const pulse of selector.match(/\.(?:animate-pulse|tc-live-ping)(?:\.[\w-]+|\[class\*="[^"]+"\]|:empty)*/g) ?? []) {
      expect(pulse, selector).toContain('[class*="bg-blue-"]');
      expect(pulse, selector).toContain(":empty");
    }
    // Brand teal from the theme's own tokens, which are set again for dark mode.
    for (const rule of live) expect(rule.body).toMatch(/var\(--kyoube-(working|accent)\)/);
  });

  it("recolours a dot, and not the agent page's 24px running tool icon that carries the same blue and pulse classes", async () => {
    const css = (await cssPromise).replace(/\/\*[\s\S]*?\*\//g, "");
    const dotSelectors = rules(css)
      .filter((rule) => /background-color: var\(--kyoube-working\)/.test(rule.body))
      .flatMap((rule) => splitSelectors(rule.selector))
      .map((selector) => selector.trim().split(/\s*\+\s*/).pop());
    expect(dotSelectors.length).toBeGreaterThanOrEqual(3);
    const dots = [
      "animate-pulse absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75",
      "tc-live-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-70",
      "relative inline-flex rounded-full h-2 w-2 bg-blue-500",
      "h-2 w-2 animate-pulse rounded-full bg-blue-400",
    ];
    // class string of the tool-call group's activity icon (AgentDetailPage, 2026.1117.0 and 2026.1207.0) while a run is active: it holds an svg
    const toolIcon = "inline-flex h-6 w-6 items-center justify-center rounded-full border shadow-sm border-blue-500/25 bg-blue-500/[0.08] text-blue-600 dark:text-blue-300 animate-pulse";
    for (const className of dots) expect(dotSelectors.some((selector) => matchesCompound(selector, { className, children: false })), className).toBe(true);
    expect(dotSelectors.filter((selector) => matchesCompound(selector, { className: toolIcon, children: true }))).toEqual([]);
  });

  it("keeps a hovered Live link readable: the tint stays at 10% (4.58:1 on #fafafa), only the border strengthens", async () => {
    const css = (await cssPromise).replace(/\/\*[\s\S]*?\*\//g, "");
    const hover = css.slice(css.indexOf("@media (hover: hover)"), css.indexOf("/* ── The core agent page"));
    expect(hover).not.toMatch(/(?:2|3)\d%, transparent/);
    expect(hover).toMatch(/background-color: color-mix\(in oklab, var\(--kyoube-accent\) 10%, transparent\)/);
  });

  it("sets the agent's name (the core's h1) in the display face, by structure and never by text", async () => {
    const css = (await cssPromise).replace(/\/\*[\s\S]*?\*\//g, "");
    const header = ':root[data-kyoube-shell="studio"] .agent-settings-content > header';
    const rule = (selector) => {
      const start = css.indexOf(`${selector} {`);
      expect(start, selector).toBeGreaterThan(-1);
      return css.slice(start, css.indexOf("}", start));
    };
    // Since core 2026.1207 the h1 is the agent's name, and the line under it ends in its title (.agent-header-custom-title).
    const h1 = rule(`${header} div:has(> h1):has(+ div > .agent-header-custom-title:last-child) > h1`);
    expect(h1).toMatch(/font-family: var\(--kyoube-font-display\)/);
    expect(h1).toMatch(/font-size: 34px/);
    // Nothing in the header is moved or hidden: the core's order is already the profile's.
    const own = rules(css).filter((r) => r.selector.includes(".agent-settings-content > header"));
    for (const r of own) expect(r.body, r.selector).not.toMatch(/(?<![\w-])order\s*:|display\s*:\s*(none|contents)/);
  });

  it("never nests :has() inside :has(), which browsers drop as invalid (the whole rule then silently does nothing)", async () => {
    const css = (await cssPromise).replace(/\/\*[\s\S]*?\*\//g, "");
    const nested = [];
    for (const match of css.matchAll(/:has\(/g)) {
      let depth = 1;
      let i = match.index + match[0].length;
      for (; i < css.length && depth > 0; i += 1) {
        if (css[i] === "(") depth += 1;
        else if (css[i] === ")") depth -= 1;
      }
      if (css.slice(match.index + match[0].length, i).includes(":has(")) nested.push(css.slice(match.index, Math.min(i, match.index + 100)));
    }
    expect(nested).toEqual([]);
  });

  it("restyles the agent header only when it is shaped the way it was read (name heading, then a line ending in the title), so a changed core keeps its own look", async () => {
    const css = (await cssPromise).replace(/\/\*[\s\S]*?\*\//g, "");
    const own = rules(css).filter((rule) => rule.selector.includes(".agent-settings-content > header") && /\bh1\b/.test(rule.selector));
    expect(own.length).toBeGreaterThanOrEqual(1);
    for (const rule of own) expect(rule.selector, rule.selector).toContain("div:has(> h1):has(+ div > .agent-header-custom-title:last-child)");
  });

  it("never names the upstream project, which the rebrand sweep would flag", async () => {
    expect(await cssPromise).not.toMatch(/Paperclip/);
  });
});
