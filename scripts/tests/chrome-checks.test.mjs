// scripts/tests/chrome-checks.test.mjs
// The browser checks without a browser, and against a fake one.
//
// Without Chrome, the three checks CI's unit job runs skip on a developer's machine and fail on a CI
// runner, where a check that quietly skips is a check that has stopped running; the three live checks
// the smoke runs exit 2 everywhere, which scripts/smoke.sh reads as "no Chrome".
//
// Against the fake Chrome (fake-chrome.mjs) and a fake stack, each check starts, signs in where it
// does, and reports in the lines scripts/smoke.sh, CI and the docs read.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(HERE, "..");
const CHECKS = ["browser-check.mjs", "terminal-fit-check.mjs", "app-frame-check.mjs"];
const BOUNDED = { timeout: 120_000 };

/** The environment a check runs in here: CI unset unless a test sets it. */
function checkEnv(extra) {
  const env = { ...process.env };
  delete env.CI;
  delete env.STUDIO_SHOTS_DIR;
  return { ...env, ...extra };
}

/** Runs a check with a CHROME_PATH that does not exist, which findChrome() reads as no Chrome. */
function runWithoutChrome(script, ci, args = []) {
  const env = checkEnv({ CHROME_PATH: path.join(SCRIPTS, "no-such-chrome") });
  if (ci !== undefined) env.CI = ci;
  return spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], { env, encoding: "utf8", timeout: 60_000 });
}

for (const script of CHECKS) {
  test(`${script} fails with exit 2 when CI=true and there is no Chrome`, () => {
    const result = runWithoutChrome(script, "true");
    assert.equal(result.status, 2, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /^FAIL: no Chrome found on a CI runner \(CI=true\)/m);
    assert.doesNotMatch(result.stdout, /SKIPPED/);
  });

  test(`${script} skips with exit 0 off CI when there is no Chrome`, () => {
    const result = runWithoutChrome(script);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /^SKIPPED: no Chrome found/m);
  });
}

test("each offline check names itself when it cannot find Chrome", () => {
  for (const [script, name] of [["browser-check.mjs", "app-policy browser check"], ["terminal-fit-check.mjs", "terminal fit check"], ["app-frame-check.mjs", "app frame check"]]) {
    assert.equal(runWithoutChrome(script, "true").stdout, `FAIL: no Chrome found on a CI runner (CI=true); the ${name} cannot run (set CHROME_PATH)\n`);
    assert.equal(runWithoutChrome(script).stdout, `SKIPPED: no Chrome found (set CHROME_PATH to run the ${name})\n`);
  }
});

const LIVE = [
  ["brand-live-check.mjs", [], "brand live check"],
  ["studio-live-check.mjs", ["http://127.0.0.1:9", "smoke@kyoube.local", "pw", "ACME", "token"], "Studio live check"],
  ["onboarding-live-check.mjs", ["http://127.0.0.1:9", "smoke@kyoube.local", "pw", "token"], "onboarding live check"],
];

for (const [script, args, name] of LIVE) {
  for (const ci of [undefined, "true"]) {
    test(`${script} exits 2 without Chrome${ci ? " on a CI runner too" : ""}, which smoke.sh reads as no Chrome`, () => {
      const result = runWithoutChrome(script, ci, args);
      assert.equal(result.status, 2, `${result.stdout}${result.stderr}`);
      assert.equal(result.stdout, `SKIPPED: no Chrome found (set CHROME_PATH to run the ${name})\n`);
    });
  }
}

test("the signed-in live checks print their usage and exit 1 when an argument is missing", () => {
  const studio = runWithoutChrome("studio-live-check.mjs", undefined, ["http://127.0.0.1:9", "a@b", "pw"]);
  assert.equal(studio.status, 1);
  assert.equal(studio.stdout, "usage: studio-live-check.mjs <base-url> <email> <password> <company-prefix> [board-token]\n");
  const onboarding = runWithoutChrome("onboarding-live-check.mjs", undefined, ["http://127.0.0.1:9", "a@b", "pw"]);
  assert.equal(onboarding.status, 1);
  assert.equal(onboarding.stdout, "usage: onboarding-live-check.mjs <base-url> <email> <password> <board-token>\n");
});

