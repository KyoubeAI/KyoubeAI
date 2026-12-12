/**
 * The file set the transform touches: served UI, the server's dist output, the
 * whole `packages` workspace, the skills agents read, the CLI, shipped docs.
 * Text files only; `node_modules` and anything under a `bin` directory are
 * never entered.
 *
 * `packages/**` is admitted whole — not just `packages/*_/dist` — because the
 * image's CMD is `node --import tsx/dist/loader.mjs server/dist/index.js`: tsx
 * resolves every `@paperclipai/*` workspace import through each package's
 * `exports` map, which points at `./src/*.ts`. The TypeScript sources under
 * `packages/**\/src` are the live code (several packages ship no `dist` at
 * all), so agent prompts, adapter config labels and log prefixes all live
 * there. Code files under `packages` go through `rewriteCode`, which applies
 * the generic name rule only in display context so a lucide `import
 * { Paperclip }` or a `<Paperclip/>` element is never renamed.
 *
 * Two file kinds are admitted for reasons of their own:
 * - `packages/plugins/**` sources, because `GET /api/plugins/examples` serves
 *   the example plugins' `package.json` and `src/manifest.ts` `description`
 *   strings verbatim to Settings → System plugins.
 * - the scripts the skills ship (`.sh`, `.py`, `.js`, `.mjs`), because the
 *   usage text an agent runs them for is user-facing.
 *
 * `.sql` is deliberately absent: `packages/db/src/client.ts` resolves which
 * migrations are already applied by hashing the migration files and matching
 * those hashes against `drizzle.__drizzle_migrations` (`loadAppliedMigrations`),
 * so editing a shipped migration would make an upgraded install believe it is
 * pending. See docs/branding.md's residual record.
 */
import { readdir } from "node:fs/promises";
import path from "node:path";

const TEXT = [".js", ".mjs", ".cjs", ".css", ".html", ".webmanifest", ".json", ".svg", ".map", ".txt", ".md", ".yaml", ".yml"];
const PACKAGE_TEXT = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".md", ".yaml", ".yml", ".sh", ".py", ".service"];
const SCRIPTS = [".md", ".json", ".yaml", ".yml", ".sh", ".py", ".js", ".mjs"];
const SKIP_DIRS = new Set(["node_modules", "bin", ".git"]);

/** Extensions whose `packages/**` files are rewritten with the code-context rules. */
export const CODE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs"];

/**
 * The personal-Muse kit (2026.1117): the three files of each published,
 * versioned asset set the server hands to a remote Muse agent. Left exactly as
 * upstream ships it, so it is neither rewritten nor a failure when swept; see
 * the known residual of the same pattern.
 */
const MUSE_KIT = /^server\/dist\/services\/scripts\/v\d+\/(?:client\.py|detector\.sh|instructions\.md)$/;

/** [relative root, extension allowlist, filter on the path relative to that root] */
const ROOTS = [
  ["ui/dist", TEXT, () => true],
  ["server/dist", [".js", ".mjs", ".cjs", ".json", ".md"], (rel) => !MUSE_KIT.test(`server/dist/${rel}`)],
  ["packages", PACKAGE_TEXT, () => true],
  ["skills", SCRIPTS, () => true],
  ["skills-releases", SCRIPTS, () => true],
  [".agents", SCRIPTS, () => true],
  ["cli/dist", [".js", ".mjs", ".cjs"], () => true],
  ["doc", [".md"], () => true],
  ["docs", [".md"], () => true],
];

/** A code file the server runs from source: rewrite it with `rewriteCode`, not `rewriteText`. */
export function isCodeFile(relToRoot) {
  return relToRoot.startsWith("packages/") && CODE_EXTENSIONS.includes(path.extname(relToRoot));
}

