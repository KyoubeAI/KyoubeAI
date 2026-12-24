#!/usr/bin/env node
/**
 * Ruling P4-R22: ask a real browser where the app policy ends up.
 *
 * Everything else about `buildSrcdoc` is checked against the *string* it
 * produces (tests/unit/srcdoc.spec.ts), which can only ever assert what we
 * believe an HTML parser will do with those bytes — and the whole point of
 * ruling P3-R16 is that believing that is exactly the mistake. So each shape in
 * tests/fixtures/srcdoc-cases.ts is built with a stub SDK, written to a temp
 * file, and loaded in headless Chrome; a checker script appended after all app
 * content asks the browser's own DOM three things:
 *
 *   1. the Content-Security-Policy meta's parent element is HEAD (a meta the
 *      parser re-parented into the body governs nothing at all),
 *   2. it is the head's first element child, and no element in the document
 *      precedes it — so every app-authored node is parsed under the policy,
 *   3. the handshake nonce (ruling P4-R18) reached the SDK, and neither copy of
 *      it survived the SDK's install (ruling P4-R29): the global is gone and so
 *      is the `<script>` element that carried it, so app code can reach the
 *      nonce through neither `window` nor the DOM.
 *
 * A last probe asks whether a sandboxed app can open a WebRTC connection under the
 * app policy, and whether the browser enforces a `webrtc 'block'` directive if one is added. APP_CSP
 * and the browser have to agree: a browser that enforces it while the policy lacks it, or a policy
 * that carries a directive the browser ignores, fails the check. Chrome 152 reports "Unrecognized
 * Content-Security-Policy directive 'webrtc'", so the check passes with the residual printed
 * (SECURITY.md, Apps).
 *
 * The links probe mounts the real `AppRunner` and SDK on a page served from this machine and clicks
 * in it (docs/apps.md, "Opening links"): a declared site and a page of the company that only shows
 * something open in a new tab at once, anything else shows the bar and opens nothing until Open is
 * pressed a second later, also behind a Save bar or under fast clicks, and `window.open` inside the
 * frame is still blocked. The addresses are under `.invalid`, which
 * never resolves.
 *
 * No network: `--host-resolver-rules=MAP * ~NOTFOUND` fails every lookup, and
 * the policy under test blocks the fetch in the attacker fixtures regardless.
 *
 * Exit codes: 0 when every shape passes *or* no Chrome is installed (it prints
 * `SKIPPED: no Chrome found` and returns 0 — a developer without Chrome is not
 * a broken build), 1 when a shape fails or the browser cannot be driven, 2 when
 * no Chrome is installed and CI=true (a CI runner that lost its Chrome must not
 * pass by skipping).
 */
import esbuild from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_CSP, buildSrcdoc, newAppNonce } from "../plugins/kyoube-apps/src/ui/apps/srcdoc.ts";
import { ALL_SRCDOC_CASES } from "../plugins/kyoube-apps/tests/fixtures/srcdoc-cases.ts";
import { Page, withBrowser } from "./lib/cdp.mjs";
import { readAttrVerdict, requireChrome, runShapes } from "./lib/check-kit.mjs";
import { dumpDom } from "./lib/headless-chrome.mjs";

/**
 * Stands in for the real SDK bundle, which this script deliberately does not
 * build or import: what is under test is where the runner's head lands, not
 * what the SDK does once it is there. It does mirror what the SDK does at parse
 * time — read the nonce, delete the global, and remove the script element that
 * carried it, found the same way (`document.currentScript.previousElementSibling`
 * with its text checked) — so the browser gets to confirm both that a plain
 * `window.x = "…"` assignment really is deletable and that the element the SDK
 * looks for is the one the runner wrote.
 */
const STUB_SDK = `window.__kyoubeStub = (function () {
  var n = window.__kyoubeNonce;
  delete window.__kyoubeNonce;
  var self = document.currentScript;
  var previous = self ? self.previousElementSibling : null;
  var removable = !!previous && previous.tagName === "SCRIPT" && (previous.textContent || "").indexOf("window.__kyoubeNonce=") === 0;
  if (removable) previous.remove();
  return { sawNonce: typeof n === "string" && n.length >= 16, found: removable };
})();`;

