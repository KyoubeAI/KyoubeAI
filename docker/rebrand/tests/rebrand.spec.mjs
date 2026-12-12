import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectFiles, isBinary, knownResidualReason } from "../lib/files.mjs";
import { RebrandError, runRebrand } from "../rebrand.mjs";

const BRAND_JSON = {
  name: "KyoubeAI", shortName: "KyoubeAI", description: "AI OS", themeColor: "#18181b",
  urls: { home: "https://example.test/home", docs: "https://example.test/docs", feedback: "https://example.test/feedback", tos: "https://example.test/tos", repo: "https://example.test/repo" },
  phrases: { "[paperclip]": "[kyoubeai]" },
};
const MARK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 4v16M18 4l-11 8 11 8"/></svg>';
const LOCKUP = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 124 28" fill="currentColor"><path d="M6 4v16M18 4l-11 8 11 8" fill="none" stroke="currentColor" stroke-width="2"/><text x="30" y="21" font-family="Inter" font-weight="600" font-size="19">KyoubeAI</text></svg>';
// The lockup and the mark it shares its glyph with (core 2026.1202 and later), shortened.
const LOCKUP_JS = 'var o$e="M46.2611 33.6556Z";function DXn({decorative:e=!1,title:t="Paperclip",className:n,...r}){return(0,s.jsxs)("svg",{...r,className:n,viewBox:"22.5 22.5 121 27",fill:"currentColor",role:e?void 0:"img","aria-hidden":e?!0:void 0,"aria-label":e?void 0:t,focusable:"false",children:[(0,s.jsx)("path",{d:"M131.15 48.4902Z"}),(0,s.jsx)("path",{d:o$e})]})}function eYt({decorative:e=!1,title:t="Paperclip",className:n,...r}){return(0,s.jsx)("svg",{...r,className:n,viewBox:"22.5 22.5 26.5 26.5",fill:"currentColor",role:e?void 0:"img","aria-hidden":e?!0:void 0,"aria-label":e?void 0:t,focusable:"false",children:(0,s.jsx)("path",{d:o$e})})}';
const THINKING_JS = '(0,s.jsx)("path",{className:"paperclip-thinking-icon-path",d:"M16 6 l-8.414 8.586",fill:"none",stroke:"currentColor"})';
const INDEX_HTML = `<!DOCTYPE html><html><head><meta name="apple-mobile-web-app-title" content="Paperclip" /><title>Paperclip</title>
<!-- PAPERCLIP_RUNTIME_BRANDING_START -->
<!-- PAPERCLIP_RUNTIME_BRANDING_END -->
<script type="module" crossorigin src="/assets/index-BHbrFFmp.js"></script>
<link rel="modulepreload" crossorigin href="/assets/mention-chips-CbXq5njg.js">
<link rel="stylesheet" crossorigin href="/assets/index-BU41-p9M.css"></head><body><div id="root"></div></body></html>`;

async function makeTree(overrides = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "kyoube-rebrand-root-"));
  const brandDir = await mkdtemp(path.join(tmpdir(), "kyoube-rebrand-brand-"));
  await writeFile(path.join(brandDir, "brand.json"), JSON.stringify(BRAND_JSON));
  await writeFile(path.join(brandDir, "mark.svg"), MARK);
  await writeFile(path.join(brandDir, "lockup.svg"), LOCKUP);
  await mkdir(path.join(brandDir, "icons"), { recursive: true });
  for (const name of ["favicon.ico", "favicon-16x16.png", "favicon-32x32.png", "apple-touch-icon.png", "android-chrome-192x192.png", "android-chrome-512x512.png"]) {
    await writeFile(path.join(brandDir, "icons", name), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  }
  const files = {
    "ui/dist/index.html": INDEX_HTML,
    "ui/dist/site.webmanifest": JSON.stringify({ name: "Paperclip", short_name: "Paperclip", description: "x", theme_color: "#000", background_color: "#000", icons: [] }),
    "ui/dist/favicon.svg": "<svg>old</svg>",
    "ui/dist/favicon.ico": "old",
    "ui/dist/favicon-16x16.png": "old",
    "ui/dist/favicon-32x32.png": "old",
    "ui/dist/apple-touch-icon.png": "old",
    "ui/dist/android-chrome-192x192.png": "old",
    "ui/dist/android-chrome-512x512.png": "old",
    "ui/dist/paperclip-thinking.svg": "<svg>old thinking</svg>",
    "ui/dist/assets/index-BHbrFFmp.js": `${LOCKUP_JS};${THINKING_JS};var a="Welcome to Paperclip",b=e?.metadata?.managedByPaperclip,c="X-Paperclip-Run-Id",d=import("./CompanyExport-Z_xz3qVA.js"),f="/paperclip-thinking.svg",g="https://paperclip.ing/feedback",h=n.startsWith("[paperclip]");\n//# sourceMappingURL=index-BHbrFFmp.js.map`,
    "ui/dist/assets/index-BHbrFFmp.js.map": '{"version":3,"file":"index-BHbrFFmp.js","sources":["Paperclip.tsx"]}',
    "ui/dist/assets/CompanyExport-Z_xz3qVA.js": 'export const x="Exported from [Paperclip](https://paperclip.ing)"',
    "ui/dist/assets/mention-chips-CbXq5njg.js": 'e.set("X-Paperclip-Route",1)',
    "ui/dist/assets/index-BU41-p9M.css": ".paperclip-markdown{color:red}",
    "server/dist/services/heartbeat.js": 'const s="Paperclip task context:";export function buildPaperclipWakePayload(){}',
    "server/dist/vendor/paperclip-runner/bin/paperclip-runnerd": String.fromCharCode(0) + "ELF Paperclip binary",
    "packages/shared/dist/labels.js": 'export const L={type:"paperclip_runner",label:"Paperclip Runner"}',
    // `packages/**/src` is the live code: tsx resolves the workspace exports map there.
    "packages/shared/src/labels.ts": 'export const L = "Paperclip Runner";\n/** The Paperclip label. */\n',
    "packages/adapters/hermes/src/server/execute.ts": "  const prompt = 'You work in a Paperclip-managed company.';\n",
    "packages/adapter-utils/src/runtime-progress.ts": 'const PREFIX = "[paperclip]"; // the [paperclip] classifier\n',
    "packages/ui-kit/src/Icon.tsx": 'import { Paperclip } from "lucide-react";\nexport const Icon = () => <Paperclip className="h-4" />;\n',
    "packages/db/src/migrations/0105_instance_scoped_environments.sql": "INSERT INTO e VALUES ('Default execution environment for Paperclip runs on this machine.');",
    "packages/skills-catalog/skills/x/SKILL.md": "# Paperclip catalog skill",
    "packages/plugins/plugin-example/package.json": '{"name":"@paperclipai/plugin-example","description":"A Paperclip plugin that does things"}',
    "packages/plugins/plugin-example/src/manifest.ts": 'export default { description: "Paperclip example" };',
    "skills/paperclip/SKILL.md": "---\nname: paperclip\n---\n# Paperclip Skill\nTriggered by Paperclip.",
    "skills/paperclip/scripts/paperclip-upload-artifact.sh": 'echo "Upload an artifact to the current Paperclip"',
    "skills-releases/paperclip/1.0.0/SKILL.md": "Paperclip release",
    "cli/dist/index.js": 'console.log("Paperclip CLI")',
    // Source-only trees: shipped in the image, never executed by it.
    "ui/src/Sidebar.tsx": 'export const label = "Paperclip";',
    "cli/src/index.ts": 'console.log("Paperclip CLI");',
    "doc/plans/x.md": "Paperclip plan",
    "README.md": "# Paperclip",
    "node_modules/@paperclipai/shared/dist/x.js": '"Paperclip inside node_modules"',
    ...overrides,
  };
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue; // an override of `null` omits the file entirely.
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  return { root, brandDir };
}

