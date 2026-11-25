#!/usr/bin/env node
/**
 * Fails when a plugin UI uses a Tailwind class the core's stylesheet has no rule for.
 *
 * The plugins ship no Tailwind of their own: a class such as `text-[10px]` works
 * only if the core's build happened to compile a rule for it, and one that did
 * not does nothing, silently. A core bump changes the stylesheet, so this runs
 * against the stylesheet of the image being checked.
 *
 *   node scripts/plugin-css-check.mjs <core-stylesheet.css> [--plugins <dir>]
 *
 * `<dir>` holds one folder per plugin with `dist/ui/index.js` in it (default:
 * `plugins/` of this repository after `pnpm build`; in the image, `/opt/kyoube/plugins`).
 * Exit 0 when every class has a rule, 1 when some do not (each is printed with
 * the source files that use it), 2 on a usage or read error. No network, no
 * allowlist: a reported class is fixed in the plugin, or the extraction is.
 *
 * EXTRACTION. The built bundles are read, not the sources, because the built
 * strings are what ships (and esbuild drops comments, so a class named in a
 * comment is not counted). Every string literal and template-literal chunk in
 * the bundle is split on whitespace; a token is taken to be a Tailwind class
 * when, after its variants (`hover:`, `md:`, `data-[state=open]:` ...; split on
 * a `:` outside brackets) and a leading `!` or `-`, it is a known single-word
 * utility (`flex`, `truncate` ...) or a known utility prefix followed by a
 * value (`px-2`, `text-foreground/50`, `min-w-[12rem]`). A bare word such as
 * `flex` counts only in a string that also holds a compound utility (a lone
 * `"flex"` is as likely a value as a class). Strings with a `;` or `<` or an
 * `=` outside brackets (CSS, CSP, SVG, HTML) are skipped. The source file a
 * token belongs to comes from esbuild's `// src/ui/File.tsx` markers.
 *
 * "HAS A RULE" means the stylesheet has a class selector with that exact name
 * once CSS escapes are undone (`.hover\:text-red-600` is `hover:text-red-600`),
 * which is how Tailwind writes every variant and arbitrary value, in v3 and v4.
 *
 * NOT REPORTED: a class that the plugin's own CSS defines (any string in the
 * bundle that looks like a stylesheet, `.ks-row{...}`, counts as the plugin's
 * own CSS, for every plugin in the run); and any token whose prefix is not in
 * PREFIXES (the plugin's own names such as `ks-row`, `xterm-cursor`).
 * LIMITS: a class assembled at run time from pieces (`"text-" + tone`) or a
 * lone bare word is invisible; a template literal's `${}` splits its text, so a
 * class its CSS names through an interpolation is not seen as defined there; a utility with a prefix missing from PREFIXES is not checked (add
 * it); a stylesheet class name found inside a CSS value (an `url(...)` is
 * skipped, other values rarely look like `.name`) counts as present.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SINGLE = new Set([
  "block", "inline", "inline-block", "inline-flex", "flex", "grid", "inline-grid", "hidden", "contents", "table", "flow-root",
  "static", "fixed", "absolute", "relative", "sticky", "visible", "invisible", "collapse",
  "truncate", "uppercase", "lowercase", "capitalize", "normal-case", "italic", "not-italic", "underline", "overline", "line-through", "no-underline",
  "border", "rounded", "shadow", "ring", "outline", "blur", "grayscale", "invert", "sepia", "transition", "transform", "container", "grow", "shrink",
  "resize", "isolate", "antialiased", "subpixel-antialiased", "sr-only", "not-sr-only", "list-none", "pointer-events-none", "pointer-events-auto",
  "select-none", "select-text", "select-all", "select-auto", "tabular-nums", "ordinal", "break-words", "break-all", "whitespace-nowrap", "whitespace-pre", "whitespace-pre-wrap",
  "overflow-hidden", "overflow-auto", "overflow-scroll", "overflow-visible", "overflow-x-auto", "overflow-y-auto", "flex-row", "flex-col", "flex-wrap", "flex-nowrap", "flex-1", "flex-auto", "flex-none",
  "text-left", "text-center", "text-right", "text-justify", "font-sans", "font-serif", "font-mono", "underline-offset-2", "min-w-0", "min-h-0", "cursor-pointer",
]);

const PREFIXES = [
  "p", "px", "py", "pt", "pr", "pb", "pl", "ps", "pe", "m", "mx", "my", "mt", "mr", "mb", "ml", "ms", "me", "space-x", "space-y", "gap", "gap-x", "gap-y",
  "w", "h", "size", "min-w", "min-h", "max-w", "max-h", "basis", "grow", "shrink", "flex", "grid", "grid-cols", "grid-rows", "col", "col-span", "col-start", "col-end", "row", "row-span", "auto-cols", "auto-rows",
  "inset", "inset-x", "inset-y", "top", "right", "bottom", "left", "start", "end", "z", "order", "float", "object", "aspect", "columns",
  "text", "font", "leading", "tracking", "line-clamp", "indent", "align", "whitespace", "break", "decoration", "underline-offset", "list", "placeholder", "caret", "accent", "fill", "stroke",
  "bg", "from", "via", "to", "gradient", "opacity", "mix-blend", "bg-blend",
  "border", "border-x", "border-y", "border-t", "border-r", "border-b", "border-l", "rounded", "rounded-t", "rounded-r", "rounded-b", "rounded-l", "rounded-tl", "rounded-tr", "rounded-br", "rounded-bl",
  "divide", "divide-x", "divide-y", "outline", "ring", "ring-offset", "shadow", "inset-shadow", "drop-shadow", "blur", "brightness", "contrast", "grayscale", "hue-rotate", "invert", "saturate", "sepia", "backdrop",
  "transition", "duration", "ease", "delay", "animate", "scale", "scale-x", "scale-y", "rotate", "translate", "translate-x", "translate-y", "skew", "origin", "transform", "will-change",
  "cursor", "pointer-events", "resize", "scroll", "scroll-m", "scroll-p", "snap", "touch", "select", "overflow", "overflow-x", "overflow-y", "overscroll", "appearance", "content", "sr", "line", "tabular", "table",
  "group", "peer", "container", "justify", "items", "content", "self", "place", "place-items", "place-content", "place-self", "box", "display", "visible", "isolation",
];
const PREFIX_SET = new Set(PREFIXES);

/** Split `a:b-[c:d]` on the colons outside brackets and parentheses. */
function splitVariants(token) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i++) {
    const c = token[i];
    if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth = Math.max(0, depth - 1);
    else if (c === ":" && depth === 0) {
      parts.push(token.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(token.slice(start));
  return parts;
}

const VARIANT = /^[a-z!*@][A-Za-z0-9_\-@./\[\]=()'"*&>~+:^,|$]*$/;
// A value is letters, digits and `-_./%#()`, plus anything inside one pair of brackets (`w-[min(34rem,100vw)]`, `bg-[url('x')]`).
const VALUE = /^(?:[A-Za-z0-9_.\/%#()-]|\[[^\]\s]*\])+$/;
// CSS values that begin like a utility but are not one (Tailwind's own spelling is `box-border`).
const NOT_UTILITY = new Set(["border-box", "content-box", "padding-box"]);

/** True when `token` is shaped like a Tailwind utility (with or without variants). */
export function looksLikeUtility(token) {
  if (token.length > 120) return false;
  const parts = splitVariants(token);
  if (parts.some((p) => p === "")) return false;
  const variants = parts.slice(0, -1);
  if (!variants.every((v) => VARIANT.test(v))) return false;
  let utility = parts[parts.length - 1];
  utility = utility.replace(/^!/, "").replace(/!$/, "").replace(/^-(?=[a-z])/, "");
  if (NOT_UTILITY.has(utility)) return false;
  if (SINGLE.has(utility)) return true;
  // The longest known prefix followed by "-" and a value.
  for (let i = utility.indexOf("-"); i !== -1; i = utility.indexOf("-", i + 1)) {
    if (PREFIX_SET.has(utility.slice(0, i)) && VALUE.test(utility.slice(i + 1)) && utility.length > i + 1) return true;
  }
  return false;
}

/**
 * Every string literal (and template chunk) of a JavaScript bundle, with the
 * `// src/...` marker in force where it stands. A small scanner: strings,
 * template literals with nested `${}`, comments and regular-expression literals.
 */
export function scanStrings(code) {
  const out = [];
  let marker = "(bundle)";
  let i = 0;
  let prev = ""; // last significant character, to tell a regex from a division
  const n = code.length;
  const template = () => {
    // at the character after an opening backtick; returns when its closing one is consumed
    let chunk = "";
    while (i < n) {
      const c = code[i];
      if (c === "\\") { chunk += code[i + 1] ?? ""; i += 2; continue; }
      if (c === "`") { i++; out.push({ text: chunk, file: marker }); return; }
      if (c === "$" && code[i + 1] === "{") {
        out.push({ text: chunk, file: marker });
        chunk = "";
        i += 2;
        code_(1);
        continue;
      }
      chunk += c;
      i++;
    }
    out.push({ text: chunk, file: marker });
  };
  // Scan code until the brace depth that started at `depth` returns to 0 (or the end when depth is 0).
  const code_ = (depth) => {
    while (i < n) {
      const c = code[i];
      if (c === "/" && code[i + 1] === "/") {
        const end = code.indexOf("\n", i);
        const line = code.slice(i, end === -1 ? n : end);
        const m = /^\/\/ (\S+\.(?:tsx?|jsx?|mjs|css))$/.exec(line);
        if (m) marker = m[1];
        i = end === -1 ? n : end;
        continue;
      }
      if (c === "/" && code[i + 1] === "*") {
        const end = code.indexOf("*/", i + 2);
        i = end === -1 ? n : end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        let s = "";
        i++;
        while (i < n && code[i] !== c && code[i] !== "\n") {
          if (code[i] === "\\") { s += code[i + 1] ?? ""; i += 2; } else s += code[i++];
        }
        i++;
        out.push({ text: s, file: marker });
        prev = "a";
        continue;
      }
      if (c === "`") { i++; template(); prev = "a"; continue; }
      if (c === "/" && /[(,=:\[!&|?{};+\-*%<>~^]/.test(prev || ";")) {
        // a regular-expression literal: skip to its closing slash (classes may hold a slash)
        i++;
        let inClass = false;
        while (i < n && code[i] !== "\n") {
          if (code[i] === "\\") { i += 2; continue; }
          if (code[i] === "[") inClass = true;
          else if (code[i] === "]") inClass = false;
          else if (code[i] === "/" && !inClass) break;
          i++;
        }
        i++;
        while (i < n && /[a-z]/.test(code[i])) i++;
        prev = "a";
        continue;
      }
      if (c === "{") depth += depth > 0 ? 1 : 0;
      if (c === "}" && depth > 0) {
        depth--;
        if (depth === 0) { i++; return; }
      }
      if (!/\s/.test(c)) prev = /[A-Za-z0-9_$)\]]/.test(c) ? "a" : c;
      i++;
    }
  };
  code_(0);
  return out;
}

/** Class names a stylesheet has a rule for. */
export function sheetClasses(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/url\([^)]*\)/g, "").replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
  const found = new Set();
  const re = /\.((?:\\[0-9a-fA-F]{1,6}\s?|\\[^\n]|[A-Za-z0-9_\-]|[^\x00-\x7f])+)/g;
  for (let m; (m = re.exec(text)); ) {
    const raw = m[1];
    // `.5rem` in a value is not a class (a class cannot start with a digit unescaped)
    if (/^[0-9]/.test(raw)) continue;
    found.add(raw.replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/\\(.)/g, "$1"));
  }
  return found;
}

/** Class names defined by stylesheet-looking strings in a bundle (the plugin's own CSS). */
export function ownClasses(strings) {
  const own = new Set();
  for (const { text } of strings) {
    if (text.includes("{") && text.includes("}") && /\.[A-Za-z_-]/.test(text)) for (const c of sheetClasses(text)) own.add(c);
  }
  return own;
}

/** Map of Tailwind-shaped token -> Set of source files, for one bundle's strings. */
export function utilityTokens(strings) {
  const tokens = new Map();
  for (const { text, file } of strings) {
    // Stylesheet text, a CSP, an SVG or HTML string: no class list holds a `;` or `<`, or an `=` outside brackets.
    if (/[;<]|=(?![^\[]*\])/.test(text)) continue;
    const shaped = text.split(/\s+/).filter((t) => t && looksLikeUtility(t));
    // A bare word (`flex`, `table`) alone in its string is as likely a value or an event name as a class.
    const hasCompound = shaped.some((t) => !SINGLE.has(t));
    for (const token of shaped) {
      if (SINGLE.has(token) && !hasCompound) continue;
      let files = tokens.get(token);
      if (!files) tokens.set(token, (files = new Set()));
      files.add(file);
    }
  }
  return tokens;
}

/** Check bundles (`{ plugin, code }`) against a stylesheet; returns [{ token, files }] sorted by token. */
export function check(cssText, bundles) {
  const sheet = sheetClasses(cssText);
  const scanned = bundles.map((b) => ({ ...b, strings: scanStrings(b.code) }));
  const own = new Set();
  for (const b of scanned) for (const c of ownClasses(b.strings)) own.add(c);
  const missing = new Map();
  for (const b of scanned) {
    for (const [token, files] of utilityTokens(b.strings)) {
      if (sheet.has(token) || own.has(token)) continue;
      let list = missing.get(token);
      if (!list) missing.set(token, (list = new Set()));
      for (const f of files) list.add(`${b.plugin}:${f}`);
    }
  }
  return [...missing].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([token, files]) => ({ token, files: [...files].sort() }));
}

function findBundles(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, "dist", "ui", "index.js");
    if (existsSync(file)) out.push({ plugin: name.replace(/^kyoube-/, ""), code: readFileSync(file, "utf8") });
  }
  return out;
}

