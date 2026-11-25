// scripts/tests/plugin-css-check.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { check, looksLikeUtility, scanStrings, sheetClasses } from "../plugin-css-check.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugin-css-check.mjs");

// A fixture stylesheet in the shapes Tailwind writes: plain, escaped (`/`, `[`, `:`, `.`), variants in a
// pseudo-class, in a nested rule (v4) and in a media query, plus values that look like classes but are not.
const SHEET = String.raw`
.flex{display:flex}
.px-2{padding-inline:calc(var(--spacing) * 2)}
.gap-2\.5{gap:10px}
.text-foreground\/55{color:color-mix(in oklab, var(--foreground) 55%, transparent)}
.min-w-48{min-width:12rem}
.w-\[12rem\]{width:12rem}
.hover\:text-destructive:hover{color:var(--destructive)}
.hover\:bg-accent{&:hover{background-color:var(--accent)}}
@media (min-width:768px){.md\:flex{display:flex}}
.data-\[state\=open\]\:bg-accent[data-state=open]{background-color:var(--accent)}
.bg-hero{background-image:url(/x.png);padding:0.5rem;content:".fake-class"}
/* .commented-class{} */
${Array.from({ length: 120 }, (_, i) => `.filler-${i}{margin:0}`).join("\n")}
`;

/** A bundle the way esbuild writes it: `// src/...` markers, strings, a template literal and a comment. */
const bundle = (...lines) => lines.join("\n");

test("sheetClasses unescapes selectors and ignores values, comments and strings", () => {
  const classes = sheetClasses(SHEET);
  for (const c of ["flex", "px-2", "gap-2.5", "text-foreground/55", "w-[12rem]", "hover:text-destructive", "hover:bg-accent", "md:flex", "data-[state=open]:bg-accent"]) assert.ok(classes.has(c), c);
  for (const c of ["5rem", "fake-class", "commented-class", "x"]) assert.ok(!classes.has(c), c);
});

test("a used class with a rule passes", () => {
  const code = bundle("// src/ui/A.tsx", 'const a = "flex px-2 text-foreground/55";');
  assert.deepEqual(check(SHEET, [{ plugin: "apps", code }]), []);
});

test("a used class with no rule is reported with the plugin and source files that use it", () => {
  const code = bundle("// src/ui/A.tsx", 'const a = "flex text-foreground/50";', "// src/ui/B.tsx", 'const b = `px-2 ${x} text-foreground/50`;');
  const other = bundle("// src/ui/C.tsx", 'const c = "flex text-foreground/50 min-w-[12rem]";');
  assert.deepEqual(check(SHEET, [{ plugin: "apps", code }, { plugin: "files", code: other }]), [
    { token: "min-w-[12rem]", files: ["files:src/ui/C.tsx"] },
    { token: "text-foreground/50", files: ["apps:src/ui/A.tsx", "apps:src/ui/B.tsx", "files:src/ui/C.tsx"] },
  ]);
});

test("variants and arbitrary values are compared whole: a rule for hover: does not stand for the bare class, nor md: for lg:", () => {
  const code = bundle("// src/ui/A.tsx", 'x("hover:text-destructive md:flex w-[12rem] data-[state=open]:bg-accent hover:bg-accent");', 'y("hover:text-red-600 lg:flex w-[13rem] text-destructive dark:hover:bg-accent");');
  assert.deepEqual(check(SHEET, [{ plugin: "apps", code }]).map((m) => m.token), ["dark:hover:bg-accent", "hover:text-red-600", "lg:flex", "text-destructive", "w-[13rem]"]);
});