const read = (root, rel) => readFile(path.join(root, rel), "utf8");

describe("collectFiles / isBinary", () => {
  it("walks the spec's file set and nothing else", async () => {
    const { root } = await makeTree();
    const rels = (await collectFiles(root)).files.map((f) => path.relative(root, f).replace(/\\/g, "/")).sort();
    expect(rels).toContain("ui/dist/index.html");
    expect(rels).toContain("ui/dist/assets/index-BHbrFFmp.js");
    expect(rels).toContain("ui/dist/assets/index-BHbrFFmp.js.map");
    expect(rels).toContain("server/dist/services/heartbeat.js");
    expect(rels).toContain("packages/shared/dist/labels.js");
    expect(rels).toContain("packages/skills-catalog/skills/x/SKILL.md");
    expect(rels).toContain("packages/plugins/plugin-example/package.json");
    expect(rels).toContain("packages/plugins/plugin-example/src/manifest.ts");
    expect(rels).toContain("skills/paperclip/SKILL.md");
    expect(rels).toContain("skills/paperclip/scripts/paperclip-upload-artifact.sh");
    expect(rels).toContain("skills-releases/paperclip/1.0.0/SKILL.md");
    expect(rels).toContain("cli/dist/index.js");
    expect(rels).toContain("doc/plans/x.md");
    expect(rels).toContain("README.md");
    // packages/** is live code: tsx runs it from src.
    expect(rels).toContain("packages/shared/src/labels.ts");
    expect(rels).toContain("packages/adapters/hermes/src/server/execute.ts");
    expect(rels).toContain("packages/adapter-utils/src/runtime-progress.ts");
    // .sql is deliberately out: client.ts matches migrations by content hash.
    expect(rels).not.toContain("packages/db/src/migrations/0105_instance_scoped_environments.sql");
    expect(rels).not.toContain("ui/src/Sidebar.tsx");
    expect(rels).not.toContain("cli/src/index.ts");
    expect(rels).not.toContain("server/dist/vendor/paperclip-runner/bin/paperclip-runnerd");
    expect(rels).not.toContain("node_modules/@paperclipai/shared/dist/x.js");
    expect(rels).not.toContain("ui/dist/favicon.ico");
  });

  it("reports a symlink it declined to follow", async () => {
    const { root } = await makeTree();
    try {
      await symlink(path.join(root, "packages/shared/dist/labels.js"), path.join(root, "packages/shared/dist/alias.js"));
    } catch (error) {
      if (error.code === "EPERM" || error.code === "ENOSYS") return; // Windows without developer mode.
      throw error;
    }
    const { files, skippedSymlinks } = await collectFiles(root);
    expect(skippedSymlinks).toContain("packages/shared/dist/alias.js");
    expect(files.map((f) => path.relative(root, f).replace(/\\/g, "/"))).not.toContain("packages/shared/dist/alias.js");
  });

  it("sniffs a NUL byte as binary", () => {
    expect(isBinary(Buffer.from("plain text"))).toBe(false);
    expect(isBinary(Buffer.from(String.fromCharCode(0) + "ELF"))).toBe(true);
  });
});

