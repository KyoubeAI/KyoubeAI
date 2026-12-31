# Changelog

All notable changes to KyoubeAI are recorded here, in terms of what changed for someone running or
building on it. The format is loosely [Keep a Changelog](https://keepachangelog.com/); versioning is
[SemVer](https://semver.org/).

## Unreleased

## 1.25.1 - 2026-12-31

From 1.23 through 1.25.0, run `./update.sh`. The core and default CLI versions are unchanged.

- The local Codex model picker includes the visible models bundled with the active CLI. When the
  CLI updates or returns to core, reopen the agent settings to see its models. Existing agent
  choices and explicit operator model lists stay in place.

## 1.25.0 - 2026-12-31

From 1.23 or 1.24 run `./update.sh`. The core stays at 2026.1207.0. Studio moves to 0.10.0
and Terminal to 0.3.1. See [Moving to 1.25](docs/upgrading.md#moving-to-125) before upgrading.

- **Workspace → Harnesses** shows the local CLI versions. Instance admins can follow the core image
  or opt individual image commands into daily stable updates. [How updates work](docs/operations.md#harness-updates).
- The Terminal, local agent bridge and compatibility checks share the core Codex command. The next
  deployment removes the previous standalone or npm installation linked from `~/.local/bin/codex`
  and keeps sign-ins, skills and sessions. A custom wrapper is saved alongside the old path.

## 1.24.1 - 2026-12-25

KyoubeAI 1.24.1 stops one oversized request from using up the server's memory, and gives a link its full
time on the screen, on the same core, Paperclip 2026.1207.0.

### Upgrading

- **From 1.23 or 1.24.0, run `./update.sh`**; `./update.sh --rollback` returns to the release you were
  on. The core is unchanged, nothing migrates, and `kyoube.apps` moves to 0.19.1 and `kyoube.files` to
  0.6.2 on the next start. From 1.22 or earlier, update with this release's script: `git fetch --tags`,
  `git checkout v1.24.1`, `./update.sh` ([Moving to 1.24](docs/upgrading.md#moving-to-124)).

### Security

- **An oversized request is refused by its size.** A signed-in person or an agent could send the data
  tools, the Apps or the connections a list of millions of wrong entries, and the check kept a problem
  for each: 5.3 GB for one 10 MB request, which could slow or stop the data tools and apps for every
  company, most of all on a small server. The apps and files plugins now use zod 4.6.7 (GHSA-mrhx-c7xc-m3w5), and the lists
  and named sets it doesn't cover state their own limit, so each is refused as one problem before its
  entries are looked at. The limits are the ones that applied already, or far above what works: at most
  1,664 fields in a query or its order, which is Postgres's own limit for the columns of a query.
- **A core update keeps it so.** `scripts/check-pins.sh`, which `scripts/bump-core.sh` runs, fails for an
  older zod in the lockfile, `scripts/smoke.sh` for one in the image, and a unit test for a list or set
  that states no limit.

### Fixed

- **A link behind a Save bar gets its full 25 seconds.** They counted from when the app asked, so a link
  that waited for a Save bar could be answered `declined` before anyone saw it. They now count from when
  its own bar appears, and `kyoube.ui.openLink` waits up to a minute for the answer.
- **The docs say more exactly which links open without asking.** Opening one of the company's listed
  pages changes nothing by itself, but an app's page starts that app; and the same KyoubeAI under another
  name or port counts as another site.

## 1.24.0 - 2026-12-25

KyoubeAI 1.24.0 lets apps open links in a new tab, on the same core, Paperclip 2026.1207.0.

### Upgrading

- **From 1.23, run `./update.sh`**; `./update.sh --rollback` returns to the release you were on. The
  core is unchanged, nothing migrates, and `kyoube.apps` moves to 0.19.0 on the next start. Apps you
  already have work as before: one that wants to open links needs a new version that calls
  `kyoube.ui.openLink`. From 1.22 or earlier, update with this release's script: `git fetch --tags`,
  `git checkout v1.24.0`, `./update.sh` ([Moving to 1.24](docs/upgrading.md#moving-to-124)).

### Added

- **Apps can open links in a new tab.** `kyoube.ui.openLink(url)` asks the host page to check an
  address (`https`, or one of this KyoubeAI) and open it; before, a link in an app could only be
  copied and pasted. The viewer sees the full address first, with Open and Dismiss, unless they have
  just clicked in the app and the site is named in the manifest's new `links` list, or the address is an
  uploaded file or one of the company's pages that only show something (apps, artifacts, data, goals,
  issues, projects). Every other address of this KyoubeAI is always shown first. Publishing a version that names a new site needs a person
  (`linksConfirmed: true`). The sandbox and the app policy are unchanged.

## 1.23.1 - 2026-12-24

KyoubeAI 1.23.1 stops agents from being told that a Kyoube tool call failed when it had worked, and
keeps the native runner on offer after a slow start, on the same core, Paperclip 2026.1207.0.

### Upgrading

- **From 1.23.0, run `./update.sh`**; `./update.sh --rollback` returns to 1.23.0. The core and the
  plugins are unchanged, and nothing migrates. From 1.22 or earlier, update with the script of 1.23:
  `git fetch --tags`, `git checkout v1.23.1`, `./update.sh`
  ([Moving to 1.23](docs/upgrading.md#moving-to-123)).

### Fixed

- **Agents' data, app and file tools no longer report a failed call that worked.** For a tool that
  answers no structured data, which is every KyoubeAI tool, the core sent an empty `structuredContent`
  field. MCP allows only an object there, and newer Claude Code versions check it (seen on 2.1.354), so
  the agent was told the call had failed after its change had been saved, and could make it twice. The
  field is now left out (`mcp-tool-result-structured-content`, same change as upstream PR #23577).
- **A slow start no longer hides the native runner.** As it starts, the core asks the system once
  whether its native runner supports the machine, and waited one second. On a busy machine the answer
  was lost, and until the next restart Claude Code, Codex and Cursor Cloud agents were not offered the
  runner and choosing it was refused (`agent_runner_unavailable`). It now waits ten seconds
  (`runner-start-probe-waits`, same change as upstream PR #22176). New agents stay on the CLI adapters.

## 1.23.0 - 2026-12-14

KyoubeAI 1.23.0 moves to Paperclip core 2026.1207.0, past 2026.1202.0. Antigravity becomes one of the
core's own harnesses, and agents on KyoubeAI's Antigravity adapter move to it by themselves; the
core's Connectors page becomes a Plugins marketplace.

### Upgrading

- **Update with the script of 1.23.** Check out the release first, then run its `./update.sh`:
  `git fetch --tags`, `git checkout v1.23.0`, `./update.sh`. A plain `./update.sh` on 1.22 runs the
  script of 1.22, which neither checks the sign-in accounts below before the backup nor says what the
  first start changes. If its first start stops at migration `0465`, fix the accounts and run
  `./update.sh` again: the checkout is 1.23's by then, and its script resumes the update.
  `./update.sh --rollback` returns to 1.22 from the backup the update took; 1.23.0 is not a rollback
  floor ([Moving to 1.23](docs/upgrading.md#moving-to-123)).
- **Sign-in accounts that share a provider and an account id stop the update.** Core 2026.1202.0's
  migration `0465` makes each pair of `provider_id` and `account_id` unique, and fails on a pair two
  accounts share. `./update.sh` looks for such pairs with upstream's own query before it asks anything,
  and stops before the backup or any change, listing them. On KyoubeAI such a pair is two password rows
  for one person: keep the newest and delete the others
  ([Moving to 1.23](docs/upgrading.md#before-you-update)).
- **No `ACPX_AUTH_*` variable on the server.** A run on the core's ACP engine, every Claude Code agent
  without `engine: cli` among them, refuses to start while one is set. The compose file passes none;
  remove any a compose override of yours adds.
- **Assistant connections are always on.** Core 2026.1202.0 retires the experimental switch, and a
  stored off is ignored. To keep assistants out, block `/mcp/kyoubeai` at your reverse proxy
  ([docs/mcp.md](docs/mcp.md#keeping-assistants-out)).
- **The AWS connector and GitHub review bots are always on**, offered in every company. The AWS role
  sign-in needs a public `https://` address AWS can reach.
- **Google Workspace connects through your own Google OAuth client.** Its Connect page offers only
  **Use your own Google OAuth app**. Its note, "Connecting Google through KyoubeAI works only on
  KyoubeAI Cloud", names upstream's hosted service, Paperclip Cloud, which no KyoubeAI instance is: on
  every KyoubeAI instance, connect Google with a Google OAuth client of your own. The connector is
  still experimental.
- **The first start runs the core's migrations `0452` to `0513`.** None drops a table. On a copy of a
  demo instance's backup they took 9.4 seconds, and the app was healthy 32 seconds after the restart;
  a long history takes longer. `0500` makes each existing task that came from a person's automation
  conversation private to the person who created it.
- **The core's native runner is on after the first start**, wherever 1.19 to 1.22 turned it off,
  including where an admin had turned it off by hand: check Settings → Adapters after the update and
  turn it off again if you want it off. New agents still use the CLI adapters.

### Changed

- **Antigravity is the core's own harness.** At each pass of the agent-rules loop, with the rules on
  or off, every agent on KyoubeAI's `antigravity_local`, terminated ones included, moves to the core's
  Antigravity (**Google Antigravity** on the Harness / Runtime page). Each keeps its name, instructions
  and reporting line, and its model when the core lists the same id; otherwise it gets
  `gemini-3.1-pro-low`, and the log line names the change. On a copy of the demo instance, 5 of 34
  agents changed model, 3 of them from Claude Opus 5.5. The sign-in is one per company, the company's
  **Antigravity** connection: each moved agent needs an Antigravity sign-in (Google account) or a
  Gemini API key, chosen as a managed connection on the agent's Harness / Runtime page, then **Retry
  now**. Sign in before you give a moved agent work: until then its Overview still says "On duty" and
  a task given to it fails. KyoubeAI installs the runtime the core's Antigravity pins in the
  background, under the home volume, once an agent is on it, and `kyoube doctor`'s new `antigravity
  runtime` line warns while it is missing. Before the question, `./update.sh` says how many agents move
  and what each then needs, and it no longer offers to install `agy`
  ([README](README.md#antigravity)).
- **The core's native runner stays on, and new agents stay on the CLI adapters.** The core's
  Antigravity runs on nothing else, so 1.23 keeps the runner on, and the first start of 1.23 turns it
  back on once where 1.19 to 1.22 turned it off. A new standing core patch,
  `new-agents-default-to-cli-adapters`, makes the CLI adapter the default for every harness that has
  one, while the runner is still offered; the agent page no longer shows **Upgrade runner** for
  existing Claude, Codex and Grok agents. `kyoube doctor`'s `agent runner` line says
  `native runner on; new agents use the CLI adapters`, or that an admin turned it off
  ([docs/operations.md](docs/operations.md#new-agents-use-the-cli-adapters)).
- **Plugins and System plugins.** The core's Connectors page is the **Plugins** marketplace, and
  Settings' Plugins is **System plugins**. Studio's Workspace cards, the Kyoube plugins' texts and the
  licence refusal at sign-up name **Settings → System plugins → *plugin***, and `kyoube doctor` sends
  a plugin's errors to its **Status → Recent Logs**.
- **The Kyoube tools are connected once per company.** Since core 2026.1202.0 agents reach a plugin's
  tools only through a connection of it. Each pass of the agent-rules loop, with the rules on or off,
  connects `kyoube.apps`' Kyoube tools in a company that has no connection of them, for the whole
  company with every tool on, and logs `kyoube: Kyoube tools connected in "<company>"`; on an existing
  company the core usually makes that connection at the update itself. A connection KyoubeAI makes
  shows as created by whoever ran `kyoube setup`; the one the core makes at the update has no creator
  and shows **Unknown** in its place. Each agent still needs its data access level. Remove or disable the
  connection to take the tools away in a company: KyoubeAI never connects them there again, and
  `kyoube doctor`'s `kyoube tools` line names a company where they are removed. Re-installing
  `kyoube.apps` for a new capability keeps each company's connection and brings it back as it was.
- **With the rules off, the summary names what the loop still does:** `agent rules are off
  (KYOUBE_AGENT_RULES=off); Kyoube tools, Antigravity agents and user groups only`.
- **Skip for now also shows under the subscription sign-in.** In the first-run wizard's Connect step,
  **Skip for now and connect the harness later from the Terminal page** shows while the subscription
  sign-in waits for the code and after it ends, as well as under an error. The agent created that way
  stays "verifying" with an authentication error until you connect its harness from the Terminal and
  press **Retry** on it.
- **`kyoube doctor`'s assistant connections line** no longer reads the retired switch: at a plain
  `http://` address that is not `localhost` it reports `not https` once the core answers, and a
  sign-in document it cannot read is reported as unreadable.
- **From the core.** Runs show their start step (Getting ready, Waking up, Preparing workspace,
  Restoring or Resuming session, Connecting tools, Starting agent) in place of "Thinking"; a task can be
  archived for yourself, with Undo and an Archived view; artifact comments take one-tap reactions; task
  detail, chat, goals, tables, settings and navigation work on phones; onboarding's first chat opens
  with a welcome and three choices and starts no run until you pick one; and a task with a pull request
  deliverable is accepted as done only once GitHub shows the pull request merged.
- **Plugin versions.** Kyoube Studio 0.9.1 (an agent on the core's Antigravity shows its harness as
  Antigravity, and the Workspace cards), `kyoube.apps` 0.18.1, `kyoube.files` 0.6.1 and
  `kyoube.license` 0.1.3 (their texts). Each comes up at its new version on the first start, with its
  settings and connections as they were.

### Security

- **Only an owner or admin makes an agent's key, by any route.** Core 2026.1207.0 also makes an agent's
  key when an agent is connected through its headless API (`POST /api/companies/:companyId/agents/connect`)
  and when a CLI sign-in that asked for an agent key is approved
  (`POST /api/cli-auth/challenges/:challengeId/approve`), and asks only `agents:create` there. A new
  standing core patch, `agent-key-connect-admins-only`, refuses both to anyone but the company's owners
  and admins, instance admins and the local board, with the 403 `POST /api/agents/:id/keys` gives
  (`agent_key_admin_required`), before the agent is created or the key is made
  ([SECURITY.md](SECURITY.md#who-can-run-an-agents-tools)).
- **Operators cannot approve a connected app's skill.** From core 2026.1202.0 a skill a connected app
  publishes over MCP is approved or declined on the Skills page, and every agent using the app then
  runs it, its requested tools pre-approved. A new standing core patch,
  `mcp-skill-review-needs-skills-create`, makes both need `skills:create`, which operators do not hold
  ([SECURITY.md](SECURITY.md#who-sets-up-agents)).
- **Need-to-know covers the new core.** In a need-to-know company, a restricted person is refused,
  whole, what core 2026.1207.0 adds that reaches tasks across the company: a task's key-value labels
  (`PATCH /issues/:id/kv-labels`), the experimental Responsibilities, the headless API's task actions
  and company-wide routes, and live events of the new types, which reach them empty. Their Inbox is
  the core's new one, worked out over the items they may see: each view's count, the **For you**
  badge, waiting and snooze, and receipts only of tasks they may see; each of their Inbox requests
  reads the core twice ([SECURITY.md](SECURITY.md#visibility)).
- **From the core.** Links clicked in chat, artifacts, interactions, MCP app views and plugin pages open
  only for `http(s)` or same-origin addresses; tool-call request bodies are kept out of failed-request
  logs; a tool review in an agent chat is approved only by the chat's owner and the people who may
  resolve reviews; and an agent's own connection installs hold on every transport.

### Removed

- **KyoubeAI's Antigravity adapter** (`antigravity_local`, `packages/adapter-antigravity`), with
  `kyoube harness install agy` and `agy` in `kyoube harness list`. Before the core starts, its record
  is removed from the core's `adapter-plugins.json`. An `agy` installed earlier stays in
  `/kyoubeai/.local/bin`, unused.
- **`KYOUBE_NATIVE_RUNNER`.** 1.23 neither reads it nor passes it on, and `./update.sh` lists it as not
  used. An instance that set it to `on` makes new agents on the CLI adapters like any other.

## 1.22.0 - 2026-12-11

KyoubeAI 1.22.0 draws the org chart by who reports to whom and makes the Apps page a store, on the
same core, Paperclip 2026.1117.0.

### Upgrading

- **Nothing to change before you update.** Run `./update.sh`; `./update.sh --rollback` returns to
  1.21.4. The core is unchanged. Kyoube Studio moves to 0.9.0 and `kyoube.apps` to 0.18.0, whose first
  start adds a `category` column and two tables of opens to `kyoube_meta`
  ([Moving to 1.22](docs/upgrading.md#moving-to-122)).

### Changed

- **The org chart shows who reports to whom.** On `/<company>/team`, each team's lead now sits on the
  top edge of the team's box, with the team's tally under their card. Below a manager, the people who
  manage someone branch out sideways in name order, and the people who manage nobody stack in a list
  under their own manager, by state and then name. Every line runs from a manager to one of their own
  people. A folded team keeps its lead's card, with the fold chip under it showing the team's tally, and
  your saved folds still apply. A head's office holds the head's direct reports who manage nobody; it is
  a dashed box named after the head and comes after the teams. Nothing to do on update: this is Studio
  0.9.0, and nothing in the core, your data or your settings changes.
- **The Apps page is a store.** At the top, a "Most used" shelf shows up to three apps people opened
  most in the last 30 days; below it come one shelf per category, alphabetically, then "Other" for apps
  with no category. Chips with counts show one category at a time, and the search box matches an app's
  name, description and category. People who can edit apps also see a "Drafts" shelf of apps never
  published. Each app shows how many times people opened it in the last 30 days: an open counts once per
  person, per app, per hour, and agents never count. An app has one category or none, and it is not part
  of a version, so a change needs no publish. Agents give an app a category when they create it, or
  later with `apps_set_category` (`POST /apps/{slug}/category`), and reuse one the company already uses
  when it fits. Over assistant connections the tool is `kyoubeai_apps_set_category`, and `kyoube doctor`
  now counts 38 KyoubeAI tools. People who can edit apps change a category from the app's ⋯ menu on the
  page. An app that calls outside services keeps the line that names them, now "Connects to stripe
  (read)", and the open app's bar shows the app's icon on its category's colour
  ([docs/apps.md](docs/apps.md#categories-and-opens)). The first start adds a `category` column to
  `kyoube_meta.apps` and the tables `app_open_marks` and `app_open_days` (`0010_app_store.sql`). Opens
  count from the update on, and existing apps sit under Other until given a category. Nothing else to
  do: this is `kyoube.apps` 0.18.0.

## 1.21.4 - 2026-12-10

KyoubeAI 1.21.4 stops agents on Antigravity and pi from being given an old Kyoube skill text next to
the current one after 1.21.3, on the same core, Paperclip 2026.1117.0.

### Upgrading

- **Nothing to change before you update.** Run `./update.sh`; `./update.sh --rollback` returns to
  1.21.3. The core and the plugins are unchanged, and nothing migrates. The first start removes the
  harnesses' links to the old Kyoube skill folders ([Moving to 1.21](docs/upgrading.md#moving-to-121)).

### Fixed

- **Agents see only the current Kyoube skills.** Antigravity and pi keep links to a company's skills in
  a folder of their own (`~/.gemini/config/skills`, `~/.pi/agent/skills`), each named after the skill,
  and remove only a link whose name they still know. When 1.21.3 gave the Kyoube skills installed
  before 1.19 the names a newer install gives them (`plugin-apps-kyoube-data` for Kyoube Data), the
  links under the old names stayed and still pointed at the old text, so an agent on Antigravity or pi
  was given the old Kyoube Data skill next to the current one. At every start, after the Kyoube skills
  install, KyoubeAI now removes a harness's link to a company skill folder that no skill of that
  company uses any more, and logs `removed N old links to skill folders that no skill uses any more`
  with each link. Only links inside KyoubeAI's home are removed, never the folders they point at or
  anything else in the harnesses' folders.

## 1.21.3 - 2026-12-09

KyoubeAI 1.21.3 gives agents the current text of the Kyoube skills on installs made before that text
changed, on the same core, Paperclip 2026.1117.0.

### Upgrading

- **Nothing to change before you update.** Run `./update.sh`; `./update.sh --rollback` returns to
  1.21.2. The core is unchanged; `kyoube.apps` moves to 0.17.2, and nothing migrates. The first start
  brings each company's Kyoube skills up to this release's text, except a text edited in that company
  ([Moving to 1.21](docs/upgrading.md#moving-to-121)).

### Fixed

- **Agents get the current Kyoube skills.** The core installs a plugin's skill in a company once and
  never changes that copy afterwards, so a company made before a Kyoube skill's text changed kept the
  old text: an install from September 2026 still gave agents that month's Kyoube Data skill, less than
  half of today's, without its guidance on read-only SQL and its limits or on how an app task's agent
  finishes. `kyoube.apps` now carries the fingerprint of every text its three skills (Kyoube Data,
  Kyoube Apps, Kyoube Decisions) have had. At every start a company's copy with an older one of those
  texts is reset to the current text through the core's own reset to the plugin's text: the same
  skill, still turned on for the same agents, with the current text as its next version and the old
  text kept in its versions. A copy whose text matches none of them was edited in that company and is
  left as it is. The start log names the skills it brought up to date and the ones it left. A skill
  installed before 1.19 also takes the name a newer install gives it (`plugin-apps-kyoube-data` for
  Kyoube Data); its key does not change, so agents keep it.

## 1.21.2 - 2026-12-09

KyoubeAI 1.21.2 gives agents back the skills that 1.19.0 to 1.21.1 left out of their runs on an
upgraded install, on the same core, Paperclip 2026.1117.0.

### Upgrading

- **Nothing to change before you update.** Run `./update.sh`; `./update.sh --rollback` returns to
  1.21.1. The core and the plugins are unchanged, and nothing migrates. The first start saves a
  version of each skill that has none ([Moving to 1.21](docs/upgrading.md#moving-to-121)).

### Fixed

- **Agents get their skills again on an install upgraded to 1.19 or later.** Core 2026.1117.0 gives
  an agent a skill installed from its catalog, GitHub, skills.sh or a URL only from a saved version of
  the skill, and leaves one that has none out of every run. A skill installed before 1.19 and not
  edited since has none: the core gives such skills a version only when an instance moves to a hosted
  server, never on a Docker update. So from 1.19.0, on an install that had them before, agents ran
  without the Kyoube Data, Kyoube Apps and Kyoube Decisions skills and any skill imported from
  GitHub, though the skills were still turned on for them; an agent that relied on the Data skill to
  reach the company's tables no longer had its instructions. Installs started on 1.19 or later have
  a version of every skill from the start. At every start KyoubeAI now saves a version of each skill
  that lacks one through the core's own "save a version", labelled `Saved by KyoubeAI at start`,
  which keeps the skill's files as they are; agents get the skill from their next run. A skill it
  cannot save is logged and tried again at the next start, and `kyoube doctor` has a new `skill
  versions` line that fails and names any skill still without a version.

## 1.21.1 - 2026-12-09

KyoubeAI 1.21.1 builds the Apps indexes that 1.20.0 to 1.21.0 could not, on the same core,
Paperclip 2026.1117.0.

### Upgrading

- **Nothing to change before you update.** Run `./update.sh`; `./update.sh --rollback` returns to
  1.21.0. The core is unchanged; `kyoube.apps` moves to 0.17.1, and nothing migrates. The first start
  builds the missing indexes in the background, one table at a time, so reads and writes go on
  ([Moving to 1.21](docs/upgrading.md#moving-to-121)).

### Fixed

- **Tables made before 1.20 get their indexes.** Apps builds the `created_at` and `(updated_at, id)`
  indexes an existing table lacks in the background after it starts, and a table's first AI column's
  `(updated_at, id)` index after the column is added. On 1.20.0 to 1.21.0 every such build failed with
  `permission denied for function pg_try_advisory_lock`, logged as `data index not built; it is tried
  again at the next start` at every start: the build took its advisory lock as the company's role,
  and since 1.19.0 the start step that keeps built-in functions from companies' roles leaves advisory
  locks to Apps' login role alone. Tables made on 1.20 or later had their `created_at` index from the
  start. A table without its index reads more slowly once it is large; no data was affected, and
  schema changes went ahead. The build now takes and lets go of its lock as the login role and builds
  as the company's role, which owns the table. The integration tests now run the image's own start
  step on a test database and build both kinds of index there.

## 1.21.0 - 2026-12-08

KyoubeAI 1.21.0 takes agent setup away from the Operator role, on the same core, Paperclip
2026.1117.0: operators give agents work, invite people and use tools, and owners and admins set
agents up.

### Upgrading

- **Make admins of the operators who set up agents before you update.** The first start of 1.21.0
  removes every permission outside the operator role's six from every operator, the eight
  agent-setup permissions among them, once; an owner can give them back to one operator through the
  core's API after the update. Run `./update.sh`; `./update.sh --rollback`
  returns to 1.20.2 and restores the operators' permissions with the rest of the database. The core
  and the plugins are unchanged, so nothing else migrates and `ensure-plugins` upgrades nothing
  ([Moving to 1.21](docs/upgrading.md#moving-to-121)).
- **Revoke the pending agent invitations operators made, before you update or right after.** They
  stay valid until they expire or are revoked; `GET /api/companies/:companyId/invites?state=active`
  lists pending invitations with their `allowedJoinTypes` and sender, and
  `POST /api/invites/:inviteId/revoke` revokes one. Approve an agent's join request only when you
  know who filed it ([Moving to 1.21](docs/upgrading.md#moving-to-121)).

### Security

- **Operators don't set up agents.** Since core 2026.1023.0 (KyoubeAI 1.15) the core's Operator role
  has held eight permissions that set an agent up (`agents:create`, `agents:configure`,
  `skills:create`, `environments:manage`, `tools:admin`, `tools:manage_connections`,
  `tools:manage_profiles` and `tools:manage_runtime`), and the core lets a person set the command an
  agent runs, which runs in the container as the server's user, with `sudo`. Fifteen new standing
  core patches keep the eight from operators, who hold six: `users:invite`, `tasks:assign`,
  `tools:use`, `tools:view_audit`, `audit:view_agent_actions` and `commentary:view`. The operator's
  defaults and invitations, those sent before the update included, leave the eight out; a role change
  to operator removes every permission operators lack, and one to admin or owner gives that role's
  permissions at once. Without the eight the core refuses an operator creating, changing, pausing,
  resuming, terminating or deleting an agent (Studio's **On duty** switch says "Could not pause the
  agent" or "Could not resume the agent"), and connecting accounts for the company or its agents (an
  email inbox among them; their own personal connections stay). Core 2026.1117.0 never checks
  `environments:manage`: environments are for instance admins only. Where the core asked for none of
  them, a 403 refuses an operator deciding an agent's hire (`hire_decision_agent_setup_required`; a
  plugin deciding one for a person gets a plain error), approving an agent's join request
  (`agent_join_agent_setup_required`), creating an invitation that lets an agent join
  (`agent_invite_agent_create_required`, below), a company import that creates agents
  (`import_agent_create_required`, on the full import route and on the safe route
  `POST /api/companies/:companyId/imports/apply`, which a person reaches alike: an import into a new
  company needs an instance admin on both), replaces them (`import_agent_configure_required`) or
  writes company skills, creating or changing company skills, a skill's saved test inputs and
  test-run templates included (both `skill_change_skills_create_required`), and an onboarding seed
  that creates or renames an agent (`onboarding_agent_create_required`). An import sent to the full
  route with `?async=1` is answered with a job at once, so a refusal there shows as a failed import
  job, not a 403. Running a skill's test and reading skills are unchanged. Owners, admins, instance
  admins, the local board and viewers are unchanged, and so are agents, except that an agent holding
  `joins:approve` also needs `agents:create` to approve an agent's join request. A `member`, empty or
  unknown role counts as operator, as in the core. The image build checks every patch is in place,
  and the smoke checks an operator holds the six, is refused creating and changing an agent for the
  missing permission, is refused an agent invitation, which creates none, can change an agent once an
  owner gives `agents:configure` through the core's API, can change it at once when made an admin,
  loses it again when made an operator, and holds the six again after the agent-key check
  ([SECURITY.md](SECURITY.md#who-sets-up-agents)).
- **Operators invite people only.** The core lets anyone holding `users:invite`, operators included,
  create an invitation that lets an agent join, and whoever files the agent's join request through it
  can claim the agent's API key once an owner or admin approves it. From 1.21.0 a person's invitation
  whose `allowedJoinTypes` is `"agent"`, or `"both"`, which the API uses when a request names none,
  needs `agents:create`, on `POST /api/companies/:companyId/invites` and on the OpenClaw invite
  prompt; an operator gets a 403 `agent_invite_agent_create_required` and nothing is created. The
  core's invite page sends `"human"` for people, so inviting people there is unchanged; through the
  API, send `"allowedJoinTypes":"human"`. Owners, admins, instance admins, the local board and agents
  invite agents as before ([SECURITY.md](SECURITY.md#who-sets-up-agents)).
- **An agent that joins through an invitation gets only what its sender could give.** An agent
  invitation carries any permissions its sender names, and the core gives the joining agent all of
  them on approval. From 1.21.0, unless the sender is an owner or admin of the company, an instance
  admin, the local board or no person, the agent gets only the named permissions the sender holds at
  approval, with the defaults every new agent gets; the others are left out without a message and
  the join succeeds. This covers agent invitations operators made before 1.21.0. An invitation an
  agent or a plugin made names no person as its sender, so it gives every permission it names
  ([SECURITY.md](SECURITY.md#who-sets-up-agents)).
- **The first start leaves existing operators the six, once.** It removes every permission outside
  the operator role's six from every person whose membership role is operator, in every company and
  whatever the membership's status, and keeps the six at any scope. Besides the eight, that removes
  owner and admin permissions (`joins:approve`, `users:manage_permissions`) still held by people
  made operators before 1.21. It records that it ran in the core's database (table `kyoube_once`) in
  the same transaction; the log says `[kyoube] operators: removed <rows> permissions outside the
  operator role from <people> people in <companies> companies (once)`. Owners, admins and viewers
  keep theirs. A permission an owner gave an operator before the update is removed too, whichever it
  is; one given after the first start lasts across restarts. If the cleanup fails, nothing changes
  and the server does not start (`KyoubeAI server failed to start` in the log, exit code 1); the next
  start tries again. Going back to an earlier image without `./update.sh --rollback` keeps the
  cleanup's record, so updating again does not rerun it
  ([Moving to 1.21](docs/upgrading.md#moving-to-121)).
- **One operator can still be given agent setup.** Make them an admin, or have an owner give them
  any of the eight with `PATCH /api/companies/:companyId/members/:memberId/permissions`, which
  replaces the person's whole list; the core has no page for one person's permissions. Such a
  permission lasts across restarts, and a later role change to operator removes it
  ([docs/groups.md](docs/groups.md#operators)).
- **What stays.** Anyone who may assign tasks, operators included, can set a project's, a task's or
  an execution workspace's provision, teardown and runtime-service commands, which run on the
  server; anyone who may give an agent work can ask it to run commands; and operators can still
  propose agents (they can file a `hire_agent` approval, and an agent can ask to be hired), which
  owners and admins decide. A `hire_agent` approval can carry any configuration, a `process` command
  included, and an operator can request a revision and resubmit it, so approvers should read what
  they approve. Owners and admins decide only while the company's `requireBoardApprovalForNewAgents`
  setting is on, and any member but a viewer can change it (`PATCH /api/companies/:companyId`), so
  owners should check it. Whoever files an agent's join request can claim the agent's API key once it
  is approved, and a new agent holds the core's defaults for new agents (`agents:configure`,
  `skills:create` and the `tools:manage_*` permissions among them, company-wide) and what its
  invitation names, so approvers should read the permissions an invitation names and know who filed
  the request. Someone an owner gave `agents:create` alone can add company skills by installing a
  team from the core's teams catalogue
  (`POST /api/companies/:companyId/teams/catalog/:catalogId/install`), which asks only
  `agents:create`. With the experimental Dot binding on (`enableOpenAiDot` and `enablePublicMcp`),
  any signed-in member but a viewer can pair a ChatGPT Dot with a Dot runner agent (provider
  `openai_dot`) and revoke the pairing. The core's pages may still show operators
  **New agent** and agent settings; the core refuses the request. Invite people you do not trust with
  the server as viewers ([SECURITY.md](SECURITY.md#who-sets-up-agents)).

## 1.20.2 - 2026-12-07

KyoubeAI 1.20.2 closes the way around 1.20.1 that its notes named, on the same core, Paperclip
2026.1117.0: only an owner or admin of an agent's company, or an instance admin who is a member of
it, can create the agent's API key.

### Upgrading

- **Nothing to change before you update**, unless an operator creates agent API keys for scripts of
  their own: make them an admin, or have an owner create the keys. Run `./update.sh`;
  `./update.sh --rollback` returns to 1.20.1. The core and the plugins are unchanged, so nothing
  migrates and `ensure-plugins` upgrades nothing ([Moving to 1.20](docs/upgrading.md#moving-to-120)).

### Security

- **Only owners and admins create an agent's API key.** The core lets anyone who may manage agents
  (`agents:create`: owners, admins and, by default, operators) create an API key for any agent of
  the company (`POST /api/agents/:id/keys`, the agent page's **Create API Key**), and the key
  authenticates as the agent: on the tool routes 1.20.1 closed to people it runs the agent's tools
  with the agent's data access and connections, whatever the person's groups say. The route is the
  same in cores 2026.916.1, 2026.1023.0 and 2026.1117.0. A new standing core patch,
  `agent-key-admins-only`, refuses a person with a 403 (`agent_key_admin_required`) unless they are
  an owner or admin of the agent's company, an instance admin who is a member of it, or the local
  board. It asks the person's role, since the grants that set an admin apart by default
  (`joins:approve`, and the owner's `users:manage_permissions`) govern other things. Listing and
  revoking keys are unchanged, and keys made before the update keep working until revoked. The image
  build checks the patch is in place, and the smoke checks an operator is refused and left no key
  while the same person made an admin gets one ([SECURITY.md](SECURITY.md#who-can-run-an-agents-tools)).
- **Operators are trusted with the whole instance.** Since core 2026.1023.0 (KyoubeAI
  1.15) operators hold `agents:create` and `agents:configure` by default, and the core lets a person
  set the command an agent runs, or create a `process` agent with one. That command runs in the
  container as the server's user, with `sudo`, and so reaches the database credentials, the board key
  and every company on the instance; the agent's next run also hands it the agent's run token. 1.20.2
  does not change this. Invite people you do not trust that far as viewers. Taking such permissions
  away does not last: each time the server starts, the core gives every member their role's default
  permissions back ([SECURITY.md](SECURITY.md#who-can-run-an-agents-tools)).

## 1.20.1 - 2026-12-07

KyoubeAI 1.20.1 closes one security gap on the same core, Paperclip 2026.1117.0: a person can no
longer run an agent's tools as that agent.

### Upgrading

- **Nothing to change before you update.** Run `./update.sh`; `./update.sh --rollback` returns to
  1.20.0. The core and the plugins are unchanged, so nothing migrates and `ensure-plugins` upgrades
  nothing ([Moving to 1.20](docs/upgrading.md#moving-to-120)).

### Security

- **Only an agent's own run uses its tools.** Two core routes run tools for the agent and run the
  request names: `POST /api/plugins/tools/execute` runs a plugin tool, and
  `POST /api/tool-gateway/sessions` opens a tool session whose token calls every tool the agent may
  use, its connected MCP servers and the GitHub and Slack tools included. For a person the core
  checked only that they were a member but not a viewer and that the agent and run belonged to the
  company (for a session, a run in progress), and the tool then ran as the agent, with its data
  access and connections; groups were not asked. So a member who is not a viewer, an operator whom a
  group keeps away from an agent included, could write that agent's Data tables or call its
  connections with an API request of their own, given the id of one of its runs. Both routes are in
  the cores read for this, those behind 1.2 to 1.5, 1.18 and 1.20. Two new standing core patches,
  `tool-execute-agents-only` and `tool-session-agents-only`, refuse every person on them with a 403
  (`plugin_tool_agent_only`, `tool_session_agent_only`), owners and instance admins included.
  Agents' own calls and sessions are unchanged. The core's UI uses neither route, so nothing a person
  does in the app changes; a script that opened tool sessions with a board API key now gets the 403.
  The image build checks both patches are in place, and the smoke checks an operator and the owner
  are refused on both ([SECURITY.md](SECURITY.md#who-can-run-an-agents-tools)). This also closes the
  residual that let a restricted member call the tools of a hidden task's run. It does not stop a
  person who may manage agents (`agents:create`, which operators hold by default) from creating an
  agent's API key and acting as the agent with it; that stays part of the accepted operator residual
  ([SECURITY.md](SECURITY.md#groups)).

### Fixed

- **Links to the 1.19.0 changelog entry** in `SECURITY.md` and `docs/upgrading.md` follow its new
  date, 2026-12-05.

## 1.20.0 - 2026-12-05

KyoubeAI 1.20.0 makes 1.19.0 faster and steadier on the same core, Paperclip 2026.1117.0. Studio,
Files, Apps and the Terminal read less and wait less, and say what they are still loading; backups
need no download; the image is 288 MB smaller; and the image build now classifies every host under
upstream's domain. The 4 MiB cap on read-only SQL's answer is deferred to a later release:
`sql_select` answers as on 1.19.0, at most 1,000 rows within the statement's 5 seconds, and a cap on
the answer's bytes is planned ([SECURITY.md](SECURITY.md#read-only-sql-known-limits), known limit 10).

### Upgrading

- **Nothing to change before you update.** Run `./update.sh` and read
  [Moving to 1.20](docs/upgrading.md#moving-to-120). The update's own backup, and
  `./update.sh --rollback` to 1.19, still run 1.19.0's `backup.sh` and `restore.sh`, which tar the
  home volume in `alpine:3.20` unless `KYOUBE_BACKUP_IMAGE` names another image. On the first start
  Apps builds the new indexes of existing company tables in the background (below).

### Changed

- **Studio reads less and says what it is still loading.** Home reads the open work (up to 1,000
  tasks) and the newest 50 tasks, where 1.19 read the newest 500, and reads the week's count beside
  them: in a company of 603 tasks its first load took 60 ms instead of 113. A person the core
  filters row by row still gets the newest 500, so their latest updates are as before. While a part
  is loading Home says so ("counting what your team finished this week…", "Checking…" on the **See
  it through** step, "Loading the latest updates…"), with a "Couldn't …, retrying…" line in its place
  when its read failed. Past 1,000 open items it says "1,000+ things need you", and a count whose
  read stopped at its limit shows a `+`. An agent's profile starts its tasks and permissions reads
  together with the agent read, keeps the permissions panel's place with a placeholder while it
  loads, and answers its 15-second poll with one host call instead of six; the permissions panel is
  read when the profile opens and after a change, not on every poll. The org chart pans and zooms
  without drawing its cards again. A hidden tab makes no requests and reads once when it is shown
  again; while reads keep failing Studio polls a quarter as often, waits at most a minute for a
  server's `Retry-After`, and starts again at once on another company.
- **Files lists large folders and backs off.** The Files tab lists at most 2,000 entries of a folder
  and says when there are more; an upload into such a folder still asks before replacing a file that
  is there. A poll that finds the folder unchanged redraws nothing (about 1 ms instead of 140 for
  2,000 entries). While listings keep failing it waits twice as long each time, up to a minute, until
  one succeeds or another folder is opened; in a background tab it lists nothing, and it lists once
  when the tab is shown again. A PNG or JPEG opens with one read instead of two. The core's answer
  about which folders are a project's is kept for 3 seconds and shared by every request about that
  project, so ten reads of one folder ask the core once instead of twenty times. The role,
  need-to-know and folder checks still run on every request, and for up to 3 seconds after a
  project's folder is pointed elsewhere its old folder still opens to people who pass them
  ([SECURITY.md](SECURITY.md#files)). A download limit above 64 MiB is taken as 64 MiB, and the
  settings form says 64 is the most.
- **Apps answers with fewer reads.** A running app's data, decision, connection, task and outcome
  calls read its published version without its page source; `apps.uses`, `connections.status` and
  `tasks.overview` read every app's manifest in one statement; the table list reads every table's
  fields in one statement; a decision over rows reads the call's rows in one statement; and the Data
  access people table takes each person's levels from the groups it has just loaded. In an app's
  task calls, a done task's result text is kept for up to five minutes (for the 200 read most
  recently), keyed by the task's last change and used only once the reader may read the task: a list
  of 20 done tasks read again asks the host for their comments 0 times instead of 20. So a reply
  removed when the core permanently deletes its agent, or a change of the instance's **censor
  username in logs** setting, can take up to five minutes to show there.
- **Company tables are indexed.** Every company table gets an index on `created_at`, which the Data
  page and `data_query` order by, and one on `(updated_at, id)` once it has an AI column, which the
  fill job scans by: on a table of 200,000 rows the Data page's first page took 2 ms instead of 15,
  and a page of the fill scan 3 ms instead of 20. A new table gets them when it is made, and a table's
  first AI column gets its index right after the column is added, built without holding the table.
  On the first start Apps builds those that older tables lack, in the background, one table at a time
  and without blocking writers (`building data indexes`, then `data indexes checked`, in the log); an
  index that cannot be built is tried again at the next start. A schema change on a table whose index
  is being built waits for it, up to 15 seconds (5 in an agent's tool call), and is then refused with
  `conflict` ("an index of table … is still being built; try the change again in a minute"); an
  **Allow once** given for it is not spent, so the same change goes ahead when tried again. A change
  whose table was replaced by another of that name while it waited is refused with `conflict` too,
  and the trash purge leaves a table whose index is still being built after 15 seconds for the next
  purge. A table with an AI column writes about half as much again to Postgres's WAL on each update,
  as measured.
- **Need-to-know decides without waiting.** A role's or a company's task snapshot is reloaded in the
  background from 1.75 seconds while the one in hand still answers, so under steady use no decision
  waits for the database (at the 99th percentile 0.1 ms instead of 23, with a 40 ms read). Nothing
  older than 2 seconds from the start of its read is used, as before
  ([SECURITY.md](SECURITY.md#visibility)).
- **App task watches and downloads.** A watched task is not checked while the app's page is in a
  background tab, and is checked once when the page is shown again. While checks keep failing the
  host waits 10 seconds after two in a row, then 20 and 40, and at most a minute, so a 30-minute watch
  of a failing worker checks 33 times instead of 360 ([docs/app-tasks.md](docs/app-tasks.md#limits)).
  The App SDK moves `kyoube.ui.download`'s bytes to the host instead of copying them again, so a
  32 MiB file reaches the host page in about 39 ms instead of 190, and the app's own buffer is left
  as it was.
- **The Terminal splits large output faster:** a 4 MiB burst becomes the same events in about 8 ms
  instead of 150.
- **Backups need no download.** `scripts/backup.sh` and `scripts/restore.sh` tar the home volume in a
  throwaway container of the app container's own image instead of `alpine:3.20`, so a host with no
  registry access needs nothing extra; `KYOUBE_BACKUP_IMAGE` still names another image, which must
  have `tar` and `gzip`. Both check first that the image can run them, and stop before changing
  anything when it cannot. The container runs as root through `/bin/sh` with only the system
  directories on its `PATH`, so nothing in the home volume's `.local/bin` runs. A backup taken while
  the app runs ends, after its `backup written to` line, with a notice that counts the files that
  changed or were removed while `tar` read them; anything else `tar` reports, such as a file that
  shrank, fails the backup ([docs/operations.md](docs/operations.md#backups)).
- **The image is 288 MB smaller.** Every file copied into `/opt/kyoube` is given to `node` as it is
  copied, instead of by a recursive `chown` that copied them all into a layer of its own; owners,
  modes and contents are unchanged.
- **`kyoube harness list` and `kyoube doctor` are quicker:** the harness probes run at once (about
  0.9 s instead of 1.7 in the image), with the same output in the same order.
- **An unclaimed instance logs its wait once.** `kyoube ensure-plugins --watch` logs "kyoube: no
  board API key yet. …" once, not every minute, and again only after a pass that failed; failures are
  still logged every time.
- **For whoever bumps the core: the brand transform's verification is stricter.** It reads every
  `paperclip.ing` host in the core image, and a host on neither its allowlist (upstream references no
  user is shown) nor its known residuals fails the build, so each new one must be classified at the
  bump. A text file that sniffs as binary now fails the build instead of being skipped, and
  verification is the command line's default (`--no-verify` turns it off). The core's GitHub URL is
  rewritten only up to a boundary, so upstream's other repositories keep their URLs, and in code
  files `[paperclip]` is rewritten only inside strings and comments. Four brand leaks are left as
  upstream ships them, pending the owner's decision, and the build lists each as a known residual:
  agents' commits authored `KyoubeAI <noreply@paperclip.ing>` when the agent has no connected GitHub
  identity and the repository sets none; the workspace sync's own commits, authored the same way; the
  core skill's instruction to add a `Co-Authored-By: KyoubeAI <noreply@paperclip.ing>` line to each
  commit; and the core skill sending agents to `doc/CLI.md`, whose recommended installation runs
  upstream's installer from `paperclip.ing`
  ([docs/branding.md](docs/branding.md#brand-leaks-left-in-place-owner-decision-pending)).
- **For whoever bumps the core: the build checks the core's database handles.** It fails with
  `visibility handle check:` when the core's database, transaction or savepoint handles change shape,
  which need-to-know's background reload tells apart
  ([docs/upgrading.md](docs/upgrading.md#what-can-break)).
- **For contributors: the smoke and the browser checks.** The smoke times every section and ends on
  one line, `smoke passed in N s; skipped: …`, naming every part it skipped, and a failure names the
  line and the section. With `KYOUBE_SMOKE_REQUIRE_LICENSE=1`, which CI sets except on pull requests
  from forks and Dependabot and the weekly upstream run always sets, it fails where it would skip a
  licensed part. A signal (SIGINT, SIGTERM, SIGHUP, SIGPIPE) takes the failure path with one teardown,
  and `SMOKE_SKIP_LEGACY=1` skips the two 0.1.x rehearsals in a local run (refused on CI). The
  Chrome-driven checks share `scripts/lib/check-kit.mjs`, fail within seconds when Chrome goes away,
  and fail (exit 2) on CI without Chrome; their command lines and output are otherwise unchanged.
- **For contributors: `packages/plugin-kit`.** The helpers the plugins had copied (role reads, the
  rules token, action parameters, bridge errors, small UI hooks) and the project-folder rule the Files
  tab and `kyoube doctor` both apply live once in `@kyoube/plugin-kit`, which each plugin and the
  `kyoube` CLI bundle; nothing loads it at run time.
- **For contributors: the Apps plugin's structure.** It registers its actions per domain
  (`register*Actions` in `data/actions.ts`, `apps/actions.ts` and their siblings), answers every REST
  route through one `handleRoute` and every app bridge call through one helper, and derives its REST
  bodies and the Data page's parameters from the data tools' own schemas. Its UI bundle is minified,
  about a fifth smaller. The Antigravity adapter is split into modules, with no change to the
  environment it gives `agy`.
- Plugin versions: `kyoube.apps` 0.17.0, `kyoube.files` 0.6.0, `kyoube.studio` 0.8.0 and
  `kyoube.terminal` 0.3.0, and, with internal changes only, `kyoube.agent-rules` 0.3.4,
  `kyoube.license` 0.1.2 and `kyoube.notify` 0.3.1. The Antigravity adapter is 0.1.3. The core is
  unchanged.

### Fixed

- **Studio's Home missed old work in a busy company.** It read only the newest 500 tasks, so in a
  company of more than 500 a task untouched for long, a blocked one among them, fell out of **Needs
  you** and the counts (25 of Home's figures were wrong in a company of 603 tasks). It now reads every
  open task, up to 1,000.
- **An app's toast, `openApp` or task watch that failed in the host** got no answer, so the app's
  call hung until the SDK's 30-second timeout; the app now gets the error.
- **The Data page refuses a malformed parameter** as `invalid`, naming it, where its actions and
  reads failed with an internal error. The REST data routes refuse a bad name with the schema's
  wording, and `indexes.create` with an empty field name answers 400 instead of 404. The page's
  `data.rows` read now honours `fields`, and more than 500 ids answer `invalid` (400) instead of
  `limit` (413); the page sends neither today.
- **An interrupted backup cleans up.** Stopped (INT, TERM or HUP) while it archives the home volume,
  `backup.sh` stops its `tar` container, removes the partial `kyoubeai-home.tgz` and exits with 130,
  143 or 129; the container used to keep running and the partial file to stay.
- **A restore puts back the owners of symbolic links**, which the old default image's BusyBox `tar`
  left to root.
- **Antigravity's model list searches the same `PATH` as its runs:** with no server `PATH` it uses
  the same long default, and with an empty one it no longer adds the current folder.

## 1.19.0 - 2026-12-05

KyoubeAI moves to Paperclip core 2026.1117.0. Going back to 1.18 from here means restoring a backup
from before the update. It closes four security gaps of earlier releases: what the read-only SQL
tool could reach, who may delete a company, where feedback votes went, and what need-to-know hides.

### Security

- **Read-only SQL could leave its company.** In every release from 1.0.0 to 1.18.2, a statement
  sent to the read-only SQL tool (an agent's `data_sql_select`, the plugin's `POST /sql` route, and
  since 1.17.0 an assistant connection's `kyoubeai_data_sql_select`) ran on the plugin's shared pool
  as its login role `kyoube`, under `SET LOCAL ROLE`. The validator was the only boundary, so anyone
  allowed to read one company's data through the tool could do, through a statement that got past
  it, at worst anything `kyoube` can do in the Apps database. Three ways past it are known; they are
  examples, and there may have been others:
  - **Function-call notation, with no trick at all.** Postgres reads `q.name`, where `q` is a table,
    subquery or function in FROM and `name` is not one of its columns, as the function call
    `name(q)`. The validator took every such name for a column, so its function allowlist never
    applied to it: a statement it accepted as written could call any function that takes one
    argument (`select g.pg_sleep from generate_series(1, 1) g` waits a second). One of them,
    `ts_stat`, runs the SQL text it is given, which the validator never saw. That SQL could switch
    with `set_config('role', …)` to any other company's role, or to none, which is `kyoube`, and so
    read every company's tables and all of the plugin's metadata in `kyoube_meta`. It could change
    nothing: the transaction stayed read-only. It could also wait out the 5-second timeout, read the
    server's settings and catalog names, send a `NOTIFY`, write a WAL message, end the plugin's own
    database connections (and with them other calls in flight), and leave an advisory lock, a role or
    a setting on the plugin's pooled connection after the call. Such a leftover made the plugin's
    own later work on that connection fail until the connection closed. This was tried against
    1.0.0's and 1.18.3's code on Postgres 16 and 17.
  - **A nested block comment**, which the validator's parser and Postgres read differently, hid SQL
    from the validator. From inside the statement, `set_config('role', …)` switched roles as above;
    and a hidden `COMMIT` ended the read-only transaction (without parameters the statement went in
    one simple-protocol message), so what came after it ran as that role.
  - **A quoted name with a space at either end**, which the validator's parser trims and Postgres
    keeps. `with " pg_class" as (select 1 as x) select relname from pg_class`, which the validators
    of 1.0.0 and 1.18.2 accept, reads Postgres's own `pg_class`, not the CTE. So a statement could
    read any catalog relation open to the company's role: other companies' table and column names,
    the choices of their select fields, row counts and activity counters, role and schema names,
    other sessions' user names and the server's settings. It could read no company's rows.

  So such a caller could read every company's tables and all of `kyoube_meta`: every company's apps
  and their source, tables and fields, data grants, groups and their members, visibility settings,
  AI-column and decision records, app tasks and the audit. Through a comment they could also change,
  add or drop any of it, every company's rows and tables included. Such changes wrote no audit row,
  and the group and visibility rows are what the plugin compiles the core's need-to-know policy from
  when it next writes it. The login role may create roles; it is not a superuser. Out of reach were
  the core's own database (no `CONNECT`, no extension to reach it), server files and superuser
  rights; the Apps database holds no credentials (connection keys are core secrets). For an agent
  with a shell in the container this added nothing it could not already do
  ([SECURITY.md](SECURITY.md#terminal)). It mattered for people (by default every company member,
  viewers included, holds the read level the tool needs, and can call the route signed in), for
  assistant connections, and for agents without a shell. Apps cannot call it.

  1.19.0 puts two more layers around the validator and narrows the validator.
  - **The reader role.** The statement now runs in a session of the company's own reader role,
    `kyoube_r_<hex>`, which can take no role but the company's, in the extended protocol.
  - **Row data and `kyoube_meta` stay in the caller's company by construction of that layer,
    whatever the validator misses.** What that layer does not protect is the database catalog
    (other companies' table and column names, select choices, counts and activity counters, role and
    schema names, settings) and, without the start step below, the functions it revokes. Those are
    guarded by the validator and by Postgres's own reading of the statement, below.
  - **The validator.** It is a positive definition of the statements it accepts, tested by a
    differential comparison with Postgres; it is not a proof. Five reviews of 1.19.0 before its
    release each found a way past it; each was closed, and the reader role kept every one of them
    to the company's rows. It now accepts only a small set of
    SQL's lexical forms: no comments, no dollar quoting, no `E''`, `U&''`, `B''`, `X''` or `N''`
    strings, no two strings joined across a line break, no control characters and no character
    outside ASCII except inside quoted strings; put such text in a `$n` parameter.
  - **Names, numbers and casts.** A name must be plain, or quoted printable ASCII with no `"`, no
    `*` and no space at either end, at most 63 characters. A number must be decimal digits. A cast
    must be to `text`, `varchar`, `char`, the integer, `numeric` and floating-point types,
    `boolean`, `date`, `time`, `timetz`, `timestamp`, `timestamptz`, `interval`, `json`, `jsonb`,
    `uuid`, `bytea` or their `[]` arrays.
  - **Qualified names.** The validator accepts `q.name` only when it can show that `name` is a
    column of what `q` names, against the columns as they stand in the reader's own transaction,
    with the tables locked against a schema change. Give a subquery's computed column or a function
    in FROM a name (`(select count(*) as n from deals) q`, `generate_series(1, 3) as g(n)`) and use
    that. It also refuses `system_user`.
  - **A function in FROM needs an alias.** `from generate_series(1, 3)` is refused; write
    `from generate_series(1, 3) as g`. Postgres names a function in FROM without an alias itself,
    and not always as it is written (`trim(…)` is called `btrim`).
  - **Value words.** The fifteen words Postgres reads as a value of its own (`current_date`,
    `user`, `current_schema`, `true` and the rest) may not name a WITH query, an alias, a column
    alias or an entry of an alias's column list, quoted or not. A company table or field named
    `current_schema`, `current_catalog` or `system_user` must be written in double quotes
    ([docs/upgrading.md](docs/upgrading.md)).
  - **The start step.** A new start step, `kyoube harden-apps-db`, revokes from PUBLIC in the Apps
    database the 72 built-in functions a statement has no use for (`set_config`, `query_to_xml`,
    `ts_stat`, `pg_sleep`, the advisory locks and more). It also removes every reader's password,
    which the plugin sets again at the company's next call.
  - **Postgres's own reading.** Before a statement runs, Postgres analyses it in the reader's
    session, and the plugin refuses it unless every table, function, operator, type and collation
    Postgres says it refers to is on the validator's own lists. So the catalog no longer rests on
    the validator alone: with the validator switched off in a test, every attack of the five
    reviews that reaches anything off the lists is refused before it runs, on Postgres 16 and 17.
    The check adds 4 to 8 ms a call and needs Postgres 16 or 17; on another major version every
    `sql_select` call answers `disabled` and doctor's line fails
    ([docs/upgrading.md](docs/upgrading.md#a-new-postgres-major-version)). Of what the validator
    accepts it is known to refuse the system columns `ctid`, `xmin`, `xmax`, `cmin`, `cmax` and
    `tableoid`; over the test suite's statements it refuses nothing else, and anything else it
    would refuse is refused and logged, not run. Each call now uses two transaction ids, and a
    Postgres that logs data definition statements (`log_statement = ddl`) now logs each statement's
    text, though not its `$n` parameters' values
    ([docs/operations.md](docs/operations.md#what-reaches-the-databases-log)).
  - **A bound on a statement's size.** A statement may hold 50 FROM items at most, and its joins
    and select lists may spread over 6,000 columns at most (every JOIN counts the columns of what
    it joins): Postgres's analysed form of a chain of joins grows with the square of its length,
    and 650 tables joined were half a gigabyte of it. Ten tables of a hundred columns joined pass.
    `a.*` counts the whole of the widest item called `a` in sight, wherever it stands (in a row of
    VALUES, `ROW()`, a function's arguments, a subquery in FROM). And Postgres copies the left of
    `BETWEEN`, and of `IN` once for each item, before it analyses it, where nothing stops it (its
    statement timeout is checked only once the tree is built): `BETWEEN` nested 22 deep, 593
    characters, held a database backend for 10.5 seconds and 8.9 GB. So the validator also counts
    the statement's *expanded size*, an upper bound on what Postgres builds, with each operand of
    each form it admits at the number of times Postgres builds it, as measured on 16 and 17, and
    refuses a statement over 1.5 MB, naming `BETWEEN` or `IN` when their copies put it over; the
    realistic statements of the test suite count 24 kB at most. Of everything the validator admits
    in the tests' sweeps (7,920 statements on each of Postgres 16 and 17: 3,000 at random over
    Postgres's scoping rules, half with expressions drawn from the admitted forms and nested in their
    own copied operands, and 3,000 that also compose windows, `FILTER`, aggregate `ORDER BY`,
    `GROUP BY`, `HAVING`, `ORDER BY`, `DISTINCT ON`, `OFFSET` and computed columns of subqueries and
    WITH queries named several times), Postgres stores 1.03 MB of tree at most and never more than 79
    per cent of the expanded size, writes 0.35 MB of log, analyses in 25 ms and grows its backend by
    4.8 MB at most. The plugin
    also reads that form only within 1 MB, and gives Postgres one second for each step once it has
    built it ([docs/operations.md](docs/operations.md#how-large-a-statement-may-be)).
  - **What the planner makes of a statement is counted too.** Postgres plans a statement after its
    analysis, and no timeout, cancel or `pg_terminate_backend` interrupts planning either. The
    planner pulls a subquery in FROM or a WITH query named once up into the level above, copying a
    computed column wherever that level names it: 836 characters of subqueries nested 20 deep, each
    naming its column twice, took 15 to 19 seconds and 8.5 to 9.0 GB on 16 and 17 at Postgres's
    defaults, most of it in the JIT compiler, which the reader now turns off (17.3 GB 21 deep). It copies a level's conditions into every subquery and `UNION ALL` branch below it, and
    works out calls of constants, keeping every value until it is done: `length(''::char(10485760))`
    200 times took a backend to 1.98 GB. The expanded size now counts every subquery and WITH query
    as pulled up (k names a level count k^n over n levels), each condition once for every copy, and
    each constant at the size its function or type makes from the arguments written; a test holds
    every function on the lists to such a rule and checks on 16 and 17 that Postgres makes no larger
    value, and a length, count or width given as a constant must be written as a number. The
    validator also refuses a chain of equalities over 8 tables, subqueries and WITH queries
    (`a.id = b.id and c.id = b.id …`, EXISTS and IN subqueries included: over 11 tables with their
    primary key it planned in 720 MB) and more than 300 columns compared for equality between them
    (`ROW(a.*) = ROW(b.*)` over tables of 1,000 columns: 1.1 s), and the reader plans with merge
    joins off and the genetic join search from 8 tables at its lowest effort. Every place the
    planner was found to copy or grow a statement is measured on 16 and 17 in
    `tests/integration/sql-planner-measured.spec.ts`; admitted statements planned in 104 ms and
    26 MB at most. Each refusal says what to change, and the `kyoube-data` skill says how to
    shorten ([docs/operations.md](docs/operations.md#how-large-a-statement-may-be)).
  - **A memory cap on the database.** The `db` service caps each Postgres process at 2 GiB of private
    memory (`ulimits: data:`; the shared buffers are shared memory and not counted). A statement
    that would take its backend past it fails with `out of memory` and ends its own transaction; the
    server, the postmaster and the other sessions carry on. Of the statements above, sent past the
    count on 16 and 17, the 21-deep subqueries and `BETWEEN` nested 22 deep end that way, and the
    20-deep subqueries (with the JIT compiler off, as the reader runs them) and the 200 constants
    fit under the cap and finish in 1.7 to 2.5 seconds. It is 2 GiB, not 1, because the core's
    company import writes a text value of up to about 537 MB into one row; Postgres needs about four
    times a value to write it and six to restore it, so at 1 GiB nothing over 250 MB could be
    written and nothing over 170 MB restored. Ordinary work stays far below the cap: the Apps
    integration suite took no backend past 85 MB, and the operator's own work at Postgres's defaults
    (dump and restore of 2,500 tables, index builds, vacuum, sorts and hashes) no process past 70 MB.
    The cap holds `backup.sh`'s and `restore.sh`'s `pg_dump`, `pg_dumpall`, `pg_restore` and `psql`
    too: at 2 GiB a single value over about 530 MB cannot be written, and one over about 350 MB,
    such as a task document a company import brought, cannot be restored until the cap is raised in
    `docker-compose.override.yml` ([docs/operations.md](docs/operations.md#resource-limits)).
  - **A budget for what checking a company's statements may write.** Postgres writes the form it
    stores for a statement to its write-ahead log before the check rolls it back. Each check is now
    reserved, before it runs, what its expanded size allows, and charged after to its company what
    it made Postgres write, from the size Postgres stored; a company has one check at a time, and
    one whose charges and reservations come to 16 MB in a minute has its further calls answered
    `provider_unavailable` until the minute frees. With the statements the validator admits that
    holds a company to 16 MB of log in any minute (N companies to N times that), as tested with one
    company and with three; a statement it counted short adds at most one check's worth, about
    13.5 MB. A review's flood wrote 235 MB in 10 seconds before; it writes 14.7 MB. A realistic
    statement is charged 11 to 17 kB
    ([docs/operations.md](docs/operations.md#what-one-companys-checks-may-write)).
  - **A bound on a statement's text, and the parser off the event loop.** The validator's parser
    is not linear: in every earlier release one statement of 1.7 kB that it accepted (a list of
    800 inside a subquery in a comparison) kept the plugin from every company's calls for 13
    seconds and took 2.4 GB, and 3.2 kB exhausted its memory. A statement may now hold 2,500 words
    and symbols, 1,000 items in the lists of one level, brackets 64 deep, 64 set operations, and
    100 commas in all at the own level of subqueries inside conditions and expressions; over any
    of these it is refused before it is parsed, saying what to shorten. It is parsed once (it was
    parsed five times), and the whole validator (the parse, its rules, the count of its shape) runs
    in a thread of its own with one second and 96 MB; a statement it cannot read in that is answered
    `invalid` (`… could not read the statement within 1000 ms and gave up. It is too involved for
    sql_select …`, or `within 96 MB of memory`). A company that sends such statements is kept to one
    of the two threads for a minute, so with one to four of them another company's calls took 1 ms
    at the median and 1.15 s at most, and none was answered busy. A thread that cannot start is
    logged once and tried again after a pause of 1 to 30 seconds. The realistic statements of the
    test suite use 76 words and symbols at most.
  - **One deadline for a call.** A call now has 9 seconds in all when an agent's tool call is
    waiting (the core's tool gateway answers after 10) and 25 otherwise (the core waits 30),
    whatever it waits for: a session, a login, a table being changed, the check or the statement.
    The time counts from when the plugin takes the call up, before it reads the statement. What
    the plugin's own process does for one statement keeps it from other calls for 3.8 ms at most
    reading the statement (over a sweep that nests every construct that can nest to past the
    bounds) and up to 41 to 46 ms checking Postgres's analysis of a tree of about 1 MB (a review's
    runs; 17 to 19 ms in the fourth round's); tests hold each to 50 ms.
    Before, each step had a limit of its own, and a call the core had given up on could still take a
    session and run. A call that runs out of time, or cannot reach the database, answers
    `provider_unavailable`, to retry. At the deadline the plugin asks Postgres to cancel the
    statement, and since Postgres does not stop planning for that, the call keeps its session slot,
    and its company its turn, until Postgres has ended its backend (60 seconds at most, watched on a
    connection of its own), charged to the company at 32 MB a second of its budget; before, a
    company's calls past their deadline left up to 8 backends running untracked.

  [SECURITY.md](SECURITY.md#data) says what each layer rests on and what remains. `kyoube doctor`
  gains an **apps sql isolation** line, which fails until all of it is in place.
  Read-only SQL's known limits, as measured, are listed in [SECURITY.md](SECURITY.md#read-only-sql-known-limits).

  **What to do:** update, and consider what may have been read or changed by any member, agent or
  assistant connection you do not fully trust: with one company too, a caller with read access could
  change its rows, data grants, groups and visibility settings. Nothing in KyoubeAI records a
  `sql_select` call: it writes no audit row and logs no statement text. Postgres's own log
  (`docker compose logs db`) holds by default the text of a statement that failed with an error, not
  of one that succeeded, and the core may keep an agent's tool calls, with their arguments, in that
  agent's run transcript. Look there for any of these:
  - a function's name after a dot (`s.ts_stat`, `g.pg_sleep`);
  - `set_config` anywhere;
  - a comment;
  - a quoted name that begins or ends with a space (`" pg_class"`).

  A backup from before you suspect a use is what to compare `kyoube_meta` and the companies' tables
  against.
- **Deleting a company needs owner-level rights.** Every release before 1.19.0 lets any member of a
  company who is not a viewer, operators included, delete the whole company for good through the API
  (`DELETE /api/companies/:companyId`), and the Organizations page offers them **Delete
  Organization**. Deletion removes its tasks, comments, documents, projects, agents, secrets,
  memberships, costs and activity log and leaves its Apps data behind, orphaned; only restoring a
  backup of the whole instance brings the company back. A new standing core patch,
  `company-delete-owner-only`, refuses it with a 403 (`company_delete_admin_required`) unless the
  person holds `users:manage_permissions` in that company (owners by default; an owner can give it
  to anyone) or is an instance admin who is a member of it. A company admin (the Admin role) without
  that grant is refused too. The Organizations page still offers them the button and shows nothing
  when the deletion is refused. Archiving a company and changing its settings are unchanged. The
  rule holds for the route only: an admin with the Terminal, or an operator acting through an agent,
  can still remove a company outside it ([SECURITY.md](SECURITY.md#who-can-delete-a-company)).
- **Feedback votes stay on the instance.** In every release from 1.0.0 to 1.18.2, a Helpful or Needs
  work vote on an agent's output could be uploaded to the upstream core's vendor, at
  `telemetry.paperclip.ing/feedback-traces`. This was read in the released images of 1.2.0 to 1.18.2
  except 1.7.0 and 1.17.0; 1.0.0, 1.1.0, 1.7.0 and 1.17.0 were not checked in an image, and
  each pins one of the cores read. The upload carried the task's title and context, the agent's
  name, instructions and skills, and the run's full log and harness session transcript; the core
  redacts only text shaped like a secret, an email address or a phone number. `DO_NOT_TRACK` did not
  stop it. The first vote opened a dialog saying voted outputs would be "shared with KyoubeAI Labs",
  though KyoubeAI never received anything. The first person to answer, any member but a viewer, set
  the preference for the whole instance; after "Always allow" every vote by anyone was uploaded. The
  experimental Conference Room (Board chat) asked on every vote. Three new standing core patches
  (`feedback-share-off-*`) save votes locally only: nothing is queued or sent whatever the stored
  preference, a vote an earlier version queued is never sent, and the dialog no longer opens. The
  image sets the preference's default to "not allowed" and hides the setting. `kyoube doctor` has a
  `feedback sharing` line. It warns when this instance had stored "allowed" or the core's records
  show votes uploaded (it gives the count as a floor: deleting a task deletes its record); then
  treat those runs as disclosed and rotate any secret that appeared in them
  ([SECURITY.md](SECURITY.md#feedback-votes-stay-on-the-instance)).
- **Need-to-know reaches the rest of the core.** In 1.13.0 to 1.18.2, a person a need-to-know
  company restricts (an operator or viewer in no group that sees everything) could read content of
  tasks hidden from them through core pages and routes that need-to-know did not reach, among them:
  the Inbox (items of hidden tasks, with their titles); agents' decisions (each one's text, options
  and target tasks); decision training and its export (each example's full snapshot of its task,
  comments included); the company's feedback traces (with their tasks' identifiers and titles); chat
  endpoint pages, with their conversations, linked tasks and GitHub reviews; the company export
  (every task) and the import preview (hidden projects by name); routines, with their tasks'
  identifiers and titles; approvals, decided or commented on by id; status cards and summaries
  (experimental, off by default: agent-written summaries of tasks and projects); an agent's task
  sessions; skill test runs (their harness tasks' documents and output); environment leases (a run's
  project folder, repository and a branch named after its task); browsing and scanning project
  folders on the Skills page (the folders and file names of any project's workspace, and the
  `SKILL.md` files a scan finds there and imports as company skills); member profile
  pages (a member's latest tasks and activity); and, in Apps, the tasks an app started, with the
  agent's reply. Some of these also let them act on hidden work: change or run a routine, decide an
  approval, overwrite hidden projects with an import, publish a hidden task's comment to a chat, or
  send an email from any task, with its attachments, out of the instance.
- **What a restricted person no longer gets.** Refused whole, their own work's included: Routines
  and every routine (a built-in agent's too); approvals, by id too; status cards; summaries; the
  company's list of agent decisions; an agent's proposal to archive Inbox items; chat endpoint pages
  and every change under a chat endpoint; the company export, and an import into their company or
  its preview; decision training and its export; the company's feedback traces; member profile
  pages, their own too; an agent's runtime state and task sessions, resetting its session, and the
  assigned agent's rate limits on a task; sending email from a task; browsing and scanning project
  folders on the Skills page; installing a team from the catalogue and its preview; secret proposals
  and where a secret is used; accounting; skill test runs; and an environment's leases. Refused when
  a hidden task is involved: one decision that comes from or acts on a hidden task; triage, keep,
  archive and queue actions on a decision aimed at one; a feedback trace of one; answering a run's
  runtime request when the run worked for one; and one environment lease whose task is hidden or
  which has no task. Refused too, though new in core 2026.1117.0: the Inbox history, Commentary and
  Grok binding pages, the decision receipts of their own chats, and, for an operator, changing the
  observability export. Filtered per item: the Inbox (its list, counts, badge and pages hold only
  the items whose tasks they may see) and, in Apps, an app's task list, task read, cancel and watch,
  and the assistant's app task tools, which answer only about the tasks they may read
  ([docs/groups.md](docs/groups.md#visibility)).
- **What to do.** If a company is need-to-know, check who is restricted and whether they relied on
  any of this; routines and approvals are the ones people notice. Put anyone who needs them in a
  group that sees everything. Keep the Terminal's allowed roles at owner and admin (its default),
  and know which agents with shell access restricted people can give work to: such an agent reaches
  every project folder and the database, and need-to-know covers agents through the API only. The
  gaps that remain are listed in [SECURITY.md](SECURITY.md#visibility), among them: a restricted
  person who can give work to an agent with shell access can have it read hidden work; an operator
  who holds the id of a hidden task's tool action request can approve or decline it and read its
  arguments; an operator who has the id of a hidden task's execution workspace can start or stop its
  services or run a runtime command in it; a member can start a tool-gateway session for an active
  run whose id they know, and call its tools; an app's "25 open tasks" refusal counts other people's
  open tasks; any member can read a plugin's own logs (KyoubeAI's plugins write nothing there); and
  a few answers carry hidden tasks' ids.

### Upgrading

- **1.19.0 is a rollback floor.** On the first start the core runs 118 database migrations
  (0334–0451). Once the server is up it copies the files of each skill version that did not come with
  the core into its file storage in the home volume, checks them, and empties them in the database;
  the core's bundled skills keep theirs there, and so does each skill's current text. 1.18.2 still
  starts on that data, with skill versions that have no files. `./update.sh --rollback` still returns to 1.18, because it restores the backup
  the update took; it stops before changing anything only when that backup was itself written by
  1.19.0 or later. 1.19's `update.sh` and `restore.sh` name the skill packages when they refuse an
  older release or a newer backup. After a rollback to 1.18.2 the scripts are 1.18.2's, and its
  `restore.sh` checks no version: never restore a backup taken on 1.19 there; update to 1.19 again
  first. Read [docs/upgrading.md](docs/upgrading.md#moving-to-119) before you update.
- **The first start takes a few seconds to a few minutes**, depending on how much the instance holds,
  and the healthcheck's 600-second start period stands. An update from 1.18.2 still runs 1.18.2's
  script, which waits 300 seconds and backs up with the app running.
- **The database container is recreated once.** Its new memory cap (`ulimits: data:` on `db`, see
  Security) changes the service, so the `docker compose up -d` that starts 1.19 stops Postgres and
  starts it again on the same volume, a few seconds, after the backup. To give it more, set
  `ulimits: data:` under `db` in an untracked `docker-compose.override.yml`
  ([docs/upgrading.md](docs/upgrading.md#moving-to-119)).
- **People are put on the Classic layout once.** The core's new default is its Coordinator
  workspace. The theme and the Studio sidebar are built for the Classic layout; Coordinator works but
  is not restyled and shows no Team, Build group or Workspace link. The new `kyoube layout --watch`
  loop sets each person's **Classic workspace** preference once, the first time it sees them, and
  their own later choice stands. `KYOUBE_CLASSIC_LAYOUT=off` turns it off
  ([docs/operations.md](docs/operations.md#the-classic-layout-is-the-default)).
- **Finished tasks' worktrees are removed after 1 day (from the core; was 7)**, once their work is
  merged and they hold no uncommitted or untracked files. Files Git ignores go with them, and
  dependency and build folders go an hour after the task tree finishes. A project's own folder is
  never touched. `PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS=7` in `.env` keeps the old timing
  ([docs/operations.md](docs/operations.md#cleaning-up-finished-tasks-workspaces)).
- **Permissions to review (from the core).** Migration 0423 gives `agents:read` to the existing
  agents that are active members, past setup and approval, not terminated and on the standard trust
  preset (not the core's built-in agents, nor one under a low-trust review, a trust boundary or a
  scoped `agents:configure` or `agents:suggest-changes` grant), so they can read other agents'
  configuration, skills and instructions; remove it from any agent that should not. Every person, viewers included, holds `commentary:view` (Audit →
  Commentary), except an operator or viewer whom a need-to-know company restricts, who is refused it
  ([docs/groups.md](docs/groups.md#visibility)). On 1.18 the core let a CEO agent create agents
  whatever its **Can create new agents** switch said; 1.19 honours the switch for a CEO once it is
  turned off on 1.19, and a CEO whose switch was off before shows it as on. Turn it off again for a
  CEO that should not hire (the agent's page, **Permissions / Trust** → **Capabilities**).
- **The core's new Google Workspace connector is off (from the core).** It connects Gmail, Drive,
  Docs, Sheets, Slides and Calendar with one Google account, and while **Google Workspace connector
  (KyoubeAI)** under Settings → Experimental is off, the core neither sets up nor runs a connection
  made with it. 1.18 did not have it; the per-service Google connectors a 1.18 connection uses are
  not covered by the switch (that they run on 1.19 as before was not tried).

### Changed

- The core is Paperclip 2026.1117.0 (was 2026.1023.0, crossing 2026.1106.0), with the plugin SDK
  pinned to match. The server still starts from `server/dist/index.js`, not from upstream's new
  precompiled `server/dist-runtime` bundle, and the image build fails if that changes.
- **New agents use the CLI adapters.** At the first start, before the server, the
  container turns the core's native agent runner (`paperclip_runner`) off once, in the core's own
  `adapter-settings.json`, and records that it did; an instance admin can turn it on under Settings →
  Adapters, and `KYOUBE_NATIVE_RUNNER=on` keeps KyoubeAI from turning it off. Without this the core
  picked the runner or the CLI for a new Claude or Codex agent (and on x64 a Pi, OpenCode or Grok
  one) by a one-second race at start, and a runner agent did not start in
  this image when tried (arm64) ([docs/operations.md](docs/operations.md#new-agents-use-the-cli-adapters)).
- **Native agents report through the core (from the core).** An agent on the core's native runner
  finishes with `paperclip_finish` and reports a blocker with `paperclip_block`; the core refuses a
  status change it makes itself (`409 native_run_status_reported_by_finish`). The working-rules block
  is v3 and says so, and it replaces the v2 block in every agent's instructions on the first start.
  App tasks and the Kyoube Data skill say the same. A native agent waiting for another agent's answer
  leaves its task in progress, where 1.18 showed in review. The rules also tell an agent never to
  split a subtask again: the core now puts a subtask's subtask beside it.
- **Notify announces review requests.** When a native agent hands work over for review, the core
  raises a **Review requested** card, and notify sends the task's responsible person "<agent>: ready
  for your review", once. A task that a native agent finishes or blocks is announced once.
- **The server exits when it loses the database while working (from the core).** After a minute of
  failed lease renewals while it holds work, the server exits and Docker starts it again; a server
  with nothing running waits for the database instead (the only case tried; the exit is as the core's
  code reads). `PAPERCLIP_CONTROLLER_INSTANCE_LEASE=off` turns the exit off
  ([docs/operations.md](docs/operations.md#when-the-database-goes-away)).
- **What people see (from the core).** Enter sends a task reply or a new task, and Shift+Enter adds a
  line; **Command/Ctrl+Enter to Submit** under Settings → Experimental brings back the old keys. Task
  lists hide the tasks agents and automation created, app tasks included, until **Show agent-created
  tasks** is on; the app's link still opens them. The Inbox's **Mine** keeps only the tasks you
  created, are assigned, commented on or have an open request on; in a need-to-know company, the
  Inbox of a person it restricts holds only items about tasks they may see. Chat is always on and has
  its own sidebar link. A subtask no longer takes over its parent's task workspace: where each task
  gets its own Git worktree, the subtask gets its own instead of its parent's checkout, and where
  tasks work in the project's folder itself, it works there too.
- **Files added in the New task dialog** are still the task's first message, as in 1.18.2, and now
  also show in the core's Artifacts tab. If the task's creation is cut short and tried again, the
  files the first try uploaded show in the Artifacts tab only.
- **Theme.** The core's Live chips, "N live" counts and pulsing dots, and a person's own message
  bubbles, are brand teal; the agent page's running tool icon stays the core's blue. Where the Studio
  sidebar is shown, an agent's page sets the agent's name in the display face with its role as a
  small label under it, since the core now heads the page with the role; a header built differently
  keeps the core's look. A phone keeps the core's header, which now wraps instead of squeezing the
  name.
- **Read-only SQL opens a database session per call.** Since each call logs in as the company's
  reader (see Security), it holds at most 4 sessions at a time per server, at most 3 of them for one
  company, counting a call past its deadline until Postgres has ended its backend, and at most 8 per
  company at the database. A session that comes free goes first to a
  company with nothing running, in the order such companies came to wait, so however many calls
  other companies have queued, such a company waits only for the companies ahead of it
  ([docs/operations.md](docs/operations.md#how-long-a-call-waits-for-a-session)). When no session
  comes free within 10 seconds, or the database takes no new session (every `max_connections` slot
  taken, the reader at its limit, the server starting or stopping), the call answers
  `provider_unavailable` (HTTP 503 on `POST /sql`), says which, and says to try again in a moment. The call also locks
  the tables it names against a schema change while it runs. Adding, renaming or removing a field
  of such a table waits for it, usually within its 5 seconds, and for a call cut at its deadline
  until Postgres has ended its backend, up to 60 seconds; a call that waits more than 2 seconds
  for a table being changed answers `provider_unavailable` the same way
  ([docs/operations.md](docs/operations.md#read-only-sqls-database-sessions)).
- **Assistant connections stay at `/mcp/kyoubeai`.** Core 2026.1117.0 writes its endpoint into the
  OAuth discovery documents itself, so a new core patch, `mcp-path-discovery`, names `/mcp/kyoubeai`
  there; without it every assistant sign-in would fail.
- Core patches: `child-stdin-closed-early` and `setup-token-copy-hint` are gone, since the core
  carries upstream PRs #14057 and #15550. The `onboarding-skip-harness-*` entries are redone for the
  new first-run wizard, and the other `mcp-*` entries for the new core. `new-task-files-message` is
  now a standing entry: KyoubeAI's own behaviour, not a wait for upstream. Six more standing
  entries are new: `visibility-attention-filter` (the Inbox), `visibility-import-check` (company
  import), `company-delete-owner-only` and the three `feedback-share-off-*` (see Security), and the
  route gate judges many more routes; `kyoube doctor` also checks the need-to-know markers in
  `routes/attention.js` and `routes/companies.js`. The theme's sidebar check now picks the one
  bundle file whose sidebar sections all match, since the core ships three sidebars, and no longer
  expects a Pipelines link.
  The rebrand leaves the personal-Muse kit exactly as upstream ships it, so a person setting up a
  personal Muse sees upstream's name in it ([docs/branding.md](docs/branding.md)).
- `.env` and the compose file pass `KYOUBE_CLASSIC_LAYOUT`, `KYOUBE_NATIVE_RUNNER` and five core
  settings through:
  `PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS`, `PAPERCLIP_WORKSPACE_COMPACTION_ENABLED`,
  `PAPERCLIP_WORKSPACE_COMPACTION_DELAY_HOURS`, `PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED` and
  `PAPERCLIP_CONTROLLER_INSTANCE_LEASE`, each empty by default, which means the core's own default.
- The smoke checks that every Tailwind class the plugin UIs use has a rule in the core's stylesheet
  (`scripts/plugin-css-check.mjs`).
- Every route the core serves is listed in
  `packages/visibility/tests/fixtures/core-routes-<version>.json` (1,177 for core 2026.1117.0,
  written by `packages/visibility/scripts/extract-core-routes.mjs`), and
  `core-route-classes-<version>.json` beside it gives each one a need-to-know class with its
  evidence. The visibility suite (`packages/visibility/tests/core-routes.spec.ts`) fails when the
  core pin moves until the new core's routes are listed and each has a class, with no finding left
  open ([docs/upgrading.md](docs/upgrading.md#what-can-break)).
- The core image's own CLIs moved to Claude Code 2.1.325, Codex 0.169.0, OpenCode 1.19.5, Gemini CLI
  0.68.0 and Kimi Code 2.6.2.
- Plugin versions: `kyoube.apps` 0.16.2, `kyoube.files` 0.5.2, `kyoube.license` 0.1.1,
  `kyoube.notify` 0.3.0; an update from 1.18.2 also brings 1.18.3's `kyoube.agent-rules` 0.3.3,
  `kyoube.studio` 0.7.2 and `kyoube.terminal` 0.2.6. The Antigravity adapter is 0.1.2.

### Fixed

- **AI columns fill when an action starts them.** A fill started by creating an AI column, changing
  its question or pressing Refill was refused by the plugin host once the action had answered, on
  1.18 as well, and wrote an error cell per row; rows were filled only by a later job's retry. Such a
  fill now runs outside the action. A company with no stored plugin settings counts as having no
  provider: its rows are left as they are, and the job logs one line instead of an error cell per row
  and a warning every run.
- **An agent stays in its groups when the agent listing is cut short.** Apps removes an agent from
  its groups only when the core's agent listing is shown complete, so a short listing can no longer
  leave an agent in no group and open to everyone.
- **Plugin styles the core's stylesheet does not carry.** Nine classes in Apps, Files and the licence
  chip had no rule in the core's stylesheet (eight of them on 1.18 as well), so they did nothing.
  Secondary text in Data and Files is now muted, a remove or delete × turns red on hover, HTML and SVG
  previews in Files sit on white, the Files list keeps its width beside the viewer on a wide screen,
  the Files panel on a task page sits below the top bar at its own width, and the licence chip's hover
  shows again.
- **Antigravity agents get `PAPERCLIP_WORKSPACE_ID`.** The adapter read it from a key the core never
  sets.
- **The licence loop waits quietly on a first start.** It no longer logs that the core's user table
  does not exist while the core creates it, and says once, after ten minutes, if it is still waiting.
- **Apps installs a new company's skills one caller at a time.** The company's creation, the
  sidebar's first reads and the install route could reach a new company together and import the same
  skill twice, which core 2026.1117.0 refuses: the log showed a "slug already exists" error and one
  of the calls answered 500. On a fresh 1.19 install the Apps skills' slugs are
  `plugin-apps-kyoube-data`, `plugin-apps-kyoube-apps` and `plugin-apps-kyoube-decisions`, while
  companies that had them before the upgrade keep `kyoube-*`; their keys (`plugin/kyoube-apps/…`)
  are the same either way.

### Removed

- **Pipelines (from the core).** Pipeline boards, stage settings, case automation and review queues
  are gone; their records stay in the database, and Cases and Routines remain.
- The route gate's pipeline entries of 1.18.3 (the pipelines attention list, case events, a pipeline
  case and a pipeline's cases) and their `pipeline` and `pipeline_case` kinds, since core 2026.1117.0
  serves none of those routes.

## 1.18.3 - not released on its own; its changes ship in 1.19.0

A patch release on core 2026.1023.0: defect fixes in Apps, Files, need-to-know, the terminal,
notifications, Antigravity agents, backups and updates.

### Upgrading

- **A string sent to a `json` field is now stored as a string.** 1.18.2 parsed it as JSON, so an app
  that sends `JSON.stringify(x)` stored the parsed value. It now stores the text. Send the value itself
  instead. Arrays and plain strings can now be stored in a `json` field, and `"123"` stays a string.
  Check apps that write `json` fields before you update.
- **Reload KyoubeAI after the update.** Every UI asset is renamed on each release, so a browser never
  mixes old and new code. A tab left open fails to load new pages until it is reloaded.
- **Backups are private to their user.** Backup directories are mode 700 and files 600. Run backup and
  restore as the same user. An off-site copy job that reads backups as another user needs access.
- **The update after this one stops the app while it backs up.** From 1.18.3, `update.sh` stops the app
  for the pre-update backup and starts it again, also when the update is interrupted. The update
  from 1.18.2 still runs 1.18.2's script.
- **Starts are given longer.** Install and update wait up to 600 seconds (was 300) and the
  healthcheck's start period is 600 seconds (was 180). Both follow `KYOUBE_START_TIMEOUT`, which the
  scripts read from `.env`; set it there, not only in the shell. A start that really fails is reported
  later than before.
- **Need-to-know answers 503 when its check cannot run.** On an instance with a need-to-know company,
  if the database fails while the route gate checks, the gated routes answer 503 to everyone, owners
  included. Before, the request went through.
- **Files refuses more project folders.** A project folder that is not a plain absolute path, is the
  home folder or above it, is a hidden folder of the home, is `/app`, `/opt/kyoube`, `/proc`, `/sys`,
  `/dev`, `/etc` or `/run` or a folder under or above one of them, or is in the core's instance folder outside that project's own
  managed folder is refused. That includes an agent's home workspace and another project's managed
  checkout. Folder names are compared without regard to letter case. `kyoube doctor` lists each one
  under `project folders`.
- **Files saves replace the file.** A save puts a new file in place of the old one, so hard links and
  open handles keep the old content, and the folder must be writable by the server. Names starting
  `.kyoube-save-` are reserved, and a save removes regular files with that prefix older than an hour
  from its folder. If two people save the same file at once, one is told of the conflict.
- **Antigravity agents run in the workspace the core chose**, as the other local adapters do, not in the
  agent's configured folder. The saved conversation is dropped once, on the first run after the update.
- Known gaps that remain are written in [SECURITY.md](SECURITY.md).

### Changed

- **Need-to-know covers more.** Restricted people no longer get the agent-action audit and the tool
  audit, the Artifacts page and an agent's artifact list, the "Ask first" review queue list (they can
  still act from their own task), a tool connection's activity, case and pipeline-case pages, the
  pipelines Review queue, its attention list and case events, or a run's tool decisions when the run
  worked for a task hidden from them. Their search leaves out typo-tolerant ("fuzzy") task matches,
  finds visible matches beyond the core's first page, and stops at 251 matches per kind (100
  artifacts).
- A person is no longer refused a task they have just created, and a hidden task named by its id in
  another spelling (upper case, braces, no hyphens) answers not found.
- **`kyoube doctor` checks more.** `plugins` fails when a plugin the image ships is missing or behind.
  It warns instead while the plugin watcher is still at work, which is the case just after an update.
  New lines `server entry` and `project folders`. Calls to the core and its database time out
  (30 seconds, 300 for a plugin install or upgrade) instead of hanging.
- A backup carries a `MANIFEST` with the KyoubeAI version, the core version and the UTC time.
  `restore.sh` refuses a backup newer than the image unless you pass `--force-version`, and warns about
  an older backup that has no manifest.
- `scripts/dev-db.sh` listens on 127.0.0.1 only.
- Plugin versions: `kyoube.apps` 0.16.1, `kyoube.files` 0.5.1, `kyoube.notify` 0.2.1,
  `kyoube.studio` 0.7.2, `kyoube.terminal` 0.2.6, `kyoube.agent-rules` 0.3.3.

### Fixed

- **Apps data.** A broken `sql_select` answers `invalid` with the database's message, and an
  impossible date or an out-of-range integer answers `invalid`, not a server error. Rows no longer
  carry `_trash_*` keys of removed fields. An agent's bulk change that
  the write would refuse no longer raises an approval card first. A changed field's choices are checked
  as a new field's are. Deleting the last row of the last Data page shows the previous page.
- **Apps pages.** Searching a Data table works past the first character. Switching company with a
  KyoubeAI page open starts the page over. Publish and Roll back wait for an edited draft to be saved,
  typed edits survive a reload, and a double click on Insert, Save draft, Create table, Add field or
  the Groups save sends one request. Saving a draft no longer restarts the running app.
- **Files.** The editor keeps what you typed when a background reload answers late, says when the open
  file was deleted and offers to save it as new, and keeps CRLF line endings. A file the server may not
  change answers forbidden and a full disk answers limit, without the server path. A name of more than
  255 bytes is refused up front. A save, upload, move or delete that happened is reported as done even
  when the activity log cannot take its line.
- **Terminal.** Keystrokes arrive in order on a slow link. A shell is closed, and the open fails, when
  its audit line cannot be written. A shell that ignores the hang-up is killed after 2 seconds. A user
  refused again and again fills the activity log with one line a minute.
- **Notifications.** An error shows its message, not `[object Object]`. A question that fails to send
  no longer hides the others, a move into blocked or done is
  announced again when the core sends no previous status, and a question still open at the update is not
  announced a second time.
- **Antigravity agents.** The agent's process no longer inherits the server's database and auth
  variables, and run records no longer carry inherited environment. Passwords in URLs are masked,
  including ones with an `@` or a slash, and a very long task description no longer stalls the server
  while it is masked. A run killed by a signal is reported as failed. A failed run is judged signed-out
  or stale from the CLI's own messages only. Text split inside a multi-byte character is kept whole.
  Starting a run never removes a skill link.
- **Studio and agent rules.** A running agent whose task you cannot see shows as working. The agent
  profile keeps an open Assign form when you flip a switch, an owner or admin is recognised whatever the
  letter case of the role, and two ask-level changes made at once both persist. Turning the manager rule
  off while a group restricts a manager hands that protection to the group.
- **CLI.** `kyoube setup` installs the plugins with the key it just issued. A plugin whose upgrade is
  still waiting is looked at again, and a one-shot `ensure-plugins` exits non-zero when one never
  settles.
- **Install and update.** The database password reaches `psql` through the environment, and
  `update.sh` retries the image download. Interrupting an update while it backs up stops the backup
  before the app is started again. When both the backup and the start fail, the update says the backup
  failed and how to start the stopped app. `install.sh` writes "1 minute" correctly for 60 to 119
  seconds.

## 1.18.2 - 2026-11-24

### Fixed

- **Files added to a new task show up in it.** The New task dialog (the sidebar's New Task, and Assign
  Task on an agent's page) uploaded files to the task, but the task page showed none of them except
  `.md` and `.txt` files, which become task documents. They now arrive as the task's first message,
  so they show as files in its conversation. (Core patch `new-task-files-message`, until a core
  release shows these files.)
- **Assign task on the Team page and on an agent's profile takes files.** The form has an Add files
  button; the files go into the new task's first message the same way. Kyoube Studio is 0.7.1.

## 1.18.1 - 2026-11-14

### Added

- **A switch to close sign-up.** `KYOUBE_AUTH_DISABLE_SIGN_UP=true` stops anyone creating an account on
  the instance, including people accepting an invite. Set it on a public instance once everyone has
  joined. To add someone later, set it to `false`, run `docker compose up -d`, let them join, then set
  it back. It defaults to `false`, so nothing changes until you set it. See
  [docs/operations.md](docs/operations.md).
- `kyoube doctor` has a `sign-up` line. On a public instance it warns when sign-up is open and says how
  to close it. When sign-up is closed, on any instance, it says how to let an invitee in.
- [docs/mcp.md](docs/mcp.md) lists every tool, and the smoke compares that list with what the
  connection serves, so a new or renamed tool fails the run until the page is updated.
- docs/mcp.md has a "Behind an access gateway" section. Claude on the web, Desktop and mobile connects
  from Anthropic's servers, so a gateway such as Cloudflare Access needs bypass rules for
  `/mcp/kyoubeai`, the two `/.well-known/` paths and `/mcp/oauth/`.
- `scripts/demo/seed-review-company.mjs` builds a "KyoubeAI Review" company for directory reviewers:
  sample tables, an app with a task template, a project with files, an agent and an invite that joins as admin of that
  company. Running it again between review rounds puts back the sample rows, the project files and the agent's
  budget and instructions. It removes the tables, apps and project files that reviewers added, and
  cancels open app tasks and the agent's open tasks. Projects, agents, skills and secrets that
  reviewers created stay, and the run warns when the seeded agent or project looks renamed. It stops
  without touching any files if the project has been pointed at another folder. The AI column of the
  Tickets table fills with `--decisions`. A later run keeps an open reviewer invite, because its link may already be with
  someone; pass `--new-invite` to replace it. See
  [docs/operations.md](docs/operations.md#demo-review-company).

### Fixed

- The troubleshooting table in docs/mcp.md shows the core's exact missing-write-scope message as code.

## 1.18.0 - 2026-11-13

### Added

- **Project files over MCP.** An assistant connected to KyoubeAI gets 8 `kyoubeai_files_*` tools: list a
  project's folders and files, read a text file in pages of up to 2000 lines, write, edit, create
  folders, move and delete. A long listing or page comes in parts, each saying where to continue.
  `modifiedAt` and `expectedModifiedAt` stop an assistant overwriting a change made since it read the
  file, or recreating one moved or deleted since. `createOnly` refuses to replace a file, and an edit
  must match exactly once unless `replaceAll` is set. Files that are not text come back as a link. Your
  role and need-to-know visibility still decide every call. See [docs/mcp.md](docs/mcp.md#project-files).
- **App tasks over MCP.** 4 `kyoubeai_apps_task_*` tools list, check, start and cancel the tasks an app's
  templates define, with the same checks as the app's button. See
  [docs/mcp.md](docs/mcp.md#app-tasks).

### Changed

- 37 tools are KyoubeAI's now (was 25), 72 on the connection with core 2026.1023.0. `files_folders`,
  `files_list`, `files_read`, `apps_task_list` and `apps_task_get` are in the read tier and the other
  seven new tools in the write tier; none needs configure. `files_write`, `files_edit`, `files_delete`
  and `apps_task_cancel` are marked destructive.
- The MCP bridge reaches `kyoube.apps` and `kyoube.files` by tool name prefix, and no longer remembers a
  failed answer, so a plugin that has just come up is seen on the next listing.
- `kyoube doctor` counts the file tools and warns when `kyoube.files` is not answering.
- `kyoube.files` is 0.5.0 (two new capabilities; `ensure-plugins` reinstalls it and keeps its settings)
  and `kyoube.apps` is 0.16.0.

## 1.17.0 - 2026-11-13

### Added

- **Data tables and apps over MCP.** An assistant connected to KyoubeAI (Claude, Claude Code, Codex,
  OpenCode) gets 25 `kyoubeai_data_*` and `kyoubeai_apps_*` tools beside the core's own: list, query
  and change tables and rows, run read-only SQL, and create, publish, roll back and archive apps. They
  run as the signed-in person, so their Kyoube data level, groups and app checks decide, and agents
  are refused. Each tool is in a read, write or configure tier. Writes carry a `requestId`, and a
  refusal comes back with its reason. See [docs/mcp.md](docs/mcp.md).
- **Add to Claude.** The setup page has a Claude (web, Desktop, mobile) section with a link that opens
  Claude's custom connector form with KyoubeAI filled in.
- **`kyoube doctor` checks assistant connections**: off, on with the tool count and the Add to Claude
  link (on a `localhost` address, the Claude Code command instead), or what stops assistants signing in.

### Changed

- **The MCP endpoint is `/mcp/kyoubeai`** (was `/mcp/paperclip`, which now answers 404). Connections
  made at the old address must be made again ([docs/upgrading.md](docs/upgrading.md#moving-to-117)).
- Every assistant tool is named `kyoubeai_*` (was `paperclip_*`) and has a title. Only read tools are
  marked idempotent. The setup page names the server `kyoubeai` in each client's commands.
- The generic `search_api` and `call_api` tools are removed; each operation is its own tool.
- The setup page's Headless section is gone. It needs a CLI KyoubeAI does not ship.
- `kyoube.apps` is 0.15.0. Agent tools and MCP calls share one tool runner, so agent behaviour is
  unchanged.

## 1.16.0 - 2026-11-07

### Added

- **An org chart at Team.** `/<company>/team` is a living org chart. Each agent is a card with its live
  state. Teams are panels, and agents not in a team yet sit on a "Not in a team yet" shelf. Focus mode
  narrows the chart to one agent and its line, and teams can be collapsed. Selecting an agent opens a
  side panel with the **On duty** switch and **Assign task**. Presentation mode, a **Present** button or
  `?present=1`, is for demos. Live moments animate the cards as work moves.

### Changed

- The org icon next to **Team** opens the new chart; the core's agent list is one **List** click away.
  The 1.15 workaround that pressed the core's "Org chart view" button is gone.
- Kyoube Studio is 0.7.0.

## 1.15.0 - 2026-11-06

### Added

- **Private tasks and projects (from the core).** A task can be marked private when it is created, and
  a project can be made private with its own member list. Private work is readable only by the person
  responsible for it, its creator, its assignee, the people and agents it is shared with and the
  project's members; owners and admins see it only through an audited emergency read. KyoubeAI's
  work-object visibility still applies on top. Kyoube's own plugins are not members of a private task,
  so on one: an app's confirm-first actions cannot run against it, notify sends no notice about it,
  the Files link is not offered, and an app cannot follow or cancel a task it started there. See
  [docs/groups.md](docs/groups.md#private-tasks-and-projects).
- **Model gateways (from the core).** **Connectors** gains OpenRouter, Amazon Bedrock, Google Gemini
  and custom Responses, Messages and Chat Completions endpoints, and an agent's **Runtime** tab picks
  one as its **Connection**. Claude agents can run through OpenRouter, Bedrock or a Messages endpoint;
  Codex through OpenRouter or a Responses endpoint; OpenCode and Hermes through OpenRouter or a Chat
  Completions endpoint. The Google Gemini connection is an API key for Gemini CLI agents.

### Changed

- The core is Paperclip 2026.1023.0 (was 2026.1012.0), with the plugin SDK pinned to match. 28
  database migrations (0306–0333) run on the first start; two of them (0313, 0314) commit in batches
  and take longer on an instance with a long run history. Back up first, and read
  [docs/upgrading.md](docs/upgrading.md#moving-to-115).
- **Operators can now change the company (from the core).** The Operator role grows from one grant to
  fourteen: creating and configuring agents, skills, environments, invitations, task assignment,
  pipelines, connections, tools and audit reads. Existing Operators get them on the first start.
  KyoubeAI follows the core here; demote anyone who should not configure agents or connect accounts
  ([docs/groups.md](docs/groups.md#operators)).
- **Budgets hold on unpriced usage (from the core).** While a run's usage has no reliable price, a
  budget policy now counts as at its limit until the charge is resolved. Set the policy's unpriced
  usage to **allow** if your agents run on providers the core cannot price.
- Each agent gets a lasting signing key, kept encrypted with the instance's secrets master key
  (`instances/default/secrets/master.key` in the home volume). `scripts/backup.sh` already saves it;
  restore a home volume and its databases together, or agent runs fail.
- The pause and resume of an agent go through the core's new agent lifecycle. Studio's **On duty**
  switch shows an agent the core is still bringing back as on duty, and the roster says "Coming back
  on duty" until it is.
- **A new agent takes work once its harness works (from the core).** A newly hired agent stays paused
  until its harness answers a test call to its model; the core tries again every minute, so an agent
  hired before its harness is signed in starts on its own within a minute of the sign-in. Studio says
  so: the roster shows "Checking its AI connection", or "Waiting for its AI connection" once a check
  has failed, and the profile links to the agent's **Runtime** tab. Agents that already exist are not
  checked again on upgrade.
- Core patches: the two Claude sign-in patches are gone (the core now signs in itself, see Fixed). The
  eight work-object visibility patches stay. Live events now pass the core's own privacy check first
  and then KyoubeAI's, and company search keeps the core's private-task filter and then applies
  KyoubeAI's. A restricted person who creates a task in a hidden project or under a hidden task now
  gets "not found", as for opening one, instead of a refusal: the core reads the project or parent
  first. Their live updates now carry nothing about a task they cannot see, where 1.13 sent its type
  and ids, because the core's own check drops it. The theme hides the core's new sidebar agent list (the Studio Team roster replaces it).
  The rebrand's sweep allows `server/scripts` and one more upstream development file, and lists the
  pi provisioning inputs and the bundled skills' licence notices as known residuals.
- Kyoube Studio is 0.6.2. The bootstrap reinstalls it on the next start.

### Fixed

- **The Active, Paused and Error tabs of the agent list open.** Studio took the tab name for an agent
  and sent you to a profile that said "This agent does not exist or has been removed". The list's
  filter tabs now stay on the list.
- **The team's org icon opens the org chart.** The icon next to **Team** in the sidebar ("All agents
  and the org chart") opened the agent list on its list view; it now opens on the org chart. Choosing
  the list view still works and sticks for that visit.
- **A Claude subscription connects, from the browser.** The Terminal step is gone: in **Connections**
  (or on an agent's **Runtime** tab), add a Claude subscription, open the sign-in link it shows, sign
  in, and paste the code Claude gives you back into the browser. The server runs `claude setup-token`
  itself and keeps the one-year token. Before, the browser could wait on "sign in required" for good
  after the Terminal step, because the core checked the new token against an Anthropic endpoint that
  refuses it. If you tried before, start the sign-in again. The core's own sign-in could not read
  what the Claude Code in the image prints, so on its own it waited on "Preparing browser sign-in…"
  for good and, once past that, lost the token after you pasted the code ("Sign-in ended before the
  account was connected"). KyoubeAI fixes both until upstream ships them (core patches
  `setup-token-*`, upstream PRs #15550 and #17276, issue #17868).
- **A broken harness install no longer takes the server down.** When a harness CLI (a truncated
  `claude`, say) exited before reading its prompt, the core's unhandled `EPIPE` stopped the whole
  server, and since this core retries a failed harness check every minute, it would have stopped it
  every minute. The run now just fails. (Core patch `child-stdin-closed-early`, until upstream
  PR #14057 ships.)

### Removed

- `kyoube connect claude`. It now says where the sign-in moved and exits.

## 1.14.1 - 2026-10-31

### Fixed

- **Antigravity says what to do when it is not ready.** The Antigravity CLI (`agy`) is not part of the
  image, yet Antigravity shows on the **Runtime** tab with a model list, so an agent could be set up
  with no `agy` behind it. **Test** now says the CLI is not installed and to run
  `kyoube harness install agy` in the Terminal, or, once it is installed, that it is not signed in and how
  to sign in (run `agy`, choose Google OAuth, open the link, paste the code back). A run that fails for
  either reason says the same instead of a PATH dump or "authentication failed or timed out". The README
  says plainly that Hermes, pi and the Antigravity CLI must be installed before their agents run, and
  that Antigravity's sign-in is in the Terminal, not on the agent page.

### Changed

- The bundled Antigravity adapter is 0.1.1; it is re-registered on the first start.

## 1.14.0 - 2026-10-31

### Added

- **Antigravity CLI as an agent harness.** Agents can run on Google's Antigravity CLI (`agy`): choose
  **Antigravity** on an agent's **Runtime** tab. `kyoube harness install agy` runs Google's official
  installer into `/kyoubeai/.local/bin`; sign in by running `agy` in the Terminal (Google OAuth, with a
  link and a code to paste back) or with a Gemini API key. The model list comes from `agy models`.
  Conversations carry over between runs and start fresh when the agent's workspace moves. The prompt goes
  to `agy` on stdin, so large agent instructions are no problem. **Test** checks that `agy` runs and is
  signed in ([README](README.md#antigravity-cli)).
- The image ships the adapter in `/opt/kyoube/adapters/antigravity` (`packages/adapter-antigravity`) and
  registers it with the core at every start, by writing its record to `/kyoubeai/adapter-plugins.json`
  before the core starts and checking it through the adapters API afterwards. Other external adapters in
  that file are kept. If the file cannot be read it is left alone and the start goes on without the
  Antigravity record. A refused registration (adapter management hidden or cloud-managed) is logged and
  never holds up plugin updates or the Kyoube skills ([docs/architecture.md](docs/architecture.md#bundled-adapters)).

### Changed

- Kyoube Studio is 0.6.1: agent profiles name the Antigravity harness. The bootstrap reinstalls it on
  update.
- `kyoube harness list` and `kyoube doctor` include `agy`.

## 1.13.0 - 2026-10-23

### Added

- **Need-to-know visibility.** A company can be switched from **open** (everyone sees every project
  and task, as before) to **need-to-know** on the Groups page. Operators and viewers then see the
  projects of their groups and the tasks they are involved in (created, assigned, responsible, or in
  the chat), with every subtask beneath, unless their group has **Sees everything in the company**
  ticked. Owners and admins always see everything. Search, live updates and task creation follow the
  same rule, and anything addressed by a hidden task or project answers "not found". Company-wide
  pages (Activity, Approvals, Costs and the like) refuse a restricted person instead of being cut
  down. Switching to need-to-know lists who becomes restricted first and needs a licence; switching
  back never does. Every company starts open, so upgrading changes nothing until you switch one
  ([docs/groups.md](docs/groups.md#visibility)).
- Groups carry **projects**: a group's form has a **Projects** picker, and its members see those
  projects in a need-to-know company.
- `kyoube doctor` has a `visibility` line (the decision module loads, the core patches are in place,
  the shadow variables are unset, sign-in is on) and one `visibility <companyId>` line per
  need-to-know company (database and policy file agree, file fresh, who sees all and how many are
  restricted). It fails if `PAPERCLIP_RESPONSIBLE_USER_AUTHZ_MODE=shadow` or
  `PAPERCLIP_RESPONSIBLE_USER_AUTHZ_SHADOW` is set.
- The README has a **Groups and visibility** section, and `SECURITY.md` a **Visibility** section with
  the model, what fails closed and what is not covered.

### Changed

- Eight standing core patches (`visibility-*` in `docker/core-patches/patches.mjs`) put KyoubeAI's
  decision module in the core's authorization decision, live-events socket, company search, task
  creation routes and every route addressed by a task or project. The build fails if a core release
  moves the code one of them anchors on, and `CONTRIBUTING.md` records them as the fourth standing
  behaviour exception.
- The groups plugin (`kyoube.apps`) is 0.14.0: migration `0009_visibility.sql` adds a visibility mode
  per company, a sees-everything flag per group and the projects of each group. It writes the policy
  the core reads to `/kyoubeai/kyoube/visibility/` on every change, at worker start and every five
  minutes. Kyoube Files is 0.4.0 and Kyoube Notify 0.2.0: both refuse a restricted person the project
  folders, notifications and approval requests of hidden work. Kyoube Studio is 0.6.0: it reads tasks
  and approvals through the core as the signed-in person, so it holds three capabilities fewer
  (`issues.read`, `issue.comments.read`, `approvals.read`), and the Workspace page no longer shows an
  open-task figure. The bootstrap reinstalls all four on update.
- The image installs `libatomic1`, which the official Node 26 builds that harness installers such as
  Hermes download for themselves need.

### Fixed

- `install.sh` refuses an address that is not an `http://` or `https://` URL with a host and a valid
  port, on the prompt and with `--url`, instead of writing it to `KYOUBE_PUBLIC_URL` where the core
  refuses it at startup.

## 1.12.1 - 2026-10-22

### Fixed

- **The board key no longer runs out.** The core gives a board key from `kyoube setup` 30 days, and
  nothing renewed it. Once it expired, plugin updates, the agent working rules and user groups
  stopped, while the app kept running and looked healthy. The agent rules loop now renews the
  stored key a week before it expires. It mints a new key for the same person, checks it and stores
  it, revokes the old one an hour later, and retries hourly if something fails. A key that has already expired still
  needs `kyoube setup`, and a key in `KYOUBE_BOARD_API_KEY` is still yours to replace
  ([docs/operations.md](docs/operations.md#the-board-key-expires)).
- `kyoube doctor`'s `board key` line shows when the key expires. It warns when renewal is overdue
  and fails when the core no longer takes the key, with the fix.
- The board key file is written whole (a temporary file, synced and renamed into place) and is always
  mode `600`.

## 1.12.0 - 2026-10-21

### Added

- **Agent questions.** A stuck agent may send one question to another agent and keep its task, as a
  last resort. Each agent's **ask level**, on its profile (**Can ask other agents**), decides whom it
  may ask: no agents, its line (the managers above it and the agents below it; the default) or any
  agent. A task may carry one open question to an agent and three in all. The core refuses anything
  else, and only the agent asked, or a person, can answer. The agent working rules block moves to v2
  with two new rules, and `kyoube doctor` shows how often agents ask
  ([docs/agent-rules.md](docs/agent-rules.md#agent-questions)).

### Changed

- The repository moved to the KyoubeAI organization, <https://github.com/KyoubeAI/KyoubeAI> (the old
  address redirects), and the image moved with it, to `ghcr.io/kyoubeai/kyoubeai`, which has every
  release from 1.0.0 on. `./update.sh` switches an install's `KYOUBE_IMAGE` to the new image as it
  updates, and `--rollback` switches it back. Releases are still copied to the old image for now, so an
  install whose `update.sh` predates the move can update too
  ([docs/upgrading.md](docs/upgrading.md#the-move-to-the-kyoubeai-organization)).
- The licensor and copyright holder in `LICENSE` and `NOTICE.md` is Hub360+ Technologies Pte. Ltd.
- Kyoube Studio (`kyoube.studio`) is 0.5.0, for the ask level on the agent profile, and Kyoube Agent
  Rules (`kyoube.agent-rules`) is 0.3.2, so the bootstrap reinstalls both on update. No migration.
- Kyoube Agent Rules 0.3.2 reads the core's built-in agent marker by the core's own rule, so an agent
  that writes a marker the core would not read into its own metadata still counts as a top agent.

## 1.11.0 - 2026-10-16

### Changed

- The core is Paperclip 2026.1012.0 (was 2026.1005.0), with the plugin SDK pinned to match. 12
  database migrations run on the first start, workspace restore locks change format, and every newly
  hired standard agent gets 14 grants from the core, **Can change agents** among them. Back up first,
  and read [docs/upgrading.md](docs/upgrading.md#moving-an-install-from-core-202610050).
- Every KyoubeAI core patch, the Studio theme, the rebrand and the installable-app step apply on this
  core unchanged. The pi and Hermes chat fixes are still not upstream, so they stay. The rebrand's
  sweep allows two new upstream development trees (`feature-map`, `integrations/assistant-plugins`).
- The agent working rules protect a manager with a low-trust policy, which this core can evaluate,
  instead of skipping it. `kyoube.agent-rules` is 0.3.1, so the bootstrap reinstalls it on update.
- SECURITY.md and docs/groups.md record a new accepted residual: on this core an agent's email inbox
  (AgentMail) needs no experimental setting, and the core assigns each new email thread to that agent
  without the assignment check user groups rely on.

## 1.10.0 - 2026-10-15

### Added

- App downloads: a Kyoube App can save a file it built (a CSV, a workbook, a PDF) to the viewer's
  computer with `kyoube.ui.download(filename, data)`, where `data` is a string, a `Blob`, an
  `ArrayBuffer` or a typed array. The host page checks the call: only csv, tsv, txt, json, md, xlsx,
  docx, pptx, pdf, png, jpg/jpeg and zip, at most 25 MB, at most 3 per 10 seconds per running app.
  The host cleans the file name, and the type comes from the extension. A save made straight from a
  click happens at once. Otherwise the person sees "*App* wants to save *file* (size). Save /
  Dismiss" above the app, and the app gets `declined` after Dismiss or 25 seconds. Free; no licence
  needed. See [docs/apps.md](docs/apps.md#saving-files).
- The Kyoube Apps agent skill teaches agents to export through `kyoube.ui.download` from a click
  handler.

### Changed

- The app frame's sandbox adds `allow-downloads`, so an app's own `<a download>` link also saves a
  file, without the checks above. SECURITY.md records this as an accepted residual: the file goes
  only to the viewer's disk, but a file a browser can run (html, svg), once opened, can send what it
  holds to a server.
- Kyoube Data & Apps (`kyoube.apps`) is 0.13.0, so the bootstrap reinstalls the plugin on update.
  No migration.

## 1.9.0 - 2026-10-11

### Added

- App tasks: a Kyoube App can hand a task to a company agent and show the result. The manifest
  declares named task templates (the agent's name, a title and instructions with `{{row.x}}` and
  `{{input.x}}` placeholders, a table and up to 20 fields, up to 5 typed inputs, and the fields the
  agent writes). The app calls `kyoube.tasks.start(template, { rowId?, inputs? })`, follows the task
  with `kyoube.tasks.watch` (and `get`, `list`, `cancel`, `open`), shows the agent's reply as text
  and re-reads its data when the task is `done`. The agent receives a normal task whose data sits in
  a fenced block marked as data, each value cut to 2,000 characters and the block to 16,000. Publishing
  a version that adds or changes a template, or that would change the agent a template reaches,
  needs a person (`tasksConfirmed`); agents cannot publish or roll back to it. A published version
  keeps the agent ids it was published with, recorded in the same transaction as the publish, so
  renaming an agent changes nothing. Only people start or cancel tasks, and the core's own assignment
  rule decides, so a person who may not assign a protected agent is refused inside an app too.
  Limits: 10 templates per app, 10 starts a minute per person per app, 25 open tasks per app, 10
  watches per running app frame (one page showing the app). A task for a paused agent is refused, and
  one whose wake-up the core refuses (for example over budget) is cancelled at once and the start
  fails, so no task is left stranded. A cancel cannot stop a run already in progress
  (`runMayContinue`). Every start and cancel is audited without row values. Company Settings, Data
  access, "Apps that hand work to agents" shows each template, its agent and whether the agent can
  write Data. Free; no licence needed. See [docs/app-tasks.md](docs/app-tasks.md).
- The Kyoube Apps and Kyoube Data agent skills teach agents how to declare task templates and how
  to handle a task an app sent them, and `docs/apps.md` has a Tasks section with a complete example
  app.
- Kyoube Data & Apps (`kyoube.apps`) is 0.12.0; a migration adds one empty table (`app_tasks`), and
  the bootstrap reinstalls the plugins on update to pick it up (`docs/architecture.md`, "Plugin hot
  reload"). Nothing changes until a person publishes an app version with task templates.

## 1.8.0 - 2026-10-10

### Added

- Connections: a Kyoube App or an agent can call an outside service (a payments API, a CRM, a
  weather feed) with an API key the company stores once. An admin adds the connection under Settings,
  Plugins, Kyoube Data & Apps (company selected) with a name, an `https` base URL, an auth style
  (Bearer token, a custom header or Basic) and a company secret, and chooses `read` (GET only) or
  `read-write`. The key stays on the server. Apps declare the connections they use in the manifest
  and call `kyoube.connections.call(name, { method, path, query, headers, body })`; `kyoube.ready()`
  reports which are `available`. Publishing a version that adds a connection or widens it to
  `read-write` needs a person (`connectionsConfirmed`); agents cannot publish it. Agents need a
  grant per connection, set by an owner or admin under Company Settings, Data access, Connections,
  and use `GET /connections` and `POST /connections/{name}/call` (tools `connections_list` and
  `connections_call`). Their non-GET calls can be held by the guardrail (`connection_write`). Calls
  return any status as it is, text up to 2 MiB, at most 30 per 10 seconds per running app, and every
  call is audited without bodies or query values. Free; no licence needed. See
  [docs/connections.md](docs/connections.md).
- The Kyoube Apps and Kyoube Data agent skills teach agents how connections are set up and used, and
  `docs/apps.md` has a Connections section with a complete example app.
- Kyoube Data & Apps (`kyoube.apps`) is 0.11.0; a migration adds one empty table
  (`connection_grants`), and the bootstrap reinstalls the plugins on update to pick it up
  (`docs/architecture.md`, "Plugin hot reload"). Nothing changes until an instance admin adds a
  connection.

## 1.7.0 - 2026-10-09

### Added

- User groups (licensed): decide which people may use which agents and apps, and set a group data
  level. A group holds people, agents, apps and an optional data level (read, write or schema; never
  below read, highest wins; groups can lower operators but never raise viewers, whom the core keeps
  read-only). An agent or app in no group stays open to everyone; owners and admins are
  never restricted. Manage groups under Company Settings, Groups, which is also where an agent's
  restrictions are shown; the Data access page shows where each level comes from. Agent changes apply within about a minute
  through the agent rules loop. Any valid licence unlocks creating and changing groups; existing
  groups keep being enforced, and can be deleted, without one. See [docs/groups.md](docs/groups.md).
- `kyoube.agent-rules` 0.3.0 gains `access.members.read`, and `kyoube.apps` is 0.10.0; the bootstrap
  reinstalls the plugins on update to pick them up (`docs/architecture.md`, "Plugin hot reload").

### Changed

- Agent chat honours assignment rules for protected agents (second standing core patch,
  `groups-chat-open-assign-check` and `groups-chat-message-assign-check`). Opening a chat with a
  protected agent, and sending a message in one, needs the right to assign it. Viewers cannot
  assign or chat with any agent on this core, which refuses every change a viewer sends.
- The agent rules routes (`kyoube.agent-rules` reconcile, revert and groups apply) and the
  `kyoube.apps` group sync routes now answer only the `kyoube agent-rules` loop or a company owner or
  admin; before, any signed-in person passed. The loop proves itself with a rules token it creates in
  `/kyoubeai/kyoube/rules-token` (mode 600) and sends in each request body. The board key's user must be a member (any role) of each company for the
  rules and group sync to run there; the core refuses the key otherwise.
- With `KYOUBE_AGENT_RULES=off`, `kyoube agent-rules --watch` keeps running and syncs only user groups
  each minute, instead of exiting; `kyoube doctor` shows the sync on its own `user groups` line.

## 1.6.0 - 2026-10-08

### Changed

- The core is Paperclip 2026.1005.0 (was 2026.916.1), with the plugin SDK pinned to match.
  Harnesses no longer stop to ask permission; an @-mention no longer starts an agent's run; Agent
  Chat (experimental, off by default) gets its own page; 14 database migrations run on the first
  start. Back up first, and read [docs/upgrading.md](docs/upgrading.md#moving-an-install-from-core-20269161).
- The agent Test route fix (`adapter-test-unsaved-harness-switch`) is upstream in this core, so
  KyoubeAI no longer patches it.
- The agent working rules save an agent's `AGENTS.md` on the revision they read, which this core
  requires. When someone saves the file between the read and the write, the core refuses the write,
  their edit stays, and the next pass (within a minute) adds the rules block to it.

### Fixed

- Task chat with a pi agent shows each reply and thinking block once. pi sends a message's text again
  when it ends, when its turn ends and when the run ends, and the chat showed every copy, so a reply
  appeared four or five times (`pi-transcript-once-*`, same change as upstream PR #14320).
- Task chat with a Hermes agent is readable. The agent form showed **Quiet output** on by default but
  Hermes ran in its terminal mode unless the box had been saved, which echoed the whole prompt and
  instructions, wrapped text at 80 columns and drew boxes. An unset Quiet output is now quiet
  (`hermes-quiet-default`, same change as upstream PR #12016). Each line of Hermes output was also a
  separate chat message, which broke paragraphs, lists and tables apart; a reply is now one message
  (`hermes-transcript-one-message`). Hermes runs from before the update still carry the echoed
  prompt in their **Worked** details, now as one block.

## 1.5.0 - 2026-10-07

### Added

- KyoubeAI installs as an app on phones and computers, and sends push notifications when an agent
  asks you something, when an approval is waiting, and when your task is done or blocked; failed
  runs and comments are opt-in (new `kyoube.notify` 0.1.0, docs/mobile.md). Each instance sends Web
  Push itself, encrypted, with no KyoubeAI server in between. It needs an `https://` address.
- The Notifications page, linked from Home and the Workspace page (Studio 0.4.0).

### Changed

- On phones: at most two toasts show, above the tab bar; the app runner's header folds into a menu;
  the Data page shows the table list, then one table (Kyoube Data & Apps 0.9.0). Agents are told to
  build apps that work at 375px wide.

## 1.4.1 - 2026-10-07

### Added

- A **Can change agents** switch on the agent profile (Studio 0.3.0). It gives or takes away the
  agent's `agents:configure` grant, which lets the agent change its own and other agents'
  instructions, skills and settings. Agents asked for this grant, but the core UI had no control for
  it. Only company owners and admins can flip it.
- The agent working rules give the company's top agent, the one that reports to nobody,
  `agents:configure` and `skills:create`, as the core does for a top agent whose role is `ceo`
  (agent-rules 0.2.0). They are given once, so switching the grant off on the profile sticks.

### Fixed

- Clicking an agent under "Your team right now" on the dashboard opened "Organization not found".
  The core's Dashboard gives plugin widgets no company prefix, so Studio's Home now adds it to its
  links itself.

## 1.4.0 - 2026-10-05

### Added

- Typed decisions (docs/decisions.md): a company brings its own key for a Jev-class model (TypeSafe,
  OpenRouter, Vercel AI Gateway, or any HTTPS endpoint serving `/v1/systemone`) and gets closed
  answers: a choice, a level or true/false, each with a confidence and an `auto` or `review` status.
  An instance admin sets the provider, model and key secret per company in the plugin settings; a
  company admin turns each use on and sets a daily cap under Company Settings → Data access.
- Agents ask typed questions over `POST /decisions/decide` (text, JSON, or Data rows read under the
  agent's own access) and the `decisions_decide` and `decisions_status` tools, taught by the new
  `kyoube-decisions` skill.
- AI columns: Data fields the model fills in from other fields of the row, in the background, with a
  review lane on the Data page, `GET /tables/:table/review`, `data_list_review` and Refill. A
  person's edit is kept and recorded as confirmed or changed.
- Typed decisions in Kyoube Apps: apps declare decision sets in their manifest and call
  `kyoube.decide` and `kyoube.decideOutcome`. A version that adds or changes sets needs a person to
  publish it, after a disclosure of exactly which fields it sends.
- The guardrail on risky agent actions: when switched on, an agent's drop, rename, field removal,
  bulk update or delete, and app publish, rollback or archive is checked against its task. Anything
  doubtful, or a check that cannot run, waits on a people-only confirmation card and runs once after
  a person allows it.
- `scripts/decisions-eval.mjs`, a by-hand check of a provider against 200 labelled decisions.

### Upgrading

- `kyoube.apps` goes from 0.4.3 to 0.8.0. On upgrade, `kyoube ensure-plugins` grants it
  `http.outbound`, `secrets.read-ref`, `issues.read`, `issue.interactions.create` and
  `issue.interactions.read` without a separate approval. It never gets `issue.interactions.respond`
  or `approvals.respond`.
- Nothing leaves the server until an instance admin sets a provider and key for a company and a
  company admin switches a use on. Every use starts off.
- Migrations `0003` to `0005` add the decision settings, usage counter, decision log, AI cell state
  and guardrail holds. They run when the plugin starts.

## 1.3.0 - 2026-10-03

### Added

- Licensing: an instance allows 5 users for free, and a KyoubeAI licence key raises the limit. The
  limit is enforced when an account is created; existing users are never locked out. The key is
  applied on Settings → Plugins → KyoubeAI Licence or with `kyoube license set`, and checked offline.
  See docs/licensing.md.
- `kyoube users list` and `kyoube users remove <email>`, to free a seat.
- `kyoube doctor` reports the licence and whether the limit is enforced, and can now print `WARN`.

### Upgrading

- An instance that already has more than 5 users keeps all of them, but no new user can be added
  until a licence key is applied. `kyoube doctor` shows `WARN` until then.

## 1.2.0 - 2026-10-01

### Agents

- **Agents finish their own tasks.** Every agent's `AGENTS.md` gets a KyoubeAI rules block:
  - an agent does its task end to end
  - it asks the person who started the task for approvals
  - it hands work to another agent only when that person asks, or its new `## Handoffs` section
    says so
  - a manager splits work only across its own team

  The core's default "ask QA, ask your boss" sentences are removed where they appear word for word.
- **Approval cards go to people.** Confirmation, question, checkbox, verdict and suggested-task
  cards can now only be answered by a person.
- **Work moves up to a manager agent only with your decision.** Manager agents are protected; an
  agent that cannot do a task hands it back to you with an "Escalate" or "Keep" decision.
- `kyoube agent-rules` keeps all of this in force: once a minute, from container start. It works
  through the new `kyoube.agent-rules` plugin, with no change to the core.
  - `kyoube doctor` reports it.
  - `KYOUBE_AGENT_RULES=off` plus `kyoube agent-rules off` removes it.

  See `docs/agent-rules.md`.
- Studio's third getting-started step is now "See it through" (`kyoube.studio` 0.2.1).

## 1.1.0 - 2026-10-01

### Install and update

- `./install.sh` takes a fresh `git clone` to a running, claimed instance with its plugins. It writes `.env` (generated secrets; the one question is the address), downloads the release's image, starts the stack, waits for you to claim it, and runs the plugin approval. It is safe to re-run: on an install that has data it repairs the version that install runs and refuses, before it changes anything, to move it to another (that is `./update.sh`). It refuses to write a new `.env` over the database volume of another install on the machine. `--edge` builds from source.
- `./update.sh` updates to the newest release after a backup. It downloads the image before it changes anything, merges new settings into `.env` (only the image, version and core-version settings are moved; the rest of your settings stay as they are), and offers to install harnesses your agents use. An update that stopped part way continues when you run it again, and it will not move onto code older than, or unrelated to, what the stack runs. It also updates a stack that runs an older release than the checkout, which is how a 1.0 install moves to 1.1: `git checkout v1.1.0`, then `./update.sh`. `./update.sh --rollback` returns to the release you came from: it checks the backup saved just before that update, puts back the `.env` (keeping the one it replaces as `.kyoube/env.before-rollback`) and restores the backup, so anything written since is replaced. A rollback that stops part way is finished by running it again, and nothing else runs until it is. `--edge` follows a branch and rebuilds; a rollback never drops commits made on that branch.
- `docker-compose.override.yml` is git-ignored, for local compose wiring that `./update.sh` should not trip over.

### Harnesses

- The image no longer bakes in pi, Hermes Agent or a pinned Claude Code. It is 4.79 GB instead of 7.29 GB, about 2.5 GB smaller. Install the harnesses you want from the Terminal with `kyoube harness install <name>` or their own installers. They land in `/kyoubeai/.local`, first on every PATH, and survive restarts, updates and core upgrades along with their logins. The core image's own Claude Code, Codex, Gemini CLI, Kimi Code and OpenCode remain as fallbacks; a copy you install comes first.
- The `node` user, which the server, agents and Terminal shells run as, has passwordless `sudo` (`SECURITY.md`, Terminal). System packages installed with apt are kept and put back at every start, within three minutes; one that cannot be reinstalled in that time (offline, or gone from a newer base image) stays on the list and is retried at the next start. Backups leave out the download caches (`.cache`, `.npm`). The Terminal page's help lists these commands (`kyoube.terminal` 0.2.5).
- `kyoube doctor` lists each harness it finds with its version and origin, fails when an agent's harness is missing or installed but not running, and reports the kept packages, failing when they could not be put back at the last start.

### Fixes

- **Claude subscription connections now last a year instead of about 8 hours.** Connections shows `kyoube connect claude`, which signs in with `claude setup-token`. Connections made before 1.1 must be connected again once.
- **Test works on a harness switch before it is saved.** It used to fail with "Saved agent is not compatible with the adapter being tested"; the same fix is upstream in 9335b7d. If the agent's environment has hidden values, enter them again to test a different harness.
- **A harness installed from the Terminal is found** by both Terminal shells and agents.
- **Public instances allow subscription sign-in and local MCP tools** by default (`KYOUBE_TRUSTED_RUNTIME_HOST=auto`; set it empty to turn that off).
- **The telemetry notes are corrected.** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, set on the `app` service, reaches the server and agent runs but not Terminal shells; `SECURITY.md` says how to cover those.
- The first two fixes reach the core through `docker/core-patches` at image build time (`anthropic-signin-setup-token`, `adapter-test-unsaved-harness-switch`); the second entry is deleted at the first stable core that carries 9335b7d.

### Development

- `pnpm test:sh` runs the shell tests (bats) for `install.sh`, `update.sh` and the container scripts, and `scripts/install-e2e.sh` runs both scripts end to end on the smoke image, rollback included. CI runs both. `CONTRIBUTING.md` has a "Running from source" section (`./install.sh --edge`, `./update.sh --edge`) and a release checklist.

## 1.0.0 - 2026-09-25

The first release: KyoubeAI as a self-hosted, multi-user AI operating system for an organisation, built
entirely as an overlay and four plugins on a pinned core release (2026.916.1), and branded as KyoubeAI
on every surface.

### Docker packaging

- One `docker compose up -d` brings up the whole stack: the `app` image (this repository's overlay, built
  `FROM` a pinned core release) and a dedicated `db` service (Postgres 17) holding two databases, the
  core's own `kyoubeai` database and Kyoube's separate `kyoube` database.
- Three agent harnesses pre-installed at pinned versions and ready to authenticate from the browser:
  Claude Code (`CLAUDE_CODE_VERSION`, 2.1.281), pi (0.87.1) and Hermes Agent (0.21.4, release
  v2026.9.21). The build fails unless each CLI's `--version` prints exactly the pinned version.
- A `kyoube` CLI bundled in the image (`setup`, `ensure-plugins`, `doctor`) handles first-boot plugin
  installation, automatic upgrades on every start, and one-command health diagnostics.
- The container's home is `/kyoubeai` (compose volume `kyoubeai-home`, `HERMES_HOME=/kyoubeai/.hermes`);
  the Postgres role and database are `kyoubeai`. Operators configure the stack with `KYOUBE_*` keys in
  `.env` (`KYOUBE_PUBLIC_URL`, `KYOUBE_DEPLOYMENT_EXPOSURE`, `KYOUBE_CORE_VERSION`, `KYOUBE_PORT`, …),
  which `docker-compose.yml` maps onto the core's own settings. `TRUST_PROXY` is passed through for
  deployments behind a reverse proxy or tunnel.
- Telemetry is off by default in the container and in every Terminal shell (`DO_NOT_TRACK=1`,
  `DISABLE_TELEMETRY=1`), and the core's hosted announcement cards are turned off.
  `SECURITY.md` records what was and was not verified for
  each bundled component.

### Branding

- Every surface says KyoubeAI: the web UI (title, sign-in lockup, favicon, PWA manifest, every display
  string), API messages, the system prompts agents are given and the adapter configuration labels,
  harness docs and Skills-tab origin labels an operator reads, the built-in skills, the `kyoube` CLI and
  the docs. The core image is transformed at build time by `docker/rebrand/` (re-applied on every build,
  verified, fails the build on drift), and the build also sweeps the whole image: every tree outside a
  documented allowlist of never-executed upstream source must contain no display text of the core's own
  brand or the build fails, so a future core bump that moves a user-facing string into a new place cannot ship
  unbranded. `docs/branding.md` lists what is deliberately left alone (the environment variables agents
  read, skill keys, enum values, the header) and the known residuals (the hash-pinned `packages/db`
  migrations, one of which seeds the default execution environment's description).
- The brand is data: `docker/brand/` holds the name, URLs, mark and lockup; a rename or a new logo is a
  file swap and a rebuild.

### Studio

- **KyoubeAI's own design.** The app uses the KyoubeAI website's palette and type (zinc neutrals, a deep
  teal accent, Instrument Serif for greetings) and opens **dark** by default; a choice made with the
  theme toggle still wins.
  - **Sidebar.** Built for the core's streamlined shell: a search field and one solid **New task**
    button; Home, Inbox, Tasks, Projects; a **Build** group (Data, Apps, Routines); a **Team** roster
    where each agent has a face, a live status dot and a line saying what it is doing; and
    **Workspace** at the bottom. KyoubeAI's Data, Apps and Terminal links look and behave like the
    core's rows (icons, spacing, active state).
  - **Workspace page** (`/<company>/workspace`): All agents with the org chart, members and invites,
    Audit, Timeline (`/activity/timeline`), Costs (`/activity/costs`), Approvals, Skills, Artifacts,
    Projects, Connectors, Settings, and for owners and admins Plugins and Terminal. Every one of them is
    still reachable from ⌘K.
  - **Home.** The dashboard opens with a greeting that counts what needs you, a getting-started strip
    for new workspaces, **Needs you** (approvals, reviews, blocked tasks, agents in error),
    **Your team right now** and **Latest updates**, above the core's metrics and charts.
  - **Agent profile** (`/<company>/team/<agent>`). A page for each agent: its character and live
    status, title, manager and harness; an **On duty** switch, **Chat** and **Assign task**;
    **Overview** (working now with its own latest notes, recent work, tasks done this week, open tasks,
    spend this month, skills, who it works with) and **Tasks**, plus the core's Instructions, Skills,
    Runs and Settings tabs. Every link to an agent opens the profile, including `/agents/<agent>` and
    `/agents/<agent>/overview`; **Runs** opens the agent's runs under Audit, **Settings** opens
    Harness / Runtime, and `?classic=1` keeps the core's own overview. Pausing and assigning go through
    the core's documented board API as the signed-in person, so the core's permissions and side effects
    apply.
  - **Characters.** Every agent gets a face from its icon and name; `bot`, `cpu` and `circuit-board`
    are robots, and the character is painted over the core header's avatar. Task assignee chips, the
    org chart and the agents list keep the core's icons until the core supports agent pictures.
  - **Renames.** Dashboard is **Home**. The core calls its outside-tools area Connectors, so "Apps"
    means only KyoubeAI's Apps. KyoubeAI's plugin pages are titled by their page and drop the host's
    Back link.
  - Built as a fourth plugin, `kyoube.studio` (0.2.0, `plugins/kyoube-studio`), and a build-time step,
    `docker/theme`, which runs before the rebrand, checks every rule, hook and token against the core
    before writing, and fails the build naming what moved. Every skin rule that hides or moves core UI
    is gated on the Studio plugin, so without it the stock layout shows. `scripts/smoke.sh` signs in
    with headless Chrome (`scripts/studio-live-check.mjs`) to check the design and that fallback, and
    CI keeps its screenshots. `docker/theme` is documented as the second standing exception to "Never
    patch the core". Details: `docs/theme.md`.

### Terminal

- A browser terminal (`kyoube.terminal` plugin, 0.2.4) inside the container for company owners and
  admins: authenticate the agent harnesses, run `kyoube doctor`, and administer the box, without
  shelling into the host.
- Sessions are bound to the user who opened them, survive page reloads (attach/resume), close themselves
  after an idle timeout, and are audited on open/close/denial. Keystrokes and output are never logged.
- Output is pulled with back-to-back `terminal.wait` long-polls (a worker action that answers as soon
  as output past the caller's sequence number exists, when the shell exits, or after a bounded
  timeout), because the core (2026.831.1 through 2026.916.1) never wires its plugin SSE stream bridge.
  The terminal box fits exactly: `scripts/terminal-fit-check.mjs` runs in CI and fails if fitting ever
  changes the box.

### Data

- Every company gets its own isolated Postgres schema and role in the `kyoube` database, created on
  first use and provably unreachable from any other company's role.
- People design and populate it from a **Data** page in the UI; agents use the same operations through
  REST routes under `/api/plugins/kyoube.apps/api/` or the 17 `kyoube.apps:data_*` tools, guided by a
  managed **Kyoube Data** skill. The skill leads with the REST routes, because the core (2026.831.1
  through 2026.916.1) hands a run the tool gateway only when the agent already has an installed MCP
  connection.
- The **Kyoube Data** and **Kyoube Apps** skills reach every company's skill library by themselves:
  `kyoube ensure-plugins` installs them into every company at each container start, the first visit
  to a company's pages does the same, and a company created later gets them on creation. Enabling a
  skill on an agent stays a per-agent choice on the agent's Skills tab.
- Per-person access (from company role) and per-agent access (explicit grants, defaulting to none) at
  four levels (none, read, write, schema), enforced identically for the UI, the tools, and the REST
  routes.
- Read-only SQL (`data_sql_select`) for reporting: single `SELECT` statements only, restricted to a
  company's own tables and an allowlist of safe built-in functions, run with a statement timeout and a
  row cap.
- Dropped tables and fields are recoverable for 30 days (configurable to hard delete), and every
  mutation, schema change, and grant change is recorded in a per-company audit trail.

### Apps

- AI-built, database-backed single-file HTML applications (CRMs, trackers, small internal tools) that
  run sandboxed inside the KyoubeAI UI at `/<company>/app-artifact/<slug>` and talk to a company's Data
  tables through an injected `window.kyoube` SDK; the frame fills the window exactly
  (`scripts/app-frame-check.mjs` runs in CI).
- Agents build, update, and publish apps through the REST routes or the 7 `kyoube.apps:apps_*` tools,
  guided by a managed **Kyoube Apps** skill; people browse a gallery, review an app's source and version
  history, publish, and roll back. `kyoube.apps` is 0.4.3.
- Apps run in an iframe with an opaque origin and a restrictive Content-Security-Policy (no network
  access, no cookies, no host DOM), and every data call an app makes is re-authorised under the
  identity of the person viewing it, so an app can never exceed what that person could already do.

### Files

- A **Files** tab on every project page and a **Files** link under each project in the sidebar
  (`kyoube.files` plugin, 0.3.0). It shows the project's working folder (the configured workspace, or
  the managed folder the core creates for the project and starts its agents in) and lets company
  members browse it, open and edit text files, preview Markdown and images, create files and folders,
  upload, download, rename and delete. The listing and any open file refresh themselves every few
  seconds so an agent's changes appear as they land; a save is refused if an agent changed the file
  since it was opened, with a choice to reload or overwrite.
- HTML files open rendered as the page they are, in a sandboxed frame with no network access and the
  page's own relative stylesheets, scripts and images inlined from the folder; SVG files open as
  drawings. A **View/Edit source** toggle shows the markup.
- A folder icon at the right end of the top bar on every task that belongs to a project docks the
  project folder in a panel on the right of the screen, beside the chat (no backdrop), with the same
  browser and editor; it follows the viewer from task to task until closed.
- Who may browse and who may change files are per-instance settings (**Settings → Plugins → Kyoube
  Files**; by default every role browses and every role but `viewer` edits). No path can leave the
  project folder, symbolic links are never followed, and every change is written to the activity log
  with its path, never its content. `SECURITY.md` has a **Files** section describing the bounds.

### Onboarding and core patches

- The first-run wizard can finish before a harness is signed in. Its **Connect a model** step cannot
  sign a Claude or OpenAI subscription in on a KyoubeAI server (the core allows that only to the local
  operator of a `local_trusted` instance), so under any Connect error it offers **Skip for now and
  connect the harness later from the Terminal page**: the agent is hired without the sign-in and the
  environment test, and the harness is connected afterwards from the Terminal page or with a provider
  key in `.env`. `scripts/onboarding-live-check.mjs` walks the wizard to that skip on every smoke run.
- `docker/core-patches` holds fixes for upstream bugs until their upstream fixes ship, each applied at
  image build time and checked against the pinned core: the onboarding skip above
  (`onboarding-skip-harness-*`), and task chat with a pi agent showing only the agent's own messages
  (`pi-transcript-non-assistant-messages`; upstream's pi transcript parser turns the user turn and
  every tool result into agent text). If a patch stops matching because a build uses a different core
  than the release pins, the error names both versions and the `.env` line to change.

### Operations

- `scripts/backup.sh` / `scripts/restore.sh` back up and restore both databases, the Kyoube cluster
  roles, and the persistent home volume (agent credentials, workspaces) as one unit, rehearsed
  end-to-end in CI.
- Images published to GHCR: release tags (`1.0.0`, plus `latest`) for
  `linux/amd64` and `linux/arm64`, and an amd64-only `sha-<commit>` test image on every push to `main`.
  `docker-compose.yml` runs equally well from a prebuilt image or built from source.
- `scripts/check-pins.sh` and `scripts/bump-core.sh` keep the core image version and the plugin SDK
  version locked together across every file that pins them, enforced in CI.
- A weekly workflow builds and smoke-tests against the core's `:beta` channel and opens an issue on
  failure, so a breaking upstream change is caught before it reaches a stable version bump.
- A written security model (`SECURITY.md`) covering the three trust zones, a governance guide
  (`docs/governance.md`) with copy-paste recommended tool profiles and policies, and a security review
  checklist template for future releases.

### Licence

- Source-available under the Business Source License 1.1 (`BUSL-1.1`). Production use is free for up
  to five users, provided KyoubeAI is not offered to others as a hosted, managed or embedded service;
  evaluation, development and testing are free without limit; any other production use needs a
  commercial licence. Each version becomes available under the Apache License, Version 2.0 four years
  after it is published. `LICENSE` has the terms, `NOTICE.md` the copyright line and the core's MIT
  notice, and contributions need the agreement in `CLA.md` (see `CONTRIBUTING.md`).