function main(argv) {
  const args = argv.slice();
  let pluginsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "plugins");
  const at = args.indexOf("--plugins");
  if (at !== -1) { pluginsDir = resolve(args[at + 1] ?? ""); args.splice(at, 2); }
  const [cssPath] = args;
  if (!cssPath || args.length !== 1) {
    console.error("usage: plugin-css-check.mjs <core-stylesheet.css> [--plugins <dir>]");
    return 2;
  }
  let css;
  let bundles;
  try {
    css = readFileSync(cssPath, "utf8");
    bundles = findBundles(pluginsDir);
  } catch (e) {
    console.error(`plugin-css-check: ${e.message}`);
    return 2;
  }
  if (bundles.length === 0) {
    console.error(`plugin-css-check: no <plugin>/dist/ui/index.js under ${pluginsDir} (run pnpm build)`);
    return 2;
  }
  if (sheetClasses(css).size < 100) {
    console.error(`plugin-css-check: ${cssPath} does not look like the core's stylesheet (fewer than 100 classes)`);
    return 2;
  }
  const missing = check(css, bundles);
  if (missing.length === 0) {
    console.log(`plugin-css-check: ${bundles.length} plugin UI bundles, every Tailwind class has a rule in ${cssPath}`);
    return 0;
  }
  console.error(`plugin-css-check: ${missing.length} class(es) used by the plugin UIs have no rule in ${cssPath}:`);
  for (const { token, files } of missing) console.error(`  ${token}\n      ${files.join(", ")}`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