/**
 * Trees (and a few single files) the build-time sweep is allowed to find the
 * upstream name in: material shipped in the image that the running product
 * never reads. Everything else must be zero after the transform, or verification
 * fails the build. Determined empirically by running the sweep against
 * `ghcr.io/paperclipai/paperclip:2026.831.1` and triaging every row (and again
 * on each core bump; entries marked 2026.916 were added for that release).
 *
 * - `ui/src`, `ui/storybook`, `ui/index.html`, `ui/public`, `ui/README.md`,
 *   `ui/package.json`: the board is served from `ui/dist`, which is NOT
 *   allowlisted — a residual there still fails the build.
 * - `server/src`: the CMD runs `server/dist/index.js`.
 * - `cli`: `/app/cli` ships no `dist` (its `bin` points at one), nothing in the
 *   image execs it, and the image exposes `kyoube`, not `paperclipai`.
 * - `doc/plans`, `docs/docs.json`, `docs/images`: upstream's own design plans
 *   and the Mintlify doc-site config/artwork; the product serves neither.
 * - `packages/paperclip-runner/runner`: the Rust crate sources behind the
 *   prebuilt runner binary — compiled upstream, never built here.
 * - `LICENSE`: upstream's copyright notice. Rewriting an attribution would be
 *   a licensing problem, not a branding fix.
 * - `.claude`, `.github`, `design`, `docker`, `evals`, `patches`, `releases`,
 *   `report`, `screenshots`, `scripts`, `tests`, `tools`: upstream's own
 *   development material.
 * - `announcements` (2026.916): the source of upstream's hosted announcement
 *   feed and its examples. The server fetches the feed from
 *   PAPERCLIP_ANNOUNCEMENTS_FEED_URL and never reads this tree, and
 *   docker-compose.yml turns announcements off.
 * - `ui/connect-flow-preview.html`, `ui/connect-model-preview.html` (2026.916):
 *   Vite entry points for upstream's onboarding previews, like `ui/index.html`;
 *   the board is served from `ui/dist`.
 * - `.env.example` (2026.916): upstream's sample environment file; the image
 *   never reads it (KyoubeAI's own is the one in this repository).
 * - `.devin` (2026.1001): upstream's DeepWiki pages about its own repository
 *   (`.devin/wiki.json`); the product never reads them.
 * - `doc/connections/tool-method-permission-reviews.json` (2026.1005): upstream's
 *   review notes on each connector tool's permissions, read only by its own
 *   tests (`tool-access-service.test.ts`, `app-definitions.test.ts`).
 * - `feature-map` (2026.1012): upstream's recipes for reproducing and verifying
 *   each feature, written for its own developers and agents; the product never
 *   reads them.
 * - `doc/connections/verified-mcp-qualification-2026-10-08.json` (2026.1023):
 *   upstream's record of which MCP connectors passed its browser action tests;
 *   nothing in the image reads it.
 * - `server/scripts` (2026.1023): upstream's development scripts (seed data,
 *   its Dot runner labs, build stamps), run with tsx from a source checkout;
 *   the CMD runs `server/dist/index.js` and nothing in `server/dist` reads them.
 * - `integrations/assistant-plugins` (2026.1012): the source of upstream's own
 *   Claude and OpenAI (ChatGPT/Codex) plugins for its "Assistant connections
 *   (MCP)" feature, built and published upstream. Nothing in the image reads
 *   or serves it (only upstream's `tests/runner-e2e` mentions it).
 * - `server/dist-runtime` (2026.1117): upstream's self-contained bundle of the
 *   server (`node server/dist-runtime/index.mjs`, the core image's own CMD).
 *   KyoubeAI's image starts the server from `server/dist/index.js` through tsx
 *   instead, because every server-side build-time patch lands in
 *   `server/dist` (the plan's Decision 1). Nothing under `server/dist`,
 *   `packages` or the entrypoints loads this tree, so no person ever sees its
 *   text; the Dockerfile fails the build if the final command ever names it,
 *   which is what keeps this exclusion true.
 * - `maps`, `rules`, `.greptile` (2026.1117): upstream's repository guides.
 *   `maps` is Markdown (its feature map, agent access map and storybook map),
 *   `rules` is the `.mdc` editor/review rules its developers' tools load, and
 *   `.greptile` is its code-review bot's configuration. The server serves only
 *   `ui/dist` (no route reaches the image root), nothing in `server/dist` or
 *   `packages` reads them, and none is a source map (those are `.map` files,
 *   which the sweep skips and the image does not serve).
 * - `doc/connections/braintrust-brand-provenance-2026-10-21.json`,
 *   `doc/connections/supabase-flow.mmd` (2026.1117): a provenance note for
 *   upstream's partner icons and the Mermaid source of a design diagram. The
 *   rest of `doc` is Markdown the transform rewrites, so only these two
 *   non-Markdown files are listed, one by one, not the whole tree; the server
 *   serves no `doc` file.
 *
 * An entry may be a multi-segment prefix or an exact file path; the longest
 * match names the row a file is counted under, otherwise it is counted under
 * its first path segment (`.` for a file at the root).
 */