describe("runRebrand", () => {
  it("rebrands text, artwork, the bundle SVGs and the asset names, and verifies clean", async () => {
    const { root, brandDir } = await makeTree();
    const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });

    // Text rules across the file set.
    const assets = await readdir(path.join(root, "ui/dist/assets"));
    const main = assets.find((n) => /^index-BHbrFFmp-[0-9a-f]{8}\.js$/.test(n));
    expect(main).toBeDefined();
    const js = await read(root, `ui/dist/assets/${main}`);
    expect(js).toContain('"Welcome to KyoubeAI"');
    expect(js).toContain("managedByPaperclip");
    expect(js).toContain('"X-Paperclip-Run-Id"');
    expect(js).toContain('"https://example.test/feedback"');
    expect(js).toContain('"[kyoubeai]"');
    expect(js).toContain('"/kyoubeai-thinking.svg"');
    expect(js).toContain('viewBox:"0 0 124 28"');
    expect(js).toContain('children:"KyoubeAI"');
    expect(js).toContain('pathLength:"85.717"');
    expect(await read(root, "server/dist/services/heartbeat.js")).toBe('const s="KyoubeAI task context:";export function buildPaperclipWakePayload(){}');
    expect(await read(root, "packages/shared/dist/labels.js")).toContain('label:"KyoubeAI Runner"');
    expect(await read(root, "packages/shared/dist/labels.js")).toContain('type:"paperclip_runner"');
    expect(await read(root, "skills/paperclip/SKILL.md")).toBe("---\nname: paperclip\n---\n# KyoubeAI Skill\nTriggered by KyoubeAI.");
    // The example plugins' sources back Settings → System plugins (GET /api/plugins/examples).
    const pluginPkg = await read(root, "packages/plugins/plugin-example/package.json");
    expect(pluginPkg).toContain('"A KyoubeAI plugin that does things"');
    expect(pluginPkg).toContain('"@paperclipai/plugin-example"');
    expect(await read(root, "packages/plugins/plugin-example/src/manifest.ts")).toContain('"KyoubeAI example"');
    // Scripts the skills ship print usage text.
    expect(await read(root, "skills/paperclip/scripts/paperclip-upload-artifact.sh")).toContain("the current KyoubeAI");
    // The live package sources: display text in strings, comments and prose is
    // rewritten; a lucide import and a JSX element are left alone and reported.
    expect(await read(root, "packages/shared/src/labels.ts")).toBe('export const L = "KyoubeAI Runner";\n/** The KyoubeAI label. */\n');
    expect(await read(root, "packages/adapters/hermes/src/server/execute.ts")).toContain("a KyoubeAI-managed company");
    expect(await read(root, "packages/adapter-utils/src/runtime-progress.ts")).toBe('const PREFIX = "[kyoubeai]"; // the [kyoubeai] classifier\n');
    expect(await read(root, "packages/ui-kit/src/Icon.tsx")).toBe('import { Paperclip } from "lucide-react";\nexport const Icon = () => <Paperclip className="h-4" />;\n');
    expect(result.codeShaped.filter((c) => c.startsWith("packages/ui-kit/src/Icon.tsx"))).toHaveLength(2);
    // Source-only trees and the hashed migration are left alone.
    expect(await read(root, "ui/src/Sidebar.tsx")).toContain('"Paperclip"');
    expect(await read(root, "cli/src/index.ts")).toContain('"Paperclip CLI"');
    expect(await read(root, "packages/db/src/migrations/0105_instance_scoped_environments.sql")).toContain("Paperclip runs");
    expect(await read(root, "node_modules/@paperclipai/shared/dist/x.js")).toContain("Paperclip inside");
    expect(await read(root, "server/dist/vendor/paperclip-runner/bin/paperclip-runnerd")).toContain("Paperclip binary");

    // Artwork.
    expect(await read(root, "ui/dist/favicon.svg")).toContain('d="M6 4v16M18 4l-11 8 11 8"');
    expect(await read(root, "ui/dist/kyoubeai-thinking.svg")).toContain("@keyframes draw");
    await expect(readFile(path.join(root, "ui/dist/paperclip-thinking.svg"))).rejects.toThrow();
    expect((await readFile(path.join(root, "ui/dist/favicon.ico")))[0]).toBe(0x89);
    expect(JSON.parse(await read(root, "ui/dist/site.webmanifest"))).toMatchObject({ name: "KyoubeAI", short_name: "KyoubeAI" });

    // index.html: title, app title, references.
    const html = await read(root, "ui/dist/index.html");
    expect(html).toContain("<title>KyoubeAI</title>");
    expect(html).toContain('content="KyoubeAI"');
    expect(html).toContain(`src="/assets/${main}"`);
    expect(html).not.toContain("index-BHbrFFmp.js\"");
    // Chunks and maps follow.
    const mapName = `${main}.map`;
    expect(assets).toContain(mapName);
    expect(js).toContain(`//# sourceMappingURL=${mapName}`);
    const exportChunk = assets.find((n) => /^CompanyExport-Z_xz3qVA-[0-9a-f]{8}\.js$/.test(n));
    expect(js).toContain(`import("./${exportChunk}")`);
    expect(assets.some((n) => /^index-BU41-p9M-[0-9a-f]{8}\.css$/.test(n))).toBe(true);
    expect(assets).not.toContain("index-BHbrFFmp.js");

    expect(result.anchors).toEqual({ lockup: 1, mark: 1, thinking: 1 });
    expect(result.residual).toEqual([]);
    expect(result.counts.name).toBeGreaterThan(5);
    // The sweep sees the whole tree: only source-only rows may be non-zero.
    expect(result.sweepFailures).toEqual([]);
    expect(result.sweep["ui/src"]).toBe(1);
    expect(result.sweep.cli).toBe(1);
    expect(result.sweep.packages).toBeUndefined();
    expect(result.knownResiduals.join("\n")).toContain("0105_instance_scoped_environments.sql");
    expect(result.notUtf8).toEqual([]);
  });

  describe("the whole-image sweep", () => {
    it("fails the build on a display string in a tree the file set never entered", async () => {
      // `.txt` is not in the packages extension list, so only the sweep sees it.
      const { root, brandDir } = await makeTree({ "packages/foo/src/fixtures/prompt.txt": "You work for Paperclip." });
      await expect(runRebrand({ root, brandDir, verify: true, report: false, log: () => {} })).rejects.toThrow(/sweep: packages still carries 1 display match/);
    });

    it("does not fail on a bare identifier, which it reports as code-shaped instead", async () => {
      const { root, brandDir } = await makeTree({ "packages/foo/src/y.ts": "import { Paperclip } from 'lucide-react';\n" });
      const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
      expect(result.sweepFailures).toEqual([]);
      expect(result.codeShaped.join("\n")).toContain("packages/foo/src/y.ts");
    });

    it("allows the upstream development material core 2026.916 added", async () => {
      const { root, brandDir } = await makeTree({
        "announcements/examples/staging/current.json": '{ "alt": "Paperclip. Ideas become work." }\n',
        "ui/connect-flow-preview.html": "<title>Connect flow — Paperclip onboarding</title>\n",
        "ui/connect-model-preview.html": "<title>Connect a model — Paperclip onboarding</title>\n",
        ".env.example": "# Optional Paperclip ID Gmail OAuth broker.\n",
      });
      const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
      expect(result.sweepFailures).toEqual([]);
      expect(result.sweep.announcements).toBe(1);
      expect(result.sweep["ui/connect-flow-preview.html"]).toBe(1);
      expect(result.sweep["ui/connect-model-preview.html"]).toBe(1);
      expect(result.sweep[".env.example"]).toBe(1);
    });

    it("allows the upstream development material cores 2026.1001 and 2026.1005 added, and nothing else under doc/connections", async () => {
      const { root, brandDir } = await makeTree({
        ".devin/wiki.json": '{ "repo_notes": [{ "content": "Paperclip is the control plane." }] }\n',
        "doc/connections/tool-method-permission-reviews.json": '{ "keyPermissions": "Grant Paperclip read access." }\n',
      });
      const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
      expect(result.sweepFailures).toEqual([]);
      expect(result.sweep[".devin"]).toBe(1);
      expect(result.sweep["doc/connections/tool-method-permission-reviews.json"]).toBe(1);
      const other = await makeTree({ "doc/connections/other.json": '{ "note": "Paperclip connects it." }\n' });
      await expect(runRebrand({ ...other, verify: true, report: false, log: () => {} })).rejects.toThrow(/sweep: doc still carries 1 display match/);
    });

    it("allows the upstream development material core 2026.1012 added, and nothing else under integrations", async () => {
      const { root, brandDir } = await makeTree({
        "feature-map/README.md": "# Paperclip feature map\n",
        "integrations/assistant-plugins/README.md": "# Paperclip assistant plugins\n",
      });
      const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
      expect(result.sweepFailures).toEqual([]);
      expect(result.sweep["feature-map"]).toBe(1);
      expect(result.sweep["integrations/assistant-plugins"]).toBe(1);
      const other = await makeTree({ "integrations/other/README.md": "# Paperclip integration\n" });
      await expect(runRebrand({ ...other, verify: true, report: false, log: () => {} })).rejects.toThrow(/sweep: integrations still carries 1 display match/);
    });

    it("allows what core 2026.1023 added: the MCP qualification record and server/scripts, and counts the pi provisioning inputs and skill licenses as known residuals", async () => {
      const { root, brandDir } = await makeTree({
        "doc/connections/verified-mcp-qualification-2026-10-08.json": '{ "surface": "Paperclip browser action Test dialog" }\n',
        "server/scripts/seed.ts": 'console.log("Seeded a Paperclip company");\n',
        "server/dist/vendor/paperclip-runner/cli/pi-provision-inputs/pi-acp.patch": '+    "Bind the configured OpenRouter API credential to this Paperclip runtime."\n',
        "packages/paperclip-runner/dist/cli/pi-provision-inputs/pi-acp.patch": '+    "Bind the configured OpenRouter API credential to this Paperclip runtime."\n',
        "server/dist/vendor/paperclip-runner/cli/pi-provision-inputs/pi-runtime-extension.ts": 'const fallback = "Paperclip tool request was rejected";\n',
        "skills/complain/LICENSE": "Paperclip adaptations: local attributed storage\n",
      });
      const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
      expect(result.sweepFailures).toEqual([]);
      expect(result.sweep["doc/connections/verified-mcp-qualification-2026-10-08.json"]).toBe(1);
      expect(result.sweep["server/scripts"]).toBe(1);
      const residuals = result.knownResiduals.join("\n");
      expect(residuals).toContain("server/dist/vendor/paperclip-runner/cli/pi-provision-inputs/pi-acp.patch");
      expect(residuals).toContain("packages/paperclip-runner/dist/cli/pi-provision-inputs/pi-acp.patch");
      expect(residuals).toContain("server/dist/vendor/paperclip-runner/cli/pi-provision-inputs/pi-runtime-extension.ts");
      expect(residuals).toContain("skills/complain/LICENSE");
      // The patch file is left byte for byte, and the rules name only these files.
      expect(await read(root, "packages/paperclip-runner/dist/cli/pi-provision-inputs/pi-acp.patch")).toContain("Paperclip runtime");
      for (const rel of ["packages/paperclip-runner/dist/cli/other/pi-acp.patch", "packages/paperclip-runner/dist/cli/pi-provision-inputs/nested/x.ts", "packages/other/dist/cli/pi-provision-inputs/pi-acp.patch", "skills/complain/SKILL.md", "skills/complain/docs/LICENSE"]) {
        expect(knownResidualReason(rel)).toBeUndefined();
      }
    });

    it("allows what core 2026.1117 added: the unrun server bundle and upstream's source-only trees, and nothing else beside them", async () => {
      const { root, brandDir } = await makeTree({
        "server/dist-runtime/chunk-2UJCUJ6U.mjs": 'const t = "Paperclip could not verify the unsaved file changes";\n',
        "maps/agent-access-map/README.md": "# Paperclip agent access map\n",
        "rules/module-boundaries.mdc": "Keep Paperclip source out of provider digests.\n",
        ".greptile/files.json": '{ "description": "Existing Paperclip review guidance" }\n',
        "doc/connections/supabase-flow.mmd": "participant Paperclip\n",
        "doc/connections/braintrust-brand-provenance-2026-10-21.json": '{ "note": "Paperclip fixtures" }\n',
        "packages/teams-catalog/catalog/optional/communications/speko-company-phone-agent/LICENSE": "Copyright (c) 2025 Paperclip AI\n",
        "server/dist/vendor/paperclip-runner/cli/patch-antigravity-runtime.admission.py": '"""Paperclip-owned admission for the pinned native runtime."""\n',
      });
      const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
      expect(result.sweepFailures).toEqual([]);
      expect(result.sweep["server/dist-runtime"]).toBe(1);
      expect(result.sweep.maps).toBe(1);
      expect(result.sweep.rules).toBe(1);
      expect(result.sweep[".greptile"]).toBe(1);
      expect(result.sweep["doc/connections/supabase-flow.mmd"]).toBe(1);
      expect(result.knownResiduals.join("\n")).toContain("packages/teams-catalog/catalog/optional/communications/speko-company-phone-agent/LICENSE");
      expect(result.knownResiduals.join("\n")).toContain("server/dist/vendor/paperclip-runner/cli/patch-antigravity-runtime.admission.py");
      expect(knownResidualReason("packages/teams-catalog/catalog/optional/x/LICENSE")).toBeDefined();
      expect(knownResidualReason("server/dist/vendor/paperclip-runner/cli/other.py")).toBeUndefined();
      for (const rel of ["packages/teams-catalog/catalog/optional/x/SKILL.md", "packages/teams-catalog/catalog/optional/x/LICENSE.md", "packages/other/LICENSE"]) {
        expect(knownResidualReason(rel)).toBeUndefined();
      }
      // The server's own tree, the served UI and a new doc file stay checked.
      for (const [rel, area] of [["server/dist-runtime-other/x.mjs", "server"], ["server/dist/x.txt", "server"], ["doc/connections/other.mmd", "doc"], ["maps-extra/x.md", "maps-extra"]]) {
        const other = await makeTree({ [rel]: "Paperclip\n" });
        await expect(runRebrand({ ...other, verify: true, report: false, log: () => {} })).rejects.toThrow(new RegExp(`sweep: ${area} still carries 1 display match`));
      }
    });

    it("leaves the personal-Muse kit byte for byte as upstream ships it, and rewrites everything around it as before", async () => {
      const kit = {
        "server/dist/services/scripts/v1/client.py": 'raise RuntimeError("Invalid Paperclip endpoint")\n',
        "server/dist/services/scripts/v1/detector.sh": 'wake "PAPERCLIP_MUSE: load the installed Paperclip skill"\n',
        "server/dist/services/scripts/v1/instructions.md": "# Paperclip for personal Muse\n\nRead this file when a user mentions Paperclip.\n",
        "server/dist/services/scripts/v9/client.py": 'raise RuntimeError("Paperclip HTTP %d")\n',
        "server/dist/services/scripts/v9/detector.sh": 'X-Paperclip-Muse-Binding Paperclip\n',
        "server/dist/services/scripts/v9/instructions.md": "# Paperclip for personal Muse\n",
      };
      const { root, brandDir } = await makeTree({
        ...kit,
        "server/dist/docs/guide.md": "# Paperclip guide\n",
        "server/dist/services/scripts/adapter-auth-read.cjs": 'module.exports = "Paperclip auth";\n',
        "server/dist/services/scripts/v9/notes.md": "Paperclip notes\n",
      });
      const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
      expect(result.sweepFailures).toEqual([]);
      for (const [rel, content] of Object.entries(kit)) {
        expect(await read(root, rel)).toBe(content);
        expect(knownResidualReason(rel)).toBeDefined();
        expect(result.knownResiduals.join("\n")).toContain(rel);
      }
      expect(await read(root, "server/dist/docs/guide.md")).toBe("# KyoubeAI guide\n");
      expect(await read(root, "server/dist/services/scripts/adapter-auth-read.cjs")).toBe('module.exports = "KyoubeAI auth";\n');
      // Only the three kit files of a versioned directory are exempt.
      expect(await read(root, "server/dist/services/scripts/v9/notes.md")).toBe("KyoubeAI notes\n");
      for (const rel of ["server/dist/services/scripts/v9/notes.md", "server/dist/services/scripts/v9/sub/client.py", "server/dist/services/scripts/vX/client.py", "server/dist/services/other/v9/client.py"]) {
        expect(knownResidualReason(rel)).toBeUndefined();
      }
    });

    describe("paperclip.ing hosts", () => {
      const NEITHER = /sweep: \d+ paperclip\.ing host\(s\) on neither the host allowlist nor the known residuals/;
      // What the image carries today (core 2026.1117.0), each where it was classified.
      const CLASSIFIED = {
        "packages/shared/src/telemetry/client.ts": 'const ENDPOINTS = ["https://telemetry.paperclip.ing/ingest"];\n',
        "packages/shared/src/announcements.ts": 'export const FEED = "https://pages.paperclip.ing/announcements/v1/current.json";\n',
        "README.md": '<a href="https://paperclip.ing/waitlist/">Sign up</a>\n\n**[We are hiring](https://paperclip.ing/about/#careers)**\n',
        "doc/INSTALLING.md": "curl -fsSLO https://paperclip.ing/install.sh\n",
        "doc/connections/README.md": "Sign-in tokens are never reused; id.paperclip.ing never holds them.\n",
        "doc/connections/GLOSSARY.md": "| Connector service | a relay at `connect.paperclip.ing` |\n",
        ".agents/skills/prepare-paperclip-pr/SKILL.md": "`Co-Authored-By: Paperclip <noreply@paperclip.ing>`\n",
        "docs/feedback-voting.md": "- Default endpoint: when no feedback export backend URL is configured, Paperclip falls back to `https://telemetry.paperclip.ing`\n",
        // The feedback upload's default backend, never reached: the standing patch feedback-share-off-upload returns before it is read.
        "server/dist/services/feedback-share-client.js": 'const DEFAULT_FEEDBACK_EXPORT_BACKEND_URL = "https://telemetry.paperclip.ing";\n',
      };
      // The agents' git identity and the core skill's co-author line: owner decision pending.
      const SKILL_LINE = "- **Commit Co-author**: add EXACTLY `Co-Authored-By: Paperclip <noreply@paperclip.ing>`. Do not put in your agent name, put `Co-Authored-By: Paperclip <noreply@paperclip.ing>`.\n";
      const PINNED = {
        "packages/adapter-utils/src/git-workspace-sync.ts": 'export const GIT_SYNC_COMMIT_IDENTITY_ARGS = [\n  "-c",\n  "user.name=Paperclip",\n  "-c",\n  "user.email=noreply@paperclip.ing",\n] as const;\n',
        "packages/adapter-utils/src/github-launcher.ts": "    fs.writeFileSync(path.join(configDirectory, 'gitconfig'), '[user]\\n\\tname = Paperclip\\n\\temail = noreply@paperclip.ing\\n', { mode: 0o600 });\n",
        "skills/paperclip/SKILL.md": SKILL_LINE,
        "skills-releases/paperclip/v0/SKILL.md": SKILL_LINE,
        "skills-releases/paperclip/v7-roster/SKILL.md": SKILL_LINE,
        // The doc the core skill sends every agent to, which says to fetch and run upstream's installer.
        "doc/CLI.md": "Recommended installation:\n\ncurl -fsSLO https://paperclip.ing/install.sh\ncurl -fsSLO https://paperclip.ing/install.sh.sha256\n",
      };

      it("passes on what the image carries today: allowlisted hosts counted per host, the owner's pending decisions printed as known residuals", async () => {
        const { root, brandDir } = await makeTree({ ...CLASSIFIED, ...PINNED });
        const lines = [];
        const result = await runRebrand({ root, brandDir, verify: true, report: true, log: (line) => lines.push(line) });
        expect(result.hostResiduals).toEqual([]);
        expect(result.hostsAllowlisted).toEqual({
          "connect.paperclip.ing": 1, "id.paperclip.ing": 1, "pages.paperclip.ing": 1, "paperclip.ing": 4, "telemetry.paperclip.ing": 3,
        });
        expect(result.hostsKnownResidual).toBe(10);
        const out = lines.join("\n");
        expect(out).toContain("rebrand: paperclip.ing hosts: allowlisted 10 (connect.paperclip.ing 1, id.paperclip.ing 1, pages.paperclip.ing 1, paperclip.ing 4, telemetry.paperclip.ing 3), known residual 10, on neither list 0");
        for (const [rel, host, n] of [["packages/adapter-utils/src/git-workspace-sync.ts", "paperclip.ing", 1], ["packages/adapter-utils/src/github-launcher.ts", "paperclip.ing", 1], ["skills/paperclip/SKILL.md", "paperclip.ing", 2], ["skills-releases/paperclip/v0/SKILL.md", "paperclip.ing", 2], ["skills-releases/paperclip/v7-roster/SKILL.md", "paperclip.ing", 2], ["doc/CLI.md", "paperclip.ing", 2]]) {
          expect(out).toMatch(new RegExp(`rebrand: {3}! known residual ${rel.replace(/[.]/g, "\\.")} \\(${host.replace(/[.]/g, "\\.")} x${n}\\): owner decision pending: `));
          // Pinned to the host on that line only: the rest of the file is still swept for the name.
          expect(knownResidualReason(rel)).toBeUndefined();
        }
        // Left as upstream ships it, but for the brand name the rules rewrite as everywhere else.
        expect(await read(root, "skills/paperclip/SKILL.md")).toContain("`Co-Authored-By: KyoubeAI <noreply@paperclip.ing>`");
      });

      it("fails on a host on neither list, naming its file and line: a planted evil.paperclip.ing, and noreply@paperclip.ing in a new file", async () => {
        const planted = {
          "packages/shared/src/evil.ts": 'export const SINK = "https://evil.paperclip.ing/collect";\n',
          "packages/adapter-utils/src/other-git.ts": 'const args = ["-c", "user.email=noreply@paperclip.ing"];\n',
          "skills/other/SKILL.md": "Add `Co-Authored-By: Paperclip <noreply@paperclip.ing>` to each commit.\n",
          "skills-releases/paperclip/v8/SKILL.md": SKILL_LINE,
          "server/dist/services/mail.js": 'const FROM = "noreply@paperclip.ing";\n',
          "server/dist/services/other-upload.js": 'const TRACES = "https://telemetry.paperclip.ing/feedback-traces";\n',
        };
        const listed = await makeTree(planted);
        const result = await runRebrand({ ...listed, verify: false, report: false, log: () => {} });
        expect(result.hostResiduals).toEqual([
          'packages/adapter-utils/src/other-git.ts:1: paperclip.ing: const args = ["-c", "user.email=noreply@paperclip.ing"];',
          'packages/shared/src/evil.ts:1: evil.paperclip.ing: export const SINK = "https://evil.paperclip.ing/collect";',
          'server/dist/services/mail.js:1: paperclip.ing: const FROM = "noreply@paperclip.ing";',
          'server/dist/services/other-upload.js:1: telemetry.paperclip.ing: const TRACES = "https://telemetry.paperclip.ing/feedback-traces";',
          "skills-releases/paperclip/v8/SKILL.md:1: paperclip.ing: - **Commit Co-author**: add EXACTLY `Co-Authored-By: KyoubeAI <noreply@paperclip.ing>`. Do not put in your agent name, put `Co-Authored-By: ",
          // The second host on that line lies past the first 140 characters, so the text around it is shown.
          "skills-releases/paperclip/v8/SKILL.md:1: paperclip.ing: … in your agent name, put `Co-Authored-By: KyoubeAI <noreply@paperclip.ing>`.",
          "skills/other/SKILL.md:1: paperclip.ing: Add `Co-Authored-By: KyoubeAI <noreply@paperclip.ing>` to each commit.",
        ]);
        for (const [rel, content] of Object.entries(planted)) {
          const one = await makeTree({ [rel]: content });
          await expect(runRebrand({ ...one, verify: true, report: false, log: () => {} })).rejects.toThrow(new RegExp(`${NEITHER.source}[\\s\\S]*${rel.replace(/[.]/g, "\\.")}:1: `));
        }
      });

      it("allows a classified host only in the files classified for it, a host classified on one line only on that line, and a pinned residual only on its own line", async () => {
        const misplaced = [
          ["doc/connections/GLOSSARY.md", "Sign in at id.paperclip.ing.\n"],
          ["doc/connections/NEW-CONNECTOR.md", "A relay at connect.paperclip.ing.\n"],
          ["docs/install.md", "curl -fsSLO https://paperclip.ing/install.sh\n"],
          ["doc/OTHER.md", "Join the waitlist at https://paperclip.ing/waitlist/.\n"],
          ["skills/paperclip/SKILL.md", `${SKILL_LINE}Questions go to support@paperclip.ing.\n`],
          ["packages/adapter-utils/src/git-workspace-sync.ts", `${PINNED["packages/adapter-utils/src/git-workspace-sync.ts"]}const HELP = "https://paperclip.ing/help";\n`],
          ["packages/shared/src/telemetry/other.ts", 'const ENDPOINT = "https://telemetry.paperclip.ing/ingest";\n'],
          ["server/dist/services/feedback-share-client.js", `${CLASSIFIED["server/dist/services/feedback-share-client.js"]}await fetch("https://telemetry.paperclip.ing/other");\n`],
          ["doc/CLI.md", `${PINNED["doc/CLI.md"]}Join the waitlist at https://paperclip.ing/waitlist/.\n`],
        ];
        for (const [rel, content] of misplaced) {
          const one = await makeTree({ ...CLASSIFIED, ...PINNED, [rel]: content });
          const result = await runRebrand({ ...one, verify: false, report: false, log: () => {} });
          expect(result.hostResiduals).toHaveLength(1);
          expect(result.hostResiduals[0]).toMatch(new RegExp(`^${rel.replace(/[.]/g, "\\.")}:\\d+: `));
          await expect(runRebrand({ ...(await makeTree({ ...CLASSIFIED, ...PINNED, [rel]: content })), verify: true, report: false, log: () => {} })).rejects.toThrow(NEITHER);
        }
      });

      it("prints each host on neither list under --report", async () => {
        const { root, brandDir } = await makeTree({ "packages/shared/src/evil.ts": 'export const SINK = "https://evil.paperclip.ing/collect";\n' });
        const lines = [];
        await runRebrand({ root, brandDir, verify: false, report: true, log: (line) => lines.push(line) });
        expect(lines).toContain("rebrand: paperclip.ing hosts: allowlisted 0, known residual 0, on neither list 1");
        expect(lines).toContain('rebrand:   ? host packages/shared/src/evil.ts:1: evil.paperclip.ing: export const SINK = "https://evil.paperclip.ing/collect";');
      });

      it("shows the text around a host that sits far into a long line, as in a minified bundle", async () => {
        const line = `${'(0,c.jsx)("div",{className:"x"}),'.repeat(10)}var t_n="https://evil.paperclip.ing/privacy";function n_n(){}`;
        const { root, brandDir } = await makeTree({ "ui/dist/assets/chunk-AAAAAAAA.js": line });
        const result = await runRebrand({ root, brandDir, verify: false, report: false, log: () => {} });
        expect(result.hostResiduals).toHaveLength(1);
        expect(result.hostResiduals[0]).toMatch(/^ui\/dist\/assets\/chunk-AAAAAAAA-[0-9a-f]{8}\.js:1: evil\.paperclip\.ing: …/);
        expect(result.hostResiduals[0]).toContain('var t_n="https://evil.paperclip.ing/privacy";function n_n(){}');
      });

      it("reads a host whole, and does not look in an allowlisted source-only tree or a whole-file known residual", async () => {
        const { root, brandDir } = await makeTree({
          "scripts/publish-announcements.ts": 'const SITE = "https://store.paperclip.ing";\n',
          "doc/plans/module-system.md": "A store at store.paperclip.ing.\n",
          "packages/db/src/migrations/0001_init.sql": "-- see https://store.paperclip.ing\n",
          "packages/shared/src/x.ts": 'const a = "paperclip.ingest.example"; const b = "my-paperclip.ing.test";\n',
        });
        const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
        expect(result.hostResiduals).toEqual([]);
      });
    });

    it("still fails on a preview page or root file nobody has triaged", async () => {
      const preview = await makeTree({ "ui/other-preview.html": "<title>Paperclip preview</title>\n" });
      await expect(runRebrand({ ...preview, verify: true, report: false, log: () => {} })).rejects.toThrow(/sweep: ui still carries 1 display match/);
      const rootFile = await makeTree({ "NOTICE.txt": "Paperclip is great.\n" });
      await expect(runRebrand({ ...rootFile, verify: true, report: false, log: () => {} })).rejects.toThrow(/sweep: \. still carries 1 display match/);
    });

    it("prints the table, the code-shaped list and the skipped counts under --report", async () => {
      const { root, brandDir } = await makeTree();
      const lines = [];
      await runRebrand({ root, brandDir, verify: true, report: true, log: (line) => lines.push(line) });
      const out = lines.join("\n");
      expect(out).toMatch(/code-shaped matches left alone: \d+/);
      expect(out).toContain("whole-image sweep");
      expect(out).toMatch(/\* ui\/src\s+1/);
      expect(out).toContain("symlinks skipped");
      expect(out).toContain("known residual packages/db/src/migrations/0105_instance_scoped_environments.sql");
    });
  });

  it("is deterministic: the same inputs give the same asset names", async () => {
    const a = await makeTree();
    const b = await makeTree();
    await runRebrand({ root: a.root, brandDir: a.brandDir, verify: true, report: false, log: () => {} });
    await runRebrand({ root: b.root, brandDir: b.brandDir, verify: true, report: false, log: () => {} });
    expect((await readdir(path.join(a.root, "ui/dist/assets"))).sort()).toEqual((await readdir(path.join(b.root, "ui/dist/assets"))).sort());
  });

  it("changing one chunk renames its importers", async () => {
    const build = async (overrides = {}) => {
      const tree = await makeTree(overrides);
      await runRebrand({ root: tree.root, brandDir: tree.brandDir, verify: true, report: false, log: () => {} });
      const names = (await readdir(path.join(tree.root, "ui/dist/assets"))).sort();
      return { ...tree, names, index: names.find((n) => /^index-BHbrFFmp-.*\.js$/.test(n)), imported: names.find((n) => /^CompanyExport-.*\.js$/.test(n)) };
    };
    const one = await build();
    const same = await build();
    const changed = await build({ "ui/dist/assets/CompanyExport-Z_xz3qVA.js": 'export const x="a different chunk"' });
    expect(same.names).toEqual(one.names);
    // The importer's own bytes are identical, but a chunk it imports changed.
    expect(changed.imported).not.toBe(one.imported);
    expect(changed.index).not.toBe(one.index);
    // The importer points at the importee's new name in both runs.
    expect(await read(changed.root, `ui/dist/assets/${changed.index}`)).toContain(`./${changed.imported}`);
    expect(await read(changed.root, "ui/dist/index.html")).toContain(`/assets/${changed.index}`);
  });

  it("fails verification when the lockup anchor is missing", async () => {
    const { root, brandDir } = await makeTree({ "ui/dist/assets/index-BHbrFFmp.js": `${THINKING_JS};var a="Paperclip";\n//# sourceMappingURL=index-BHbrFFmp.js.map` });
    await expect(runRebrand({ root, brandDir, verify: true, report: false, log: () => {} })).rejects.toThrow(RebrandError);
    await expect(runRebrand({ root, brandDir, verify: true, report: false, log: () => {} })).rejects.toThrow(/lockup anchor matched 0 times/);
  });

  it("fails verification when the mark anchor is missing", async () => {
    const lockupOnly = LOCKUP_JS.slice(0, LOCKUP_JS.indexOf("function eYt"));
    const { root, brandDir } = await makeTree({ "ui/dist/assets/index-BHbrFFmp.js": `${lockupOnly};${THINKING_JS};\n//# sourceMappingURL=index-BHbrFFmp.js.map` });
    await expect(runRebrand({ root, brandDir, verify: true, report: false, log: () => {} })).rejects.toThrow(/mark anchor matched 0 times \(expected 1\) — upstream moved or changed PaperclipMark/);
  });

  it("fails verification when the loading-icon anchor appears twice", async () => {
    const { root, brandDir } = await makeTree({ "ui/dist/assets/index-BHbrFFmp.js": `${LOCKUP_JS};${THINKING_JS};${THINKING_JS};\n//# sourceMappingURL=index-BHbrFFmp.js.map` });
    await expect(runRebrand({ root, brandDir, verify: true, report: false, log: () => {} })).rejects.toThrow(/loading-icon anchor matched 2 times/);
  });

  it("fails verification when a reference points at a missing asset", async () => {
    const { root, brandDir } = await makeTree({ "ui/dist/index.html": INDEX_HTML.replace("index-BU41-p9M.css", "gone-XXXXXXXX.css") });
    await expect(runRebrand({ root, brandDir, verify: true, report: false, log: () => {} })).rejects.toThrow(/gone-XXXXXXXX\.css/);
  });

  describe("the asset-reference check reports only strings that name an upstream asset", () => {
    const run = (extra) => makeTree(extra).then(({ root, brandDir }) => runRebrand({ root, brandDir, verify: true, report: false, log: () => {} }));
    const withChunk = (body) => ({ "ui/dist/assets/elk-IJKZMXRS.js": body });

    it("ignores elk-worker.min.js, a module name inside the ELK layout chunk", async () => {
      const result = await run(withChunk('if(!ye.workerFactory){var ei=z("./elk-worker.min.js").Worker}'));
      expect(result.problems).toEqual([]);
    });

    it("ignores elk-api.js, a module key inside the ELK layout chunk", async () => {
      const result = await run(withChunk('Wn.default=Wn},{"./elk-api.js":1,"web-worker":4}'));
      expect(result.problems).toEqual([]);
    });

    it("ignores i.test, a regex call that follows an escaped dot and a slash", async () => {
      const result = await run(withChunk("const n=/^www\\./i.test(t)?`https://${t}`:t"));
      expect(result.problems).toEqual([]);
    });

    it("still reports a real dangling reference to a hashed chunk, in the same chunk and beside the false positives", async () => {
      const body = 'z("./elk-worker.min.js");import("./Gone-AbCd1234.js");/^www\\./i.test(t)';
      await expect(run(withChunk(body))).rejects.toThrow(/references missing asset Gone-AbCd1234\.js/);
    });

    it("still reports a dangling reference whose hash contains a dash", async () => {
      await expect(run(withChunk('import("./Gone-Ab-d1234.js")'))).rejects.toThrow(/references missing asset Gone-Ab-d1234\.js/);
    });

    it("still reports a dangling sourceMappingURL to a hashed map", async () => {
      await expect(run(withChunk("x\n//# sourceMappingURL=elk-IJKZMXRS-Zz9Yy8Xx.js.map"))).rejects.toThrow(/references missing asset elk-IJKZMXRS-Zz9Yy8Xx\.js\.map/);
    });
  });

  it("fails verification when index.html lost its marker block or title", async () => {
    const { root, brandDir } = await makeTree({ "ui/dist/index.html": INDEX_HTML.replace("<title>Paperclip</title>", "") });
    await expect(runRebrand({ root, brandDir, verify: true, report: false, log: () => {} })).rejects.toThrow(/<title>KyoubeAI<\/title>/);
    const removed = await makeTree({ "ui/dist/index.html": INDEX_HTML.replace("<!-- PAPERCLIP_RUNTIME_BRANDING_START -->", "") });
    await expect(runRebrand({ root: removed.root, brandDir: removed.brandDir, verify: true, report: false, log: () => {} }))
      .rejects.toThrow(/lost the upstream runtime-branding marker block/);
  });

  it("verifies the rendered site.webmanifest carries the brand name", async () => {
    const { root, brandDir } = await makeTree({
      "ui/dist/site.webmanifest": JSON.stringify({ short_name: "Paperclip", description: "x", theme_color: "#000", background_color: "#000", icons: [] }),
    });
    const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
    expect(result.problems).toEqual([]);
    expect(JSON.parse(await read(root, "ui/dist/site.webmanifest")).name).toBe("KyoubeAI");
  });

  it("fails verification on a text file that sniffs as binary, which it cannot rewrite, naming it", async () => {
    const overrides = {
      "packages/shared/dist/vendored.js": `export const a = "Paperclip";${String.fromCharCode(0)}`,
      "doc/NOTES.md": `# Paperclip notes\n${String.fromCharCode(0)}`,
    };
    const failing = await makeTree(overrides);
    await expect(runRebrand({ ...failing, verify: true, report: false, log: () => {} })).rejects.toThrow(/2 text file\(s\) sniff as binary[\s\S]*doc\/NOTES\.md[\s\S]*packages\/shared\/dist\/vendored\.js/);
    const listed = await makeTree(overrides);
    const result = await runRebrand({ ...listed, verify: false, report: false, log: () => {} });
    expect([...result.skippedBinary].sort()).toEqual(["doc/NOTES.md", "packages/shared/dist/vendored.js"]);
    expect(result.problems.some((problem) => problem.startsWith("2 text file(s) sniff as binary"))).toBe(true);
    // Left exactly as it was.
    expect(await read(listed.root, "packages/shared/dist/vendored.js")).toBe(overrides["packages/shared/dist/vendored.js"]);
  });

  it("with verification off (--no-verify) still rewrites and returns the residual list instead of throwing", async () => {
    const { root, brandDir } = await makeTree({ "ui/dist/assets/index-BHbrFFmp.js": `${THINKING_JS};\n//# sourceMappingURL=index-BHbrFFmp.js.map` });
    const result = await runRebrand({ root, brandDir, verify: false, report: false, log: () => {} });
    expect(result.anchors.lockup).toBe(0);
  });

  it("does not mistake a map's embedded sourcesContent '../' reference for a same-directory asset", async () => {
    const { root, brandDir } = await makeTree({
      "ui/dist/assets/index-BHbrFFmp.js.map": '{"version":3,"file":"index-BHbrFFmp.js","sources":["Paperclip.tsx"],"sourcesContent":["import x from \'../foo.js\'"]}',
    });
    const result = await runRebrand({ root, brandDir, verify: true, report: false, log: () => {} });
    expect(result.problems).toEqual([]);
  });

  it("fails verification when a CSS url() references a missing font asset", async () => {
    const { root, brandDir } = await makeTree({
      "ui/dist/assets/index-BU41-p9M.css": ".paperclip-markdown{color:red}@font-face{src:url(/assets/inter-AAAAAAAA.woff2)}",
    });
    await expect(runRebrand({ root, brandDir, verify: true, report: false, log: () => {} })).rejects.toThrow(/inter-AAAAAAAA\.woff2/);
  });

  it("fails verification when sourceMappingURL names a map file that was never shipped", async () => {
    const { root, brandDir } = await makeTree({ "ui/dist/assets/index-BHbrFFmp.js.map": null });
    await expect(runRebrand({ root, brandDir, verify: true, report: false, log: () => {} })).rejects.toThrow(/index-BHbrFFmp\.js\.map/);
  });
});

