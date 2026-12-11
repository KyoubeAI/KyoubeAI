#!/usr/bin/env node
/**
 * KyoubeAI build-time brand transform. Runs inside docker/Dockerfile on the
 * pristine upstream layer (never on its own output), so a core bump is
 * re-branded by construction and drift fails the build:
 *
 *   node rebrand.mjs --root /app --brand /opt/kyoube/brand --report
 *
 * Verification is on unless `--no-verify` turns it off (a run that only wants
 * to see what the rules would do); a failed check exits 1. `--verify` is still
 * accepted. The JS API's `verify` defaults to true as well.
 *
 * Steps: text rules over the spec's file set → static artwork → the two SVGs
 * inside the main bundle → re-hash /assets and rewrite references → verify.
 */
import { createHash } from "node:crypto";
import { readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generationHash, hashContent, planRenames, rewriteReferences } from "./lib/assets.mjs";
import { PAPERCLIP_HOST_RE, SWEEP_ALLOWLIST, collectFiles, collectSweepFiles, hostAllowlisted, isBinary, isCodeFile, knownHostResidualReason, knownResidualReason, sweepArea } from "./lib/files.mjs";
import { markElementFrom, markPathFrom, parseSvgElements, renderFaviconSvg, renderManifest, renderThinkingSvg, replaceLockup, replaceMark, replaceThinkingIcon } from "./lib/svg.mjs";
import { NAME_RE, buildTextRules, displayMatches, findResidual, rewriteCode, rewriteText } from "./lib/text-rules.mjs";

export class RebrandError extends Error {}

const ICON_FILES = ["favicon.ico", "favicon-16x16.png", "favicon-32x32.png", "apple-touch-icon.png", "android-chrome-192x192.png", "android-chrome-512x512.png"];
const WORKTREE_ICON_FILES = ["worktree-favicon.ico", "worktree-favicon-16x16.png", "worktree-favicon-32x32.png"];
const OLD_THINKING = "paperclip-thinking.svg";

async function loadKit(brandDir) {
  const brand = JSON.parse(await readFile(path.join(brandDir, "brand.json"), "utf8"));
  const markSvg = await readFile(path.join(brandDir, "mark.svg"), "utf8");
  const lockupSvg = await readFile(path.join(brandDir, "lockup.svg"), "utf8");
  const icons = {};
  for (const name of ICON_FILES) icons[name] = await readFile(path.join(brandDir, "icons", name));
  const hash = createHash("sha256").update(JSON.stringify(brand)).update(markSvg).update(lockupSvg);
  for (const name of ICON_FILES) hash.update(icons[name]);
  const thinkingName = `${brand.name.toLowerCase()}-thinking.svg`;
  return { brand, markD: markPathFrom(markSvg), mark: markElementFrom(markSvg), lockup: parseSvgElements(lockupSvg), icons, thinkingName, hash: hash.digest("hex") };
}

/**
 * The text a host sits in, for the build log: the line's first 140 characters, or, where the host
 * lies past them (a minified bundle is a few very long lines), the 140 around it.
 */
export function hostContext(line, index, length) {
  const trimmed = line.trim();
  const at = index - (line.length - line.trimStart().length);
  if (at + length <= 140) return trimmed.slice(0, 140);
  const from = at - 60;
  return `…${trimmed.slice(from, from + 140)}`;
}

async function exists(file) {
  try { await stat(file); return true; } catch { return false; }
}