export const SWEEP_ALLOWLIST = [
  ".claude",
  ".devin",
  ".env.example",
  ".github",
  ".greptile",
  "LICENSE",
  "announcements",
  "cli",
  "design",
  "doc/connections/braintrust-brand-provenance-2026-10-21.json",
  "doc/connections/supabase-flow.mmd",
  "doc/connections/tool-method-permission-reviews.json",
  "doc/connections/verified-mcp-qualification-2026-10-08.json",
  "doc/plans",
  "docker",
  "docs/docs.json",
  "docs/images",
  "evals",
  "feature-map",
  "integrations/assistant-plugins",
  "maps",
  "packages/paperclip-runner/runner",
  "patches",
  "releases",
  "report",
  "rules",
  "screenshots",
  "scripts",
  "server/dist-runtime",
  "server/scripts",
  "server/src",
  "tests",
  "tools",
  "ui/README.md",
  "ui/connect-flow-preview.html",
  "ui/connect-model-preview.html",
  "ui/index.html",
  "ui/package.json",
  "ui/public",
  "ui/src",
  "ui/storybook",
];

const SWEEP_PREFIXES = [...SWEEP_ALLOWLIST].sort((a, b) => b.length - a.length);

/**
 * Files the sweep counts and prints but does not fail on, with the reason each
 * cannot be rewritten. Narrow patterns, so a residual anywhere else still fails.
 *
 * An entry with a `host` covers less than a whole file: only that upstream host
 * where it sits inside `text` in the files `pattern` names. The rest of each
 * file is swept as usual, for the name and for any other host, so the same text
 * in another file, or the host anywhere else in the same file, still fails.
 */
