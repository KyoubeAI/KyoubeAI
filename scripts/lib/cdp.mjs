/**
 * A minimal Chrome DevTools Protocol driver for the live browser checks that
 * need a signed-in page (scripts/studio-live-check.mjs), and for
 * scripts/app-frame-check.mjs, whose ResizeObserver shape needs rendered
 * frames. The other checks only need `--dump-dom`
 * (scripts/lib/headless-chrome.mjs); these need to set a session cookie, run
 * script in the page, wait for the React app to settle, take screenshots or
 * see observers fire, which `--dump-dom` cannot do.
 *
 * No dependencies: Node's global WebSocket (22+) speaks to the browser, and
 * the browser is the one `findChrome()` already locates.
 *
 * A browser that goes away or stops answering fails the check that drives it
 * instead of hanging it: a command waiting when the socket closes is rejected at
 * once, every command has a timeout (60 s unless `Cdp.connect` is told
 * otherwise) whose message carries its page's last script error (until a later
 * evaluate there succeeds), and
 * `withBrowser` closes Chrome however its callback ends.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long a command waits for the browser's answer unless `Cdp.connect` is told otherwise. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;

/**
 * Starts headless Chrome with a throwaway profile and resolves its browser-level WebSocket URL. A
 * Chrome that never reports one, or exits first, is killed and its profile removed.
 */
export async function launchChrome(chrome, { windowSize = "1440,900", readyTimeoutMs = 20_000 } = {}) {
  const profile = await mkdtemp(path.join(tmpdir(), "kyoube-cdp-"));
  const proc = spawn(chrome, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    `--window-size=${windowSize}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "--hide-scrollbars",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const close = async () => {
    proc.kill("SIGKILL");
    await sleep(200);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  };
  let wsUrl;
  try {
    wsUrl = await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error(`Chrome did not report a DevTools endpoint within ${readyTimeoutMs / 1000} s: ${buffer.slice(0, 400)}`)), readyTimeoutMs);
      proc.stderr.on("data", (chunk) => {
        buffer += chunk.toString();
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      proc.on("error", (error) => { clearTimeout(timer); reject(new Error(`Chrome could not be started: ${error.message}`)); });
      proc.on("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome exited ${code} before it was ready: ${buffer.slice(0, 400)}`)); });
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { wsUrl, close };
}

/**
 * Starts Chrome, connects to it and runs `fn(cdp)`; closes the connection and Chrome however `fn`
 * ends, and resolves what it returns. `options` takes launchChrome's (`windowSize`) and
 * Cdp.connect's (`commandTimeoutMs`).
 */
export async function withBrowser(chrome, options, fn) {
  if (typeof options === "function") [options, fn] = [{}, options];
  const { commandTimeoutMs, ...launch } = options ?? {};
  const browser = await launchChrome(chrome, launch);
  let cdp;
  try {
    cdp = await Cdp.connect(browser.wsUrl, { commandTimeoutMs });
    return await fn(cdp);
  } finally {
    cdp?.close();
    await browser.close();
  }
}

/** One WebSocket to the browser; page commands go through flattened target sessions. */
export class Cdp {
  static async connect(wsUrl, { commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error(`could not connect to ${wsUrl}`)), { once: true });
    });
    return new Cdp(ws, { commandTimeoutMs });
  }

  constructor(ws, { commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
    this.ws = ws;
    this.commandTimeoutMs = commandTimeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closeHandlers = new Set();
    this.closed = false;
    /**
     * Per page (session id): the error of that page's last Page.evaluate, while no later evaluate there
     * has succeeded. A command of that page that times out names it.
     */
    this.evaluateErrors = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString());
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        clearTimeout(timer);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
        else resolve(message.result);
        return;
      }
      for (const listener of this.listeners) listener(message);
    });
    // A WebSocket that closes answers nothing more: whatever waits on it fails now, not never.
    ws.addEventListener("close", (event) => {
      this.closed = true;
      const reason = `the browser's DevTools socket closed (code ${event.code})`;
      for (const { method, reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`${reason} before it answered ${method}`));
      }
      this.pending.clear();
      for (const handler of [...this.closeHandlers]) handler(reason);
    });
  }

  send(method, params = {}, sessionId) {
    // A send on a closed WebSocket does not throw; it is dropped, and its answer would never come.
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`the browser's DevTools socket is closed; ${method} was not sent`));
    const id = this.nextId++;
    const payload = { id, method, params, ...(sessionId ? { sessionId } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const pageError = sessionId ? this.evaluateErrors.get(sessionId) : undefined;
        const last = pageError ? `; the last page script error was: ${pageError}` : "";
        reject(new Error(`${method} got no answer from the browser within ${this.commandTimeoutMs / 1000} s${last}`));
      }, this.commandTimeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  /** Resolves with the first event named `method` (for `sessionId`, when given) within `timeoutMs`. */
  waitFor(method, sessionId, timeoutMs = 30_000) {
    if (this.closed) return Promise.reject(new Error(`the browser's DevTools socket is closed; nothing can arrive for ${method}`));
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.listeners.delete(listener); this.closeHandlers.delete(onClose); };
      const timer = setTimeout(() => { done(); reject(new Error(`timed out waiting for ${method}`)); }, timeoutMs);
      const listener = (message) => {
        if (message.method !== method) return;
        if (sessionId && message.sessionId !== sessionId) return;
        done();
        resolve(message.params);
      };
      const onClose = (reason) => { done(); reject(new Error(`${reason} while waiting for ${method}`)); };
      this.listeners.add(listener);
      this.closeHandlers.add(onClose);
    });
  }

  close() {
    this.closed = true;
    this.ws.close();
  }
}

