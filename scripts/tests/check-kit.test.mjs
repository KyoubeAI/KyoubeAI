// scripts/tests/check-kit.test.mjs
// scripts/lib/check-kit.mjs without a browser: the no-Chrome lines and exit codes, the shape loop's
// report, the verdict read off a dumped DOM, screenshots, the board API against a local server, and a
// signed-in page against the fake Chrome (fake-chrome.mjs) and a fake sign-in.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { boardApi, readAttrVerdict, requireChrome, runShapes, shot, shotsDir, withSignedInPage } from "../lib/check-kit.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOUNDED = { timeout: 20_000 };

let work;
let fakeChrome;
before(async () => {
  work = await mkdtemp(path.join(tmpdir(), "kyoube-check-kit-test-"));
  fakeChrome = path.join(work, "chrome");
  await writeFile(fakeChrome, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(HERE, "fake-chrome.mjs"))} "$@"\n`);
  await chmod(fakeChrome, 0o755);
});
after(async () => { await rm(work, { recursive: true, force: true }); });

/** Runs `fn` with process.env's `vars` set (undefined deletes) and console.log captured; resolves `{ value, lines }`. */
async function withEnvAndLog(vars, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const lines = [];
  const log = console.log;
  console.log = (...args) => { lines.push(args.join(" ")); };
  try {
    return { value: await fn(), lines };
  } finally {
    console.log = log;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("requireChrome: no Chrome skips an offline check with 0 off CI, and fails it with 2 when CI is 1 or true", async () => {
  const noChrome = path.join(work, "no-such-chrome");
  for (const [ci, exitCode] of [[undefined, 0], ["false", 0], ["", 0], ["true", 2], ["TRUE", 2], ["1", 2]]) {
    const { value, lines } = await withEnvAndLog({ CHROME_PATH: noChrome, CI: ci }, () => requireChrome("app frame check"));
    assert.deepEqual(value, { exitCode }, `CI=${ci}`);
    assert.deepEqual(lines, [exitCode === 2
      ? "FAIL: no Chrome found on a CI runner (CI=true); the app frame check cannot run (set CHROME_PATH)"
      : "SKIPPED: no Chrome found (set CHROME_PATH to run the app frame check)"]);
  }
});

test("requireChrome: no Chrome exits a live check with 2, on CI and off it", async () => {
  for (const ci of [undefined, "true"]) {
    const { value, lines } = await withEnvAndLog({ CHROME_PATH: path.join(work, "no-such-chrome"), CI: ci }, () => requireChrome("Studio live check", { live: true }));
    assert.deepEqual(value, { exitCode: 2 });
    assert.deepEqual(lines, ["SKIPPED: no Chrome found (set CHROME_PATH to run the Studio live check)"]);
  }
});

test("requireChrome: a Chrome that is there is returned, and nothing is printed", async () => {
  const { value, lines } = await withEnvAndLog({ CHROME_PATH: fakeChrome, CI: "true" }, () => requireChrome("app frame check"));
  assert.deepEqual(value, { chrome: fakeChrome });
  assert.deepEqual(lines, []);
});

test("runShapes: prints ok and FAIL lines in order, with the detail and each problem, and counts the failures", async () => {
  const shapes = [{ name: "passes" }, { name: "fails twice" }, { name: "passes with a detail" }, { name: "throws" }, { name: "fails with a detail" }];
  const seen = [];
  const { value, lines } = await withEnvAndLog({}, () => runShapes(shapes, async (shape, index) => {
    seen.push(index);
    if (index === 0) return [];
    if (index === 1) return ["first problem", "second problem"];
    if (index === 2) return { problems: [], detail: " (150px → 800px)" };
    if (index === 3) throw new Error("the browser went away");
    return { problems: ["too short"], detail: " (1px)" };
  }));
  assert.equal(value, 3);
  assert.deepEqual(seen, [0, 1, 2, 3, 4]);
  assert.deepEqual(lines, [
    "  ok    passes",
    "  FAIL  fails twice",
    "          first problem",
    "          second problem",
    "  ok    passes with a detail (150px → 800px)",
    "  FAIL  throws",
    "          the browser went away",
    "  FAIL  fails with a detail (1px)",
    "          too short",
  ]);
});

test("runShapes: a throw that is not an Error is reported as its string", async () => {
  const { value, lines } = await withEnvAndLog({}, () => runShapes([{ name: "odd" }], () => { throw "plain"; }));
  assert.equal(value, 1);
  assert.deepEqual(lines, ["  FAIL  odd", "          plain"]);
});

test("readAttrVerdict: reads the checker's JSON off <html>, decoding the entities --dump-dom writes", () => {
  const verdict = { csp: "default-src 'none'; script-src 'nonce-x'", tags: ["<b>", "a&b"], ok: true };
  const attribute = JSON.stringify(verdict).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const dom = `<html data-other="1" data-kyoube-fit="${attribute}"><head></head><body></body></html>`;
  assert.deepEqual(readAttrVerdict(dom, "data-kyoube-fit"), verdict);
});

test("readAttrVerdict: a DOM without the attribute says the checker script did not run", () => {
  assert.throws(() => readAttrVerdict("<html><body>nothing ran</body></html>", "data-kyoube-check"), {
    message: "the checker script did not run (no data-kyoube-check attribute in the dumped DOM)",
  });
  // An attribute whose name only starts with it is not it.
  assert.throws(() => readAttrVerdict('<html xdata-kyoube-checks="{}">', "data-kyoube-check"), /did not run/);
});

test("shot: does nothing without STUDIO_SHOTS_DIR, and writes the page's PNG there with it", async () => {
  const calls = [];
  const page = { screenshot: async (options) => { calls.push(options); return Buffer.from("png-bytes"); } };
  const off = await withEnvAndLog({ STUDIO_SHOTS_DIR: undefined }, async () => [shotsDir(), await shot(page, "home-dark.png")]);
  assert.deepEqual(off.value, [null, false]);
  assert.deepEqual(calls, []);
  const dir = path.join(work, "shots");
  await mkdir(dir);
  const on = await withEnvAndLog({ STUDIO_SHOTS_DIR: dir }, () => shot(page, "full.png", { fullPage: true }));
  assert.equal(on.value, true);
  assert.deepEqual(calls, [{ fullPage: true }]);
  assert.equal(await readFile(path.join(dir, "full.png"), "utf8"), "png-bytes");
});

/** A local server that records each request and answers `answer(request)` → [status, body]. */
async function startServer(answer) {
  const seen = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization ?? null, contentType: request.headers["content-type"] ?? null, origin: request.headers.origin ?? null, body });
    const [status, reply, headers = {}] = answer(request);
    response.writeHead(status, headers).end(reply);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("boardApi: sends the board token and Origin, a body when given and {} for a bare POST or PATCH, and resolves the JSON", BOUNDED, async () => {
  const server = await startServer(() => [200, JSON.stringify({ ok: true })]);
  try {
    const api = boardApi(server.base, "board-tok");
    assert.deepEqual(await api("/api/companies"), { ok: true });
    await api("/api/plugins/p1/disable", { method: "POST" });
    await api("/api/agents/a1", { method: "PATCH", body: { reportsTo: null } });
    await api("/api/companies", { method: "POST", body: { name: "Onboarding Check" } });
    const header = { authorization: "Bearer board-tok", contentType: "application/json", origin: server.base };
    assert.deepEqual(server.seen, [
      { method: "GET", url: "/api/companies", ...header, body: "" },
      { method: "POST", url: "/api/plugins/p1/disable", ...header, body: "{}" },
      { method: "PATCH", url: "/api/agents/a1", ...header, body: '{"reportsTo":null}' },
      { method: "POST", url: "/api/companies", ...header, body: '{"name":"Onboarding Check"}' },
    ]);
  } finally {
    await server.close();
  }
});

test("boardApi: a refusal throws naming the method, path, status and the first 200 characters of the answer", BOUNDED, async () => {
  const server = await startServer(() => [403, `forbidden ${"x".repeat(300)}`]);
  try {
    await assert.rejects(boardApi(server.base, "t")("/api/plugins/p1/enable", { method: "POST" }), {
      message: `POST /api/plugins/p1/enable: 403 forbidden ${"x".repeat(190)}`,
    });
  } finally {
    await server.close();
  }
});

/** Whether `pid` still runs 2 s on (a killed child takes a moment to be reaped). */
async function stillAlive(pid) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return false; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

/** Runs `fn` with the fake Chrome in pages mode; resolves its outcome, the commands it was sent and whether it outlived `fn`. */
async function withFakePages(fn) {
  const state = path.join(work, `state-${Date.now()}.json`);
  const log = path.join(work, `commands-${Date.now()}.jsonl`);
  const vars = { FAKE_CHROME_MODE: "pages", FAKE_CHROME_STATE: state, FAKE_CHROME_LOG: log };
  const { value: outcome } = await withEnvAndLog(vars, () => fn().then((value) => ({ value }), (error) => ({ error })));
  const commands = existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) : [];
  const chrome = JSON.parse(await readFile(state, "utf8"));
  const stillRunning = await stillAlive(chrome.pid);
  if (stillRunning) process.kill(chrome.pid, "SIGKILL");
  return { ...outcome, commands, stillRunning };
}

const signInAnswer = (accept) => (request) => request.url === "/api/auth/sign-in/email"
  ? accept ? [200, "{}", { "Set-Cookie": "better-auth.session_token=tok-9.sig; Path=/; HttpOnly" }] : [401, "invalid email or password"]
  : [404, "not here"];

test("withSignedInPage: opens a 1440x900 page, signs in, hands it the session cookie, makes STUDIO_SHOTS_DIR and resolves fn's value", BOUNDED, async () => {
  const server = await startServer(signInAnswer(true));
  const shots = path.join(work, "signed-in-shots", "nested");
  try {
    const result = await withFakePages(() => withEnvAndLog({ STUDIO_SHOTS_DIR: shots }, () => withSignedInPage(fakeChrome, { base: server.base, email: "a@b", password: "pw" }, async ({ cdp, page, cookie }) => {
      assert.ok(cdp && page);
      assert.equal(page.settleMs, 1500);
      return { cookie, made: existsSync(shots) };
    })).then(({ value }) => value));
    assert.equal(result.error, undefined, result.error?.stack);
    assert.deepEqual(result.value, { cookie: { name: "better-auth.session_token", value: "tok-9.sig" }, made: true });
    assert.deepEqual(result.commands.map((c) => c.method), ["Target.createTarget", "Target.attachToTarget", "Page.enable", "Runtime.enable", "Network.enable", "Emulation.setDeviceMetricsOverride", "Network.setCookie"]);
    assert.deepEqual(result.commands[5].params, { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    assert.deepEqual(result.commands[6].params, { name: "better-auth.session_token", value: "tok-9.sig", url: server.base });
    assert.equal(result.stillRunning, false);
    assert.deepEqual(server.seen.map((r) => [r.method, r.url, r.origin, r.body]), [["POST", "/api/auth/sign-in/email", server.base, '{"email":"a@b","password":"pw"}']]);
  } finally {
    await server.close();
  }
});

test("withSignedInPage: page options pass through to Page.open", BOUNDED, async () => {
  const server = await startServer(signInAnswer(true));
  try {
    const result = await withFakePages(() => withSignedInPage(fakeChrome, { base: server.base, email: "a@b", password: "pw", width: 390, height: 844, settleMs: 0 }, async ({ page }) => page.settleMs));
    assert.equal(result.value, 0);
    assert.deepEqual(result.commands[5].params, { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  } finally {
    await server.close();
  }
});

test("withSignedInPage: a refused sign-in rejects before fn runs, sets no cookie, makes no shots folder and closes Chrome", BOUNDED, async () => {
  const server = await startServer(signInAnswer(false));
  const shots = path.join(work, "refused-shots");
  let ran = false;
  try {
    const result = await withFakePages(() => withEnvAndLog({ STUDIO_SHOTS_DIR: shots }, () => withSignedInPage(fakeChrome, { base: server.base, email: "a@b", password: "pw" }, async () => { ran = true; })));
    assert.equal(result.error?.message, "sign-in failed: 401 invalid email or password");
    assert.equal(ran, false);
    assert.ok(!result.commands.some((c) => c.method === "Network.setCookie"));
    assert.equal(existsSync(shots), false);
    assert.equal(result.stillRunning, false);
  } finally {
    await server.close();
  }
});