/** Appended after every app-authored byte, so it sees the finished parse tree. */
const CHECKER = `<script>(function () {
  var metas = document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]');
  var meta = metas[0] || null;
  var head = document.head;
  var precede = [];
  if (meta) {
    var all = document.querySelectorAll("*");
    for (var i = 0; i < all.length; i += 1) {
      var el = all[i];
      if (el === meta || el === document.documentElement || el === head) continue;
      if (!(meta.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) precede.push(el.tagName);
    }
  }
  var nonceScripts = 0;
  var scripts = document.querySelectorAll("script");
  for (var j = 0; j < scripts.length; j += 1) {
    if ((scripts[j].textContent || "").indexOf("window.__kyoubeNonce=") === 0) nonceScripts += 1;
  }
  document.documentElement.setAttribute("data-kyoube-check", JSON.stringify({
    policies: metas.length,
    parent: meta && meta.parentElement ? meta.parentElement.tagName : null,
    firstInHead: !!meta && head.firstElementChild === meta,
    precede: precede,
    csp: meta ? meta.getAttribute("content") : null,
    stub: window.__kyoubeStub || null,
    nonceScripts: nonceScripts,
    nonceGlobal: "__kyoubeNonce" in window,
  }));
})();</script>`;

function problemsFor(shape, verdict, dom, nonce) {
  const problems = [];
  if (verdict.policies !== 1) problems.push(`expected exactly one CSP meta, found ${verdict.policies}`);
  if (verdict.parent !== "HEAD") problems.push(`the CSP meta's parent is ${verdict.parent ?? "nothing"}, not HEAD`);
  if (!verdict.firstInHead) problems.push("the CSP meta is not the head's first element");
  if (verdict.precede.length > 0) problems.push(`elements parsed before the policy: ${verdict.precede.join(", ")}`);
  if (verdict.csp !== APP_CSP) problems.push(`the policy in the DOM is not the one we shipped: ${verdict.csp}`);
  if (!verdict.stub) problems.push("the SDK script did not run");
  else {
    if (!verdict.stub.sawNonce) problems.push("the SDK did not receive the handshake nonce");
    if (!verdict.stub.found) problems.push("the SDK did not find the nonce script where the placement contract says it is");
  }
  // Ruling P4-R29: after the SDK installs, app code can reach the nonce through
  // neither `window` nor the DOM.
  if (verdict.nonceGlobal) problems.push("the nonce global survived the SDK's delete — app code could read it");
  if (verdict.nonceScripts !== 0) problems.push(`the nonce script is still in the DOM (${verdict.nonceScripts} of them) — app code could read it back out`);
  // The value itself, not the shape of the assignment: this is the one check
  // that would still fail if the nonce leaked into some *other* node.
  if (dom.includes(nonce)) problems.push("the nonce's value is still somewhere in the serialised DOM");
  // The app's own content still has to be there, after the policy: a document
  // that lost it would pass every check above for the wrong reason.
  if (shape.marker !== null && !dom.includes(shape.marker)) problems.push(`the app's own content (${JSON.stringify(shape.marker)}) is missing from the DOM`);
  return problems;
}

/** What an app document does with WebRTC: builds a connection, a data channel and an offer, then reports to its parent. */
const RTC_PROBE = (id) => `<script>(async function () {
  var r = { opened: false, error: null };
  try {
    var pc = new RTCPeerConnection({ iceServers: [] });
    pc.createDataChannel("probe");
    var offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    r.opened = !!offer.sdp;
  } catch (e) { r.error = e.name + ": " + e.message; }
  parent.postMessage({ id: ${JSON.stringify(id)}, result: r }, "*");
})();</script>`;

const attr = (value) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/**
 * Two sandboxed frames carrying the app's sandbox tokens: one under APP_CSP as shipped, one under it
 * plus `webrtc 'block'`. Returns what each could do, so the caller can see whether the browser
 * enforces the directive at all.
 */
