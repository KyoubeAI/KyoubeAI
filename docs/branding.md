# Branding

KyoubeAI runs on an upstream engine (Paperclip) whose own UI, server messages, agent skills and
artwork say "Paperclip". Nothing upstream makes that configurable, so KyoubeAI applies a **build-time
transform**: `docker/rebrand/rebrand.mjs` runs inside `docker/Dockerfile` right after the core layer
and rewrites the served surfaces in place. It runs on every build, on the pristine core layer, so a
core bump is re-branded by construction, and it exits non-zero — failing the build — when an upstream
change slips past its rules.
The Studio design (colours, sidebar, Home, label renames such as Dashboard → Home) is a separate step,
`docker/theme/`, which runs just before this one: see [`theme.md`](theme.md).

## What the transform does

1. **Text.** In the compiled UI (`ui/dist`), the server (`server/dist`), **all of the workspace
   packages** (`packages/**`), the built-in skills including the scripts they ship, the CLI's `dist`
   and the shipped docs, it applies three rules in order:
   exact phrase overrides (`docker/brand/brand.json` → `phrases`), a map of upstream URLs to ours
   (`urls`; the core's repository URL is mapped only up to a boundary, so upstream's other
   repositories whose names start with the core's, such as `paperclip-cloud`, keep their URLs), and
   the generic name rule — `Paperclip`, case-sensitive, not preceded by
   `[A-Za-z0-9_$-]` and not followed by `[A-Za-z0-9_$]`, becomes the brand name. Capitalised
   `Paperclip` is display text; lowercase and camelCase forms are identifiers the core compares
   against, and they are left alone.

   `packages/**` is admitted whole — not just its `dist` output — because the image runs the
   packages from **source**: the CMD is `node --import tsx/dist/loader.mjs server/dist/index.js`, and
   every `@paperclipai/*` package's `exports` map points at `./src/*.ts` (three packages ship no
   `dist` at all). That source is where the agent prompts, the adapter config labels, the Skills-tab
   origin labels and the `[paperclip]` log prefixes live. Code files there (`.ts .tsx .js .mjs .cjs`)
   go through a code-aware path: the URL rules and most phrases apply unconditionally; a phrase that
   is also valid code (`[paperclip]`, which outside a string is an array literal or a member access)
   applies only inside a string or comment; and the name rule is held back only where a match is
   both outside any string or comment on its line *and* identifier-shaped (`import { Paperclip }`,
   `<Paperclip …>`, `icon: Paperclip`). What is held back is printed as `code-shaped matches left
   alone` rather than rewritten; on core 2026.916.1 there are **none**.
   `.sql` is deliberately excluded — see the residual record below.