test("a class the plugin's own CSS defines is not reported, in its own bundle or another's", () => {
  const css = bundle("// src/ui/styles.ts", 'const CSS = ".p-fancy { padding: 3px } .ks-row:hover { color: red }";', "// src/ui/A.tsx", 'x("p-fancy flex px-2");');
  const other = bundle("// src/ui/B.tsx", 'x("p-fancy flex");');
  assert.deepEqual(check(SHEET, [{ plugin: "studio", code: css }, { plugin: "notify", code: other }]), []);
  assert.deepEqual(check(SHEET, [{ plugin: "notify", code: other }]).map((m) => m.token), ["p-fancy"]);
});

test("strings that are not class lists are not read as classes: CSS, CSP, SVG, comments, CSS keywords, the plugin's own names", () => {
  const code = bundle(
    "// src/ui/A.tsx",
    "// a comment naming p-4 and text-foreground/50",
    'const csp = "default-src \'none\'; font-src data:; img-src data: blob:";',
    'const svg = `<path stroke-width="2" stroke-linecap="round"/>`;',
    'const css = "* { box-sizing: border-box }";',
    'x({ boxSizing: "border-box", action: "clear-selection", kind: "table" });',
    'x("ks-row xterm-cursor kyoube-chip");',
    "const re = /w-4 \\/ h-4/; const n = 8 / 2;",
  );
  assert.deepEqual(check(SHEET, [{ plugin: "apps", code }]), []);
});

test("scanStrings follows templates with nested expressions, escapes and regular expressions", () => {
  const code = 'const a = `x-${b ? "inner-1" : `inner-2 ${c}`} tail`; const re = /["\'`]/g; const d = "esc\\"aped end";';
  assert.deepEqual(scanStrings(code).map((s) => s.text).sort(), ['esc"aped end', "inner-1", "inner-2 ", "x-", " tail", ""].sort());
});

test("looksLikeUtility accepts utilities with variants and arbitrary values and rejects words", () => {
  for (const t of ["flex", "px-2", "-mt-2", "!flex", "gap-2.5", "w-[min(34rem,100vw)]", "hover:bg-accent/50", "md:w-1/2", "data-[state=open]:bg-accent", "pointer-coarse:py-1", "w-(--sz-28rem)"]) assert.ok(looksLikeUtility(t), t);
  for (const t of ["Delete", "file.txt", "kyoube-chip", "border-box", "data:", "a:b", "text-", "(x)", "12px", ""]) assert.ok(!looksLikeUtility(t), t);
});

// The command line, over a fixture plugins directory.
function fixture(code) {
  const dir = mkdtempSync(path.join(tmpdir(), "plugin-css-check-"));
  mkdirSync(path.join(dir, "plugins", "kyoube-apps", "dist", "ui"), { recursive: true });
  writeFileSync(path.join(dir, "plugins", "kyoube-apps", "dist", "ui", "index.js"), code);
  writeFileSync(path.join(dir, "core.css"), SHEET);
  return dir;
}
const run = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd: dir });

test("command line: exit 0 when every class has a rule, 1 naming the class and its file when one has none, 2 on a usage error", () => {
  const ok = fixture('// src/ui/A.tsx\nx("flex px-2");');
  const bad = fixture('// src/ui/A.tsx\nx("flex hover:text-red-600");');
  try {
    const pass = run(ok, path.join(ok, "core.css"), "--plugins", path.join(ok, "plugins"));
    assert.equal(pass.status, 0, pass.stderr);
    const fail = run(bad, path.join(bad, "core.css"), "--plugins", path.join(bad, "plugins"));
    assert.equal(fail.status, 1);
    assert.match(fail.stderr, /hover:text-red-600\n\s+apps:src\/ui\/A\.tsx/);
    assert.equal(run(bad).status, 2);
    assert.equal(run(bad, path.join(bad, "missing.css"), "--plugins", path.join(bad, "plugins")).status, 2);
    assert.equal(run(bad, path.join(bad, "core.css"), "--plugins", path.join(bad, "nowhere")).status, 2);
  } finally {
    rmSync(ok, { recursive: true, force: true });
    rmSync(bad, { recursive: true, force: true });
  }
});