export const SWEEP_KNOWN_RESIDUALS = [
  {
    pattern: /^packages\/db\/src\/migrations\/[^/]+\.sql$/,
    reason:
      "a shipped migration: packages/db/src/client.ts resolves which migrations are already applied by hashing these files and matching the hashes against drizzle.__drizzle_migrations (loadAppliedMigrations), so editing one would make an upgraded install replay it. 0105_instance_scoped_environments.sql is the one that seeds display text (the default environment's description); the rest are SQL comments",
  },
  {
    // 2026.1023: the vendored runner (server/dist/vendor) and its package copy.
    pattern: /^(?:server\/dist\/vendor\/paperclip-runner|packages\/paperclip-runner\/dist)\/cli\/pi-provision-inputs\/[^/]+$/,
    reason:
      "a pi provisioning input: the runner's provision-pi applies pi-acp.patch to the pi-acp package with git apply and refuses the result unless it matches pinned sha256 values (PI_DISTRIBUTION_PINS, \"Pi wrapper patch does not match its qualified source\"), and installs pi-runtime-extension.ts beside it, so editing them would stop pi from provisioning. Their messages only reach someone running the pi harness, which the image does not ship",
  },
  {
    // 2026.1023: the license notices of upstream's bundled skills.
    pattern: /^skills\/[^/]+\/LICENSE$/,
    reason:
      "a skill's license notice: its attribution names upstream's adaptations, and rewriting an attribution would be a licensing problem, not a branding fix (the same reason the root LICENSE is allowlisted)",
  },
  {
    // 2026.1117: the Antigravity native admission patch the vendored runner applies. Since 1.23 people run
    // the core's Antigravity (KyoubeAI's own adapter is retired), so its messages are a brand leak left in
    // place, owner decision pending (docs/branding.md).
    pattern: /^(?:server\/dist\/vendor\/paperclip-runner|packages\/paperclip-runner\/dist)\/cli\/patch-antigravity-runtime\.admission\.py$/,
    reason:
      "owner decision pending: an Antigravity provisioning input: provision-antigravity.js refuses to provision unless this file's SHA-256 equals the distribution's pinned admissionSourceSha256 (\"Antigravity native admission patch source digest mismatch\"), so editing it would stop the core's Antigravity from installing. Since 1.23 people run the core's Antigravity, and four of its messages name upstream and can reach a person in an Antigravity agent's run or Test: \"Paperclip admission: <reason>\" (each refusal of the native runtime), \"managed timers and recurring schedules belong to Paperclip\", \"Google sign-in must be renewed through Paperclip before this managed task can continue\" and \"Google personal sign-in must be renewed through Paperclip before model discovery\". Changing what a person reads would mean rewriting them where the server shows them, not in this file",
  },
  {
    // 2026.1117: the personal-Muse asset kit, all versions; also skipped by the rewrite (ROOTS).
    pattern: MUSE_KIT,
    reason:
      "the personal-Muse kit (client.py, detector.sh, instructions.md of each published asset version), left exactly as upstream ships it. A remote Muse agent downloads it, verifies its SHA-256 and runs it as supplied, and upstream keeps published versions byte-stable for clients that already installed them. Its three files must agree with each other and with the server on protocol names that contain the upstream name (the ~/.config/paperclip-muse directory, the X-Paperclip-Muse-Binding header, the PAPERCLIP_MUSE wake token, the installed Paperclip skill), so rewriting some of them, or only instructions.md, would make the files disagree and could break the connection",
  },
  {
    // 2026.1117: the license notices of upstream's teams catalog entries.
    pattern: /^packages\/teams-catalog\/(?:.+\/)?LICENSE$/,
    reason:
      "a teams-catalog entry's license notice: its copyright line names upstream, and a license text keeps the name of its licensor (the same reason as skills/*/LICENSE and the root LICENSE)",
  },
  {
    // 2026.1117: the agents' git identity, owner decision pending (docs/branding.md).
    pattern: /^packages\/adapter-utils\/src\/git-workspace-sync\.ts$/,
    host: "paperclip.ing",
    text: /"user\.email=noreply@paperclip\.ing"/,
    reason:
      "owner decision pending: the workspace sync authors the merge and graft commits it makes in a project's repository as `KyoubeAI <noreply@paperclip.ing>` (GIT_SYNC_COMMIT_IDENTITY_ARGS), an address at upstream's domain that anyone reading that history sees. Changing it changes what the core does (a patch or a rule for live code); the server environment's GIT_AUTHOR_*/GIT_COMMITTER_* would take precedence, but docker-compose.yml passes none",
  },
  {
    // 2026.1117: the agents' git identity, owner decision pending (docs/branding.md).
    pattern: /^packages\/adapter-utils\/src\/github-launcher\.ts$/,
    host: "paperclip.ing",
    text: /\\temail = noreply@paperclip\.ing\\n/,
    reason:
      "owner decision pending: the managed git launcher writes `KyoubeAI <noreply@paperclip.ing>` as the default author of every commit an agent makes without a connected GitHub identity or a repository identity, an address at upstream's domain in a project's history. Changing it changes what the core does (a patch or a rule for live code)",
  },
  {
    // 2026.1117: the core skill's co-author instruction, owner decision pending (docs/branding.md).
    pattern: /^(?:skills\/paperclip|skills-releases\/paperclip\/(?:v0|v7-roster))\/SKILL\.md$/,
    host: "paperclip.ing",
    text: /Co-Authored-By: [^<`\n]*<noreply@paperclip\.ing>/,
    reason:
      "owner decision pending: the bundled core skill, and the two frozen releases of it a company can pin, tell every agent to end each commit message with `Co-Authored-By: KyoubeAI <noreply@paperclip.ing>`, so agents' commits in a project's repository carry upstream's address. Changing it changes what agents are told to do",
  },
  {
    // 2026.1117: the installer the core skill's CLI doc tells agents to run, owner decision pending (docs/branding.md).
    pattern: /^doc\/CLI\.md$/,
    host: "paperclip.ing",
    text: /https:\/\/paperclip\.ing\/install\.sh(?:\.sha256)?/,
    reason:
      "owner decision pending: the bundled core skill tells every agent to see doc/CLI.md (skills/paperclip/SKILL.md, \"See `doc/CLI.md` for the full safe/unsafe matrix\"; references/company-skills.md), and that file's recommended installation downloads and runs upstream's installer from paperclip.ing/install.sh. An agent that follows the pointer may run it or quote it to a person. Changing it changes what agents are told",
  },
  {
    // 2026.1207: the privacy link in the Connect Google Workspace dialog, owner decision pending (docs/branding.md).
    pattern: /^ui\/dist\/assets\/index-[A-Za-z0-9_-]+\.js$/,
    host: "paperclip.ing",
    text: /"https:\/\/paperclip\.ing\/privacy"/,
    reason:
      "owner decision pending: the Connect Google Workspace dialog links \"Read our privacy policy, including how we meet Google's Limited Use requirements\" to upstream's privacy policy, the statement upstream wrote for its own Google app. KyoubeAI has no page that says how an instance meets Google's Limited Use requirements (an instance signs in to Google through its operator's own client), so a URL rule would point the link at a page that does not say what the link promises",
  },
];

/**
 * Hosts under upstream's domain the image keeps on purpose. An entry without
 * `files` holds anywhere; one with `files` only in those files, so the same host
 * anywhere else still fails; one with `text` as well only where that text holds
 * it, so the same host elsewhere in the file still fails. The sweep fails on any `paperclip.ing` host outside
 * the allowlisted trees that is on neither this list nor a host entry of
 * SWEEP_KNOWN_RESIDUALS: a URL the rules missed, or one a core bump added.
 */
export const HOST_ALLOWLIST = [
  {
    host: "telemetry.paperclip.ing",
    files: ["packages/shared/src/telemetry/client.ts", "packages/shared/dist/telemetry/client.js"],
    reason: "upstream's telemetry client's ingest endpoint; the client is off in this image (docker/Dockerfile sets DO_NOT_TRACK=1, which packages/shared/src/telemetry/config.ts reads), and pointing it at a host we do not run would only turn silence into errors. DO_NOT_TRACK does not stop the feedback upload to the same host; the standing core patch feedback-share-off-upload does (server/dist/services/feedback-share-client.js, below)",
  },
  {
    // 2026.1117: the feedback upload's default backend, on its one line.
    host: "telemetry.paperclip.ing",
    files: ["server/dist/services/feedback-share-client.js"],
    text: /DEFAULT_FEEDBACK_EXPORT_BACKEND_URL = "https:\/\/telemetry\.paperclip\.ing"/,
    reason: "the feedback upload's default backend, which the image never reaches: the standing core patch feedback-share-off-upload (docker/core-patches/patches.mjs, applied before the rebrand) makes createFeedbackTraceShareClientFromConfig return null before it reads this constant, so no upload client is built and no vote leaves the instance (SECURITY.md, \"Feedback votes stay on the instance\"). DO_NOT_TRACK does not stop the upload; the patch does, and the build fails if it does not apply. Any other use of the host in this file still fails the sweep",
  },
  {
    host: "telemetry.paperclip.ing",
    files: ["docs/feedback-voting.md"],
    reason: "upstream's doc stating the feedback upload's default backend (the upload itself is patched out: feedback-share-off-upload); docs/ is the source of upstream's doc site and the server serves no file of it",
  },
  {
    host: "pages.paperclip.ing",
    reason: "upstream's announcements feed the server fetches (DEFAULT_ANNOUNCEMENT_FEED_URL, overridable with PAPERCLIP_ANNOUNCEMENTS_FEED_URL; docker-compose.yml turns announcements off); rewriting it would point at a feed that does not exist",
  },
  {
    host: "paperclip.ing",
    files: ["README.md"],
    reason: "upstream's README at the image root (its Cloud waitlist and careers links): the server serves only ui/dist, no route reaches the image root, and nothing in server/dist or packages reads it (a company export's README.md is generated, not this file)",
  },
  {
    host: "paperclip.ing",
    files: ["doc/INSTALLING.md"],
    reason: "upstream's installer (paperclip.ing/install.sh and its checksum), a real upstream endpoint, in upstream's install doc; the server serves no doc file, nothing hands it to an agent, and KyoubeAI installs with its own install.sh",
  },
  {
    host: "paperclip.ing",
    files: ["doc/connections/BROWSER-USE.md"],
    reason: "upstream's notes on a browser-use test session that visited its own website; the server serves no doc file",
  },
  {
    host: "paperclip.ing",
    files: ["doc/execution-github-identity.md"],
    reason: "upstream's description of the agents' default git identity (the identity itself is a known residual, owner decision pending); the server serves no doc file",
  },
  {
    host: "paperclip.ing",
    files: [".agents/skills/doc-maintenance/SKILL.md", ".agents/skills/paperclip-page/README.md", ".agents/skills/prepare-paperclip-pr/SKILL.md"],
    reason: "upstream's own development skills (its co-author line, its Cloudflare zone): the server reads .agents/skills only inside a project's workspace (PROJECT_SCAN_DIRECTORY_ROOTS), never at the image root, and bundled skills come from skills/, so no agent is handed these",
  },
  {
    // 2026.1207: upstream's working notes on getting its Google connector approved.
    host: "paperclip.ing",
    files: ["doc/memory/google-connector-memory.md"],
    reason: "upstream's working notes on its Google connector's approval, which say where its own privacy policy is published; the server serves no doc file, and nothing in server/dist, packages, skills or ui/dist names doc/memory, so no agent is handed it",
  },
  {
    // 2026.1207: one more connector design doc, naming the sign-in service.
    host: "id.paperclip.ing",
    files: ["doc/connections/tracks/managed-oauth-suite.md"],
    reason: "upstream's connector design doc (its managed OAuth track), which says its hosted sign-in service holds no connector tokens; nothing in the image calls the host, the server serves no doc file, and nothing in server/dist, packages, skills or ui/dist names doc/connections/tracks",
  },
  {
    host: "id.paperclip.ing",
    files: ["doc/connections/BRAINTRUST.md", "doc/connections/CONNECTOR-PLAYBOOK.md", "doc/connections/DAYTONA.md", "doc/connections/README.md", "doc/connections/UNIKRAFT.md"],
    reason: "upstream's hosted sign-in service, described in its connector design docs; nothing in the image calls it and the server serves no doc file (the UI's Braintrust note names doc/connections/BRAINTRUST.md as text, without showing or linking it)",
  },
  {
    host: "connect.paperclip.ing",
    files: ["doc/connections/CONNECTOR-PLAYBOOK.md", "doc/connections/GLOSSARY.md"],
    reason: "upstream's hosted connector relay, described in its connector design docs; nothing in the image calls it and the server serves no doc file",
  },
];

/** A host under upstream's domain, read whole (`x.paperclip.ingest` is not one). */
export const PAPERCLIP_HOST_RE = /(?<![A-Za-z0-9-])((?:[A-Za-z0-9-]+\.)*paperclip\.ing)(?![A-Za-z0-9-])/gi;

/** Whether `text` matches somewhere in `line` that covers `index`. */
function textCovers(text, line, index) {
  for (const match of line.matchAll(new RegExp(text.source, "g"))) {
    if (index >= match.index && index < match.index + match[0].length) return true;
  }
  return false;
}

/** Whether HOST_ALLOWLIST keeps this host, at `index` of `line`, in this file. */
export function hostAllowlisted(relToRoot, host, line, index) {
  return HOST_ALLOWLIST.some((entry) => entry.host === host && (!entry.files || entry.files.includes(relToRoot)) && (!entry.text || textCovers(entry.text, line, index)));
}

/** The reason a host at `index` of `line` in this file is a known residual, or undefined. */
export function knownHostResidualReason(relToRoot, host, line, index) {
  return SWEEP_KNOWN_RESIDUALS.find((entry) => entry.host === host && entry.pattern.test(relToRoot) && textCovers(entry.text, line, index))?.reason;
}

/** The reason this whole file is a known residual, or undefined if it is not one (a host entry covers only its host). */
export function knownResidualReason(relToRoot) {
  return SWEEP_KNOWN_RESIDUALS.find((entry) => !entry.host && entry.pattern.test(relToRoot))?.reason;
}

const SWEEP_SKIP_DIRS = new Set(["node_modules", ".git", "__tests__"]);
const SWEEP_SKIP_FILE = /(\.map|\.d\.ts)$|\.(test|spec)\.[A-Za-z0-9]+$/;

/** The sweep row one path is counted under. */
export function sweepArea(relToRoot) {
  for (const prefix of SWEEP_PREFIXES) {
    if (relToRoot === prefix || relToRoot.startsWith(`${prefix}/`)) return prefix;
  }
  const slash = relToRoot.indexOf("/");
  return slash === -1 ? "." : relToRoot.slice(0, slash);
}

async function walk(dir, out, symlinks) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      symlinks?.push(abs);
    } else if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(abs, out, symlinks);
    } else if (entry.isFile()) {
      out.push(abs);
    }
  }
}

export async function collectFiles(root) {
  const files = [];
  const symlinks = [];
  for (const [rel, extensions, filter] of ROOTS) {
    const base = path.join(root, rel);
    const found = [];
    await walk(base, found, symlinks);
    for (const abs of found) {
      const relToRoot = path.relative(base, abs).replace(/\\/g, "/");
      if (extensions.includes(path.extname(abs)) && filter(relToRoot)) files.push(abs);
    }
  }
  // Top-level markdown (README.md, SECURITY.md, …).
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) files.push(path.join(root, entry.name));
  }
  const skippedSymlinks = [...new Set(symlinks.map((abs) => path.relative(root, abs).replace(/\\/g, "/")))].sort();
  return { files, skippedSymlinks };
}

/** Every text-ish file under `root`, for the whole-image residual sweep. */
export async function collectSweepFiles(root) {
  const out = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "EACCES" || error.code === "EPERM") continue;
      throw error;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SWEEP_SKIP_DIRS.has(entry.name)) stack.push(abs);
      } else if (entry.isFile() && !SWEEP_SKIP_FILE.test(entry.name)) {
        out.push(abs);
      }
    }
  }
  return out.sort();
}

export function isBinary(buffer) {
  const limit = Math.min(buffer.length, 8000);
  for (let i = 0; i < limit; i += 1) if (buffer[i] === 0) return true;
  return false;
}