2. **Artwork.** Favicons and PWA icons come from `docker/brand/icons/`; `favicon.svg` and the
   loading animation (`/kyoubeai-thinking.svg`) are rendered from `docker/brand/mark.svg`; the
   sign-in lockup inside the JS bundle is replaced with `docker/brand/lockup.svg`, and the mark it
   shares its glyph with (the picture on the core's "star us on GitHub" dialog) with
   `docker/brand/mark.svg`; `site.webmanifest` is regenerated from `brand.json`.
3. **Asset names.** Everything under `/assets` is served immutable for a year, so each file is
   renamed `name-<upstream hash>-<8 hex>.ext` and every reference is rewritten. A browser that
   cached an unbranded bundle fetches the branded one.
4. **Verification.** After rewriting, the name rule must match nothing in the files it touched, the
   three SVG anchors (lockup, mark, loading icon) must have matched exactly once, `index.html` must carry the brand title and keep
   upstream's runtime-branding marker block, `site.webmanifest` must carry the brand name, every
   file must survive a UTF-8 round trip, no text file may sniff as binary (a NUL byte in its first
   8000, which the rules cannot rewrite, so it fails rather than shipping unbranded), and every asset
   reference must resolve. Verification is on by default and a failed check exits 1; `--no-verify`
   turns it off for a run that only wants to see what the rules would do, never for a build.
5. **A whole-image sweep.** Item 4's residual check only re-reads the files the rules just cleaned,
   so on its own it can never find the gap that matters: a tree the file set never entered — which
   is where every gap found in acceptance and review actually lived. So the transform also walks
   **all** of `/app` (skipping `node_modules`, `.git`, `*.map`, `*.d.ts`, tests), counts name matches
   per tree, prints the table, and **fails the build for any tree that is not allowlisted**. The
   allowlist (`SWEEP_ALLOWLIST` in `docker/rebrand/lib/files.mjs`, one documented reason per entry)
   is exactly the material shipped in the image that the running product never reads: `ui/src`,
   `ui/storybook`, `ui/public`, `ui/index.html`, `ui/README.md`, `ui/package.json`, `server/src`,
   `cli` (which ships no `dist` and is never exec'd), `doc/plans`, `docs/docs.json`, `docs/images`,
   `packages/paperclip-runner/runner` (Rust sources behind a prebuilt binary), `LICENSE`, and
   upstream's own development material (`.claude`, `.devin`, `.github`, `design`, `docker`, `evals`,
   `patches`, `releases`, `report`, `screenshots`, `scripts`, `tests`, `tools`, and
   `doc/connections/tool-method-permission-reviews.json`, which only upstream's tests read). `ui/dist`, `server/dist`,
   `packages`, `skills` and the rest must be **zero**. A handful of files that cannot be rewritten
   are listed as `known residual` with the reason (`SWEEP_KNOWN_RESIDUALS`) instead of failing.

   In the same trees the sweep reads every host under upstream's domain (`paperclip.ing`,
   `id.paperclip.ing`, …). Each must be classified, or the build fails naming its file and line:
   on `HOST_ALLOWLIST` (hosts kept on purpose: the endpoints the server calls anywhere, the rest only
   in the files they were classified in, each with why no user sees it), or a host entry of
   `SWEEP_KNOWN_RESIDUALS` (a brand leak left as upstream ships it, pinned to its file and the text
   the host sits in; see "Brand leaks left in place" below). A host entry covers only that host in
   that text; the rest of the file is swept as usual.

The build log carries the counts, the code-shaped list and the sweep table as `rebrand:` lines.
`docker/rebrand/tests` pins every rule on fixtures; `scripts/brand-live-check.mjs` loads the sign-in
page of a running stack in headless Chrome and checks what a person sees (it exits 2 when no Chrome
is installed, which fails the smoke unless `KYOUBE_ALLOW_NO_CHROME=1`); `scripts/smoke.sh` checks the
served title, manifest, icon, bundle and plugin catalogue.

## What it leaves alone, on purpose

| Kept | Why |
|---|---|
| `PAPERCLIP_*` environment variables inside the container (`PAPERCLIP_API_URL`, `PAPERCLIP_API_KEY`, `PAPERCLIP_HOME`, …) | The core's adapters, CLI, MCP server and skills read them. Operators never set them: `docker-compose.yml` maps the `KYOUBE_*` keys in `.env` onto them. |
| Skill keys and slugs (`paperclipai/paperclip/paperclip`, `paperclip-board`), enum values (`paperclip_runner`, `paperclip_managed`), CSS classes, localStorage keys, package names, the `X-Paperclip-Run-Id` header | Lookup keys, not display text. Their labels are rebranded; the keys show only in URLs, API JSON and the Skills library's key column. |
| The paperclip glyph used as an *attachment* icon | A generic icon in ~20 places; the brand instances (favicon, lockup, mark, loading animation) are replaced. |
| `FROM ghcr.io/paperclipai/paperclip:<version>`, `renovate.json`, `scripts/bump-core.sh` | Build inputs. |
| `telemetry.paperclip.ing` endpoints | Never reached: the telemetry client is off (`DO_NOT_TRACK=1`), and the feedback upload is blocked by the standing core patches `feedback-share-off-*` (`SECURITY.md`, "Feedback votes stay on the instance"); pointing them at a host we do not run would only turn silence into errors. The vote dialog and the settings section that offered that upload still read "shared with KyoubeAI Labs" in the served bundle after the rebrand; since 1.19.0 neither is ever shown. |
| The `pages.paperclip.ing` announcements feed | A URL the server fetches (overridable with `PAPERCLIP_ANNOUNCEMENTS_FEED_URL`; `docker-compose.yml` turns announcements off). Rewriting it would point at a feed that does not exist. |
| `paperclip.ing`, `id.paperclip.ing`, `connect.paperclip.ing` in upstream's README, install, connector and development docs and its working notes | No route serves them and no agent is handed them (except `doc/CLI.md`, see "Brand leaks left in place"); `HOST_ALLOWLIST` lists each file with its reason. |
| The Paperclip copyright notice in `NOTICE.md` and the "Built on" line in the README | The MIT license the core is distributed under requires the notice. |
| Rows already stored in a database before the rebrand (old comments, run transcripts, agents' saved instructions, built-in agents created earlier) | Data, not code. New rows are branded. |

## Changing the brand

Edit `docker/brand/brand.json` (name, description, URLs, phrase overrides), replace `mark.svg`
(one stroked path in a 24×24 box — the loading animation draws it) and `lockup.svg`, run
`node scripts/render-brand-icons.mjs`, then `docker compose up -d --build`. The transform and its
tests read the kit and hard-code nothing.

Four places outside the kit do name the brand literally, and a rename has to change them too:

| Where | What |
|---|---|
| `docker/Dockerfile` | the post-transform greps: `<title>KyoubeAI</title>`, `kyoubeai-thinking.svg` |
| `scripts/smoke.sh` | the served title, `site.webmanifest`, `/kyoubeai-thinking.svg`, `Welcome to KyoubeAI` in the bundle |
| `scripts/brand-live-check.mjs` | the sign-in heading regex (`Sign in to KyoubeAI\|Create your KyoubeAI account`) |
| `docker/rebrand/tests/**` | the fixtures' expected output |

## After a core bump

Read the `rebrand:` block in the build log, in this order:

1. `residual 0`, `anchors lockup=1 mark=1 thinking=1` and `binaries skipped 0` — the text rules and
   the three SVG anchors held, and every text file was text.
2. **The sweep table.** Every row must be one of the `*`-marked allowlisted trees. An unmarked row
   fails the build and names the files; decide whether the new tree is executed (extend the file set
   in `docker/rebrand/lib/files.mjs`) or is more upstream source (extend `SWEEP_ALLOWLIST`, with the
   reason). Rows growing is normal — upstream writes more source — only *new rows* matter.
3. **The code-shaped list.** Matches in `packages` code the transform left alone as identifiers.
   It is empty on 2026.916.1; anything appearing there is either a genuine new identifier (fine) or
   display text the classifier misread (add the exact string to `phrases` in `brand.json`).
4. **The `known residual` lines** — the hash-pinned `packages/db` migrations, the runner's pi inputs and the license notices,
   and the brand leaks waiting on an owner decision (below).
5. **The `paperclip.ing hosts:` line** must end `on neither list 0`. The next core bump must classify
   every new `paperclip.ing` host the build names (`? host <file>:<line>: <host>: <text>`; the text is
   the line's start, or, for a host further into a long line such as a minified bundle's, the text
   around the host after a `…`):
   - a host the code calls, or one in a file no user sees (not served, not handed to an agent, not
     printed), goes on `HOST_ALLOWLIST` with its file and why no user sees it;
   - a host a user or an outside party can see is a brand leak: rewrite it with a URL rule when it
     is only display text and KyoubeAI has a page that says what the link promises; when rewriting
     would change what the core does, or there is no such page, add a host entry to
     `SWEEP_KNOWN_RESIDUALS` marked "owner decision pending", pinned to its file and text, and add it
     to the list below.

   Never allowlist a host a user can see to make the build pass.

### Brand leaks left in place (owner decision pending)

These are printed as `known residual … owner decision pending` lines. A user or an outside party
can see them, and changing them changes what the core does or needs a page KyoubeAI does not have,
so the transform leaves them as upstream ships them until the owner decides:

| What a user sees | Where it comes from |
|---|---|
| Agents' commits authored as `KyoubeAI <noreply@paperclip.ing>` when the agent has no connected GitHub identity and the repository sets none | `packages/adapter-utils/src/github-launcher.ts` (the managed git launcher's default `gitconfig`) |
| The workspace sync's own merge and graft commits authored as `KyoubeAI <noreply@paperclip.ing>` | `packages/adapter-utils/src/git-workspace-sync.ts` (`GIT_SYNC_COMMIT_IDENTITY_ARGS`) |
| A `Co-Authored-By: KyoubeAI <noreply@paperclip.ing>` line on agents' commits | the bundled core skill `skills/paperclip/SKILL.md` and its two frozen releases `skills-releases/paperclip/{v0,v7-roster}/SKILL.md`, which tell every agent to add it |
| Agents told to install upstream's CLI from `https://paperclip.ing/install.sh`: the core skill sends every agent to `doc/CLI.md` ("See `doc/CLI.md` for the full safe/unsafe matrix"), and that file's recommended installation downloads and runs upstream's installer; an agent may run it or quote it to a person | `doc/CLI.md` (the installer lines), pointed to by `skills/paperclip/SKILL.md` and `skills/paperclip/references/company-skills.md` |
| In an Antigravity agent's run or **Test**, a refusal of the native runtime as `Paperclip admission: <reason>`, and the messages "managed timers and recurring schedules belong to Paperclip", "Google sign-in must be renewed through Paperclip before this managed task can continue" and "Google personal sign-in must be renewed through Paperclip before model discovery". KyoubeAI's own Antigravity adapter is retired in 1.23, so people now run the core's. The file is pinned by digest: the core refuses to install Antigravity unless it is byte-for-byte upstream's | `server/dist/vendor/paperclip-runner/cli/patch-antigravity-runtime.admission.py` (and its copy under `packages/paperclip-runner/dist/cli/`), the Python patch the core applies to Google's runtime at install |
| In the **Connect Google Workspace** dialog, "Read our privacy policy, including how we meet Google's Limited Use requirements" opens upstream's privacy policy (`https://paperclip.ing/privacy`), the statement upstream wrote for its own Google app. KyoubeAI has no page that says how an instance meets those requirements (an instance signs in to Google through its operator's own client), so the link is left until the owner decides where it should point | the core's main UI bundle (`ui/dist/assets/index-*.js`, core 2026.1207) |

