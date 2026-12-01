/**
 * What the browser checks share, built on scripts/lib/cdp.mjs and scripts/lib/headless-chrome.mjs:
 * finding Chrome or saying why not, a signed-in page, screenshots into STUDIO_SHOTS_DIR, the shape
 * loop and its report lines, the verdict a checker script leaves in a dumped DOM, and the board API.
 *
 * The lines these print are the ones scripts/smoke.sh, CI and the docs read, so they do not change:
 *   SKIPPED: no Chrome found (set CHROME_PATH to run the <name>)
 *   FAIL: no Chrome found on a CI runner (CI=true); the <name> cannot run (set CHROME_PATH)
 *     ok    <shape><detail>
 *     FAIL  <shape><detail>
 *             <problem>
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Page, signIn, withBrowser } from "./cdp.mjs";
import { findChrome } from "./headless-chrome.mjs";

/**
 * Finds Chrome for the check called `name` ("app frame check"); resolves `{ chrome }`, or prints why
 * the check cannot run and resolves `{ exitCode }`. An offline check (CI's unit job) skips with 0 on a
 * developer's machine and fails with 2 on a CI runner, where a check that quietly skips has stopped
 * running. A `live` check exits 2 everywhere, which scripts/smoke.sh reads as no Chrome (a failure
 * unless KYOUBE_ALLOW_NO_CHROME=1).
 */
export function requireChrome(name, { live = false } = {}) {
  const chrome = findChrome();
  if (chrome) return { chrome };
  if (!live && /^(1|true)$/i.test(process.env.CI ?? "")) {
    console.log(`FAIL: no Chrome found on a CI runner (CI=true); the ${name} cannot run (set CHROME_PATH)`);
    return { exitCode: 2 };
  }
  console.log(`SKIPPED: no Chrome found (set CHROME_PATH to run the ${name})`);
  return { exitCode: live ? 2 : 0 };
}

/** Where screenshots go: STUDIO_SHOTS_DIR, or null when it is not set (then nothing is shot). */
export function shotsDir() {
  return process.env.STUDIO_SHOTS_DIR || null;
}

/**
 * Starts Chrome, opens a 1440x900 page (or `width`, `height`, `settleMs` as given), signs in to `base`
 * through the core's Better Auth route, hands the page the session cookie, makes STUDIO_SHOTS_DIR when
 * it is set, and resolves what `fn({ cdp, page, cookie })` does. Chrome is closed however `fn` ends;
 * a sign-in that fails rejects before `fn` runs.
 */
export async function withSignedInPage(chrome, { base, email, password, ...pageOptions }, fn) {
  return withBrowser(chrome, async (cdp) => {
    const page = await Page.open(cdp, { width: 1440, height: 900, ...pageOptions });
    const cookie = await signIn(base, email, password);
    await page.setCookie({ ...cookie, url: base });
    const dir = shotsDir();
    if (dir) await mkdir(dir, { recursive: true });
    return fn({ cdp, page, cookie });
  });
}

/** Screenshots `page` to STUDIO_SHOTS_DIR/`name` when that is set; resolves whether it did. */
export async function shot(page, name, options) {
  const dir = shotsDir();
  if (!dir) return false;
  const png = await page.screenshot(options);
  await writeFile(path.join(dir, name), png);
  return true;
}

/**
 * Runs `check(shape, index)` for each shape, in order, and prints its ok or FAIL line with the
 * problems under it. `check` resolves the shape's problems, or `{ problems, detail }` where `detail`
 * follows the name on the line; a check that throws fails its shape with the error as its one
 * problem. Resolves how many shapes failed.
 */
export async function runShapes(shapes, check) {
  let failures = 0;
  for (const [index, shape] of shapes.entries()) {
    let problems;
    let detail = "";
    try {
      const outcome = await check(shape, index);
      if (Array.isArray(outcome)) problems = outcome;
      else ({ problems, detail = "" } = outcome);
    } catch (error) {
      problems = [error instanceof Error ? error.message : String(error)];
    }
    if (problems.length === 0) {
      console.log(`  ok    ${shape.name}${detail}`);
    } else {
      failures += 1;
      console.log(`  FAIL  ${shape.name}${detail}`);
      for (const problem of problems) console.log(`          ${problem}`);
    }
  }
  return failures;
}

/** The JSON a checker script set as `attr` on `<html>`, read back off a dumped DOM (dumpDom). */
export function readAttrVerdict(dom, attr) {
  const match = new RegExp(`${attr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}="([^"]*)"`).exec(dom);
  if (!match) throw new Error(`the checker script did not run (no ${attr} attribute in the dumped DOM)`);
  const decoded = match[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  return JSON.parse(decoded);
}

/**
 * The board API of the stack at `base`, as the board token `token`: `api(pathname, { method, body })`
 * resolves the JSON answer, or throws naming the method, path, status and the start of the answer.
 * A body is sent when one is given, and as `{}` for a POST or PATCH without one.
 */
export function boardApi(base, token) {
  return async function api(pathname, { method = "GET", body } = {}) {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: base },
      body: body !== undefined || method === "POST" || method === "PATCH" ? JSON.stringify(body ?? {}) : undefined,
    });
    if (!response.ok) throw new Error(`${method} ${pathname}: ${response.status} ${(await response.text()).slice(0, 200)}`);
    return response.json();
  };
}