// ---- Against the fake Chrome -------------------------------------------------------------------

let work;
let fakeChrome;
let runs = 0;
before(async () => {
  work = await mkdtemp(path.join(tmpdir(), "kyoube-chrome-checks-"));
  fakeChrome = path.join(work, "chrome");
  await writeFile(fakeChrome, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(HERE, "fake-chrome.mjs"))} "$@"\n`);
  await chmod(fakeChrome, 0o755);
});
after(async () => { await rm(work, { recursive: true, force: true }); });

/**
 * Runs `script` with the fake Chrome in `mode`; resolves its exit status and output, the commands the
 * fake was sent (pages mode) and the arguments it was last started with.
 */
async function runWithFakeChrome(script, args, mode, extraEnv = {}) {
  runs += 1;
  const log = path.join(work, `commands-${runs}.jsonl`);
  const state = path.join(work, `state-${runs}.json`);
  const env = checkEnv({ CHROME_PATH: fakeChrome, FAKE_CHROME_MODE: mode, FAKE_CHROME_LOG: log, FAKE_CHROME_STATE: state, ...extraEnv });
  const child = spawn(process.execPath, [path.join(SCRIPTS, script), ...args], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const status = await new Promise((resolve) => child.on("close", resolve));
  const commands = existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const chrome = existsSync(state) ? JSON.parse(await readFile(state, "utf8")) : null;
  return { status, stdout, stderr, commands, chrome };
}

/** A stand-in for a running stack: sign-in (refused, or answered with a session cookie) and company creation. */
async function startStack({ signIn }) {
  const seen = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization ?? null, origin: request.headers.origin ?? null, body });
    if (request.method === "POST" && request.url === "/api/auth/sign-in/email") {
      if (signIn === "refuse") response.writeHead(401).end("invalid email or password");
      else response.writeHead(200, { "Set-Cookie": "better-auth.session_token=tok-123.sig; Path=/; HttpOnly", "Content-Type": "application/json" }).end("{}");
      return;
    }
    if (request.method === "POST" && request.url === "/api/companies") {
      response.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ id: "co-1", issuePrefix: "ONB", name: "Onboarding Check" }));
      return;
    }
    response.writeHead(404).end("not here");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

const methods = (commands) => commands.map((command) => command.method);
const PAGE_OPEN = ["Target.createTarget", "Target.attachToTarget", "Page.enable", "Runtime.enable", "Network.enable", "Emulation.setDeviceMetricsOverride"];

test("studio-live-check against the fake: opens a 1440x900 page, reports a refused sign-in and exits 1", BOUNDED, async () => {
  const stack = await startStack({ signIn: "refuse" });
  try {
    const result = await runWithFakeChrome("studio-live-check.mjs", [`${stack.base}/`, "smoke@kyoube.local", "pw-1", "ACME", "token-1"], "pages");
    assert.equal(result.stdout, "studio-live-check: FAIL\n  sign-in failed: 401 invalid email or password\n", result.stderr);
    assert.equal(result.status, 1);
    assert.deepEqual(methods(result.commands), PAGE_OPEN);
    assert.deepEqual(result.commands.at(-1).params, { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    assert.deepEqual(stack.seen, [{ method: "POST", url: "/api/auth/sign-in/email", authorization: null, origin: stack.base, body: JSON.stringify({ email: "smoke@kyoube.local", password: "pw-1" }) }]);
  } finally {
    await stack.close();
  }
});

test("studio-live-check against the fake: signs in, hands the browser the session cookie, makes the shots folder, then reports what failed", BOUNDED, async () => {
  const stack = await startStack({ signIn: "accept" });
  const shots = path.join(work, "studio-shots", "nested");
  try {
    const result = await runWithFakeChrome("studio-live-check.mjs", [stack.base, "smoke@kyoube.local", "pw-1", "ACME", "token-1"], "pages", { STUDIO_SHOTS_DIR: shots });
    assert.equal(result.stdout, "studio-live-check: FAIL\n  the fake Chrome does not do Page.navigate (-32601)\n", result.stderr);
    assert.equal(result.status, 1);
    assert.deepEqual(methods(result.commands), [...PAGE_OPEN, "Network.setCookie", "Page.navigate"]);
    assert.deepEqual(result.commands.at(-2).params, { name: "better-auth.session_token", value: "tok-123.sig", url: stack.base });
    assert.deepEqual(result.commands.at(-1).params, { url: `${stack.base}/ACME/dashboard` });
    assert.ok(existsSync(shots), "STUDIO_SHOTS_DIR was not made");
  } finally {
    await stack.close();
  }
});

test("onboarding-live-check against the fake: makes its company with the board token before Chrome starts, reports a refused sign-in and exits 1, with no screenshot of a page that never signed in", BOUNDED, async () => {
  const stack = await startStack({ signIn: "refuse" });
  const shots = path.join(work, "onboarding-refused-shots");
  await mkdir(shots);
  try {
    const result = await runWithFakeChrome("onboarding-live-check.mjs", [stack.base, "smoke@kyoube.local", "pw-2", "token-2"], "pages", { STUDIO_SHOTS_DIR: shots });
    assert.equal(result.stdout, "onboarding-live-check: FAIL\n  sign-in failed: 401 invalid email or password\n", result.stderr);
    assert.equal(result.status, 1);
    assert.deepEqual(stack.seen, [
      { method: "POST", url: "/api/companies", authorization: "Bearer token-2", origin: stack.base, body: JSON.stringify({ name: "Onboarding Check" }) },
      { method: "POST", url: "/api/auth/sign-in/email", authorization: null, origin: stack.base, body: JSON.stringify({ email: "smoke@kyoube.local", password: "pw-2" }) },
    ]);
    assert.deepEqual(methods(result.commands), PAGE_OPEN);
  } finally {
    await stack.close();
  }
});

test("onboarding-live-check against the fake: signs in, opens the new company's dashboard, tries a failure screenshot and exits 1", BOUNDED, async () => {
  const stack = await startStack({ signIn: "accept" });
  const shots = path.join(work, "onboarding-shots");
  try {
    const result = await runWithFakeChrome("onboarding-live-check.mjs", [stack.base, "smoke@kyoube.local", "pw-2", "token-2"], "pages", { STUDIO_SHOTS_DIR: shots });
    // A failure screenshot that cannot be taken is not reported.
    assert.equal(result.stdout, "onboarding-live-check: FAIL\n  the fake Chrome does not do Page.navigate (-32601)\n", result.stderr);
    assert.equal(result.status, 1);
    assert.deepEqual(methods(result.commands), [...PAGE_OPEN, "Network.setCookie", "Page.navigate", "Page.captureScreenshot"]);
    assert.deepEqual(result.commands[PAGE_OPEN.length].params, { name: "better-auth.session_token", value: "tok-123.sig", url: stack.base });
    assert.deepEqual(result.commands[PAGE_OPEN.length + 1].params, { url: `${stack.base}/ONB/dashboard` });
    assert.ok(existsSync(shots), "STUDIO_SHOTS_DIR was not made");
  } finally {
    await stack.close();
  }
});

test("brand-live-check against the fake: dumps <base>/auth with the network on and passes a branded page", BOUNDED, async () => {
  const dom = path.join(work, "branded.html");
  await writeFile(dom, '<html><head><title>KyoubeAI</title></head><body><div aria-label="KyoubeAI"></div><h1>Sign in to KyoubeAI</h1></body></html>');
  const result = await runWithFakeChrome("brand-live-check.mjs", ["http://127.0.0.1:9/"], "dump", { FAKE_CHROME_DOM: dom });
  assert.equal(result.stdout, "brand-live-check: http://127.0.0.1:9/auth is branded as KyoubeAI\n", result.stderr);
  assert.equal(result.status, 0);
  assert.equal(result.chrome.args.at(-1), "http://127.0.0.1:9/auth");
  assert.ok(result.chrome.args.includes("--dump-dom") && result.chrome.args.includes("--window-size=1280,800"));
  assert.ok(!result.chrome.args.some((arg) => arg.startsWith("--host-resolver-rules")));
});

test("brand-live-check against the fake: names every way an unbranded page fails and exits 1", BOUNDED, async () => {
  const dom = path.join(work, "unbranded.html");
  await writeFile(dom, "<html><head><title>Paperclip</title></head><body><p>Welcome to Paperclip</p></body></html>");
  const result = await runWithFakeChrome("brand-live-check.mjs", ["http://127.0.0.1:9"], "dump", { FAKE_CHROME_DOM: dom });
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(result.status, 1);
  assert.equal(lines[0], "brand-live-check: FAIL");
  assert.equal(lines[1], "  document title is not KyoubeAI");
  assert.match(lines[2], /^ {2}visible text still says Paperclip: "/);
  assert.deepEqual(lines.slice(3), ["  the sign-in lockup did not render with the brand as its label", "  the sign-in heading is not branded (is /auth still the sign-in route?)"]);
});

/** Every shape line is FAIL with `problem` under it; returns the shape count. */
function assertEveryShapeFailed(lines, problem) {
  const shapes = lines.filter((line) => line.startsWith("  FAIL  "));
  for (const [index, line] of lines.entries()) {
    if (line.startsWith("  FAIL  ")) assert.equal(lines[index + 1], `          ${problem}`, `under ${line}`);
  }
  assert.ok(!lines.some((line) => line.startsWith("  ok    ")));
  return shapes.length;
}

test("terminal-fit-check against the fake: a DOM with no verdict fails every shape, in the CI log's lines", BOUNDED, async () => {
  const dom = path.join(work, "no-verdict.html");
  await writeFile(dom, "<html><body>nothing ran</body></html>");
  const result = await runWithFakeChrome("terminal-fit-check.mjs", [], "dump", { FAKE_CHROME_DOM: dom });
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(lines[0], `terminal-fit-check: ${fakeChrome}`);
  const failed = assertEveryShapeFailed(lines.slice(1, -1), "the checker script did not run (no data-kyoube-fit attribute in the dumped DOM)");
  assert.equal(failed, 2);
  assert.equal(lines.at(-1), `terminal-fit-check: ${failed} of ${failed} shapes failed`);
});

test("browser-check against the fake: a DOM with no verdict fails every shape, and a Chrome that never serves fails the WebRTC and links probes", BOUNDED, async () => {
  const dom = path.join(work, "no-verdict.html");
  await writeFile(dom, "<html><body>nothing ran</body></html>");
  const result = await runWithFakeChrome("browser-check.mjs", [], "dump", { FAKE_CHROME_DOM: dom });
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(lines[0], `browser-check: ${fakeChrome}`);
  const shapeLines = lines.slice(1, -5);
  const failed = assertEveryShapeFailed(shapeLines, "the checker script did not run (no data-kyoube-check attribute in the dumped DOM)");
  assert.ok(failed >= 5);
  assert.equal(lines.at(-5), "  FAIL  webrtc probe");
  assert.match(lines.at(-4), /^ {10}the WebRTC probe could not run: Chrome exited 0 before it was ready/);
  assert.equal(lines.at(-3), "  FAIL  links probe");
  assert.match(lines.at(-2), /^ {10}the links probe could not run: Chrome exited 0 before it was ready/);
  assert.equal(lines.at(-1), `browser-check: ${failed + 2} check(s) failed (${failed} shapes and the WebRTC and links probes)`);
});

test("app-frame-check against the fake: a page that cannot be loaded fails every shape, in the CI log's lines", BOUNDED, async () => {
  const result = await runWithFakeChrome("app-frame-check.mjs", [], "pages");
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(lines[0], `app-frame-check: ${fakeChrome}`);
  const failed = assertEveryShapeFailed(lines.slice(1, -1), "the fake Chrome does not do Page.navigate (-32601)");
  assert.equal(failed, 5);
  assert.equal(lines.at(-1), "app-frame-check: 5 of 5 shapes failed");
  assert.ok(result.commands.some((command) => command.method === "Emulation.setDeviceMetricsOverride" && command.params.width === 412));
});