export async function runRebrand({ root, brandDir, verify = true, report = false, log = console.log }) {
  const kit = await loadKit(brandDir);
  const uiDist = path.join(root, "ui", "dist");
  const assetsDir = path.join(uiDist, "assets");
  const rules = buildTextRules(kit.brand);
  // The thinking icon is referenced from the bundle by URL; renaming the file
  // means rewriting that one reference too.
  rules.unshift({ kind: "phrase", from: new RegExp(`/${OLD_THINKING.replace(".", "\\.")}`, "g"), to: `/${kit.thinkingName}` });

  const counts = {};
  const anchors = { lockup: 0, mark: 0, thinking: 0 };
  const residual = [];
  const skippedBinary = [];
  const codeShaped = [];
  const notUtf8 = [];
  let filesTouched = 0;

  // 1. Text rules (+ the bundle SVG surgery on every asset JS; anchors are counted across all files).
  const collected = await collectFiles(root);
  for (const file of collected.files) {
    const raw = await readFile(file);
    // A text file that sniffs as binary cannot be rewritten safely, so it is left as it is and
    // fails verification (step 5): skipping it quietly would ship whatever it says unbranded.
    if (isBinary(raw)) { skippedBinary.push(path.relative(root, file).replace(/\\/g, "/")); continue; }
    let text = raw.toString("utf8");
    const rel = path.relative(root, file).replace(/\\/g, "/");
    // A file that does not survive a UTF-8 round trip would be corrupted by
    // writing `text` back (a latin-1 byte becomes U+FFFD), so refuse it.
    if (!Buffer.from(text, "utf8").equals(raw)) { notUtf8.push(rel); continue; }
    const before = text;
    if (file.startsWith(assetsDir) && file.endsWith(".js")) {
      const lockup = replaceLockup(text, kit.lockup);
      anchors.lockup += lockup.matches;
      const mark = replaceMark(lockup.text, kit.mark);
      anchors.mark += mark.matches;
      const thinking = replaceThinkingIcon(mark.text, kit.markD);
      anchors.thinking += thinking.matches;
      text = thinking.text;
    }
    // `packages/**` code runs from source through tsx, so the name rule there
    // applies only in display context — a bare `Paperclip` is an identifier.
    const rewritten = isCodeFile(rel) ? rewriteCode(text, rules) : rewriteText(text, rules);
    text = rewritten.text;
    for (const [kind, n] of Object.entries(rewritten.counts)) counts[kind] = (counts[kind] ?? 0) + n;
    for (const context of rewritten.codeShaped ?? []) codeShaped.push(`${rel}: ${context}`);
    if (text !== before) { await writeFile(file, text); filesTouched += 1; }
    const left = isCodeFile(rel) ? [] : findResidual(text, 3);
    for (const context of left) residual.push(`${rel}: ${context}`);
  }

  // 2. Static artwork.
  for (const name of ICON_FILES) await writeFile(path.join(uiDist, name), kit.icons[name]);
  for (const name of WORKTREE_ICON_FILES) {
    if (await exists(path.join(uiDist, name))) await writeFile(path.join(uiDist, name), kit.icons[name.replace("worktree-", "")]);
  }
  await writeFile(path.join(uiDist, "favicon.svg"), renderFaviconSvg(kit.markD));
  if (await exists(path.join(uiDist, "worktree-favicon.svg"))) await writeFile(path.join(uiDist, "worktree-favicon.svg"), renderFaviconSvg(kit.markD));
  await writeFile(path.join(uiDist, kit.thinkingName), renderThinkingSvg(kit.markD));
  await rm(path.join(uiDist, OLD_THINKING), { force: true });
  const manifestPath = path.join(uiDist, "site.webmanifest");
  if (await exists(manifestPath)) await writeFile(manifestPath, renderManifest(await readFile(manifestPath, "utf8"), kit.brand));

  // 3. Re-hash asset names, then rewrite every reference under ui/dist.
  const assetNames = (await readdir(assetsDir)).sort();
  const assets = [];
  for (const name of assetNames) assets.push({ name, content: await readFile(path.join(assetsDir, name)) });
  const salt = generationHash(assets, kit.hash);
  const entries = assets.map(({ name, content }) => ({ name, hash: hashContent(content, salt) }));
  const renames = planRenames(entries);
  for (const [from, to] of renames) await rename(path.join(assetsDir, from), path.join(assetsDir, to));
  let references = 0;
  for (const file of (await collectFiles(root)).files) {
    if (!file.startsWith(uiDist)) continue;
    const raw = await readFile(file);
    if (isBinary(raw)) continue;
    const { text, count } = rewriteReferences(raw.toString("utf8"), renames);
    if (count > 0) { await writeFile(file, text); references += count; }
  }

  // 4. Whole-image sweep. The residual list above only re-checks the files the
  // transform just cleaned, so it can never find the gap that matters: a tree
  // the file set never entered. This walks *everything* under --root and
  // counts what the name rule would still match, grouped into rows, and fails
  // the build for any row that is not a known source-not-executed tree. In the
  // same trees it reads every `paperclip.ing` host, and fails the build on one
  // that is on neither HOST_ALLOWLIST nor a host entry of SWEEP_KNOWN_RESIDUALS.
  const sweep = new Map();
  const sweepContexts = new Map();
  const knownResiduals = [];
  const hostResiduals = [];
  const hostsAllowlisted = {};
  let hostsKnownResidual = 0;
  for (const file of await collectSweepFiles(root)) {
    const raw = await readFile(file);
    if (isBinary(raw)) continue;
    const text = raw.toString("utf8");
    const hasName = text.includes("Paperclip");
    const hasHost = /paperclip\.ing/i.test(text);
    if (!hasName && !hasHost) continue;
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const knownReason = knownResidualReason(rel);
    if (knownReason) {
      if (hasName) knownResiduals.push(`${rel} (${[...text.matchAll(NAME_RE)].length}): ${knownReason}`);
      continue;
    }
    const area = sweepArea(rel);
    if (hasHost && !SWEEP_ALLOWLIST.includes(area)) {
      const known = new Map();
      for (const [index, line] of text.split("\n").entries()) {
        for (const match of line.matchAll(PAPERCLIP_HOST_RE)) {
          const host = match[1].toLowerCase();
          const reason = hostAllowlisted(rel, host, line, match.index) ? null : knownHostResidualReason(rel, host, line, match.index);
          if (reason === null) {
            hostsAllowlisted[host] = (hostsAllowlisted[host] ?? 0) + 1;
          } else if (reason) {
            hostsKnownResidual += 1;
            const key = `${host}\0${reason}`;
            known.set(key, (known.get(key) ?? 0) + 1);
          } else {
            hostResiduals.push({ rel, line: index + 1, text: `${rel}:${index + 1}: ${host}: ${hostContext(line, match.index, match[0].length)}` });
          }
        }
      }
      for (const [key, n] of known) {
        const [host, reason] = key.split("\0");
        knownResiduals.push(`${rel} (${host} x${n}): ${reason}`);
      }
    }
    if (!hasName) continue;
    // Bare identifiers in `packages` code are not residuals: `rewriteCode`
    // leaves them on purpose and reports them as code-shaped.
    const code = isCodeFile(rel);
    let hits = 0;
    for (const line of text.split("\n")) {
      const matches = code ? displayMatches(line) : [...line.matchAll(NAME_RE)].map((m) => m.index);
      for (const _index of matches) {
        hits += 1;
        if (!sweepContexts.has(area)) sweepContexts.set(area, []);
        const contexts = sweepContexts.get(area);
        if (contexts.length < 5) contexts.push(`${rel}: ${line.trim().slice(0, 100)}`);
      }
    }
    if (hits > 0) sweep.set(area, (sweep.get(area) ?? 0) + hits);
  }
  const sweepRows = [...sweep.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const sweepFailures = sweepRows.filter(([area]) => !SWEEP_ALLOWLIST.includes(area));
  hostResiduals.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line);
  const hostLines = hostResiduals.map((entry) => entry.text);

  // 5. Verify.
  const problems = [];
  if (anchors.lockup !== 1) problems.push(`lockup anchor matched ${anchors.lockup} times (expected 1) — upstream moved or changed PaperclipLockup`);
  if (anchors.mark !== 1) problems.push(`mark anchor matched ${anchors.mark} times (expected 1) — upstream moved or changed PaperclipMark`);
  if (anchors.thinking !== 1) problems.push(`loading-icon anchor matched ${anchors.thinking} times (expected 1) — upstream changed AnimatedPaperclipIcon`);
  if (residual.length > 0) problems.push(`the name rule still matches after rewriting:\n  ${residual.slice(0, 20).join("\n  ")}`);
  if (notUtf8.length > 0) problems.push(`not valid UTF-8, so the transform refused to rewrite it: ${notUtf8.join(", ")}`);
  if (skippedBinary.length > 0) problems.push(`${skippedBinary.length} text file(s) sniff as binary (a NUL byte in the first 8000), so the transform could not rewrite them: ${[...skippedBinary].sort().join(", ")}`);
  for (const [area, n] of sweepFailures) {
    problems.push(`sweep: ${area} still carries ${n} display match(es) of the upstream name and is not a source-only tree:\n  ${(sweepContexts.get(area) ?? []).join("\n  ")}`);
  }
  if (hostLines.length > 0) {
    problems.push(`sweep: ${hostLines.length} paperclip.ing host(s) on neither the host allowlist nor the known residuals (HOST_ALLOWLIST, SWEEP_KNOWN_RESIDUALS in lib/files.mjs); classify each as docs/branding.md ("After a core bump") says:\n  ${hostLines.slice(0, 40).join("\n  ")}${hostLines.length > 40 ? `\n  … and ${hostLines.length - 40} more` : ""}`);
  }
  if (await exists(manifestPath)) {
    const manifestName = JSON.parse(await readFile(manifestPath, "utf8")).name;
    if (manifestName !== kit.brand.name) problems.push(`site.webmanifest name is ${JSON.stringify(manifestName)}, expected ${JSON.stringify(kit.brand.name)}`);
  }
  const indexHtml = await readFile(path.join(uiDist, "index.html"), "utf8");
  if (!indexHtml.includes(`<title>${kit.brand.name}</title>`)) problems.push(`index.html does not carry <title>${kit.brand.name}</title>`);
  if (!indexHtml.includes("PAPERCLIP_RUNTIME_BRANDING_START")) problems.push("index.html lost the upstream runtime-branding marker block");
  // Every reference to a file under ui/dist/assets must resolve, whatever
  // extension it names (js, css, map, woff2, png, svg, …) and whatever form
  // it takes: `/assets/<name>` appears anywhere in ui/dist; a bare
  // `./<name>` or a `sourceMappingURL=<name>` comment only makes sense
  // *inside* assets/ itself and is resolved against the referring file's own
  // directory. `./` is excluded when it is really the tail of `../`, so a
  // map's embedded `sourcesContent` (which legitimately says `../foo.js`
  // relative to the pre-bundle source tree, not to assets/) is never treated
  // as a same-directory reference. `<name>` allows dots inside it so
  // `index-abc.js.map` is captured whole rather than truncated at the first
  // extension.
  const REF_NAME = "[A-Za-z0-9_.-]+\\.[A-Za-z0-9]+";
  // `./<name>` and `sourceMappingURL=<name>` are ambiguous: a bundle also
  // carries module keys (`"./elk-api.js"` inside the ELK layout chunk) and
  // regex literals (`/^www\./i.test(t)`). Only a name that carries a
  // generated content hash is an asset the build emitted, so only such a name
  // can dangle; `/assets/<name>` is unambiguous and is checked whatever it says.
  const HASHED_ASSET = /-(?=[A-Za-z0-9_-]{0,7}[A-Z0-9_])[A-Za-z0-9_-]{8}(?:-[0-9a-f]{8})?\.[A-Za-z0-9.]+$/;
  const ABS_ASSET_RE = new RegExp(`/assets/(${REF_NAME})`, "g");
  const RELATIVE_RE = new RegExp(`(?<![A-Za-z0-9_./-])\\./(${REF_NAME})`, "g");
  const SOURCEMAP_RE = new RegExp(`sourceMappingURL=(${REF_NAME})`, "g");
  for (const file of (await collectFiles(root)).files) {
    if (!file.startsWith(uiDist)) continue;
    const raw = await readFile(file);
    if (isBinary(raw)) continue;
    const text = raw.toString("utf8");
    const rel = path.relative(root, file);
    const dir = path.dirname(file);
    for (const match of text.matchAll(ABS_ASSET_RE)) {
      if (!(await exists(path.join(assetsDir, match[1])))) problems.push(`${rel} references missing asset ${match[1]}`);
    }
    if (file.startsWith(assetsDir)) {
      for (const match of text.matchAll(RELATIVE_RE)) {
        if (!HASHED_ASSET.test(match[1])) continue;
        if (!(await exists(path.join(dir, match[1])))) problems.push(`${rel} references missing asset ${match[1]}`);
      }
      for (const match of text.matchAll(SOURCEMAP_RE)) {
        if (!HASHED_ASSET.test(match[1])) continue;
        if (!(await exists(path.join(dir, match[1])))) problems.push(`${rel} references missing asset ${match[1]}`);
      }
    }
  }
  if (verify && problems.length > 0) throw new RebrandError(`rebrand verification failed:\n- ${problems.join("\n- ")}`);

  const result = {
    counts, renamed: renames.size, references, filesTouched, residual, anchors, skippedBinary,
    skippedSymlinks: collected.skippedSymlinks, codeShaped, notUtf8,
    sweep: Object.fromEntries(sweepRows), sweepFailures: sweepFailures.map(([area]) => area), knownResiduals,
    hostResiduals: hostLines, hostsAllowlisted: Object.fromEntries(Object.entries(hostsAllowlisted).sort(([a], [b]) => a.localeCompare(b))),
    hostsKnownResidual, problems,
  };
  if (report) {
    log(`rebrand: ${filesTouched} files rewritten (${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(", ")}), ${renames.size} assets renamed, ${references} references rewritten`);
    log(`rebrand: anchors lockup=${anchors.lockup} mark=${anchors.mark} thinking=${anchors.thinking}; residual ${residual.length}; binaries skipped ${skippedBinary.length}; symlinks skipped ${collected.skippedSymlinks.length}${collected.skippedSymlinks.length > 0 ? ` (${collected.skippedSymlinks.slice(0, 10).join(", ")})` : ""}`);
    log(`rebrand: code-shaped matches left alone: ${codeShaped.length}`);
    for (const context of codeShaped.slice(0, 20)) log(`rebrand:   ${context}`);
    log(`rebrand: whole-image sweep (name matches per tree; * = allowlisted source-only tree)`);
    if (sweepRows.length === 0) log("rebrand:   (every tree clean)");
    for (const [area, n] of sweepRows) log(`rebrand:   ${SWEEP_ALLOWLIST.includes(area) ? "*" : " "} ${area.padEnd(24)} ${n}`);
    for (const known of knownResiduals) log(`rebrand:   ! known residual ${known}`);
    const allowlistedTotal = Object.values(result.hostsAllowlisted).reduce((sum, n) => sum + n, 0);
    const perHost = Object.entries(result.hostsAllowlisted).map(([host, n]) => `${host} ${n}`).join(", ");
    log(`rebrand: paperclip.ing hosts: allowlisted ${allowlistedTotal}${perHost ? ` (${perHost})` : ""}, known residual ${hostsKnownResidual}, on neither list ${hostLines.length}`);
    for (const host of hostLines) log(`rebrand:   ? host ${host}`);
    for (const problem of problems) log(`rebrand: WARNING ${problem}`);
  }
  return result;
}

function parseArgs(argv) {
  const opts = { verify: true, report: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") opts.root = argv[++i];
    else if (arg === "--brand") opts.brandDir = argv[++i];
    else if (arg === "--verify") opts.verify = true;
    else if (arg === "--no-verify") opts.verify = false;
    else if (arg === "--report") opts.report = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!opts.root || !opts.brandDir) throw new Error("usage: rebrand.mjs --root <dir> --brand <dir> [--no-verify] [--report]");
  return opts;
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    await runRebrand(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (process.argv.includes("--root")) {
  // Invoked as a CLI (a `--root` in argv) but not recognised as the entrypoint:
  // failing loudly beats exiting 0 having rebranded nothing, which in a
  // Dockerfile would bake an unbranded image that passes every later check.
  throw new Error(`rebrand.mjs was given --root but is not the entrypoint (argv[1]=${process.argv[1]}); refusing to exit having done nothing`);
}