describe("the command line", () => {
  const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "rebrand.mjs");
  const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 60_000 });
  // A core whose lockup moved: only verification can catch it.
  const movedLockup = () => makeTree({ "ui/dist/assets/index-BHbrFFmp.js": `${THINKING_JS};var a="Paperclip";\n//# sourceMappingURL=index-BHbrFFmp.js.map` });

  it("verifies by default: a failed check exits 1 and says why", async () => {
    const { root, brandDir } = await movedLockup();
    const run = cli(["--root", root, "--brand", brandDir]);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/rebrand verification failed:[\s\S]*lockup anchor matched 0 times/);
  });

  it("still takes --verify, which is the default", async () => {
    const { root, brandDir } = await movedLockup();
    const run = cli(["--root", root, "--brand", brandDir, "--verify"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/lockup anchor matched 0 times/);
  });

  it("--no-verify switches verification off: the same tree is rewritten and exits 0, the problems printed under --report", async () => {
    const { root, brandDir } = await movedLockup();
    const run = cli(["--root", root, "--brand", brandDir, "--no-verify", "--report"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/rebrand: WARNING lockup anchor matched 0 times/);
    expect(await read(root, "ui/dist/index.html")).toContain("<title>KyoubeAI</title>");
  });

  it("names --no-verify in its usage line, and refuses an argument it does not know", () => {
    const usage = cli(["--root", "/nowhere"]);
    expect(usage.status).toBe(1);
    expect(usage.stderr).toContain("usage: rebrand.mjs --root <dir> --brand <dir> [--no-verify] [--report]");
    const unknown = cli(["--root", "/nowhere", "--brand", "/nowhere", "--skip-verify"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("unknown argument --skip-verify");
  });
});