/**
 * A page (tab) with the handful of operations the checks use. `settleMs` is how long `goto` waits
 * after the load event unless it is told otherwise.
 */
export class Page {
  static async open(cdp, { width = 1440, height = 900, settleMs = 1500 } = {}) {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(cdp, sessionId);
    page.settleMs = settleMs;
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    page.consoleErrors = [];
    cdp.listeners.add((message) => {
      if (message.sessionId !== sessionId) return;
      if (message.method === "Runtime.exceptionThrown") page.consoleErrors.push(message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails?.text ?? "exception");
    });
    return page;
  }

  constructor(cdp, sessionId) { this.cdp = cdp; this.sessionId = sessionId; }

  send(method, params) { return this.cdp.send(method, params, this.sessionId); }

  async setCookie(cookie) { await this.send("Network.setCookie", cookie); }

  async emulateColorScheme(scheme) {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  }

  async goto(url, { settleMs = this.settleMs ?? 1500, timeoutMs = 45_000 } = {}) {
    const loaded = this.cdp.waitFor("Page.loadEventFired", this.sessionId, timeoutMs);
    // When the navigation itself fails, `loaded` is never awaited: it must not reject unhandled.
    loaded.catch(() => {});
    await this.send("Page.navigate", { url });
    await loaded;
    await sleep(settleMs);
  }

  /** Evaluates `expression` in the page and returns its JSON value. */
  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      this.cdp.evaluateErrors.set(this.sessionId, description);
      throw new Error(`page script failed: ${description}`);
    }
    this.cdp.evaluateErrors.delete(this.sessionId);
    return result.result.value;
  }

  /**
   * Polls `expression` until it is truthy; resolves its value, or throws after `timeoutMs` saying
   * what the script last failed with. A closed socket ends the wait at once.
   */
  async waitForFunction(expression, { timeoutMs = 20_000, intervalMs = 250 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      let value = null;
      try {
        value = await this.evaluate(expression);
      } catch (error) {
        if (this.cdp.closed) throw error;
        lastError = error;
      }
      if (value) return value;
      await sleep(intervalMs);
    }
    const last = lastError ? `; the page script last failed with: ${lastError instanceof Error ? lastError.message : String(lastError)}` : "";
    throw new Error(`timed out waiting for: ${expression.slice(0, 160)}${last}`);
  }

  /** PNG screenshot of the viewport, or of the whole scrollable page with `fullPage`. */
  async screenshot({ fullPage = false } = {}) {
    const params = { format: "png" };
    if (fullPage) {
      const metrics = await this.send("Page.getLayoutMetrics");
      const size = metrics.cssContentSize ?? metrics.contentSize;
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
    }
    const { data } = await this.send("Page.captureScreenshot", params);
    return Buffer.from(data, "base64");
  }
}

/** Signs in through the core's Better Auth route and returns the session cookie the browser needs. */
export async function signIn(baseUrl, email, password) {
  const response = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) throw new Error(`sign-in failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
  const setCookie = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""];
  for (const header of setCookie) {
    const match = /^([^=;]+\.session_token)=([^;]+)/.exec(header);
    if (match) return { name: match[1], value: match[2] };
  }
  throw new Error("sign-in succeeded but set no session cookie");
}
