# Contributing to KyoubeAI

KyoubeAI is a Docker overlay on top of the upstream core (Paperclip, https://github.com/paperclipai/paperclip):
four core plugins (`kyoube.terminal`, `kyoube.apps`, `kyoube.files`, `kyoube.studio`), an app SDK,
and a small bootstrap CLI. This document is local setup, conventions, and the review checklist. For
how the pieces fit together, read [`docs/architecture.md`](docs/architecture.md) first.

## Local setup

Requirements: Node 24 (see `.nvmrc`), pnpm (pinned via `packageManager` in `package.json` — plain `pnpm`
switches itself to the pinned version, so `corepack enable` is optional; it is known to fail on some
Windows setups). For the full Docker smoke test: Docker Engine with Compose v2, `curl`, `jq`.

```bash
git clone https://github.com/KyoubeAI/KyoubeAI.git && cd KyoubeAI
pnpm install
```

Unit tests (bootstrap CLI, the plugins, the app SDK — no database needed):

```bash
pnpm test
pnpm typecheck
pnpm build
```

The shell scripts have their own tests, written for bats (installed by `pnpm install`): `install.sh`,
`update.sh` and `scripts/lib/host.sh` under `scripts/tests`, and the container scripts in
`docker/system` under `docker/system/tests`:

```bash
pnpm test:sh
```

The host scripts (`install.sh`, `update.sh`, `scripts/lib/host.sh`, `scripts/install-e2e.sh`) have to
run on the bash 3.2 that macOS ships, and the container scripts (`docker/system/*`,
`docker/entrypoint.sh`) are POSIX `sh`. CI runs ShellCheck over the host scripts and the
`docker/system` scripts.

The apps plugin also has an integration suite that runs its schema/records/company-isolation/migration
tests against a real Postgres. Start a throwaway one and export the URL it prints:

```bash
bash scripts/dev-db.sh
# prints: export KYOUBE_TEST_DATABASE_URL=postgres://postgres:dev@localhost:5433/postgres
export KYOUBE_TEST_DATABASE_URL=postgres://postgres:dev@localhost:5433/postgres
pnpm --filter @kyoube/plugin-apps test:integration
```

The full end-to-end check builds the image, brings up the compose stack, claims a fresh instance,
installs both plugins, and exercises the terminal/data/apps paths plus a backup/restore round trip. It is
what CI's `docker-smoke` job runs, and takes roughly 12–25 minutes locally depending on build cache:

```bash
pnpm smoke   # == bash scripts/smoke.sh
```

`scripts/install-e2e.sh` then tests `install.sh` and `update.sh` end to end on the image the smoke
built (`kyoubeai:smoke`, so run `pnpm smoke` first): in a throwaway clone with two local releases it
installs, claims the instance and approves the plugins through the API, updates (merging a new setting
and installing a harness an agent uses), rolls back, and checks that a second install onto the same
project's volumes is refused. CI runs it after the smoke.

Before opening a PR that touches the core pin, also run `bash scripts/check-pins.sh` — it is the
first step of CI and fails fast if `KYOUBE_CORE_VERSION` and the plugin SDK pins disagree.

## Running from source

The installer and the updater work on your checkout too. `./install.sh --edge` stays on the branch you
are on and builds the image from source (10–25 minutes the first time) instead of downloading a
release; `./update.sh --edge` later fast-forwards that branch, merges new settings into `.env`, keeps
`KYOUBE_CORE_VERSION` in step with `.env.example` and rebuilds:

```bash
./install.sh --edge
./update.sh --edge
```

`./install.sh --help` lists the install options; `--name <project>` and `--port <n>` run a second
instance beside another. `./update.sh` takes a backup first and refuses to run while tracked files
have local changes, so stash or commit them first. `--edge` needs a branch with an upstream, and
`./update.sh --rollback` goes back to the code and data from before the last update.

## Branch and commit conventions

- **Conventional Commits** (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `ci:`, optionally scoped —
  `feat(apps): …`, `fix(terminal): …`). `CHANGELOG.md` is written in these terms.
- **LF line endings** everywhere (`.gitattributes` sets `eol=lf`; `.editorconfig` matches). Watch for this
  especially on Windows — some tools (e.g. certain `jq` builds) write CRLF when redirected to a file.
- **One task per PR.** Keep a PR reviewable: one logical change, its tests, and any doc updates it makes
  necessary.
- **Maintainers merge by pushing, not with the merge button.** With the branch rebased on `main` and its CI
  green, `git push origin <branch>:main`; GitHub marks the PR merged. The button records whoever clicks it
  as the committer of every commit.

## Where things live

The workspace is the private root and these build-time or deployable members:

| Path | Package | What it is |
|---|---|---|
| *(root)* | `kyoubeai` | Workspace root: `install.sh`, `update.sh`, `docker-compose.yml`, `docker/`, `docs/`, `scripts/`, `.github/`. |
| `docker/bootstrap/` | `@kyoube/bootstrap` | The `kyoube` CLI (`setup`, `ensure-plugins`, `agent-rules`, `layout`, `license`, `users`, `doctor`, `harness`, `connect`). |
| `docker/system/` | *(not a package)* | What the image adds for the Terminal: passwordless `sudo`, the apt hook that keeps installed system packages (`apt-record`, `apt-restore`), `/etc/profile.d` and npm's prefix. |
| `docker/rebrand/` | `@kyoube/rebrand` | The build-time brand transform: names, logo and artwork (see `docs/branding.md`). |
| `docker/core-patches/` | `@kyoube/core-patches` | Build-time fixes to upstream bugs, held only until the upstream fix ships, plus the standing licensing, user-groups, agent-questions, work-object visibility, MCP connector, New task files, company deletion, feedback sharing, agent tool and key, operator agent-setup and agent runner default entries (see "Never patch the core"). |
| `docker/theme/` | `@kyoube/theme` | The build-time Studio theme: brand tokens, a gated skin and display-text renames (see `docs/theme.md`). |
| `plugins/kyoube-terminal/` | `@kyoube/plugin-terminal` | The browser terminal plugin. |
| `plugins/kyoube-apps/` | `@kyoube/plugin-apps` | The organisation database (Data) and Apps in one worker, with typed decisions, groups and need-to-know settings, app connections, app tasks and the assistant connections' data tools: one module per domain under `src/` (`data/`, `apps/`, `decisions/`, `groups/`, `connections/`, `tasks/`, `mcp/` …). |
| `plugins/kyoube-files/` | `@kyoube/plugin-files` | The project Files tab (also docked beside a task): a browser and editor for each project's working folder, and the assistant connections' file tools. |
| `plugins/kyoube-studio/` | `@kyoube/plugin-studio` | The Studio layout: Home, the sidebar's Build group and Team roster, agent profiles, the team's org chart, the Workspace page, agent characters. |
| `plugins/kyoube-agent-rules/` | `@kyoube/plugin-agent-rules` | The agent working rules guardrail: protected manager agents, their own-team assign grants, and which people may assign which agents (no UI; `kyoube agent-rules` drives it, see `docs/agent-rules.md`). |
| `plugins/kyoube-license/` | `@kyoube/plugin-license` | The Licence settings page and the attention chip. It reads files on the home volume, never the core database (see `docs/licensing.md`). |
| `plugins/kyoube-notify/` | `@kyoube/plugin-notify` | Web Push notifications to people's phones and computers when their work needs them, such as an agent's question, an approval or a review request (see `docs/mobile.md`). |
| `packages/kyoube-app-sdk/` | `@kyoube/app-sdk` | `window.kyoube`, injected into every app's iframe. |
| `packages/license/` | `@kyoube/license` | Licence keys: the `KYB1` format, signing and verifying, the licence status, and `enforce.mjs`, the seat check the core's sign-up hook calls (see `docs/licensing.md`). |
| `packages/plugin-kit/` | `@kyoube/plugin-kit` | The helpers the plugins share instead of copying (role reads, the rules token, action parameters, bridge errors, small UI hooks), and the project-folder rule the Files tab and `kyoube doctor` both apply. Two entries, `@kyoube/plugin-kit/worker` and `@kyoube/plugin-kit/ui`; it has no build: each plugin (and the `kyoube` CLI) lists it as a `devDependency` and bundles its source, so nothing loads it at run time and `pnpm deploy --prod` leaves it out. |
| `packages/visibility/` | `@kyoube/visibility` | Need-to-know: the policy files, how they compile, and the decision the core (through a standing patch) and the plugins share (see `docs/groups.md`). |

The `@kyoube/license` package is built first when you run `pnpm -r`. To run a dependent's script on its own (`docker/bootstrap`, `docker/core-patches`, `plugins/kyoube-license`), run `pnpm --filter @kyoube/license build` once first.

Within `plugins/kyoube-apps/src/`: `data/` is the schema/records/permissions/SQL-validation service,
`apps/` is the Apps module (manifest, store, service, tools, API routes) built on top of it, `db/` is the
company-scope and migration machinery, `ui/` is the plugin's React pages, and `skills/` holds the three
managed-skill Markdown files (`kyoube-data.md`, `kyoube-apps.md`, `kyoube-decisions.md`) shipped in the
plugin manifest, with the fingerprints of every text they have had (`shipped-texts.ts`).

Within `plugins/kyoube-files/src/`: `fs-service.ts` is `WorkspaceFiles`, every filesystem operation bound
to one project folder with the containment and no-symlink-following rules, `paths.ts` the pure path
validation it builds on, `plugin.ts` the actions and the role gate, and `ui/` the `ProjectFilesTab`
(`detailTab` on projects) and the `ProjectSidebarItem` link and the `GlobalFilesButton` top-bar icon with its docked task panel. It has no database, no REST routes and no
tools: agents already have the folder, and the plugin exists for people.

## Never patch the core

Nothing in this repository is core source, and the image is built `FROM` the pinned upstream release,
rebranded, themed and carrying a short list of build-time fixes (below). If something you need isn't
possible through `@paperclipai/plugin-sdk` (a capability that doesn't exist, a route the plugin host
doesn't expose), the answer is never to vendor or patch upstream code — propose it upstream (open an issue or PR on
[`paperclipai/paperclip`](https://github.com/paperclipai/paperclip)) or find a way to build it as a
plugin. `docs/architecture.md`'s "Isolation from upstream" material and `docs/upgrading.md` explain why
this matters: it is what makes a core version bump a one-line change instead of a rebase. There are
two standing exceptions that change presentation only, one standing exception that changes behaviour
(licensing, user groups, agent questions, work-object visibility, the MCP connector, the New task
files, company deletion, feedback sharing, who may run an agent's tools or create its key, who sets up agents, and new agents' default to the CLI adapters, below), and one temporary list that changes behaviour; all four are build-time transforms re-applied to the
pristine core on every build, and all four fail the build when upstream moves what they rely on.
The two presentation exceptions:

- `docker/rebrand/` changes the core's *user-facing text and artwork* to KyoubeAI; `docs/branding.md`
  lists what it leaves alone.
- `docker/theme/` applies the Studio design: it overrides the core's CSS tokens, adds a stylesheet
  aimed only at stable hooks (route links, ARIA labels, icon names, our own `data-kyoube-*`
  markers), inlines a small boot flag, and renames a few labels (Dashboard → Home, the core's last
  "Apps" breadcrumbs → Plugins) and the default theme (dark). Every rule declares how often it must match, and
  every rule that hides or moves core UI is gated on the Studio plugin being present, so a miss shows
  the stock layout. It may not change behaviour: anything that needs data or logic goes in
  `plugins/kyoube-studio`, on the public SDK. `docs/theme.md` has the details.

The standing behaviour exception has eleven parts. [`docs/core-patches.md`](docs/core-patches.md) lists every
entry with its files, tests and smoke steps, and `docker/core-patches/standing-lock.json` locks them (see
"Updating the core" below). The first is licensing. Two entries in `docker/core-patches/patches.mjs`
marked `standing` register a Better Auth `user.create.before` hook in `server/dist/auth/better-auth.js`.
The hook only calls KyoubeAI code (`packages/license`, shipped as `/opt/kyoube/license/enforce.mjs`),
which enforces the user limit in `LICENSE` (`docs/licensing.md`). When a core release moves the code
it anchors on, the build fails naming the entry, and the fix is to redo it for that core, never to
delete it. `scripts/smoke.sh` proves the limit on every PR, after every core bump, and weekly against
the core's `:beta`.

The second is user groups (`docs/groups.md`). Two `standing` entries, `groups-chat-open-assign-check`
and `groups-chat-message-assign-check`, add the core's own `assertCanAssignTasks` check to the Agent
Chat routes in `server/dist/routes/issues.js`, for protected agents only. Those routes create and
continue a conversation assigned to an agent without any assignment check, and groups restrict who
may give an agent work, so the gap would let anyone outside a group chat with its agents. It is a
patch because the core offers no hook there. It calls only the core's own function and holds no
KyoubeAI logic. The same rule applies: when a core release moves an anchor, the build fails naming
the entry, and the fix is to redo it for that core, never to delete it.

The third is agent questions (`docs/agent-rules.md`). One `standing` entry, `agent-questions-ask-level`,
adds one line to the core's card creation in `server/dist/services/issue-thread-interactions.js`. For
an agent's question addressed to another agent, the line calls KyoubeAI code (`docker/core-patches/ask-level.mjs`,
shipped as `/opt/kyoube/core-patches/ask-level.mjs`), which refuses the question or makes it answerable
by that agent, depending on the asker's ask level. It runs after the core applies the company's
people-only cap, so without the patch every such card stays people-only. The same rule applies: when a
core release moves the anchor, the build fails naming the entry, and the fix is to redo it for that
core, never to delete it.

The fourth is work-object visibility (`docs/groups.md`, "Visibility"). Ten `standing` entries do it.
Five call KyoubeAI code (`packages/visibility`, shipped as `/opt/kyoube/visibility/decide.mjs`) for
people in a need-to-know company: `visibility-board-decide` in the board branch of the core's
authorization decision (`server/dist/services/authorization.js`), `visibility-live-events` in its
live-events socket (`server/dist/realtime/live-events-ws.js`), `visibility-search-filter` in its company
search (`server/dist/routes/issues.js`), `visibility-attention-filter` in its Inbox
(`server/dist/routes/attention.js`) and `visibility-route-gate` in its API router (`server/dist/app.js`).
One, `visibility-search-scope`, lets that search run for a person the decision refuses company scope
to on visibility grounds, so the filter can cut the answer down. Four make the core ask that decision
where it asks none: `visibility-create-check`, `visibility-create-child-check` and
`visibility-create-plan-check`, when a person creates a task, subtask or plan subtask without naming an
assignee (`server/dist/routes/issues.js`), refusing only a visibility denial, and
`visibility-import-check`, company scope in the target of a company import (`server/dist/routes/companies.js`).
The route gate stands in front of every route addressed by a task or project id or task identifier,
many of which check only company membership, and of the company-wide routes and the records judged
by their tasks (approvals, routines, decisions and others) listed in `ROUTE_GATE_PATHS`: a person whose
decision is a visibility denial gets the core's own 404 for a task or project, and the refusals
`docs/groups.md` lists for the rest. The core has no visibility setting of its own, so without the
patches everyone in a company sees all of its tasks and projects. A module that can't load refuses the
covered actions to operators and viewers, so a failure closes rather than opens. The exit: when
upstream ships a company visibility mode with the same rules, the ten entries, the module and the
policy files go, and the Groups page writes the upstream setting instead. Until then the same rule applies: when a core release moves an anchor, the
build fails naming the entry, and the fix is to redo it for that core, never to delete it.

The fifth is the assistant MCP connector (`docs/mcp.md`). Seventeen `standing` entries, the `mcp-*`
ids but `mcp-skill-review-needs-skills-create` (the tenth feature's), serve the core's assistant MCP
endpoint at `/mcp/kyoubeai`: they name that path in the core's OAuth discovery documents, rename the core's tools `kyoubeai_*` and title them, drop its two generic
API tools, rewrite its setup page, and hand the core's MCP calls to KyoubeAI code
(`docker/core-patches/mcp-bridge.mjs`, shipped as `/opt/kyoube/core-patches/mcp-bridge.mjs`), which
adds the `kyoube.apps` and `kyoube.files` tools. The same rule applies: when a core release moves an
anchor, the build fails naming the entry, and the fix is to redo it for that core, never to delete it.

The sixth is the New task files. One `standing` entry, `new-task-files-message`, in the served UI,
posts the files added in the New task dialog as the task's first message, so they show in its
conversation; core 2026.1117.0's Artifacts tab lists them too. It is KyoubeAI's chosen behaviour, not a
wait for upstream, and the same rule applies to it.

The seventh is who may delete a company (`SECURITY.md`, "Who can delete a company"). One `standing`
entry, `company-delete-owner-only`, adds one check to the core's company deletion route in
`server/dist/routes/companies.js`, which lets any member but a viewer delete the whole company. The
check asks what the core asks before member and policy administration: the `users:manage_permissions`
grant in that company (owners by default), or an instance admin who is a member. It calls only the
core's own grant check and holds no KyoubeAI logic, and the same rule applies to it.

The eighth is feedback sharing (`SECURITY.md`, "Feedback votes stay on the instance"). Three
`standing` entries, `feedback-share-off-vote`, `feedback-share-off-upload` and
`feedback-share-off-ui`, keep people's votes on agent output on the instance: the vote's one sharing
decision in `server/dist/services/feedback.js` is no, the upload client in
`server/dist/services/feedback-share-client.js` is never built, and the three vote button components
in the served UI never ask to share. Without them a vote can upload the agent's run log and session
transcript to the core's vendor. They hold no KyoubeAI logic, and the same rule applies to them.

The ninth is who may run an agent's tools (`SECURITY.md`, "Who can run an agent's tools"). Four
`standing` entries add one check to each place: `tool-execute-agents-only` to the core's
`POST /api/plugins/tools/execute` route in `server/dist/routes/plugins.js`,
`tool-session-agents-only` to its `POST /api/tool-gateway/sessions` route in
`server/dist/routes/tool-gateway.js`, `agent-key-admins-only` to its
`POST /api/agents/:id/keys` route in `server/dist/routes/agents.js`, and
`agent-key-connect-admins-only` to the two other places core 2026.1207.0 makes an agent's key, the
headless API's agent connect (`server/dist/services/headless-identity.js`) and the approval of a CLI
sign-in that asked for an agent key (`server/dist/services/board-auth.js`). Without them a person can
run a plugin tool, or open a tool session for a running run, as any agent of their company, and anyone
who may manage agents can create a key that is the agent. The first two refuse every person, so only an
agent's own run uses its tools; the other two let only the company's owners and admins, and instance
admins, create an agent's key. They hold no KyoubeAI logic, and the same rule applies to them.

The tenth is who sets up agents (`SECURITY.md`, "Who sets up agents"). Sixteen `standing` entries
keep the eight agent-setup permissions (`agents:create`, `agents:configure`, `skills:create`,
`environments:manage`, `tools:admin`, `tools:manage_connections`, `tools:manage_profiles` and
`tools:manage_runtime`) from the core's Operator role, which holds them by default since core
2026.1023.0, so an operator holds six. `operator-defaults-no-agent-setup` removes them from the
operator's case of `grantsForHumanRole` in `server/dist/services/company-member-roles.js`;
`operator-invite-no-agent-setup` from what an invitation gives an operator who joins
(`server/dist/services/invite-grants.js`); `operator-role-change-grants` makes a role change to
operator remove what operators lack, and one to admin or owner give that role's defaults at once
(`server/dist/services/access.js`). `hire-decision-agent-setup` (`server/dist/routes/approvals.js`),
`agent-join-approval-agent-setup` (`server/dist/routes/access.js`) and
`plugin-hire-decision-agent-setup` (`server/dist/services/plugin-host-services.js`) make deciding an
agent's hire, or approving an agent's join request, need `agents:create`;
`agent-join-grants-within-inviter` (`server/dist/routes/access.js`) gives an agent that joins through
an invitation only the permissions the invitation names that its sender could give, unless the
sender is an owner or admin, an instance admin, the local board or no person;
`agent-invite-needs-agents-create` (`server/dist/routes/access.js`) makes a person's invitation that
lets an agent join (`allowedJoinTypes` `"agent"` or `"both"`, on both routes that create one) need
`agents:create`; `import-agent-setup` (`server/dist/routes/companies.js`) and
`import-agent-update-hook` (`server/dist/services/company-portability.js`) make a person's company
import need `agents:create` to create agents and `agents:configure` to replace them, and
`safe-import-agent-setup` (`server/dist/routes/companies.js`) gives the safe import route the same
rule for new agents and the core's own import-target rule for a new company;
`import-skill-changes-need-skills-create`
(`server/dist/services/company-portability.js`) makes the import service ask, before it writes
company skills, an `assertCanChangeSkills` hook that those two route entries pass for a person and
that asks `skills:create`; `skill-changes-need-skills-create` (`server/dist/routes/company-skills.js`)
makes creating or changing company skills need `skills:create`; `mcp-skill-review-needs-skills-create`
(`server/dist/routes/mcp-skills.js`) makes approving or declining a skill a connected app publishes
need `skills:create`; and `onboarding-seed-agent-setup`
(`server/dist/routes/onboarding-seed.js`) makes the onboarding seed's agent need `agents:create`.
These hold no KyoubeAI logic. The remaining one, `operator-setup-cleanup`, makes the core's start-up
backfill (`server/dist/services/principal-access-compatibility.js`) first call KyoubeAI code
(`docker/core-patches/operator-setup.mjs`, shipped as `/opt/kyoube/core-patches/operator-setup.mjs`),
which removes every permission outside the operator role's six from every operator once per database,
recorded in the core's database (table `kyoube_once`) in the same transaction.
`docker/core-patches/tests/operator-setup-db.spec.mjs` runs it against a real Postgres when
`KYOUBE_TEST_DATABASE_URL` is set. `scripts/smoke.sh` checks an operator holds the six, is refused
creating and changing an agent for the missing permission, is refused an agent invitation, which
creates none, can change an agent once an owner gives the permission through the core's API, can
change it at once when made an admin, loses it again when made an operator, and holds the six again
after the agent-key check. The same rule applies to them.
Because the cleanup runs once, a core bump also needs a read the build cannot do for it: check each
new core's migrations and start-up backfills for grants they give operators, since one that gave
operators any permission outside the six would give it back for good, and check the operator list
in `grantsForHumanRole` (the defaults entry's `expect: 1` fails the build if that list's text
changes).

The eleventh is the agent runner default (`docs/operations.md`, "New agents use the CLI adapters").
One `standing` entry, `new-agents-default-to-cli-adapters`, makes the core's
`agentRunnerAvailability` in `server/dist/services/agent-runner-selection.js` answer the CLI adapter as
the default runner for every harness that has one, while still offering the native runner. With the
runner on, which upstream's Antigravity needs, core 2026.1207.0 would otherwise create every new
Claude or Codex agent (and on x64 every new Pi, OpenCode or Grok one) on it, and KyoubeAI's onboarding,
sign-in, Terminal and working rules are built around the CLI adapters. It holds no KyoubeAI logic, and
`scripts/smoke.sh` checks that the runner is on, that a Claude agent is offered it with the CLI adapter
as its default, and that a plain create comes back on the CLI adapter. The same rule applies to it.

The one narrow, temporary way to change behaviour is `docker/core-patches/patches.mjs`, a list whose
temporary entries are meant to go away; only the standing licensing, user-groups, agent-questions, work-object visibility, MCP connector, New task files, company deletion, feedback sharing, agent tool and key, operator agent-setup and agent runner default entries stay. The temporary
entries are fixes in the served UI and in the core's sources and compiled server, for example the
first-run wizard's **Skip for now** and the Claude subscription sign-in reading the token from Claude's
drawn screen. A
temporary entry is a fix to an upstream bug that had to ship here first, applied to the
pristine core layer at image build time (`docker/core-patches/apply.mjs`, the Dockerfile step right
before the rebrand) **while the same fix is on its way upstream** — every temporary entry names its upstream
issue or pull request, and opening that PR is part of adding the entry, not an afterthought. The rules
that keep this from turning into a fork: a pattern anchors on the compiled bundle's string literals
and code shape, never on minifier-chosen identifier names; it must match **exactly** the declared
number of times or the build fails with the patch's id; and the tests in `docker/core-patches/tests`
pin the patch to a fixture of the real minified code *and run the patched code* to prove the
behaviour. A core bump that changes that code — or that already carries the upstream fix — therefore
fails at the patch step, and the answer is to delete the entry (or, if upstream still has the bug in
a new shape, redo it), never to loosen the pattern. An entry may also declare the upstream fix's own
shape (`upstreamFix`): on a core where its pattern matches nothing and that marker matches exactly once,
the entry is skipped with `<id>: already fixed upstream` in the build log, so the weekly build against
the core's pre-releases does not fail on a fix that has landed upstream. The marker must match only the
upstream code, never the entry's own output, and the tests pin it to an excerpt of that code.

## Updating the core

A core update keeps every KyoubeAI feature. [`docs/core-patches.md`](docs/core-patches.md) lists them:
each standing feature's entries, the files they change, the specs that test them and its smoke steps,
the temporary fixes, the theme, the rebrand and the installable app. `docker/core-patches/standing-lock.json`
is the list the tests hold the code to: `docker/core-patches/tests/standing-lock.spec.mjs` fails when a
locked entry is missing from `patches.mjs` or changes other files, when a standing entry is not locked,
when a locked smoke step is not in `scripts/smoke.sh`, when the Dockerfile stops running one of the four
build transforms, or when the theme loses a rule, anchor or section. Follow these steps for every core
update:

1. Run `scripts/bump-core.sh <version>`.
2. Run the four build transforms against the pristine new core in a throwaway container, in the
   Dockerfile's order and with its flags: `docker/core-patches/apply.mjs`, `docker/theme/theme.mjs`,
   `docker/rebrand/rebrand.mjs` (it verifies by default) and `docker/pwa/pwa.mjs`, each with `--report`.
   The theme, rebrand and pwa steps check everything before they write and name every problem.
   `apply.mjs` stops at the first entry that fails, after writing the entries before it, so run it with
   `--dry-run` (it writes nothing) and fix one entry at a time until it passes; then run it without
   `--dry-run`, and the other three after it. Rerunning it on a tree it has already written fails every
   entry it wrote, which says nothing about the new core.
3. Redo a standing entry that fails on the new core; never delete it, and never loosen its pattern or
   its count to make the build pass. A temporary entry goes only when the new core carries its fix, or
   its `upstreamFix` marker matches. The theme's, the rebrand's and the installable app's own steps are
   in `docs/theme.md` and `docs/branding.md` ("After a core bump") and `docs/mobile.md` ("How it
   survives core updates").
4. Change the lock's `files` only where the new core moved the code. Anything else in the lock changes
   only with the owner's OK: a feature or entry that goes moves to `retired` with the reason and the date.
5. Run `pnpm --filter ./docker/core-patches register` to regenerate the register, then `pnpm -r test`.
6. Do the reads the build cannot do: the new core's migrations and start-up backfills, for permissions
   they give operators (see the tenth part above); the operator list in `grantsForHumanRole`; the MCP
   connector's `requestId` contract (still `z.uuid()`, and `mcp_mutation_receipts.request_id` still a
   uuid); whether every way of making an agent that names no runner still takes its default from
   `agentRunnerAvailability` (see the eleventh part above); whether opening one of the pages in
   `READ_PAGES` (`plugins/kyoube-apps/src/ui/apps/link-rules.ts`) still changes nothing, whatever its
   address carries, and whether each is still at that path, since an app opens them without asking; and
   whatever the theme, branding and mobile sections in step 3 ask.
7. Run `scripts/smoke.sh` with `KYOUBE_SMOKE_LICENSE` set: it must end `skipped: none`, and every smoke
   step the lock names must pass.
8. Where a feature behaves differently on the new core, the release notes say so.

## How to add a tool

Both the `data_*` tools (`plugins/kyoube-apps/src/tools.ts`) and the `apps_*` tools
(`plugins/kyoube-apps/src/apps/tools.ts`) share one runtime (`src/tool-runtime.ts`), so adding either
follows the same shape:

1. **Add the definition.** Append a `ToolDefinition` to `TOOL_DEFINITIONS` (data) or
   `APP_TOOL_DEFINITIONS` (apps): a `name`, `displayName`, `description`, a Zod `schema` for its
   parameters, and a `run(service, companyId, actor, params)` that calls the corresponding method on
   `DataService`/`AppService`. Every list in the schema states its size (`z.array(…).max(n)`), and a named
   set whose entries are checked is a `boundedRecord`, so an oversized request is refused before its
   entries are looked at. Both `toolDeclarations()`/`appToolDeclarations()` and the plugin manifest
   (`src/manifest.ts`) derive from these arrays automatically — there is no separate manifest list to
   keep in sync by hand.
2. **Add a unit test.** `tests/unit/tools.spec.ts` and `tests/unit/apps-tools.spec.ts` each assert the
   *exact, ordered* list of declared tool names and that the manifest's `tools` array matches it — so a
   new tool that isn't added to that expected-names list fails the test immediately, which is what keeps
   the manifest and the code from drifting apart. Add a case exercising the new tool's happy path and its
   validation/permission failures, following the existing tests in that file as a template.
3. **Update the skill.** Add the tool to the relevant managed skill (`src/skills/kyoube-data.md` or
   `src/skills/kyoube-apps.md`) so an agent is told it exists, what it does, and any access level it
   requires — the skill text is what an agent actually reads; the tool description alone is not enough
   guidance for a workflow. Then run `node plugins/kyoube-apps/scripts/skill-text-hashes.mjs` from a
   full clone, which adds the new text's fingerprint to `src/skills/shipped-texts.ts`
   (`tests/unit/skill-text.spec.ts` fails until it is there). At each start the plugin brings a company's
   copy of a skill whose text is one of those fingerprints up to the current text, and leaves any other
   text alone, as edited in that company.
4. **Verify.** `pnpm --filter @kyoube/plugin-apps test` and `pnpm --filter @kyoube/plugin-apps build` (the
   skill Markdown is bundled into the built manifest, so a build after a skill edit is part of verifying
   it, not optional).

## Review checklist

- Tests, typecheck, and (for a change under `plugins/kyoube-apps/`) the integration suite pass.
- Conventional Commit message; LF line endings; docs updated where the change makes them stale.
- No new code imports from the core's own source or calls an undocumented route (see "Never patch
  the core" above).
- For anything touching the terminal gate, a data/company boundary, or the apps sandbox, run
  [`.github/ISSUE_TEMPLATE/security-review.md`](.github/ISSUE_TEMPLATE/security-review.md)'s checklist
  against your change before requesting review.

## Release checklist

1. `CHANGELOG.md` has the release's entry with its date, and the root `package.json` `version` matches.
   A plugin whose code changed has its version bumped in both its `package.json` and the source its
   manifest takes it from (`src/manifest.ts`, or the `PLUGIN_VERSION` module it imports).
   `.github/release-notes/vX.Y.Z.md` has the GitHub Release's notes: a one-line lead, `## What's in X.Y.Z`
   with a bold-led paragraph per change, then `## Update` with how to update and a link to `CHANGELOG.md`.
2. `bash scripts/check-pins.sh`, `pnpm typecheck`, `pnpm test`, `pnpm test:sh` and `pnpm build` pass.
3. `pnpm smoke` and `bash scripts/install-e2e.sh` pass.
4. Tag `vX.Y.Z` and push the tag. The release workflow publishes the multi-architecture image
   `ghcr.io/kyoubeai/kyoubeai:X.Y.Z` and `latest`, and copies both to the image releases were published
   to before the repository moved to the KyoubeAI organization (that step needs the `GHCR_LEGACY_TOKEN`
   secret; see `.github/workflows/release.yml`). Then it makes the GitHub Release from the notes file
   (`.github/workflows/github-release.yml`), marked Latest; a tag with a `-` gets a pre-release. If the
   notes file was missing, add it on `main` and run **github-release** for the tag from the Actions tab.
   `install.sh` and `update.sh` only consider tags without a `-`, from 1.1.0 on, so a pre-release tag such
   as `v1.2.0-rc1` is never offered to users.
5. Once the release workflow has finished, update a real install of the previous release on Linux and
   on macOS (Docker Desktop), then run `./update.sh --rollback` on it. For 1.1.0 that is a 1.0.x install:
   `git fetch --tags`, `git checkout v1.1.0` and `./update.sh` ([`docs/upgrading.md`](docs/upgrading.md),
   "Moving to 1.1"); for later releases, `./update.sh` alone. Run `./install.sh` once in WSL2. If any
   of this fails after the tag is pushed, fix it forward with the next patch release (X.Y.Z+1); never
   delete or re-point a pushed tag, because installs may already have fetched it.

## Licensing and contributor agreement

KyoubeAI is source-available under the Business Source License 1.1 (`LICENSE`), and each version
becomes available under the Apache License, Version 2.0 four years after it is published. Commercial
licences fund the project's development, so every contribution needs the Contributor License
Agreement in [`CLA.md`](CLA.md). It licenses your contribution to the project under the BSL, under the
Change License named in `LICENSE` and under any other terms the maintainer chooses, and it leaves
every right you have to your own work untouched. Agree to it once, in the description of your
first pull request, with the sentence it names. Do not add licence headers to individual files; the
repository-level `LICENSE` and `NOTICE.md` cover them.
