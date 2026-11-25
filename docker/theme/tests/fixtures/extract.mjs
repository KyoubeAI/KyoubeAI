#!/usr/bin/env node
/**
 * Cuts the test fixture for docker/theme/tests out of a core's compiled UI:
 *
 *   node docker/theme/tests/fixtures/extract.mjs <core ui/dist> <out.mjs>
 *
 * It keeps every region theme.mjs reads (the Sidebar component whole, each
 * text rule's and anchor's match with a little context), the core's
 * declarations of every custom property theme.css overrides, and index.html.
 * Run it on the pristine core image's /app/ui/dist after a core bump (see
 * docs/theme.md, "After a core bump").
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ANCHORS, SECTIONS } from "../../anchors.mjs";
import { TEXT_RULES } from "../../rules.mjs";
import { selectSidebar } from "../../theme.mjs";

const THEME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const [dist, out] = process.argv.slice(2);
if (!dist || !out) {
  console.error("usage: extract.mjs <core ui/dist> <out.mjs>");
  process.exit(2);
}

const assets = path.join(dist, "assets");
const chunkNames = readdirSync(assets).filter((f) => f.endsWith(".js"));
const chunks = chunkNames.map((f) => readFileSync(path.join(assets, f), "utf8"));
const js = chunks.join("\n");

// Regions to keep, merged where they overlap.
const regions = [];
// Chunk boundaries in `js`; a region never crosses one, since theme.mjs reads each chunk on its own.
const bounds = [];
for (let at = 0, index = 0; index < chunks.length; at += chunks[index].length + 1, index += 1) bounds.push([at, at + chunks[index].length]);
const chunkOf = (position) => bounds.findIndex(([from, to]) => position >= from && position < to);
const keep = (start, end) => {
  const index = chunkOf(Math.floor((start + end) / 2));
  regions.push([Math.max(bounds[index][0], start), Math.min(bounds[index][1], end), index]);
};
const first = SECTIONS[0];
const last = SECTIONS[SECTIONS.length - 1];
// Search the chunk that holds the sidebar the skin targets, as theme.mjs does
// (selectSidebar): since 2026.1005 an earlier chunk also says "New Task",
// and since 2026.1117 more than one chunk holds a sidebar.
const picked = selectSidebar(chunks.map((text, index) => ({ file: chunkNames[index], text })), SECTIONS);
if (picked.problems.length > 0) throw new Error(`the sidebar was not found:\n- ${picked.problems.join("\n- ")}`);
// A file whose sections open more than once is named "<file> (copy k)".
const copy = /^(.*) \(copy (\d+)\)$/.exec(picked.file);
const pickedFile = copy ? copy[1] : picked.file;
let chunkStart = 0;
for (let index = 0; index < chunkNames.indexOf(pickedFile); index += 1) chunkStart += chunks[index].length + 1;
let sidebarStart = chunkStart - first.start.length;
for (let seen = 0; seen < (copy ? Number(copy[2]) : 1); seen += 1) sidebarStart = js.indexOf(first.start, sidebarStart + first.start.length);
const sidebarEnd = js.indexOf(last.end, sidebarStart);
if (sidebarStart === -1 || sidebarEnd === -1) throw new Error("the Sidebar component was not found; check SECTIONS in anchors.mjs");
keep(sidebarStart - 40, sidebarEnd + last.end.length + 40);
for (const rule of TEXT_RULES.filter((r) => r.files.some((f) => f.includes("assets")))) {
  for (const match of js.matchAll(new RegExp(rule.pattern.source, "g"))) keep(match.index - 60, match.index + match[0].length + 60);
}
for (const anchor of ANCHORS.filter((a) => a.files.some((f) => f.includes("assets")))) {
  const at = js.indexOf(anchor.literal);
  if (at !== -1) keep(at - 40, at + anchor.literal.length + 40);
}
regions.sort((a, b) => a[0] - b[0]);
const merged = [];
for (const [start, end, index] of regions) {
  const previous = merged[merged.length - 1];
  if (previous && previous[2] === index && start <= previous[1]) previous[1] = Math.max(previous[1], end);
  else merged.push([start, end, index]);
}
// The sidebar's chunk is BUNDLE; every other chunk that holds a region (a stale
// sidebar's fragment, the mobile bar, a text rule's match) is kept apart in
// OTHER_CHUNKS under its real file name, as the core ships them, because
// theme.mjs reads each chunk on its own.
const pickedIndex = chunkNames.indexOf(pickedFile);
const join = (index) => merged.filter((region) => region[2] === index).map(([start, end]) => js.slice(start, end)).join(";\n");
const bundle = join(pickedIndex);
const otherChunks = Object.fromEntries([...new Set(merged.map((region) => region[2]))].filter((index) => index !== pickedIndex).map((index) => [chunkNames[index], join(index)]));

const css = readdirSync(assets).filter((f) => f.endsWith(".css") && !f.startsWith("kyoube-")).map((f) => readFileSync(path.join(assets, f), "utf8")).join("\n");
const theme = readFileSync(path.join(THEME_DIR, "theme.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = [...new Set([...theme.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]).filter((name) => !name.startsWith("--kyoube-")))].sort();
const declarations = tokens.map((name) => new RegExp(`${name}:[^;}]*`).exec(css)?.[0]).filter(Boolean);
const html = readFileSync(path.join(dist, "index.html"), "utf8");

writeFileSync(out, `/**
 * Excerpts of a core's compiled UI, used by theme.spec.mjs. Generated by
 * extract.mjs (${merged.length} regions in ${1 + Object.keys(otherChunks).length} chunk(s), ${declarations.length}/${tokens.length} token declarations); regenerate rather than edit.
 * BUNDLE: every region docker/theme reads in the chunk that holds the sidebar, joined with ";".
 * OTHER_CHUNKS: the regions it reads in the core's other chunks, by file name. CORE_CSS: the
 * core's declarations of the custom properties theme.css overrides.
 * INDEX_HTML: ui/dist/index.html.
 */
export const BUNDLE = ${JSON.stringify(bundle)};

export const OTHER_CHUNKS = ${JSON.stringify(otherChunks)};

export const CORE_CSS = ${JSON.stringify(`:root{${declarations.join(";")}}`)};

export const INDEX_HTML = ${JSON.stringify(html)};
`);
console.log(`wrote ${out}: ${merged.length} regions, ${bundle.length} characters, ${declarations.length}/${tokens.length} tokens`);