**A text file that sniffs as binary** (`binaries skipped` above 0, and the build stops with
`N text file(s) sniff as binary (a NUL byte in the first 8000), so the transform could not rewrite
them: <paths>`). A file with an extension the transform rewrites (`.js`, `.md`, `.json`, …), in a tree
it rewrites, has a NUL byte in its first 8000 bytes, so the rules cannot treat it as text and it would
ship as upstream wrote it. Look at each named file in the core image:

```bash
docker run --rm --entrypoint sh ghcr.io/paperclipai/paperclip:<version> \
  -c 'file /app/<path>; head -c 64 /app/<path> | od -c | head -4'
```

- **Text in another encoding.** UTF-16 or UTF-32 text has a NUL in almost every other byte and
  usually opens with a byte-order mark (`377 376` or `376 377` for UTF-16), and `file` reports
  `UTF-16 … text`. The rules read UTF-8 only. Decode it (`iconv -f UTF-16 -t UTF-8`) and look for the
  name. If it carries none, exclude the file from the rewrite set with a filter on its `ROOTS` entry
  in `lib/files.mjs` and a comment saying why. If it carries text a person sees, the transform has to
  learn that encoding (a code change with a fixture); excluding the file would ship the upstream name.
- **A real binary with a text extension** (a compressed or compiled blob named `.js` or `.json`, a
  WebAssembly module, a database snapshot): `file` names its format, and the rules could never
  rewrite it. Find what reads it and whether the name is in it (`strings /app/<path> | grep
  Paperclip`). If no person sees it, exclude it with a `ROOTS` filter and the reason, as the Muse kit is
  excluded. If a person does see it, it needs a step of its own, as the SVG lockup has.

