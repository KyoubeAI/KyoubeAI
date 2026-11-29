// scripts/tests/cdp.test.mjs
// scripts/lib/cdp.mjs against a fake DevTools socket (fake-cdp.mjs) and a fake Chrome
// (fake-chrome.mjs): a browser that goes away or stops answering fails the check that drives it,
// quickly and saying why, instead of hanging it; and Chrome is never left running.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as cdpLib from "../lib/cdp.mjs";
import { answeringPageOpen, startFakeCdp } from "./fake-cdp.mjs";

const { Cdp, Page, launchChrome } = cdpLib;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_ERROR = { result: { type: "undefined" }, exceptionDetails: { text: "Uncaught", exception: { description: "ReferenceError: missingThing is not defined" } } };
// Each test is bounded, so a driver that hangs fails its test instead of the run.
const BOUNDED = { timeout: 10_000 };

let work;
let fakeChrome;
before(async () => {
  work = await mkdtemp(path.join(tmpdir(), "kyoube-cdp-test-"));
  fakeChrome = path.join(work, "chrome");
  await writeFile(fakeChrome, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(HERE, "fake-chrome.mjs"))} "$@"\n`);
  await chmod(fakeChrome, 0o755);
});
after(async () => { await rm(work, { recursive: true, force: true }); });

/** Runs `fn` with a fake Chrome in `mode`; returns its result, and the fake's pid and profile. */
async function withFakeChrome(mode, fn) {
  const state = path.join(work, `state-${mode}-${Date.now()}.json`);
  process.env.FAKE_CHROME_STATE = state;
  process.env.FAKE_CHROME_MODE = mode;
  let outcome;
  try {
    outcome = await fn().then((value) => ({ value }), (error) => ({ error }));
  } finally {
    delete process.env.FAKE_CHROME_STATE;
    delete process.env.FAKE_CHROME_MODE;
  }
  const chrome = existsSync(state) ? JSON.parse(await readFile(state, "utf8")) : null;
  // Whatever the driver did, the fake does not outlive its test.
  const stillRunning = chrome ? await stillAlive(chrome.pid) : false;
  if (stillRunning) process.kill(chrome.pid, "SIGKILL");
  return { ...outcome, chrome, stillRunning };
}

/** Whether `pid` still runs 2 s on (a killed child takes a moment to be reaped). */
async function stillAlive(pid) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return false; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

for (const [how, end] of [["closes", (connection) => connection.close(1001)], ["drops", (connection) => connection.drop()]]) {
  test(`a command waiting when the browser ${how} the socket fails at once, naming the command; later sends fail too`, BOUNDED, async () => {
    const fake = await startFakeCdp({ onCommand: (message, connection) => { if (message.method === "Browser.neverAnswered") setTimeout(() => end(connection), 50); } });
    try {
      const cdp = await Cdp.connect(fake.url);
      assert.equal(cdp.commandTimeoutMs, 60_000);
      const waiting = cdp.waitFor("Page.loadEventFired", undefined, 30_000);
      await assert.rejects(cdp.send("Browser.neverAnswered"), /^Error: the browser's DevTools socket closed \(code \d+\) before it answered Browser\.neverAnswered$/);
      await assert.rejects(waiting, /DevTools socket closed .* while waiting for Page\.loadEventFired/);
      await assert.rejects(cdp.send("Browser.getVersion"), /DevTools socket is closed; Browser\.getVersion was not sent/);
    } finally {
      await fake.close();
    }
  });
}

test("a navigation the browser dies in fails the goto, with nothing left to reject unhandled", BOUNDED, async () => {
  const fake = await startFakeCdp({ onCommand: answeringPageOpen((message, connection) => { if (message.method === "Page.navigate") connection.drop(); }) });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const page = await Page.open(await Cdp.connect(fake.url));
    await assert.rejects(page.goto("http://localhost/"), /before it answered Page\.navigate/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await fake.close();
  }
});

test("a command the browser never answers times out, and the message carries the last page script error", BOUNDED, async () => {
  const fake = await startFakeCdp({
    onCommand: answeringPageOpen((message, connection) => {
      if (message.method === "Runtime.evaluate") connection.reply({ id: message.id, result: SCRIPT_ERROR });
      // Page.captureScreenshot is never answered.
    }),
  });
  try {
    const cdp = await Cdp.connect(fake.url, { commandTimeoutMs: 300 });
    const page = await Page.open(cdp);
    await assert.rejects(page.evaluate("missingThing"), /^Error: page script failed: ReferenceError: missingThing is not defined$/);
    const started = Date.now();
    await assert.rejects(page.screenshot(), (error) => {
      assert.match(error.message, /^Page\.captureScreenshot got no answer from the browser within 0\.3 s/);
      assert.match(error.message, /the last page script error was: ReferenceError: missingThing is not defined$/);
      return true;
    });
    assert.ok(Date.now() - started < 3_000, "the timeout came in time");
    cdp.close();
  } finally {
    await fake.close();
  }
});

test("a timeout does not name a page script error that a later evaluate on that page put behind it", BOUNDED, async () => {
  let failNext = true;
  const fake = await startFakeCdp({
    onCommand: answeringPageOpen((message, connection) => {
      if (message.method !== "Runtime.evaluate") return; // Page.captureScreenshot is never answered.
      connection.reply({ id: message.id, result: failNext ? SCRIPT_ERROR : { result: { type: "boolean", value: true } } });
      failNext = false;
    }),
  });
  try {
    const cdp = await Cdp.connect(fake.url, { commandTimeoutMs: 300 });
    const page = await Page.open(cdp);
    await assert.rejects(page.evaluate("missingThing"), /missingThing is not defined/);
    assert.equal(await page.evaluate("true"), true);
    await assert.rejects(page.screenshot(), (error) => {
      assert.match(error.message, /^Page\.captureScreenshot got no answer from the browser within 0\.3 s$/);
      return true;
    });
    cdp.close();
  } finally {
    await fake.close();
  }
});

test("a timeout names only its own page's script error, not another page's", BOUNDED, async () => {
  const fake = await startFakeCdp({
    onCommand: answeringPageOpen((message, connection) => {
      if (message.method === "Runtime.evaluate") connection.reply({ id: message.id, result: SCRIPT_ERROR });
      // Page.captureScreenshot and Browser.getVersion are never answered.
    }),
  });
  try {
    const cdp = await Cdp.connect(fake.url, { commandTimeoutMs: 300 });
    const failing = await Page.open(cdp);
    const other = await Page.open(cdp);
    assert.notEqual(failing.sessionId, other.sessionId);
    await assert.rejects(failing.evaluate("missingThing"), /missingThing is not defined/);
    await assert.rejects(other.screenshot(), /^Error: Page\.captureScreenshot got no answer from the browser within 0\.3 s$/);
    await assert.rejects(cdp.send("Browser.getVersion"), /^Error: Browser\.getVersion got no answer from the browser within 0\.3 s$/);
    await assert.rejects(failing.screenshot(), /the last page script error was: ReferenceError: missingThing is not defined$/);
    cdp.close();
  } finally {
    await fake.close();
  }
});

test("waitForFunction's timeout says what the page script last failed with", BOUNDED, async () => {
  const fake = await startFakeCdp({ onCommand: answeringPageOpen((message, connection) => { if (message.method === "Runtime.evaluate") connection.reply({ id: message.id, result: SCRIPT_ERROR }); }) });
  try {
    const cdp = await Cdp.connect(fake.url);
    const page = await Page.open(cdp);
    await assert.rejects(page.waitForFunction("missingThing", { timeoutMs: 300, intervalMs: 50 }), /^Error: timed out waiting for: missingThing; the page script last failed with: page script failed: ReferenceError: missingThing is not defined$/);
    cdp.close();
  } finally {
    await fake.close();
  }
});

test("waitForFunction stops at once when the socket closes instead of polling to its deadline", BOUNDED, async () => {
  const fake = await startFakeCdp({ onCommand: answeringPageOpen((message, connection) => { if (message.method === "Runtime.evaluate") connection.drop(); }) });
  try {
    const page = await Page.open(await Cdp.connect(fake.url));
    const started = Date.now();
    await assert.rejects(page.waitForFunction("ready", { timeoutMs: 8_000 }), /before it answered Runtime\.evaluate/);
    assert.ok(Date.now() - started < 2_000, "it did not wait for the deadline");
  } finally {
    await fake.close();
  }
});

test("withBrowser closes Chrome and removes its profile when the callback throws", BOUNDED, async () => {
  const run = await withFakeChrome("serve", () => cdpLib.withBrowser(fakeChrome, async (cdp) => {
    assert.ok(cdp instanceof Cdp);
    throw new Error("the check failed");
  }));
  assert.match(String(run.error), /the check failed/);
  assert.ok(run.chrome, "the fake Chrome ran");
  assert.equal(run.stillRunning, false, "Chrome was left running");
  assert.equal(existsSync(run.chrome.profile), false, "the profile was left behind");
});

test("withBrowser returns the callback's value and closes Chrome", BOUNDED, async () => {
  const run = await withFakeChrome("serve", () => cdpLib.withBrowser(fakeChrome, { windowSize: "390,844" }, async () => 42));
  assert.equal(run.error, undefined);
  assert.equal(run.value, 42);
  assert.equal(run.stillRunning, false, "Chrome was left running");
  assert.equal(existsSync(run.chrome.profile), false, "the profile was left behind");
});

test("withBrowser closes Chrome when its DevTools socket cannot be reached", BOUNDED, async () => {
  const run = await withFakeChrome("refuse", () => cdpLib.withBrowser(fakeChrome, async () => "never called"));
  assert.match(String(run.error), /could not connect to ws:\/\/127\.0\.0\.1:9\//);
  assert.equal(run.stillRunning, false, "Chrome was left running");
  assert.equal(existsSync(run.chrome.profile), false, "the profile was left behind");
});

test("launchChrome kills a Chrome that never reports its endpoint, and removes the profile", BOUNDED, async () => {
  const run = await withFakeChrome("silent", () => launchChrome(fakeChrome, { readyTimeoutMs: 300 }));
  assert.match(String(run.error), /Chrome did not report a DevTools endpoint within 0\.3 s/);
  assert.equal(run.stillRunning, false, "Chrome was left running");
  assert.equal(existsSync(run.chrome.profile), false, "the profile was left behind");
});

test("launchChrome removes the profile of a Chrome that exits before it is ready", BOUNDED, async () => {
  const run = await withFakeChrome("exit", () => launchChrome(fakeChrome));
  assert.match(String(run.error), /Chrome exited 1 before it was ready/);
  assert.equal(existsSync(run.chrome.profile), false, "the profile was left behind");
});