async function probeWebRtc(chrome, dir) {
  const sandbox = "allow-scripts allow-forms allow-modals allow-downloads";
  const frame = (policy, id) => `<iframe sandbox="${sandbox}" srcdoc="${attr(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${RTC_PROBE(id)}`)}"></iframe>`;
  const file = path.join(dir, "webrtc.html");
  await writeFile(file, `<!doctype html><script>window.results = {}; addEventListener("message", function (e) { window.results[e.data.id] = e.data.result; });</script>${frame(APP_CSP, "shipped")}${frame(`${APP_CSP}; webrtc 'block'`, "blocked")}`, "utf8");
  return withBrowser(chrome, async (cdp) => {
    const page = await Page.open(cdp);
    await page.goto(`file://${file}`, { settleMs: 500 });
    return page.waitForFunction("Object.keys(window.results).length === 2 && window.results", { timeoutMs: 15_000 });
  });
}

/** Problems with how APP_CSP and the browser agree about `webrtc 'block'`; also prints the outcome. */
async function webRtcProblems(chrome, dir) {
  const { shipped, blocked } = await probeWebRtc(chrome, dir);
  const enforced = shipped.opened && !blocked.opened;
  const carries = APP_CSP.includes("webrtc 'block'");
  console.log(`  webrtc: a sandboxed app ${shipped.opened ? "can open a peer connection" : `cannot (${shipped.error})`}; with webrtc 'block' it ${blocked.opened ? "still can: the browser does not enforce the directive" : `cannot (${blocked.error})`}`);
  if (enforced && !carries) return ["the browser enforces webrtc 'block' and APP_CSP does not carry it: add it"];
  if (!enforced && carries) return ["APP_CSP carries webrtc 'block' but this browser does not enforce it, so apps can still open a peer connection"];
  if (!enforced) console.log("  residual: apps can open WebRTC connections and nothing here can stop it (SECURITY.md, Apps)");
  return [];
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The app the links probe runs: each click anywhere in it does the next step, and says so in a toast. */
const LINK_APP = `<!doctype html><html><body style="margin:0"><button id="go" style="width:100vw;height:100vh">Next</button><script>
var steps = [
  function () { var opened = null; try { opened = window.open("https://popup.invalid/"); } catch (e) {} kyoube.ui.toast(opened ? "window.open worked" : "window.open blocked"); },
  function () { ask("https://declared.invalid/docs?a=1"); },
  function () { ask("https://declared.invalid/docs?a=2"); },
  function () { ask("https://undeclared.invalid/collect?d=secret"); },
  function () { ask("/acme/data?x=1"); },
  function () { ask("/acme/data?x=2"); },
  function () { ask("/mcp/oauth/authorize?client_id=https://undeclared.invalid/"); },
];
// Not named open: that would replace window.open, which the first step is there to try.
function ask(url) { kyoube.ui.openLink(url).then(function () { kyoube.ui.toast("opened " + url); }, function (e) { kyoube.ui.toast(e.code + " " + url); }); }
document.getElementById("go").addEventListener("click", function () { var step = steps.shift(); if (step) step(); });
kyoube.ready().then(function () {
  kyoube.ui.toast("ready");
  // Nobody has clicked, so both ask: the file first, and the link must not take its place under a double click.
  kyoube.ui.download("a.csv", "a").then(function () { kyoube.ui.toast("saved"); }, function (e) { kyoube.ui.toast(e.code + " a.csv"); });
  ask("https://undeclared.invalid/behind-the-save-bar");
});
</script></body></html>`;

/** The real runner, bridge, link controller and SDK, as one script for a page of our own. */
async function bundleRunner() {
  const bundle = async (options) => (await esbuild.build({ bundle: true, write: false, platform: "browser", format: "iife", target: ["es2022"], logLevel: "silent", ...options })).outputFiles[0].text;
  const sdk = await bundle({ entryPoints: [path.join(ROOT, "packages/kyoube-app-sdk/src/sdk.ts")] });
  const context = { app: { slug: "links", name: "Links", version: 1 }, links: ["declared.invalid"] };
  return bundle({
    stdin: {
      contents: `
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import { AppRunner } from "./src/ui/apps/AppRunner.tsx";
        window.toasts = [];
        createRoot(document.getElementById("root")).render(createElement(AppRunner, {
          source: ${JSON.stringify(LINK_APP)}, context: ${JSON.stringify(context)},
          onData: async () => null, onToast: (title) => { window.toasts.push(title); }, onOpenApp: () => {},
        }));`,
      resolveDir: path.join(ROOT, "plugins/kyoube-apps"),
      loader: "js",
    },
    jsx: "automatic",
    define: { __KYOUBE_APP_SDK__: JSON.stringify(sdk), "process.env.NODE_ENV": '"production"' },
  });
}

/** Problems with how a link leaves a running app, driven by real clicks. */
async function linkProblems(chrome) {
  const script = await bundleRunner();
  const server = createServer((request, response) => {
    if (request.url === "/runner.js") return response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(script);
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end('<!doctype html><div id="root"></div><script src="/runner.js"></script>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  // An Apps page's own address: the runner reads the company off it.
  const home = `${origin}/acme/app-artifact/links`;
  try {
    return await withBrowser(chrome, async (cdp) => {
      const page = await Page.open(cdp);
      await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
      await page.goto(home, { settleMs: 0 });
      const problems = [];
      const settle = () => new Promise((resolve) => setTimeout(resolve, 750));
      const said = (title) => page.waitForFunction(`window.toasts.includes(${JSON.stringify(title)})`, { timeoutMs: 10_000 });
      /** The addresses of the tabs other than the harness's own. */
      const tabs = async () => (await cdp.send("Target.getTargets")).targetInfos
        .filter((target) => target.type === "page" && target.url !== "about:blank" && target.url !== home)
        .map((target) => target.url).sort();
      const barShown = () => page.evaluate("!!document.querySelector('[data-kyoube-link-bar]')");
      /** A real click in the middle of what `selector` finds, so the browser counts it as the viewer's. */
      const click = async (selector, times = 1) => {
        await page.send("Page.bringToFront");
        const { x, y } = await page.evaluate(`(function () { var r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + Math.min(r.height, 100) / 2 }; })()`);
        for (let count = 1; count <= times; count += 1) for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: count });
      };
      const expectTabs = async (expected, when) => {
        await settle();
        const found = await tabs();
        if (JSON.stringify(found) !== JSON.stringify([...expected].sort())) problems.push(`${when}: expected the tabs ${JSON.stringify(expected)}, found ${JSON.stringify(found)}`);
      };
      await said("ready");
      // The frame is its own process: a click sent before the browser has drawn it can miss.
      await settle();

      // A click on the host page, or on what opened the app, is not a click in the app for six seconds.
      const hostClickPasses = () => new Promise((resolve) => setTimeout(resolve, 6_200));
      const openIsOff = () => page.evaluate("document.querySelector('[data-kyoube-link-bar] button').getAttribute('aria-disabled') === 'true'");
      const openIsOn = () => page.waitForFunction("document.querySelector('[data-kyoube-link-bar] button').getAttribute('aria-disabled') !== 'true'", { timeoutMs: 5_000 });
      const barAsks = () => page.waitForFunction("!!document.querySelector('[data-kyoube-link-bar]')", { timeoutMs: 10_000 });

      await page.waitForFunction("!!document.querySelector('[data-kyoube-save-bar]')", { timeoutMs: 10_000 });
      if (await barShown()) problems.push("the link bar shows together with the Save bar");
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      await click("[data-kyoube-save-bar] button", 2);
      await said("saved");
      await barAsks();
      await expectTabs([], "after a double click on Save with a link waiting behind it");
      await openIsOn();
      await click("[data-kyoube-link-bar] button:last-child");
      await said("declined https://undeclared.invalid/behind-the-save-bar");

      await click("iframe");
      await page.waitForFunction("window.toasts.some(function (t) { return t.indexOf('window.open') === 0; })", { timeoutMs: 10_000 });
      if (!(await page.evaluate("window.toasts.includes('window.open blocked')"))) problems.push("window.open inside the app frame was not blocked");
      await expectTabs([], "after window.open in the frame");

      await hostClickPasses();

      const declared = "https://declared.invalid/docs?a=1";
      await click("iframe");
      await said(`opened ${declared}`)
      if (await barShown()) problems.push("a declared link showed the bar");
      await expectTabs([declared], "after a click on a declared link");
      // Opening a tab is a click of the host page's own making, which must not count as the viewer's.
      const next = "https://declared.invalid/docs?a=2";
      await click("iframe");
      await page.waitForFunction(`window.toasts.includes(${JSON.stringify(`opened ${next}`)}) || !!document.querySelector('[data-kyoube-link-bar]')`, { timeoutMs: 10_000 });
      if (await barShown()) return ["a second declared link right after the first showed the bar"];
      await expectTabs([declared, next], "after a second click right after the first");

      const undeclared = "https://undeclared.invalid/collect?d=secret";
      await click("iframe");
      await barAsks();
      if (!(await openIsOff())) problems.push("Open worked the moment the bar appeared");
      for (let count = 0; count < 6; count += 1) {
        await click("[data-kyoube-link-bar] button");
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      if (!(await page.evaluate(`document.querySelector('[data-kyoube-link-bar]').textContent.includes(${JSON.stringify(undeclared)})`))) problems.push("the bar does not show the whole address");
      await expectTabs([declared, next], "while the bar waits");
      await openIsOn();
      await click("[data-kyoube-link-bar] button");
      await said(`opened ${undeclared}`);
      await expectTabs([declared, next, undeclared], "after Open");
      if (await barShown()) problems.push("the bar stayed after Open");

      // Open was a click on the host page: the app cannot use it for a page that would open at once.
      const page1 = `${origin}/acme/data?x=1`, page2 = `${origin}/acme/data?x=2`;
      await click("iframe");
      await barAsks();
      await openIsOn();
      await click("[data-kyoube-link-bar] button");
      await said("opened /acme/data?x=1");
      await expectTabs([declared, next, undeclared, page1], "after Open on a page of the company");
      await hostClickPasses();

      await click("iframe");
      await said("opened /acme/data?x=2");
      if (await barShown()) problems.push("a page of the company showed the bar");
      await expectTabs([declared, next, undeclared, page1, page2], "after a click on a page of the company");

      await click("iframe");
      await barAsks();
      await expectTabs([declared, next, undeclared, page1, page2], "while one of the server's own addresses waits");
      console.log(problems.length === 0 ? "  links: declared and company pages open at once, everything else waits for Open, Open waits a second, window.open stays blocked" : "  links: failed");
      return problems;
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function main() {
  const { chrome, exitCode } = requireChrome("app-policy browser check");
  if (!chrome) return exitCode;
  console.log(`browser-check: ${chrome}`);
  const dir = await mkdtemp(path.join(tmpdir(), "kyoube-browser-check-"));
  const profile = await mkdtemp(path.join(tmpdir(), "kyoube-chrome-profile-"));
  let failures = 0;
  try {
    failures += await runShapes(ALL_SRCDOC_CASES, async (shape, index) => {
      const file = path.join(dir, `case-${String(index).padStart(2, "0")}.html`);
      const nonce = newAppNonce();
      await writeFile(file, buildSrcdoc(shape.source, STUB_SDK, nonce) + CHECKER, "utf8");
      const dom = dumpDom(chrome, profile, file);
      return problemsFor(shape, readAttrVerdict(dom, "data-kyoube-check"), dom, nonce);
    });
    failures += await runShapes([{ name: "webrtc probe" }], () => webRtcProblems(chrome, dir)
      .catch((error) => [`the WebRTC probe could not run: ${error instanceof Error ? error.message : String(error)}`]));
    failures += await runShapes([{ name: "links probe" }], () => linkProblems(chrome)
      .catch((error) => [`the links probe could not run: ${error instanceof Error ? error.message : String(error)}`]));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
  const total = ALL_SRCDOC_CASES.length;
  console.log(failures === 0 ? `browser-check: ${total} app document shapes, all under the policy` : `browser-check: ${failures} check(s) failed (${total} shapes and the WebRTC and links probes)`);
  return failures === 0 ? 0 : 1;
}

process.exitCode = await main();