Never strip the NUL bytes or re-encode the file in place to make the build pass: whatever reads it
expects those bytes.

A moved lockup, mark or loading icon means updating the anchor in `docker/rebrand/lib/svg.mjs` (and
its fixture in `docker/rebrand/tests/svg.spec.mjs`).

## Residual identifiers

On core 2026.916.1 (KyoubeAI 1.0.0, checked 2026-09-24) the build's header lines are

```
rebrand: 1213 files rewritten (name 7432, phrase 336, url 269), 269 assets renamed, 1443 references rewritten
rebrand: anchors lockup=1 thinking=1; residual 0; binaries skipped 0; symlinks skipped 0
rebrand: code-shaped matches left alone: 0
```

and the sweep gained three allowlisted rows for upstream's new development material
(`announcements`, the `ui/connect-*-preview.html` pages and the root `.env.example`). The lists below
were compiled on 2026.831.1; the kinds of identifier are the same on 2026.916.1.

On core 2026.1005.0 the sweep gained two more allowlisted rows for upstream development material:
`.devin` (DeepWiki pages about upstream's repository) and
`doc/connections/tool-method-permission-reviews.json` (connector permission notes only upstream's
tests read). Nothing else in the image needed a new rule.

On core 2026.1012.0 it gained two more: `feature-map` (upstream's recipes for reproducing and
verifying each feature) and `integrations/assistant-plugins` (the source of upstream's own Claude and
OpenAI plugins for its "Assistant connections (MCP)" feature, which nothing in the image reads or
serves). Again nothing else needed a new rule: `residual 0` and code-shaped matches 0.

On core 2026.1023.0 it gained two more allowlisted rows,
`doc/connections/verified-mcp-qualification-2026-10-08.json` (upstream's record of which MCP
connectors passed its tests; nothing reads it) and `server/scripts` (upstream's development
scripts, run with tsx from a source checkout, never by the image), and two known residuals: the runner's
`pi-provision-inputs` (in `server/dist/vendor` and `packages`), the patch and extension it applies
to pi when it provisions pi, whose result must match pinned sha256 values, and the `LICENSE` notices of upstream's
bundled skills, whose attribution stays as written.

On core 2026.1117.0 the sweep gained these allowlisted rows, each material no person sees:

- `server/dist-runtime`: upstream's self-contained server bundle, which its own image starts. KyoubeAI
  keeps starting `server/dist/index.js` through tsx, because every server-side patch lands in
  `server/dist`, so nothing runs the bundle. `docker/Dockerfile` fails the build if the container's
  start command ever names it, which is what keeps this row honest.
- `maps` (Markdown maps of upstream's features and APIs), `rules` (`.mdc` rules its developers' tools
  load) and `.greptile` (its review bot's configuration): repository guides. The server serves only
  `ui/dist`, and none of them is a source map.
- Two non-Markdown files under `doc/connections` (a partner-icon provenance note and a Mermaid
  diagram), listed one by one: the rest of `doc` is Markdown the transform rewrites, so a new
  unrewritten file there still fails the build.

and one more known residual: the `LICENSE` notices under `packages/teams-catalog`, whose copyright
line stays as written. The reference check no longer reports `./name` strings that carry no build
hash (module keys such as `./elk-api.js` inside the ELK chunk, or a regex's `i.test`); a hashed
chunk name that does not exist, and any `/assets/<name>`, still fail the build.

On core 2026.1207.0 the sign-in lockup's paperclip glyph is a constant it shares with a new
component, the mark on the core's star prompt (self-hosted instances ask once, after five done
tasks in a company, for a star on GitHub). The lockup anchor now also takes a path whose `d` names
that constant, and the mark is replaced with `mark.svg` (`anchors lockup=1 mark=1 thinking=1`). The
prompt therefore shows KyoubeAI's mark and name and its button opens KyoubeAI's repository (the
core repository's URL rule). The sweep classified three new hosts: upstream's working notes on its
Google connector (`doc/memory/google-connector-memory.md`) and a connector design doc
(`doc/connections/tracks/managed-oauth-suite.md`) go on `HOST_ALLOWLIST`, as no route serves them and
nothing hands them to an agent; the privacy link in the Connect Google Workspace dialog is a known
residual, owner decision pending (above). No new sweep row, `residual 0` and code-shaped matches 0.

The personal-Muse kit (`client.py`, `detector.sh` and `instructions.md` of each version under
`server/dist/services/scripts/v*/`) keeps upstream's name and bytes: it is not rewritten and is listed
as a known residual. A remote Muse agent downloads it, verifies its SHA-256 and runs it as supplied,
upstream keeps published versions byte-stable, and its three files must agree with each other and with
the server on protocol names that contain the upstream name (the `~/.config/paperclip-muse` directory, the
`X-Paperclip-Muse-Binding` header, the `PAPERCLIP_MUSE` wake token). A person who sets up a personal Muse
connection therefore sees upstream's name inside the kit.

Verified against the built image on 2026-09-14, after the final review fix wave (the history at the
end of this section says what each round closed). That build's `rebrand:` header lines were

```
rebrand: 738 files rewritten (url 221, name 4187, phrase 320), 221 assets renamed, 954 references rewritten
rebrand: anchors lockup=1 thinking=1; residual 0; binaries skipped 0; symlinks skipped 0
rebrand: code-shaped matches left alone: 0
```

followed by the sweep table, in which every non-allowlisted tree is zero.

`residual 0` is the transform's own assertion that no *display text* survived in the files it
touched; the sweep is the assertion that none survived anywhere else either. Everything below is an
identifier — a name the core compares, stores or sends, never a label a person reads — and is kept by
design; see the table above. **Counts are distinct strings across `/app/ui/dist`, `/app/server/dist`
and all of `/app/packages`** (5,108 files) — a wider scope than the pre-fix-wave record, which
covered only the two `dist` trees, so most counts are larger without anything having changed.

- **camelCase and PascalCase identifiers** (326): `managedByPaperclip`, `resolvePaperclipHomeDir`,
  `resolvePaperclipConfigPath`, `mergePaperclipConfig`, `derivePaperclipViteHmrPort`,
  `MissingPaperclipSdkUiComponent`, and the server's exported types — `PaperclipConfig`,
  `PaperclipPluginManifestV1`, `PaperclipQuestion*`, `PaperclipRunner*`, `PaperclipSemantic*`.
- **HTTP headers** (36): `X-Paperclip-Run-Id`, `X-Paperclip-Route`, `X-Paperclip-Signature`,
  `X-Paperclip-Request-Cache`, `X-Paperclip-Tab-Visible`, `x-paperclip-advanced`,
  `x-paperclip-authorization`, `x-paperclip-group`, the `x-paperclip-cloud-*` family,
  `x-paperclip-tool-gateway-token`, `x-paperclip-workspace-readiness-*`.
- **Enum values and sentinels** (65): `paperclip_runner` (and its `paperclip_runner_*` error codes),
  `paperclip_managed`, `paperclip_plugin`, `paperclip_bundled`, `paperclip_block`, `paperclip_issue`,
  `paperclip_run`, `paperclip_run_events`, `paperclip_run_log`, `__paperclip_no_template__`,
  `__paperclip_unset__`, `__paperclip_other__`, `__paperclip_no_match__`.
- **Skill keys and package names**: `paperclipai/paperclip/paperclip`, `paperclipai/bundled/*`,
  `paperclipai/optional/*`, `paperclipai/teams-catalog`, `paperclipai/adapter-*`,
  `paperclipai/plugin-sdk/*`. These are the one place a user can still read the word: the Skills
  library's *key* column.
- **Browser storage keys** (190): `paperclip:inbox:*`, `paperclip:issues-view`, `paperclip:project-tab:*`,
  `paperclip:recent-*`, `paperclip:shared-poll:*`, `paperclip.sidebar.*`, `paperclip.theme`,
  `paperclip.agentOrder`, `paperclip.boardChat.*`.
- **CSS classes (52) and custom properties (12)**: `.paperclip-markdown*`, `.paperclip-mermaid*`,
  `.paperclip-doc-annotation-*`, `.paperclip-thinking-icon-path`, `.paperclip-worktree-*`,
  `.paperclip-wiki-link`, `--paperclip-code-*`, `--paperclip-doc-annotation-highlight-*`,
  `--paperclip-mention-*`.
- **Container environment variable names** (314 distinct `PAPERCLIP_*`): read by the core, its
  adapters, CLI, MCP server and skills. Operators set the `KYOUBE_*` keys; compose maps them.
- **Hosts left alone**: `telemetry.paperclip.ing` (never reached: telemetry is off and the feedback
  upload is patched out), `paperclip.invalid` (an example domain), and the
  `paperclip.dev/schemas/prp/v1/…` `$id`s of the runtime protocol's JSON schemas.

### Known residuals: text that cannot be rewritten

Three shipped Postgres migrations under `packages/db/src/migrations/` still say "Paperclip" and are
printed by every build as `known residual` lines:

| File | What it says |
|---|---|
| `0105_instance_scoped_environments.sql` | seeds the default execution environment's **description**: *"Default execution environment for Paperclip runs on this machine."* |
| `0102_managed_sandbox_dedup_index.sql` | a SQL comment |
| `0230_better_auth_account_issuer.sql` | a SQL comment |

Only the first is display text, visible on the default environment's row for an install created from
a fresh database. It is not rewritten because **migrations are content-hashed**:
`packages/db/src/client.ts`'s `loadAppliedMigrations` reads `SELECT hash FROM
drizzle.__drizzle_migrations` and resolves each row through `mapHashesToMigrationFiles`, which
sha256s the files on disk (the table has columns `id, hash, created_at` and no `name`, so the hash
branch is the one that runs). Changing a shipped migration's bytes would make an upgraded install
fail to recognise it as applied and replay it. Renaming that one row is a data edit, not a build-time
one: `update environments set description = replace(description, 'Paperclip', 'KyoubeAI')`.

### History

**Closed during acceptance (2026-09-14).** The acceptance sweep found two places the file set had
missed: the example plugins' `package.json`/`manifest.ts` descriptions that Settings → System plugins lists
(`GET /api/plugins/examples`), and the usage text of
`skills/paperclip/scripts/paperclip-upload-artifact.sh`. The file set now covers `packages/plugins/**`
sources and the scripts skills ship, and the smoke asserts the plugin catalogue is branded.

**Closed in the final review fix wave (2026-09-14).** The review found that the transform had never
touched the workspace packages the server actually runs. `packages/*/dist` is dead code in the image:
the CMD loads tsx and every `@paperclipai/*` `exports` map points at `./src/*.ts`. Hermes agents were
being told they work "in a Paperclip-managed company", adapter config labels and Skills-tab origin
labels said Paperclip, and the `[paperclip]` log-prefix emitters in `packages/adapter-utils/src` had
never been rewritten while the rebranded UI bundle already expected `[kyoubeai]` — so run-log lines
lost their system classification. The `packages` root now covers `packages/**` with the code-aware
rules, `--verify` gained the whole-image sweep, and 16 signed-in pages read over CDP (dashboard,
agents, a hermes agent's page/Configuration/Skills, Settings → System plugins/Experimental/Environments/root,
Activity, Timeline, Inbox, Terminal, Apps, Skills library) show **zero** occurrences of the old name.
