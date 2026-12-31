# Upgrading

Two things move independently: **KyoubeAI** (this repository — the bootstrap CLI, the plugins, the
overlay image) and **the core** (Paperclip — the upstream host image the overlay is built `FROM`).
The core is changed only at image build time (a rebrand, the theme and a short list of fixes in
`docker/core-patches`), so a core upgrade is a version bump and a rebuild, unless one of those steps stops
matching the new core ([What can break](#what-can-break)).

**Take a backup first, every time.** `bash scripts/backup.sh` costs a minute and is the only way
back from a migration you do not like — see [Rolling back](#rolling-back) and
[docs/operations.md](operations.md).

## Upgrading KyoubeAI

Since 1.1, `./update.sh` does all of this: the backup, the new release, your `.env`, the restart and
the check (README, [Update](../README.md#update)). The steps below are the same work by hand, for when
you want to see each one, and what `./update.sh --edge` automates for an install built from source.
`./update.sh` stops the app for the backup only, so the databases and the home volume are saved at the same
moment, and starts it again as soon as the backup is done (also when the backup fails, or the script is
interrupted, after it has stopped the unfinished backup); the downtime is the backup's duration. What is written between the backup and the switch to the
new image is not in the backup. An app that was not running stays stopped. That is what the script of
1.18.3 and later does. An update runs the `update.sh` of the release you are updating from, so an
update from 1.18.2 or earlier backs up with the app running, writes a backup without a `MANIFEST`, and
waits 300 seconds for the new start, as that release's script does.

From source:

```bash
bash scripts/backup.sh
git pull
grep '^KYOUBE_CORE_VERSION=' .env.example .env
git diff ORIG_HEAD -- .env.example     # settings the update added
docker compose up -d --build
docker compose exec app kyoube doctor
```

**Update the core pin in `.env` before you build.** `.env` is yours, so `git pull` never changes it,
but it pins the core with `KYOUBE_CORE_VERSION`. When a release moves to a new core, the `grep` above
shows two different values: copy the `.env.example` one into `.env` (if your `.env` still uses the
0.1.x name `PAPERCLIP_VERSION`, change that line the same way). Otherwise the build uses the old core
and stops at the core-patches step with `this build uses core <old>, but this KyoubeAI release is made
for core <new>`.

From a published image (`KYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai` in `.env`), check out the tag of the
release you are moving to, so `docker-compose.yml`, the scripts and `.env.example` match the image,
then set `KYOUBE_VERSION` in `.env` to the same version:

```bash
bash scripts/backup.sh
git fetch --tags
git checkout v1.0.1                          # the release you are moving to
git diff v1.0.0 v1.0.1 -- .env.example       # settings the release added or changed
# in .env: KYOUBE_VERSION=1.0.1, plus any new settings
docker compose pull                          # must succeed on its own
docker compose up -d
docker compose exec app kyoube doctor
```

Which tags exist, and what is in them: a release tag (`1.0.0`, plus `latest` for the newest
non-prerelease one) is built for **linux/amd64 and linux/arm64**, and is the only kind of tag a
deployment should run. The `sha-<commit>` tags a push to `main` publishes are **amd64-only** — they
exist to test one commit, are not built for arm64 at all, and are not release artefacts.

**Plugins update themselves.** The core loads each Kyoube plugin from its folder in the image when it
starts, so after an update the plugins come up at the versions the new image ships. The entrypoint
also starts `kyoube ensure-plugins --watch`, which compares the plugin versions on disk against the
versions the core has installed. After an update it usually finds every plugin already current: it
logs `skip (already at <version> (ready))` for each and then `plugins ok (installed 0, upgraded 0,
skipped 7)`. It installs a plugin the image adds, and upgrades one the core has not loaded at the
image's version. You do not run `kyoube setup` again, because the board key on the
`kyoubeai-home` volume is still valid: from 1.12.1 the agent rules loop renews it before the core's
30 days run out. An install that ran an earlier release for more than 30 days after `kyoube setup`
may hold an expired key, and so may a stack stopped for weeks, a rollback to 1.12.0 or earlier, or a
restore of a backup more than about 30 days old. If `kyoube doctor` says `Agent token did not
verify`, run `kyoube setup` once ([operations.md](operations.md#the-board-key-expires)). Watch the
start with `docker compose logs -f app`.

When `ensure-plugins` does upgrade a plugin, two paths exist, and which one is taken is decided
upstream. A plain version bump goes through `POST /api/plugins/:id/upgrade`. A manifest that declares a **new capability** cannot be
upgraded without board approval, so `ensure-plugins` soft-uninstalls the plugin (no `purge`, so
plugin data survives) and installs the same path again; the log line says so explicitly. Either way
the end state is the plugin `ready` at the new version. For `kyoube.apps` the uninstall also removes
each company's Kyoube tools connection, so `ensure-plugins` keeps them first, and within a minute the
agent-rules loop connects them again as they were, less any agent deleted since (`kyoube: Kyoube tools
connection brought back in "<company>"` in the log).

`kyoube doctor` is the check that matters. Its `plugins` line lists every `kyoube.*` plugin as
`key@version=status`; every one of them should read `=ready`, at the versions the new image ships.
The watcher looks only once the core answers, so just after a start (when `./update.sh`
runs doctor) the line can warn that the plugin watcher is still at work: run `kyoube doctor` again
a minute later. With no watcher running, a plugin behind the image or not installed fails the line.
A plugin stuck in another status has its own log under **Settings → System plugins → *plugin* →
Status → Recent Logs**.

If a plugin is deliberately disabled by an operator, `ensure-plugins` leaves it alone and says so —
that is not a failure, but `doctor` will not call it `ready` either.

## A new Postgres major version

Read-only SQL (`data_sql_select`, `POST /sql`) checks every statement against Postgres's own
analysis of it, and reads that analysis in a form Postgres keeps for itself and changes between
major versions. Each KyoubeAI release knows it for the major versions it was built and tested on:
**16 and 17** as of 1.19.0. The shipped compose file pins `postgres:17-alpine`.

- **Before you move the database to another major version** (a new image tag, `pg_upgrade`, a
  managed service's upgrade), check that the KyoubeAI release you run names that version here. If
  it does not, update KyoubeAI first, or stay on the Postgres version you have.
- **If the database runs a version the release does not know**, nothing is read wrongly: every
  `sql_select` call is refused with `disabled: sql_select is switched off on this server: … this
  database runs Postgres 18 …`, `kyoube doctor` fails its **apps sql isolation** line with the same
  reason, and the app log has one line saying so. Tables, rows, apps and every other data tool work
  as before. There is no setting that turns the check off.
- **Minor versions** (17.4 to 17.11) need nothing: Postgres does not change that form within a
  major version.
- **For maintainers:** adding a major version is a code change with its own tests
  (`plugins/kyoube-apps/scripts/sql-node-inventory.mjs` says how).

## Moving to 1.25

From 1.23, 1.24 or 1.25.0 run `./update.sh`. From 1.22 or earlier, read [Moving to 1.23](#moving-to-123)
first and use the 1.25.1 update script. The core remains at 2026.1207.0.

- **The model picker follows the active Codex CLI in 1.25.1.** For GPT-6.3 Astra, use a CLI that
  lists it, such as 0.180.0. The default image stays on 0.174.0. Choose Automatic under
  **Workspace → Harnesses** to get newer stable versions, then reload the agent settings.
  Existing models and reasoning settings are preserved.
- **Codex uses one command.** On startup KyoubeAI removes the old user-level standalone or npm
  installation linked from `~/.local/bin/codex`. It saves an unrecognised command as
  `codex.before-core`. Account data, skills, sessions and agent settings stay in place.
  The Terminal, the default local agent bridge and version checks use `/usr/local/bin/codex`.
  If you set an agent's command explicitly to the retired path, change it to the default.
- **Image CLIs follow core by default.** Instance admins can enable independent stable updates in
  **Workspace → Harnesses**. See [Harness updates](operations.md#harness-updates). Studio moves
  to 0.10.0 and Terminal to 0.3.1.

## Moving to 1.24

1.24 keeps the core at 2026.1207.0, and there is nothing to change before you update. From 1.23, run
`./update.sh`; `./update.sh --rollback` returns to the release you were on. From 1.22 or earlier, read
[Moving to 1.23](#moving-to-123) first and update with the script of 1.24.1, as it says.

- **Apps can open links in a new tab.** `kyoube.apps` moves to 0.19.0 on the next start, and nothing
  migrates. The apps you have keep working as they are. To let one open links, publish a version that
  calls `kyoube.ui.openLink` and, for sites it should open without asking, names them in the
  manifest's `links`; a person confirms new sites when publishing
  ([Opening links](apps.md#opening-links)).
- **1.24.1 refuses an oversized request by its size**, so that one request can't use up the server's
  memory. Requests of an ordinary size work as before. `kyoube.apps` moves to 0.19.1 and `kyoube.files` to
  0.6.2 ([Oversized requests](../SECURITY.md#oversized-requests)).
- **An app made for 1.24 on an older KyoubeAI.** 1.23 and earlier refuse a manifest that has `links`,
  and have no `kyoube.ui.openLink`, so an app shared between instances should check for it and leave
  `links` out until they are all on 1.24.
- **Rolling back.** `./update.sh --rollback` restores the backup the update took, so app versions
  published since the update go with it.

## Moving to 1.23

1.23 moves the core from 2026.1117.0 to 2026.1207.0, past 2026.1202.0. Read [Before you
update](#before-you-update) first.

**Update with the `update.sh` of 1.23 or later.** An update runs the `update.sh` of the release you are updating
from, and the checks below are in the scripts of 1.23 and later. From 1.22 or earlier, check out 1.25.1 first and
run its script:

```bash
git fetch --tags
git checkout v1.25.1
./update.sh
```

It updates the stack from the release the stack runs (`KYOUBE_VERSION` in `.env`) to 1.25.1, backing up
first, and `./update.sh --rollback` returns to that release. On a source build, run `git pull` before
`./update.sh --edge`. A plain `./update.sh` on 1.22 runs the script of 1.22, which neither checks the
sign-in accounts before the backup nor shows the notice below, so run the query below by hand before
it. If the first start after it stops at migration `0465` (`docker compose logs app`), fix the accounts
as below and run `./update.sh` again: the checkout is the new release's by then, and its script resumes
the update.

### Before you update

- **Sign-in accounts that share a provider and an account id stop the update.** Core 2026.1202.0
  moves Better Auth to its 1.7.16 security release, and its migration `0465` makes each pair of
  `provider_id` and `account_id` in the core's `account` table unique. If two sign-in accounts share a
  pair, the migration fails and the first start of 1.23 stops. Before it asks anything, `./update.sh`
  looks for such pairs with upstream's own query. If it finds any, it lists each as
  `provider_id|account_id|count` with the query, and stops before the backup, the download or any
  other change. If it cannot read the database, it warns and goes on. An update into 1.23 that stopped
  part way, such as one the script of 1.22 began, is not started again while a pair is there, and
  `./update.sh --rollback` still undoes it. Only an update from 1.22 or earlier is checked; once
  `0465` has run, the index keeps such pairs out.

  To check by hand:

  ```bash
  docker compose exec -T db psql -U kyoubeai -d kyoubeai -c \
    "select provider_id, account_id, count(*) from account group by provider_id, account_id having count(*) > 1"
  ```

  No rows means there is nothing to do. KyoubeAI signs people in with an email and a password only,
  so each pair is `credential` and one person's user id: two password rows for one person. Take a
  backup (`bash scripts/backup.sh`), then list the rows of each pair, newest first:

  ```bash
  docker compose exec -T db psql -U kyoubeai -d kyoubeai -c \
    "select id, provider_id, account_id, user_id, updated_at from account where (provider_id, account_id) in (select provider_id, account_id from account group by provider_id, account_id having count(*) > 1) order by provider_id, account_id, updated_at desc"
  ```

  Keep the newest row of each pair, which holds the password set last, and delete the others by their
  `id`. Then run `./update.sh` again.

  ```bash
  docker compose exec -T db psql -U kyoubeai -d kyoubeai -c "delete from account where id = '<id>'"
  ```

- **No `ACPX_AUTH_*` variable on the server.** Since core 2026.1202.0 a run on the core's ACP engine
  (every Claude Code agent without `engine: cli`, among others) refuses to start while an
  `ACPX_AUTH_*` variable is set in the server's environment, since it would sign every agent in with
  that one credential: `Remove ACPX_AUTH_… from the KyoubeAI server environment`. KyoubeAI's
  compose file passes none to the app. If a compose override of yours adds one, remove it, and give
  each agent an AI connection instead. The same goes for the core's
  deployment-wide OAuth client variables (`PAPERCLIP_TOOL_OAUTH_*`), which the compose file does not
  pass either: from 2026.1207.0 they reach only the gallery app they are set for, and a pasted custom
  MCP server needs an OAuth client of its own.
- **Assistant connections are always on.** Core 2026.1202.0 retires the experimental switch: the
  Settings → Experimental toggle is gone and a stored off is ignored, so every instance with an
  `https://` or `localhost` address serves `/mcp/kyoubeai` and its sign-in. A connection still exists
  only after a person approves it for one company. If you kept the feature off, block `/mcp/kyoubeai`
  at your reverse proxy ([mcp.md](mcp.md#keeping-assistants-out)). `kyoube doctor` no longer reports
  it as off.
- **The AWS connector and GitHub review bots are always on.** Core 2026.1207.0 takes both out of
  Experimental and ignores a stored off, and review bots no longer need the Chat connectors switch,
  so both are offered in every company. The AWS role sign-in needs a public `https://`
  address AWS can reach, with `/oidc/companies/<id>/.well-known/openid-configuration` and
  `/oidc/companies/<id>/jwks.json` open through your proxy; the access-key method works anywhere.
- **Google Workspace connects through your own Google OAuth client.** **Plugins → Google Workspace →
  Connect** offers only **Use your own Google OAuth app**. Its note, "Connecting Google through
  KyoubeAI works only on KyoubeAI Cloud", names upstream's hosted service, Paperclip Cloud, which no
  KyoubeAI instance is. On every KyoubeAI instance, create an OAuth client in Google Cloud
  ([Google's guide](https://developers.google.com/workspace/guides/create-credentials#oauth-client-id))
  and enter it there. On a `localhost` or `127.0.0.1` `KYOUBE_PUBLIC_URL` with a `KYOUBE_PORT` other
  than 3100, the core puts port 3100 in the OAuth redirect URI of the apps connected under Plugins,
  Google Workspace among them, so their sign-in returns to `localhost:3100`. Connect them where
  `KYOUBE_PUBLIC_URL` is the instance's real `https://` address, or on a local stack on port 3100.
  The connector is still behind its experimental switch. From 2026.1207.0 the core deletes what it
  read from Google when access ends: the connection is removed, a grant is revoked, or the member who
  connected leaves the company.
- **The first start migrates for a little longer.** The core's migrations `0452` to `0513` run at the
  first start; none drops a table. On a copy of a demo instance's backup they took 9.4 seconds, and the
  app was healthy 32 seconds after the restart. A long task and run history takes longer: `0511`, for
  one, sorts every task into a scope in batches. `./update.sh` waits `KYOUBE_START_TIMEOUT` (600
  seconds by default); if it gives up while the log still shows migrations, let the start finish and
  run `./update.sh` again.
- **Some existing tasks become private.** Migration `0500` makes each existing task that came from a
  person's automation conversation, a responsibility dashboard or bar, or a status update private to
  the person who created it, even with the experimental Responsibilities off. Others see such a task
  only as the core's private tasks allow, and Kyoube's plugins cannot read it
  ([groups.md](groups.md#private-tasks-and-projects)).
- **What the update says before it asks.** On an update from 1.22 or earlier, `./update.sh` says that
  after the first start the core's native runner (KyoubeAI Runner) is on. It runs upstream's
  Antigravity, and new agents still use the CLI adapters
  ([operations.md](operations.md#new-agents-use-the-cli-adapters)). An instance admin who wants it off
  turns it off under Settings → Adapters after the update. When agents here use KyoubeAI's retired
  Antigravity adapter (`antigravity_local`), it also says how many move to the core's own Antigravity
  (Google Antigravity on the Harness / Runtime page) when 1.23 starts, terminated agents not counted,
  and what each moved agent then needs: an Antigravity sign-in (Google account) or a Gemini API key,
  chosen as a managed connection on the agent's Harness / Runtime page, then **Retry now**. It no
  longer offers to install `agy`: KyoubeAI installs the runtime the core's Antigravity pins in the
  background when an agent needs it.
- **1.23.1: agents are no longer told that a tool call failed when it worked.** For a tool that answers
  no structured data, which is every Kyoube tool, core 2026.1207.0 sent an empty `structuredContent`
  field. MCP allows only an object there, and newer Claude Code versions check it (seen on 2.1.354), so
  an agent was told that its call had failed after the change had been saved, and could make the change
  twice. 1.23.1 leaves the field out (temporary core patch
  `mcp-tool-result-structured-content`). Changes made twice before the update stay as they are: check
  the tables agents wrote to. 1.23.1 also keeps the native runner on offer after a slow start (temporary
  core patch `runner-start-probe-waits`); new agents stay on the CLI adapters. From 1.23.0, run `./update.sh`; `./update.sh --rollback` returns to
  1.23.0. The plugins are unchanged, and nothing migrates.
- **1.23.0 is not a rollback floor.** `./update.sh --rollback` returns to 1.22 by restoring the backup
  the update took, which holds both databases and the home volume. The core's migrations, the agents'
  move to the core's Antigravity and the runner setting go back with it, so the runner is off again
  where 1.19 to 1.22 turned it off. Unlike core 2026.1117.0 with skill files
  ([1.19.0 is a rollback floor](#1190-is-a-rollback-floor)), cores 2026.1202.0 and 2026.1207.0 move
  nothing out of PostgreSQL at start on a KyoubeAI instance. Migrations `0452` to `0513` add tables,
  columns and indexes and change rows in place. The new background work deletes content (data read
  from connected apps, Google data when access ends) instead of moving it. The core's moves to object
  storage need S3 storage and were already in 2026.1117.0 (run logs and traces), or run only when
  Paperclip Cloud asks for them (agent files, skill packages, workspaces). 1.19.0 stays the floor. A
  backup taken on 1.23 is still newer than a 1.22 image: the `scripts/restore.sh` of 1.22 refuses it
  unless you pass `--force-version`, and an older image on newer data is unsupported
  ([Rolling back](#rolling-back)).

### What people see

- **Plugins.** The sidebar's Connectors page is now the **Plugins** marketplace, with categories and a
  page for each plugin; Review is now Reviews, and the connection page and the Connect account dialog
  are redesigned. Settings' Plugins is now **System plugins**: a Kyoube plugin's settings are under
  **Settings → System plugins → *plugin***, and its log under that page's **Status → Recent Logs**. The
  Workspace page's cards say Plugins and System plugins.
- **Runs say what they are doing while they start:** Getting ready, Waking up, Preparing workspace,
  Restoring or Resuming session, Connecting tools, Starting agent, in place of "Thinking".
- **Personal archiving.** Archive a task for yourself from Mine, Unread or a task row, with Undo and an
  Archived view; new activity brings it back.
- **Reactions on artifact comments.** Mark a comment done, checked, thumbs-up or question; a person's
  question reaction wakes the assignee once, and done does not resolve the thread.
- **Phones.** Task detail, chat, goals, the Coordinator inbox, tables, popovers, settings and
  navigation work on phones. The core now places toasts and lays out the agent header on phones
  itself; KyoubeAI keeps only its cap of two toasts.
- **Onboarding.** The first chat opens with a welcome and three choices and starts no run until you
  pick one. **Skip for now and connect the harness later from the Terminal page** now also shows under
  the Connect step's subscription sign-in, while it waits for the code and after it ends. An agent
  created that way stays "verifying" with an authentication error: once you have connected its harness
  from the Terminal, press **Retry** on the agent.
- **A task with a pull request deliverable waits for the merge.** From core 2026.1202.0 the core accepts
  Done for such a task only once GitHub shows the pull request merged; an open, draft or closed one
  keeps the task open, with feedback to the agent.
- **Antigravity is the core's own harness.** Every agent on KyoubeAI's retired Antigravity adapter
  (`antigravity_local`), terminated ones included, moves to the core's Antigravity (**Google
  Antigravity** on the Harness / Runtime page) at the first pass of the agent-rules loop after the
  start, with the rules on or off. Each keeps its name, instructions and reporting line, and its model
  when the core lists the same id; otherwise it gets `gemini-3.1-pro-low`, and the log line
  (`kyoube: moved … agents in "<company>" …`) names the change. On a copy of the demo instance, 5 of 34
  agents changed model, 3 of them from Claude Opus 5.5. The sign-in is one per company, the company's
  **Antigravity** connection. Each moved agent needs an Antigravity sign-in (Google account) or a
  Gemini API key: choose it as a managed connection on the agent's Harness / Runtime page, then press
  **Retry now**. Do this before you give a moved agent work: until then its Overview still says "On
  duty" and does not ask for the sign-in, and a task given to it fails. The runtime the core's
  Antigravity pins downloads in the background once an agent is on it, under the home volume;
  `kyoube doctor`'s `antigravity runtime` line warns while it is missing and an agent is on
  Antigravity.
  `kyoube harness install agy` and the `agy` harness are gone; an `agy` installed earlier stays in
  `/kyoubeai/.local/bin`, unused ([README](../README.md#antigravity)).
- **The core's native runner is on.** The core's Antigravity runs on nothing else. The first start of
  1.23 turns the runner on once wherever the default of 1.19 to 1.22 turned it off, also where an admin
  later turned it off by hand: check Settings → Adapters after the update, and turn it off again if you
  want it off. New agents still use the CLI adapters, through the standing core patch
  `new-agents-default-to-cli-adapters`, and the agent page no longer shows **Upgrade runner** for
  existing Claude, Codex and Grok agents, so the runner is reached through runner-only harnesses or the
  API. `KYOUBE_NATIVE_RUNNER` is retired: an instance that set it to `on` now makes new agents on the
  CLI adapters too ([operations.md](operations.md#new-agents-use-the-cli-adapters)).

### Security fixes from the core

- Links clicked in chat, artifacts, interactions, MCP app views and plugin pages open only for
  `http(s)` or same-origin addresses.
- Tool-call request bodies are kept out of failed-request logs.
- A tool review in an agent chat can be approved only by the chat's owner and the people who may
  resolve reviews.
- An agent's own connection installs are enforced on every transport, not only for plugin tools.

### What KyoubeAI does underneath

- **The Kyoube tools are connected once per company.** Since core 2026.1202.0 an agent reaches a
  plugin's tools only through a connection of that plugin. KyoubeAI connects `kyoube.apps`' Kyoube
  tools (**Plugins → Kyoube Data & Apps**) in each company that has no connection of them, for the
  whole company with every tool on, and logs `kyoube: Kyoube tools connected in "<company>"`. On an
  existing company the core's own legacy-access job usually makes that connection at the update
  instead. A connection KyoubeAI makes shows as created by whoever ran `kyoube setup`; the one the
  core makes at the update has no creator, and its row on **Plugins → Kyoube Data & Apps** shows
  **Unknown** where the creator's name goes. Either one is the company's Kyoube tools connection, and
  removing it takes the tools away for good. Each agent still needs its data access level (**Company
  Settings → Data access**). To take the tools away in a company, remove the connection (on **Plugins → Kyoube Data & Apps**, its ⋯ menu, **Remove connection**) or
  disable it (`PATCH /api/tool-connections/:id` with `{"status": "disabled"}`); **Tool permissions** on
  the same page sets each tool to Off, Ask first or Allowed. KyoubeAI leaves a company that has a
  connection of them alone, a disabled or removed one included, and never connects them there again;
  `kyoube doctor`'s `kyoube tools` line names a company whose only connections of them are removed.
- **New core surfaces are refused to restricted people.** In a need-to-know company, an operator or
  viewer who does not see everything is refused, whole, what core 2026.1207.0 adds that reaches tasks
  across the company: a task's key-value labels (`PATCH /issues/:id/kv-labels`), the experimental
  Responsibilities, the headless API's per-task actions and company-wide routes, and live events of
  the new types, which reach them empty. Nothing of those is filtered for them. Their Inbox follows
  the core's new one, worked out over the items they may see: each view's count, the **For you**
  badge (with no day boundary), waiting and snooze, and receipts only of tasks they may see. Each of
  their Inbox requests now reads the core twice ([SECURITY.md](../SECURITY.md#visibility)).
- **Three more standing core patches.** `agent-key-connect-admins-only` lets only an owner or admin,
  or an instance admin, connect an agent through the headless API or approve a CLI sign-in that asks
  for an agent's key, as `POST /api/agents/:id/keys` already required
  ([SECURITY.md](../SECURITY.md#who-can-run-an-agents-tools)).
  `mcp-skill-review-needs-skills-create` makes approving or declining a skill a connected app
  publishes need `skills:create`, so operators are refused
  ([SECURITY.md](../SECURITY.md#who-sets-up-agents)). `new-agents-default-to-cli-adapters` keeps new
  agents on the CLI adapters with the runner on. The register lists 58 standing entries and 17
  temporary ones ([core-patches.md](core-patches.md)).
- **Core patches redone, none removed.** Where the new core moved the code they anchor on, the core
  patches, the theme and the rebrand were redone. The first-run wizard's **Skip for now** gained one
  temporary entry, `onboarding-skip-harness-signin`, for the subscription sign-in. KyoubeAI's own
  Antigravity adapter (`packages/adapter-antigravity`) is removed from the image.
- **Plugin versions.** Kyoube Studio moves to 0.9.1 (an agent on the core's Antigravity shows its
  harness as Antigravity, not `paperclip_runner`, and the Workspace page's cards say Plugins and System
  plugins), `kyoube.apps` to 0.18.1,
  `kyoube.files` to 0.6.1 and `kyoube.license` to 0.1.3 (their texts name **Settings → System
  plugins**). Each comes up at its new version on the first start, with its settings and connections
  as they were.

## Moving to 1.22

1.22 keeps the core at 2026.1117.0, and there is nothing to change before you update. From 1.21.4, run
`./update.sh`; `./update.sh --rollback` returns to 1.21.4. From 1.20.2 or earlier, read
[Moving to 1.21](#moving-to-121) first: 1.21 changes what operators may do.

- **The org chart shows who reports to whom.** Kyoube Studio moves to 0.9.0 on the next start, and
  nothing in the core, your data or your settings changes
  ([Studio 0.9.0](#the-org-chart-shows-who-reports-to-whom-studio-090)).
- **The Apps page is a store.** `kyoube.apps` moves to 0.18.0 on the next start, and its first start
  adds a `category` column to `kyoube_meta.apps` and the tables `app_open_marks` and `app_open_days`
  (`0010_app_store.sql`). Opens count from the update on, and existing apps sit under "Other" until
  someone gives them a category ([`kyoube.apps` 0.18.0](#the-apps-page-is-a-store-kyoubeapps-0180)).
- **Rolling back.** `./update.sh --rollback` restores the backup the update took, the whole database,
  so the column and the tables go, and with them the categories given and the opens counted since the
  update.

## Moving to 1.21

**Before you update, make admins of the operators who set up agents.** From 1.21 operators do not
set agents up, and the first start of 1.21 removes every permission outside the operator role's six
from every operator, the eight agent-setup permissions among them. An operator you make an admin
first keeps setting agents up; otherwise an owner can give one operator the permissions back through
the API after the update ([groups.md](groups.md#operators)).

1.21 keeps the core at 2026.1117.0 and the plugins as they are, so nothing migrates besides the
one-time cleanup below, and `ensure-plugins` upgrades nothing. From 1.20.2, run `./update.sh`;
`./update.sh --rollback` returns to 1.20.2. From an earlier release, read
[Moving to 1.20](#moving-to-120) too.

- **1.21.1: tables made before 1.20 get their indexes.** On 1.20.0 to 1.21.0, every index Apps
  builds in the background failed: the indexes an existing table lacks
  ([Moving to 1.20](#moving-to-120)) and the `(updated_at, id)` index of a table's first AI column.
  Each build takes an advisory lock, and since 1.19.0 the start step leaves advisory locks to Apps'
  login role alone, while the build took its lock as the company's role. At every start the log said
  `data index not built; it is tried again at the next start`, with `permission denied for function
  pg_try_advisory_lock`, for each such table. Tables made on 1.20 or later had their `created_at`
  index from the start, and so did a table made with an AI column its `(updated_at, id)` one. Reads of
  a table without its index are slower on a large table, and nothing else changes: no data is
  affected, and schema changes go ahead. 1.21.1 takes the lock as the login role and builds as the
  company's role, so its first start builds every missing index in the background and logs `data
  indexes checked` with `"failed":0`; `kyoube doctor` lists `kyoube.apps` 0.17.1. From 1.21.0, run
  `./update.sh`; `./update.sh --rollback` returns to 1.21.0.
- **1.21.2: agents get their skills again.** Core 2026.1117.0 gives an agent a skill installed from
  its catalog, GitHub, skills.sh or a URL only from a saved version of the skill. A skill installed
  before 1.19 and not edited since has none, so from 1.19.0 agents ran without such skills: the
  Kyoube Data, Kyoube Apps and Kyoube Decisions skills and any skill imported from GitHub, though they
  were still turned on for the agent. The first start of 1.21.2 saves a version of each, labelled
  `Saved by KyoubeAI at start`, with the skill's files as they are, and logs `saved a version of N
  skills that had none, so agents get them again from their next run`; later starts find nothing to
  do. Saving a GitHub or skills.sh skill fetches its files at the commit it was installed from. A
  skill that cannot be saved is logged at each start, and `kyoube doctor`'s `skill versions` line
  fails and names it until it is saved. From 1.21.1, run `./update.sh`; `./update.sh --rollback`
  returns to 1.21.1.
- **1.21.3: agents get the current Kyoube skills.** The core installs a plugin's skill in a company
  once and never changes that copy, so a company made before a Kyoube skill's text changed kept the
  old text. The first start of 1.21.3 resets each company's copy of the Kyoube Data, Kyoube Apps and
  Kyoube Decisions skills that has an older KyoubeAI text to the current one, through the core's reset
  to the plugin's text: the same skill, still turned on for the same agents, with the old text kept in
  its versions (1.21.2's step saves it first). It logs `brought the text of these Kyoube skills up to
  this release's` with the companies and skills it changed, and later starts find nothing to do. A
  copy whose text matches no text KyoubeAI shipped was edited in that company: it is left as it is,
  and the start logs `left the text of these Kyoube skills as it is, since it was edited in the
  company`. A skill installed before 1.19 also takes the name a newer install gives it
  (`plugin-apps-kyoube-data`, `plugin-apps-kyoube-apps`, `plugin-apps-kyoube-decisions`); its key
  does not change, so agents keep it. `kyoube doctor` lists `kyoube.apps` 0.17.2. From 1.21.2, run `./update.sh`;
  `./update.sh --rollback` returns to 1.21.2.
- **1.21.4: agents see only the current Kyoube skills.** Antigravity and pi keep links to a
  company's skills in a folder of their own (`~/.gemini/config/skills`, `~/.pi/agent/skills`), named
  after the skill. After 1.21.3 renamed the Kyoube skills installed before 1.19, the links under the
  old names stayed and still pointed at the old text, so agents on those harnesses were given the old
  Kyoube Data skill next to the current one. The first start of 1.21.4 removes each harness link to a
  company skill folder that no skill of that company uses any more, and logs `removed N old links to
  skill folders that no skill uses any more` with each link; later starts find nothing to do. Only the
  links go: the old folders stay, and the old texts stay in each skill's versions. From 1.21.3, run
  `./update.sh`; `./update.sh --rollback` returns to 1.21.3.
- **What an operator does from 1.21.** An operator holds six permissions: `users:invite`,
  `tasks:assign`, `tools:use`, `tools:view_audit`, `audit:view_agent_actions` and `commentary:view`.
  They give agents work, invite people (as operators or viewers), use tools and read the tool and
  agent-action audit and agents' commentary. They no longer hold `agents:create`,
  `agents:configure`, `skills:create`, `environments:manage`, `tools:admin`,
  `tools:manage_connections`, `tools:manage_profiles` or `tools:manage_runtime`, so they cannot
  create an agent or change one, pause, resume, terminate or delete one (Studio's **On duty** switch
  says "Could not pause the agent" or "Could not resume the agent"), or connect accounts for the
  company or its agents (an email inbox among them); their own personal connections stay. Core
  2026.1117.0 never checks `environments:manage`: environments are for instance admins only. Where
  the core asked for none of these, a 403 now refuses an operator: approving or rejecting an agent's
  hire (`hire_decision_agent_setup_required`; through a plugin, a plain error), approving an agent's
  join request (`agent_join_agent_setup_required`), creating an invitation that lets an agent join
  (`agent_invite_agent_create_required`: `allowedJoinTypes` `"agent"`, or `"both"`, which the API
  uses when a request names none; the core's invite page sends `"human"` for people, and through the
  API an operator sends `"allowedJoinTypes":"human"`), a company import that creates agents
  (`import_agent_create_required`; the full import route and the safe route
  `POST /api/companies/:companyId/imports/apply` alike, which also ask an instance admin for an import
  into a new company), replaces them (`import_agent_configure_required`) or writes company skills,
  creating or changing company skills, a skill's saved test inputs and test-run templates included
  (both `skill_change_skills_create_required`), and an onboarding seed that creates or renames an
  agent (`onboarding_agent_create_required`). An import sent to the full route with `?async=1` is
  answered with a job at once, so a refusal there shows as a failed import job, not a 403. Imports
  that touch no agent and no skill, running a skill's test, reading skills, a person's join request
  and a seed without an agent are unchanged. The core's pages may still show operators **New agent**
  and agent settings; the core refuses the request. Owners, admins, instance admins and viewers are
  unchanged, and so are agents, except that an agent holding `joins:approve` now also needs
  `agents:create` to approve an agent's join request. An agent that joins through an invitation an
  operator made before 1.21 gets, of the permissions the invitation names, only those the operator
  holds at approval, with every new agent's defaults; the others are left out without a message. A
  membership role of `member`, an empty role or a role the core does not know counts as operator, as
  in the core ([SECURITY.md](../SECURITY.md#who-sets-up-agents)).
- **The first start leaves existing operators the six, once.** It removes every permission outside
  the operator role's six from every person whose membership role is operator, in every company and
  whatever the membership's status (suspended and pending included), and keeps the six as they are,
  at any scope. Besides the eight, that removes owner and admin permissions (`joins:approve`,
  `users:manage_permissions`) still held by people made operators before 1.21, since the core's role
  change kept them. Owners, admins and viewers keep theirs. It records that it ran in the core's
  database (table `kyoube_once`), in the same transaction, and logs `[kyoube] operators: removed
  <rows> permissions outside the operator role from <people> people in <companies> companies
  (once)`. Later starts change nothing and log nothing. It cannot tell a role default from a
  permission an owner gave an operator deliberately before the update: those are removed too,
  whichever permission they are. Permissions given after the first start last across restarts. If
  the cleanup fails, nothing is changed and the server does not start: the log says `KyoubeAI server
  failed to start`, the server exits with code 1, and the container keeps restarting and trying
  again, so `./update.sh` reports that KyoubeAI did not come back healthy. Read
  `docker compose logs -f app` for the error; if you cannot fix it, `./update.sh --rollback` returns
  to 1.20.2.
- **Exceptions.** To let one operator set up agents, make them an admin. An owner, or anyone with
  `users:manage_permissions`, can instead give an operator any of the eight through the core's API:
  `PATCH /api/companies/:companyId/members/:memberId/permissions` with the person's whole list, as
  `{"grants":[{"permissionKey":"…"}, …]}`, since it replaces the list (the member's id and current
  permissions come from `GET /api/companies/:companyId/members`; [groups.md](groups.md#operators)
  has the commands). It lasts across restarts, and a later role change to operator removes it
  again. A role change to admin or owner gives that role's permissions at once, without a restart.
- **Agent invitations operators made before the update.** They stay valid until they expire or are
  revoked, and whoever files an agent's join request through one can claim the agent's API key once
  an owner or admin approves it. Revoke the pending ones an operator made, before you update or
  right after; with `$KYOUBE_URL`, `$BOARD_API_KEY` (a board API key of an owner of the company) and
  `$COMPANY_ID`:

  ```sh
  # Pending invitations that let an agent join, with who made each
  curl -fsS -H "Authorization: Bearer $BOARD_API_KEY" "$KYOUBE_URL/api/companies/$COMPANY_ID/invites?state=active&limit=100" \
    | jq '.invites[] | select(.allowedJoinTypes != "human") | {id, allowedJoinTypes, invitedBy: (.invitedByUser.email // .invitedByUserId), expiresAt}'

  # Revoke one, by its id from the list
  curl -fsS -X POST -H "Authorization: Bearer $BOARD_API_KEY" "$KYOUBE_URL/api/invites/$INVITE_ID/revoke"
  ```

  A join request already filed through such an invitation waits for an owner or admin: approve it
  only when you know who filed it, and reject it otherwise.
- **What stays.** Anyone who may assign tasks, operators included, can set a project's, a task's or
  an execution workspace's provision, teardown and runtime-service commands, which run on the
  server; anyone who may give an agent work can ask it to run commands; and operators can still
  propose agents (they can file a `hire_agent` approval, and an agent can ask to be hired), which
  owners and admins decide. A `hire_agent` approval can carry any configuration, a `process` command
  included, and an operator can request a revision and resubmit it, so read what you approve.
  Owners and admins decide only while the company's `requireBoardApprovalForNewAgents` setting is
  on, and any member but a viewer can change it (`PATCH /api/companies/:companyId`): check it after
  the update. Whoever files an agent's join request can claim the agent's API key once it is
  approved, and a new agent holds the core's defaults for new agents (`agents:configure`,
  `skills:create` and the `tools:manage_*` permissions among them, company-wide) and what its
  invitation names, so read the permissions an invitation names and approve an agent's join request
  only when you know who filed it. Someone an owner gave `agents:create` alone can add company skills
  by installing a team from the core's teams catalogue
  (`POST /api/companies/:companyId/teams/catalog/:catalogId/install`), which asks only
  `agents:create`. With the experimental Dot binding on (`enableOpenAiDot`), any
  signed-in member but a viewer can pair a ChatGPT Dot with a Dot runner agent (provider
  `openai_dot`) and revoke the pairing. So invite people you do not trust with the server as viewers.
- **Rolling back.** `./update.sh --rollback` restores the backup the update took, the whole
  database, so the operators' permissions and the cleanup's record come back together. Updating to
  1.21 again runs the cleanup again. Going back to an earlier image without `--rollback` keeps the
  database and the cleanup's record, so updating to 1.21 again does not run it again.

## Moving to 1.20

1.20 keeps the core at 2026.1117.0, so the core runs no migrations, and `./update.sh --rollback`
returns to 1.19 by restoring the backup the update took. There is nothing to change before you
update.

- **1.20.2: only owners and admins create an agent's API key (security).** Up to 1.20.1, anyone
  who may manage agents, operators by default, could create an API key for any agent of their
  company and act as that agent with it, past their groups and past 1.20.1's refusals on the tool
  routes. 1.20.2 lets only an owner or admin of the agent's company, or an instance admin who is a
  member of it, create one: `POST /api/agents/:id/keys` (the agent page's **Create API Key**)
  answers anyone else a 403 `agent_key_admin_required`. Keys made before the update keep working
  until revoked; the agent's key list gives the user id of the person each was made for, so you can
  revoke any you did not expect. If an operator needs to create keys, make them an admin, or have an
  owner create them. This closes the quiet way only: an operator may still set the command an agent
  runs, which runs in the container as the server's user and so reaches the whole instance. Invite
  people you do not trust that far as viewers
  ([Who can run an agent's tools](../SECURITY.md#who-can-run-an-agents-tools)).
- **1.20.1: a person can no longer run an agent's tools (security).** Up to 1.20.0, any member who
  is not a viewer could run an agent's tools, such as the Apps Data and connection tools, as any
  agent of their company with an API request of their own, using that agent's data access and
  connections whatever their groups said. 1.20.1 refuses every person on the two routes that allowed
  it: `POST /api/plugins/tools/execute` answers a 403 `plugin_tool_agent_only` and
  `POST /api/tool-gateway/sessions` a 403 `tool_session_agent_only`. Agents' own tool calls and
  sessions, and everything a person does in the app, are unchanged. A script that called either
  route with a person's session or a board API key now gets the 403. A tool session opened before
  the update stays valid until it expires (an hour at most) or its run ends. An operator who may
  manage agents could still create an agent's API key and act as the agent with it, until 1.20.2
  ([Who can run an agent's tools](../SECURITY.md#who-can-run-an-agents-tools)).
- **Company tables get indexes on the first start.** Apps gives every company table an index on
  `created_at`, and each table with an AI column one on `(updated_at, id)`. After it starts it builds
  those that existing tables lack, in the background, one table at a time with
  `CREATE INDEX CONCURRENTLY`, so reads and writes go on; the log says `building data indexes` and
  then `data indexes checked`. Both indexes of a table of two million rows took about 1.3 seconds in
  a measurement. While a table's index is being built, a schema change on that table (from the Data
  page, an app or an agent) waits up to 15 seconds, 5 in an agent's tool call, and is then refused
  with `conflict`: `an index of table "<name>" is still being built; try the change again in a
  minute`. An index that cannot be built is logged (`data index not built; it is tried again at the
  next start`) and tried again at the next start. A table with an AI column writes about half as much
  again to Postgres's WAL on each update, as measured.
- **Backups and restores use the app's own image.** On 1.20, `scripts/backup.sh` and
  `scripts/restore.sh` tar the home volume in a throwaway container of the app container's image
  instead of `alpine:3.20`, so they download nothing
  ([operations.md](operations.md#targeting-a-non-default-stack), at the end of that section). The
  update itself still runs 1.19.0's scripts: its backup is taken before the checkout moves, and
  `./update.sh --rollback` to 1.19 runs 1.19.0's `restore.sh`. Both use `alpine:3.20` unless
  `KYOUBE_BACKUP_IMAGE` is set in the environment they run in, so a host that cannot reach Docker Hub
  needs `alpine:3.20` on the machine, or that variable, for the update and a rollback, as on 1.19.
- **A backup taken while the app runs ends with a notice.** When `tar` saw files change or disappear
  while it read them, `backup.sh` ends, after its unchanged `backup written to` line, with
  `backup: the home volume was archived while the app was running; files or folders that changed or
  were removed while tar read them: N. Stop the app first (docker compose stop app) for a
  point-in-time copy.` and exits 0; a script that reads the last line of its output sees that
  notice. Anything else `tar` reports, such as a file that shrank, now fails the backup
  ([Backups](operations.md#backups)).
- **A Files download limit above 64 MiB is taken as 64 MiB.** The settings form says 64 is the most.
- **Plugins.** The core loads the new plugin versions from the image itself, so `ensure-plugins`
  usually logs `plugins ok (installed 0, upgraded 0, skipped 7)`, and `kyoube doctor` lists
  `kyoube.apps` 0.17.0, `kyoube.files` 0.6.0, `kyoube.studio` 0.8.0, `kyoube.terminal` 0.3.0,
  `kyoube.agent-rules` 0.3.4, `kyoube.license` 0.1.2 and `kyoube.notify` 0.3.1. None declares a new
  capability.

## Moving to 1.19

1.19 moves the core from 2026.1023.0 to 2026.1117.0, past 2026.1106.0. **1.19.0 is a rollback
floor**: once it has started, 1.18.2 still starts on the data, with skill versions that have no
files, so the way back is `./update.sh --rollback`, which restores the backup the update took
([1.19.0 is a rollback floor](#1190-is-a-rollback-floor)). Coming from 1.18.2, you also get 1.18.3's
changes: read its entry in [CHANGELOG.md](../CHANGELOG.md) first, since it changes how a string sent
to a `json` field is stored.

- **Read-only SQL keeps rows and metadata in their company now (security).**
  - **What earlier releases allowed.** On 1.0 to 1.18, a statement sent to `data_sql_select`, the
    plugin's `POST /sql` route or an assistant connection ran as the Apps plugin's login role, and
    its validator was the only boundary. Anyone who could read one company's data through the tool
    could therefore, through a statement that got past it, read every company's tables and all of
    the Apps plugin's metadata (`kyoube_meta`), and in one way also change everything.
  - **The three ways known.** These are examples:
    - With no trick at all, a statement the validator accepted could call any one-argument function
      by writing it after a dot (`g.pg_sleep` over `generate_series(1, 1) g`). Postgres reads a name
      that is not a column as a function call, and the validator's function list never applied to
      it. Through `ts_stat`, which runs the SQL it is given, that reached every company, read-only.
    - SQL hidden in a nested comment could also change everything, as the login role.
    - A quoted name with a space at either end (`with " pg_class" as (select 1 as x) select relname
      from pg_class`) read Postgres's catalog, though no rows.
  - **What was out of reach.** The core's database stayed out of reach. Nothing in KyoubeAI
    recorded such a call: consider what any member, agent or assistant connection you do not fully
    trust may have read or changed (with one company too, a caller with read access could change
    its rows, grants and groups), against a backup from before
    ([CHANGELOG.md](../CHANGELOG.md#1190---2026-12-05)).
  - **What 1.19.0 changes.** The statement now runs as the company's own reader role (`kyoube_r_<hex>`,
    made at the company's first `sql_select`), which keeps rows and metadata in the company whatever
    the validator misses ([SECURITY.md](../SECURITY.md#data)). The validator is a tested definition,
    not a proof: five reviews of 1.19.0 before its release each found a way past it; each was
    closed, and the reader role kept each one to the company's rows. So the statement is also
    checked by Postgres itself: before it runs, Postgres analyses it in the reader's session, and
    the plugin refuses it unless everything Postgres says it refers to is on the lists (the next
    point). Each call is one Postgres login, which adds about 8 ms, and that analysis, which adds 4
    to 8 ms more ([docs/operations.md](operations.md#read-only-sqls-check-of-every-statement)).
    When the database has no free connection, or is starting up or shutting down, or no session
    comes free in time (the plugin opens four at a time, three for one company; a call waits 10
    seconds, an agent's tool call 3), the call answers `provider_unavailable`, to retry.
  - **Postgres 16 or 17.** That check reads Postgres's own analysed form of the statement, which
    differs between major versions, so read-only SQL runs on Postgres 16 and 17 only (the shipped
    database is 17). On any other major version every `sql_select` call answers `disabled`, naming
    the version, and `kyoube doctor`'s **apps sql isolation** line fails; the other data tools are
    not affected. See [A new Postgres major version](#a-new-postgres-major-version) before you
    change the database's version.
  - **The database's log.** The check sends each statement to Postgres as the body of a `CREATE
    FUNCTION`. If your Postgres logs data definition statements (`log_statement = ddl` or `mod`;
    the shipped compose file sets neither), every read-only SQL statement is now in its log, with
    the text between quotes it contains; a value passed as a `$n` parameter is not
    ([docs/operations.md](operations.md#what-reaches-the-databases-log)).
  - **Transaction ids.** A call now uses two (it used none), which matters only where autovacuum is
    switched off ([docs/operations.md](operations.md#read-only-sqls-check-of-every-statement)).
  - **The table lock.** The call locks the tables it names against a schema change while it runs. A
    field added, renamed or removed meanwhile waits for it: usually within its 5 seconds, and for a
    call cut at its deadline until Postgres has ended its backend, up to 60 seconds. A call that
    waits more than 2 seconds for a table being changed answers `provider_unavailable` too.
  - **The start step.** At every start the container revokes 72 built-in functions from PUBLIC in
    the Apps database, with the core's `DATABASE_URL`, which must be the cluster's superuser (it is
    in the shipped compose file). It also removes every reader's password, which the plugin sets
    again at the company's next call. After the update `kyoube doctor` shows **apps sql isolation**
    OK; if it fails, the app container's log has a `kyoube: apps database:` line saying why.
  - **Logins and backups.** The readers log in with a password derived from `KYOUBE_DB_PASSWORD`,
    which the shipped database allows; a `pg_hba.conf` that admits only `kyoube` by name would
    refuse them. Readers are not in a backup's `roles.sql`; after a restore each is made again at
    its company's next `sql_select`.
  - **Statements now refused.** The validator also refuses these legal statements. Each comes back
    as `invalid` with the reason; here is what to write instead.
    - **Comments, dollar quoting and prefixed strings.** Comments, dollar quoting, `E''`, `U&''`,
      `B''`, `X''` and `N''` strings, two strings joined across a line break, control characters,
      and characters outside ASCII outside a quoted string are refused. Remove a trailing `-- note`,
      and pass text such as a `$$…$$` string or `'José'` itself as a `$n` parameter.
    - **A function in FROM without an alias.** `select * from generate_series(1, 3)` is refused, and
      so is every other function written in FROM with no alias (`unnest(…)`, `jsonb_each(…)`,
      `jsonb_array_elements(…)`, `regexp_matches(…)`), also after a comma, `LATERAL` or `JOIN`.
      Agents write this form often. Add an alias, one word: `from generate_series(1, 3) as g`. Its
      value is then `g` (or `g.g`); name its columns with `as g(n)` to choose. Postgres names a
      function in FROM without an alias itself, and not always as it is written (`trim(…)` is called
      `btrim`), so the validator reads only the names a statement gives. A table or a WITH query
      needs no alias.
    - **Unconfirmed qualified columns.** A qualified name the validator cannot confirm as a column
      is refused: a subquery's unnamed column (`q.count` over `(select count(*) from deals) q`), or
      a function's default column name (`u.u` over `unnest(array[1, 2]) u`). Name it
      (`count(*) as n`, `unnest(…) as u(x)`) and use that name.
    - **Quoted names.** A quoted name is refused when it holds a character outside printable ASCII
      (`"Café"`), a `"` (`"a""b"`) or a `*`, starts or ends with a space (`" total"`), or is empty.
      Use a plain name (`cafe`, `total`), or one with inner spaces (`"Total Sales"` is accepted).
    - **Long names.** A name longer than 63 characters is refused, since Postgres would cut it.
      Shorten it.
    - **Numbers.** A number followed directly by a letter or `_` is refused: `1e5`, `0x1F`,
      `1_000`. Write `100000`, or cast a string (`'1e5'::numeric`).
    - **Casts.** A cast to a type off the list is refused: `name`, `oid`, `xml`, `money`, `bit`,
      `inet`, `tsvector`, a range, `"char"`, a domain, a schema-qualified type (`pg_catalog.text`),
      or an array written `_text`. Cast to `text`, `varchar`, a number or date type, `json(b)`,
      `uuid` or `bytea`, and write arrays as `text[]`.
    - **Interval fields.** An interval followed by `year`, `month`, `day`, `hour`, `minute` or
      `second` as its alias (`interval '1' day`, `v::interval as day`) is refused, since Postgres
      reads a bare such word as the interval's fields and the validator cannot tell `as` was
      written. Give the column another name (`as days`).
    - **`system_user`.** Written without quotes it is refused. In double quotes it is a field of
      that name, as below.
    - **The system columns.** `ctid`, `xmin`, `xmax`, `cmin`, `cmax` and `tableoid` are refused
      (`a value of type "xid" is not allowed in sql_select …`): they are values of the types `tid`,
      `xid`, `cid` and `oid`, which are off the cast list. Use the table's own `id`, `created_at`
      and `updated_at`.
    - **Very large statements.** A statement with more than 50 tables, subqueries and functions in
      FROM in all, or whose joins and select lists spread over more than 6,000 columns (every JOIN
      counts all the columns of what it joins, every SELECT level the columns it returns, twice),
      is refused (`the statement is too large for sql_select: …`). Ten tables of a hundred columns
      joined pass, and twenty-seven of fifteen. Join subqueries that select only the columns
      needed, and name columns instead of `*`
      ([docs/operations.md](operations.md#how-large-a-statement-may-be)).
    - **Statements that make the database copy much of themselves.** Postgres analyses the left of
      `BETWEEN` twice and the left of `IN (…)` once for each item, so a statement that nests them in
      their own left sides, or puts a long expression before a long `IN` list, makes it build far
      more than its text. A statement whose *expanded size*, what Postgres would build counted that
      way, is over 1.5 MB is refused before it reaches the database (`the statement is too large for
      sql_select: the database would build about … to analyse it, and 1.5 MB is allowed. BETWEEN
      analyses the expression on its left twice …`). Earlier releases ran them: 593 characters of
      `BETWEEN` nested 22 deep held a database backend for 10.5 seconds and 8.9 GB. Write the left
      side as a column, a constant or a parameter, do not nest `BETWEEN` or `IN` inside it, and
      compare with `= any($1::int[])` instead of a long `IN` list. The realistic statements of the
      test suite use under 2 per cent of the bound.
    - **Very long statements.** Besides the 20,000 characters there was before, a statement may
      hold 2,500 words and symbols (names, numbers, strings, brackets, commas, operators), 1,000
      items in the comma lists of one level, brackets 64 deep, 64 `UNION`s, and 100 commas in all
      at the own level of subqueries inside conditions and expressions. An `IN` list of more than
      1,000 values, which ran before, is refused (`a list in the statement has 1,001 items …`):
      pass the values as one array parameter, `where id = any($1::uuid[])`. A long select list
      inside `exists (…)` or `in (select …)` is refused (`the subqueries inside the statement's
      conditions and expressions hold … commas …`): shorten it, or move the subquery into a WITH
      query and join it. The realistic statements of the test suite use 76 words and symbols.
    - **A statement the validator cannot read in a second or in 96 MB** answers `invalid: sql_select
      could not read the statement within 1000 ms and gave up. It is too involved for sql_select: …`
      (or `within 96 MB of memory`); it is not retryable, since it would run out again. Its parser
      reads some subqueries in conditions two ways (`exists (select a, b)` without FROM, a subquery
      with ORDER BY inside `exists`), and refuses one such as ambiguous, as before; many in one
      statement used to stop the plugin for seconds, and now end in that answer. Write such a
      subquery with a FROM clause and without ORDER BY, or as a WITH query. A company that sends
      such statements has them read on one of the two threads for a minute.
    - **A company whose statements made the database store more than 16 MB in a minute** while
      they were checked answers `provider_unavailable: sql_select has checked as many statements for
      this company in the last minute as it allows …; try again in a moment` until the minute frees.
      Each check is reserved what its expanded size allows before it runs (6.1 MB at most) and one
      check of a company runs at a time, so a company that has spent ten megabytes in the minute may
      wait before its largest statements are checked. A realistic statement is charged 11 to 17 kB,
      so only a flood of the largest statements meets it
      ([docs/operations.md](operations.md#what-one-companys-checks-may-write)).
    - **Names that are SQL value words.** Postgres reads 15 words as a value of its own where they
      are written without quotes in place of a value: `current_date`, `current_time`, `current_timestamp`, `localtime`,
      `localtimestamp`, `current_role`, `current_user`, `session_user`, `system_user`, `user`,
      `current_catalog`, `current_schema`, `true`, `false` and `null`. None of them may name a WITH
      query, an alias (of a table, subquery, VALUES list, function or join), a column in an alias's
      column list, or a column alias, quoted or not and in any letter case. So `select name as "user"`,
      `with "current_date" as (…)` and `from deals as "user"` are refused. Use another name
      (`user_name`, `today`).
    - **Tables and fields named `current_schema`, `current_catalog` or `system_user`.** A company
      may have a table or a field with one of these names. Write the name in double quotes, and write
      the word quoted everywhere in that statement: `select c.v from "current_schema" c`,
      `select "system_user" from logins`. Without quotes Postgres reads the value, not the table or
      the field: `from current_schema` is refused, `select current_schema from logins` returns the
      schema's name, and a statement that writes the word both ways is refused.
    - **Parameters.** A `$1` with no `params` is refused as "bind message supplies 0 parameters".

- **Deleting a company needs owner-level rights now (security).** On 1.18 and every release before
  it, any member of a company who is not a viewer, operators included, can delete the whole company
  for good through the API, and the Organizations page offers them **Delete Organization**; only
  restoring a backup of the whole instance brings it back. Until you update, know who holds a role
  other than viewer. 1.19.0 refuses the deletion unless the person holds `users:manage_permissions`
  in that company, which by default only owners do, or is an instance admin who is a member of it. A
  company admin (the Admin role) who used to delete companies now asks an owner to do it, or to give
  them that grant, which also lets them manage members, roles and the skill and Inbox agent
  policies. The button still shows; when the deletion is refused, the confirmation stays open and
  nothing says why. Archiving a company and changing its settings are as before. The rule covers the
  API route only: an admin with the Terminal, or an operator acting through an agent, can still
  remove a company outside it ([Who can delete a company](../SECURITY.md#who-can-delete-a-company)).
- **Need-to-know refuses more (security).** On 1.13 to 1.18, a person a need-to-know company
  restricts (an operator or viewer in no group that sees everything) could still read the content of
  tasks hidden from them through core pages that need-to-know did not reach; the Security section of
  the changelog's [1.19.0 entry](../CHANGELOG.md#1190---2026-12-05) lists the main ones. 1.19.0
  refuses most of those areas to them whole, their own work's included: Routines and every routine,
  approvals (by id too), status cards, summaries, an agent's task sessions, skill test runs,
  environment leases, member profile pages (their own too), decision training, the company's
  feedback traces, browsing project folders on the Skills page, sending email from a task, the
  company export and import, chat endpoint pages, and the company's list of agent decisions. The
  Inbox shows them only items about tasks they may see, and Apps only the app tasks they may read.
  Before you update, check who is restricted and whether they use any of this: routines and
  approvals are the ones people notice. Put anyone who needs them in a group that sees everything.
  Keep the Terminal's allowed roles at owner and admin (its default), and mind that an agent with
  shell access reaches every project folder and the database: a restricted person who can give it
  work can have it read hidden work. [Visibility](groups.md#visibility) has the full list, and
  [SECURITY.md](../SECURITY.md#visibility) the gaps that remain.
- **Feedback votes stay on the instance (security).** On 1.0 to 1.18, the first time someone voted
  Helpful or Needs work on an agent's output, a dialog asked whether voted outputs could be "shared
  with KyoubeAI Labs". The first person to answer "Always allow", any member but a viewer, turned
  sharing on for the whole instance. From then on every vote uploaded the agent's run log, session
  transcript, instructions and the task's context to the upstream core's vendor
  (`telemetry.paperclip.ing`). `DO_NOT_TRACK` did not stop it, and KyoubeAI never received anything.
  1.19.0 blocks the upload with three standing core patches: votes are saved locally only, the
  dialog no longer opens, and the setting is hidden. A vote an earlier version queued is never sent.
  After the update, run `kyoube doctor`. If its `feedback sharing` line warns that the stored
  preference is "allowed", or says votes were uploaded, treat those runs as disclosed and
  rotate any secret that appeared in them
  ([Feedback votes stay on the instance](../SECURITY.md#feedback-votes-stay-on-the-instance)).
- **The update.** From 1.18.3, `./update.sh` stops the app while it backs up and waits up to 600
  seconds for the new start. From 1.18.2 the update still runs 1.18.2's script: it backs up with the
  app running, writes a backup without a `MANIFEST` (which `--rollback` accepts), and waits 300
  seconds. If that script says KyoubeAI did not come back healthy, read `docker compose logs -f app`
  before you roll back: the first start may still be migrating, and the healthcheck gives it 600
  seconds. That script stops without marking the update finished, and the checkout is already on
  1.19.0. Once the instance answers (`docker compose ps` shows the app healthy), run `./update.sh`
  again: 1.19's script resumes the unfinished update without a new backup, keeps the pre-update
  backup for `--rollback`, runs `kyoube doctor` and marks the update finished. Both scripts add
  `KYOUBE_CLASSIC_LAYOUT=on`, `KYOUBE_NATIVE_RUNNER=off` (up to 1.22; 1.23 retired it) and five core
  settings, commented out, to `.env` ([Core settings you can change](operations.md#core-settings-you-can-change)).
- **The first start.** The core runs 118 database migrations (`0334` to `0451`); none drops a table
  or a column. They take a few seconds to a few minutes, depending on how much the instance holds.
  Once the server is up, the core copies the files of each skill version that did not come with the
  core into its file storage in the home volume, in the background, checks them, and then empties
  them in the database. That emptying is what makes 1.19.0 a floor. `scripts/backup.sh` saves the
  storage with the home volume.
- **The database is capped at 2 GiB of private memory per process, and restarts once for it.**
  1.19's `docker-compose.yml` gives the `db` service `ulimits: data:` of 2 GiB (RLIMIT_DATA, soft and
  hard). No Postgres process may then hold more than 2 GiB of its own memory; the shared buffers are
  shared memory and are not counted. A statement that would take its backend past the cap fails with
  `ERROR: out of memory` and ends its own transaction, while the server, the other sessions and the
  postmaster carry on. It is a second line of defence behind read-only SQL's count of what a
  statement costs, measured far above ordinary work. It is 2 GiB rather than 1 because the core's
  company import can write a text value of up to about 537 MB into one row, and Postgres needs about
  four times a value to write it and six to restore it
  ([Resource limits](operations.md#resource-limits)). The cap holds every Postgres process, the
  `pg_dump`, `pg_dumpall`, `pg_restore` and `psql` that `backup.sh` and `restore.sh` run in the `db`
  container included. At Postgres's defaults those held 70 MB a process at most, measured; but a
  single value over about 530 MB cannot be written, and one over about 350 MB, such as a task
  document a company import brought, cannot be restored until you raise the cap. The update brings it with the checkout: a
  changed limit makes Compose recreate the `db` container, so the `docker compose up -d` that starts
  1.19 stops Postgres and starts it again on the same `pgdata` volume, a few seconds, after the backup
  and with the app restarting anyway. `./install.sh` starts a new instance with the cap from the same
  file. `./update.sh --rollback` checks out the earlier release, whose file has no cap, and recreates
  `db` once more. To give the database more, set `ulimits: data:` under `db` in your untracked
  `docker-compose.override.yml`; the override's value replaces the shipped one.
- **Plugins.** The core loads the new plugin versions from the image itself, so `ensure-plugins`
  logs `plugins ok (installed 0, upgraded 0, skipped 7)`. From 1.18.3, `kyoube doctor` lists
  `kyoube.apps` 0.16.2, `kyoube.files` 0.5.2, `kyoube.license` 0.1.1 and `kyoube.notify` 0.3.0, and
  the other plugins keep their versions. From 1.18.2 every plugin moves: `kyoube.agent-rules` 0.3.3,
  `kyoube.studio` 0.7.2 and `kyoube.terminal` 0.2.6 as well.
- **The working rules are rewritten.** On the first start `kyoube agent-rules` replaces the v2 rules
  block in every agent's instructions with v3 and logs `kyoube: agent rules: <companies>, <changes>,
  …`. The rest of each agent's instructions stays as it was.
- **People are put on the Classic layout once.** The theme and the Studio sidebar are built for the
  core's Classic layout. Coordinator, the core's new default, works but is not restyled, and it does
  not show KyoubeAI's Team, Data, Apps, Workspace and Terminal entries, the agent redirect or the
  agent's avatar. So the container's `kyoube layout --watch` loop sets the core's **Classic
  workspace** preference for each person the first time it sees them, everyone who exists at the
  upgrade included, within about a minute of the start
  ([operations.md](operations.md#the-classic-layout-is-the-default)). Someone who then switches to
  Coordinator in Settings → Experimental is not switched back. `KYOUBE_CLASSIC_LAYOUT=off` turns the
  loop off; turning it on later applies once to everyone not yet recorded.
- **New agents stay on the CLI adapters.** Before the first 1.19 start the container turns the core's
  native agent runner (`paperclip_runner`) off once, so a new Claude or Codex agent (and on x64 a Pi,
  OpenCode or Grok one) is created on its CLI adapter (`claude_local`, `codex_local` and the like), as
  on 1.18, and not on the runner, which did not start in this image when tried (arm64). Existing
  agents are untouched either way. An instance admin can turn the runner on under Settings →
  Adapters, and it stays on; `KYOUBE_NATIVE_RUNNER=on` in `.env` before you update leaves it as the
  core sets it ([operations.md](operations.md#new-agents-use-the-cli-adapters)). If you create agents
  on the native runner on 1.18, set it before you update, or turn the runner on under Adapters
  afterwards; agents already on the runner keep it either way, and the core does not look at the
  setting when it runs one (read in the core's code, not tried). That holds up to 1.22. From 1.23 the
  runner is on, a standing core patch keeps new agents on the CLI adapters, and the first 1.23 start
  turns the runner back on where 1.19 to 1.22 turned it off. An update from 1.18 straight to 1.23 or
  later therefore turns nothing off, and `KYOUBE_NATIVE_RUNNER` is not read.
- **Native agents report through the core.** An agent on the core's native runner finishes with
  `paperclip_finish` and reports a blocker with `paperclip_block`, and the core sets the task's
  status; it refuses a status change the agent makes itself. The v3 rules and app tasks say so. A
  native agent waiting for another agent's answer leaves its task **in progress**, where 1.18 showed
  **in review**. When a native agent hands work over for review, the core raises a **Review
  requested** card for the task's responsible person, and Notify sends them "<agent>: ready for your
  review" ([mobile.md](mobile.md)).
- **Finished tasks' worktrees go after 1 day, not 7.** The core removes a finished task's Git worktree
  a day after its work is merged, when it holds no uncommitted or untracked files. Files Git ignores (a
  local `.env`, say) go with it. Dependency and build folders (`node_modules`, `dist`, `target` and
  the like) are removed from it an hour after the task tree finishes. A project's own folder is never
  touched. `PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS=7` in `.env` keeps the old timing
  ([operations.md](operations.md#cleaning-up-finished-tasks-workspaces)).
- **The server restarts after a database outage.** If the database is unreachable for more than a
  minute while agents are working, the server exits and Docker starts it again. There is nothing to do
  ([operations.md](operations.md#when-the-database-goes-away)). Only an outage with no agent working
  was tried; this exit is as the core's code reads.
- **Assistant connections stay at `/mcp/kyoubeai`**, and so do the documents their sign-in reads.
  Nothing needs to be connected again.
- **What people notice, from the core.**
  - Enter sends a task reply or a new task, and Shift+Enter adds a line. **Command/Ctrl+Enter to
    Submit** under Settings → Experimental brings back the old keys.
  - Task lists hide the tasks agents and automation created until **Show agent-created tasks** is
    ticked in the list's **Visibility** options. App tasks count as such, and the app's own link still
    opens one ([app-tasks.md](app-tasks.md)).
  - The Inbox's **Mine** keeps only the tasks you created, are assigned, commented on or have an open
    request on. In a need-to-know company, the Inbox of a person it restricts holds only items about
    tasks they may see ([Visibility](groups.md#visibility)).
  - **Chat** is always on and has its own link in the sidebar.
  - Files added in the New task dialog are still the task's first message, and also show in the
    task's **Artifacts** tab.
  - A subtask no longer takes over its parent's task workspace: it starts one from the project's base,
    as a top-level task does. Where each task gets its own Git worktree, the subtask gets its own
    instead of working in its parent's checkout and branch. Where tasks work in the project's folder
    itself, the subtask works there too; that a plain managed folder with no Git repository is such a
    case was read from the core's code, not tried. The Files tab still shows the project's folder. An
    agent that asks for a subtask of a subtask gets one beside it instead.
  - Pipelines are gone (pipeline boards, stages, case automation and review queues). Their records stay
    in the database; Cases and Routines remain.
  - The core's new **Google Workspace** connector, which connects Gmail, Drive, Docs, Sheets, Slides
    and Calendar with one Google account, is off until Settings → Experimental → **Google Workspace
    connector (KyoubeAI)** is turned on; while it is off the core neither sets up nor runs a connection
    made with it, and its setting says Google apps are offered through Composio and Arcade instead.
    1.18's core did not have it, so a Google connection made on 1.18 uses one of the per-service
    connectors (Gmail, Google Drive, Google Calendar and the like), which the switch does not cover.
    That such a connection runs on 1.19 as it did on 1.18 was not tried.
- **Permissions to review, from the core.**
  - Migration `0423` gives `agents:read` to the existing agents that are active members, past setup
    and approval, not terminated and on the standard trust preset (not the core's built-in agents,
    nor one under a low-trust review, a trust boundary or a scoped `agents:configure` or
    `agents:suggest-changes` grant), so they can read other agents' configuration, skills and
    instructions. Remove it from any agent that should not.
  - Every person, viewers included, now holds `commentary:view` and can open Audit → Commentary,
    except an operator or viewer whom a need-to-know company restricts, who is refused it
    ([Visibility](groups.md#visibility)).
  - On 1.18 the core let a CEO agent create agents whatever its **Can create new agents** switch
    said. 1.19 honours the switch for a CEO, but only once it is turned off on 1.19: a CEO whose
    switch was off before shows it as on. If a CEO should not hire, turn the switch off again, on the
    agent's page under **Permissions / Trust** → **Capabilities**.
- **The core image's own CLIs moved** to Claude Code 2.1.325, Codex 0.169.0, OpenCode 1.19.5, Gemini
  CLI 0.68.0 and Kimi Code 2.6.2. They are fallbacks: a harness installed from the Terminal still comes
  first.

## Moving to 1.17

1.17 serves the core's assistant connections (MCP) as KyoubeAI's own, with the data table and app
tools added ([mcp.md](mcp.md)). The core and its database are unchanged, and `kyoube.apps` moves to
0.15.0 on the next start.

- **The address is now `/mcp/kyoubeai`.** `/mcp/paperclip` answers 404. A connection made at the old
  address must be made again: remove it in the assistant, add `<KYOUBE_PUBLIC_URL>/mcp/kyoubeai`, and
  sign in. If the old connection is still listed under `/assistant-connections`, revoke it there.
- **Tool names changed.** Every tool is `kyoubeai_*` (it was `paperclip_*`), so a prompt or saved
  instruction that names a tool needs the new name. `paperclip_search_api` and `paperclip_call_api` are
  gone; use the named tools.
- **Nothing turns on by itself.** An instance that had **Assistant connections (MCP)** off keeps it off.
  Turn it on under **Settings → Experimental**. `kyoube doctor` has a new `assistant connections` line
  that says whether it is on and prints the **Add to Claude** link.
- **The scope names stay** `paperclip:read`, `paperclip:write` and `paperclip:configure`, since
  connections store them.

## Moving to 1.18

1.18 adds project files and app tasks to assistant connections ([mcp.md](mcp.md)): 12 more tools, 37 in
all. The core and its database are unchanged. `kyoube.apps` moves to 0.16.0 and `kyoube.files` to 0.5.0
on the next start.

- **Nothing to do.** `kyoube.files` 0.5.0 declares two new capabilities, and `ensure-plugins`
  reinstalls it on start, keeping its settings. An assistant sees the new tools the next time it lists
  tools.
- **Connections stay as they are.** Their company and access do not change, and a read-only connection
  can use the new read tools only.
- **`kyoube doctor`** now counts the file tools too, and warns if `kyoube.files` is not answering.

## The team page is an org chart (Studio 0.7.0)

`/<company>/team` now shows a living org chart: agent cards with live state, team panels, and a
"Not in a team yet" shelf. The org icon next to **Team** opens it. The core's agent list is at
**List**, or `/agents/all`. The 1.15 workaround that pressed the core's "Org chart view" button is gone.
Nothing to do, since the bootstrap installs 0.7.0 on the next start.

## The org chart shows who reports to whom (Studio 0.9.0)

On `/<company>/team`, each team box now has its lead's card on the top edge, the people who manage
someone branch out sideways below each manager, and the people who manage nobody are stacked under their
own manager, so every line runs from a manager to one of their own people. A folded team keeps its
lead's card, with the team's tally on the chip under it, and a head's office comes after the teams; the
folds you saved carry over.
Nothing to do, since the bootstrap installs 0.9.0 on the next start.

## The Apps page is a store (`kyoube.apps` 0.18.0)

The Apps page now has category chips, a search box, a "Most used" shelf and one shelf per category,
and each app shows how many times people opened it in the last 30 days. An app that calls outside
services still names them, as "Connects to …". People who can edit apps also see a "Drafts" shelf and
change an app's category from its ⋯ menu, and agents give an app a category when they create it
([apps.md](apps.md#categories-and-opens)). The first start migrates `kyoube_meta`: `0010_app_store.sql`
adds a `category` column to `apps` and the tables `app_open_marks` and `app_open_days`. Opens count from
the update on, so every app starts at "Not opened yet" and "Most used" appears once people open apps.
Existing apps sit under "Other" until someone gives them a category.
Nothing to do, since the bootstrap installs 0.18.0 on the next start.

## Moving to 1.15

1.15 moves from core 2026.1012.0 to 2026.1023.0. Read this before you rebuild.

- **Check `KYOUBE_CORE_VERSION=2026.1023.0` in `.env`.** `./update.sh` keeps it in step with
  `.env.example`; a hand-run `docker compose up -d --build` uses whatever `.env` says.
- **Back up first.** The core adds 28 database migrations (`0306` to `0333`). They run on the first
  start and cannot be undone: `bash scripts/backup.sh`. Two of them (`0313`, private tasks, and `0314`,
  draft images) work through existing rows in batches of 1,000 and commit each batch, so the first
  start takes longer on an instance with a long run history. An interrupted start leaves them to finish
  on the next one.
- **Operators get fourteen grants.** The core's Operator role now covers creating and configuring
  agents, skills, environments, invitations, task assignment, pipelines, connections, tools and audit
  reads, and existing operators get them on the first start. KyoubeAI follows the core. Groups still
  decide who may give an agent work, but an operator can now change any agent's settings. Review your
  operators, and make anyone who should not configure agents or connect accounts a viewer
  ([groups.md](groups.md#operators)).
- **Budgets hold on unpriced usage.** Every budget policy gets an unpriced-usage setting, `block` by
  default: while a run's usage has no reliable price, the policy counts as at its limit. If your agents
  run on a provider the core cannot price, set the policy to **allow**, or resolve the charge on the
  Costs page.
- **Private tasks and projects** arrive from the core, on by default. Kyoube's plugins cannot read a
  private task, so an app's confirm-first actions, notify's notices, the Files link and an app's task
  tracking do not work on one ([groups.md](groups.md#private-tasks-and-projects)). Leave
  `PAPERCLIP_ISSUE_PRIVACY_MODE` unset.
- **Agent signing keys.** The core gives each agent a lasting key pair and keeps the private key
  encrypted with the instance's secrets master key, `/kyoubeai/instances/default/secrets/master.key`.
  It is in the home volume, so `scripts/backup.sh` saves it, but restore the home volume and the
  databases together: with another master key, agent runs fail.
- **Claude signs in from the browser.** Connections shows a sign-in link and a box for the code Claude
  gives you; the Terminal step and `kyoube connect claude` are gone. A Claude subscription connected
  with 1.1 to 1.14 keeps working. After the update, connect one Claude subscription once (any test
  company will do) to check that the sign-in finishes on your Claude Code version: the core reads the
  token from the screen `claude setup-token` ends with.
- **A new agent waits for its harness.** An agent hired from now on stays paused until its harness
  answers a test call to its model, and the core tries again every minute. Hire with the harness
  signed in, or sign it in afterwards and the agent starts by itself within a minute; Studio shows
  "Waiting for its AI connection" meanwhile. Existing agents are not checked again.
- **Claude Code agents run on the core's ACP engine.** Every Claude Code agent without an `engine`
  setting, existing ones included, now runs through the Claude ACP server the core image bundles
  instead of `claude --print`. Set `engine` to `cli` in an agent's adapter configuration to keep the
  1.14 behaviour for it.
- **Connect Claude once, then point each agent at it.** Add a Claude subscription in
  **Connections** (sign in, paste the code back), then on each Claude Code agent's **Runtime** tab
  choose that connection. An agent left without one runs on the server's own Claude login, and
  with none it fails every run with "Not logged in · Please run /login" (on the ACP engine:
  "ACP agent reported a terminal access failure").
- **The sidebar's agent list.** The core now draws its own agent list in the sidebar; the Studio theme
  hides it, since the Team roster replaces it.
- **The core image's own CLIs moved** to Claude Code 2.1.306, Codex 0.163.0, OpenCode 1.19.3 and
  Gemini CLI 0.65.0. They are fallbacks: a harness installed from the Terminal still comes first.
- **New in Connectors:** model gateways (OpenRouter, Amazon Bedrock, Google Gemini and your own
  endpoints) for Claude Code, Codex, OpenCode, Hermes and Gemini CLI agents. See the README, "How
  agents reach a model".

## Moving to need-to-know visibility

This release adds need-to-know visibility ([`groups.md`](groups.md#visibility)): migration
`0009_visibility.sql` (a mode per company, a sees-everything flag on groups and the projects of each
group), eight standing core patches, and new plugin versions: `kyoube.apps` 0.14.0, `kyoube.files`
0.4.0, `kyoube.notify` 0.2.0 and `kyoube.studio` 0.6.0.
Every company starts **open**, so nothing changes until an owner or admin switches a company on the
Groups page, and switching needs a licence. Studio now reads tasks and approvals through the core, so
it holds three capabilities fewer (`issues.read`, `issue.comments.read` and `approvals.read`).
After the update, `kyoube doctor` should print a `visibility` line reading `open everywhere`. If a
core patch stops matching, the build stops naming the `visibility-*` entry, as described under
[What can break](#what-can-break). Do not set `PAPERCLIP_RESPONSIBLE_USER_AUTHZ_MODE=shadow` or
`PAPERCLIP_RESPONSIBLE_USER_AUTHZ_SHADOW` on an instance with a need-to-know company.

## The move to the KyoubeAI organization

After 1.11.0 the repository moved to the KyoubeAI organization, <https://github.com/KyoubeAI/KyoubeAI>,
and its image to `ghcr.io/kyoubeai/kyoubeai`. Every release up to 1.11.0 is in both the old image (the
`KYOUBE_IMAGE` an `.env` written before the move names) and the new one.

- **`./update.sh` moves the install for you.** GitHub redirects the old address, so `git fetch` keeps
  working. An `update.sh` from a release after 1.11.0 changes `KYOUBE_IMAGE` in `.env` to the new image
  as it updates (it says `the published image moved`). An older one keeps the old image, so each release
  is also copied there for now, and the update after that one switches the install.
- **Point the checkout at the new address** whenever you like:
  `git remote set-url origin https://github.com/KyoubeAI/KyoubeAI.git`.
- **Without `./update.sh`**, set `KYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai` in `.env` when you next change
  `KYOUBE_VERSION`.
- **`./update.sh --rollback`** after the switch puts the old image back in `.env`; the release you came
  from is still there.

## Moving to 1.1

1.1 adds `./install.sh` and `./update.sh`, takes the agent harnesses out of the image, and gives the
Terminal `sudo`. `./update.sh` takes the backup for you.

- **Update with `./update.sh`, from the new checkout.** A 1.0 checkout has no `update.sh`, so check out
  the release first. The script finds which release the stack still runs from `KYOUBE_VERSION` in
  `.env`.

  An install on the published image (a `KYOUBE_IMAGE` on `ghcr.io` in `.env`):

  ```bash
  git fetch --tags
  git checkout v1.1.0
  ./update.sh
  ```

  It pins `COMPOSE_PROJECT_NAME` in `.env` if it is missing, says `the stack runs v1.0.0; this checkout
  is at v1.1.0`, downloads the 1.1.0 image before it changes anything, lists the harnesses your agents
  use, takes a backup, records a rollback point (`.kyoube/update-state`), adds the keys that are new in
  `.env.example` and lists them, restarts on 1.1.0, offers to install the harnesses your agents use that
  the new image lacks, and runs `kyoube doctor`. `./update.sh --rollback` works afterwards.

  `git checkout v1.1.0` leaves HEAD detached, which is fine for releases: `./update.sh` fetches the tags
  itself and checks out the next release when there is one. `./update.sh --edge` needs a branch, so run
  `git checkout main` (or your branch) first if you switch to it.

  An install built from source (`docker compose up -d --build`, `KYOUBE_VERSION=dev` in `.env`) brings
  the new code with `git pull` and then runs `./update.sh --edge`. It sees that the source image is older
  than the checkout, takes the same backup and rebuilds. A 1.0 build left no record of the commit it was
  built from (1.1 keeps one in `.kyoube/built-commit`), so the rollback point is where the branch stood
  before the pull; if no earlier position is known, the script says that `--rollback` will return the
  data but not the older code.

  The script refuses, before it changes anything, when the code the stack runs is not part of the history
  of the code it would move to (a source build newer than the release, for one), or when `KYOUBE_VERSION`
  in `.env` is neither a release nor `dev`; its message says what to check out or set first.
  Re-running `./install.sh` repairs the version you have; moving to another version is `./update.sh`.
  On an install that has data, `./install.sh` refuses, before it changes anything, to switch the
  checkout, `KYOUBE_IMAGE` or `KYOUBE_VERSION`, or to build other code than the source build's.

  Two source installs on one machine each need their own `KYOUBE_IMAGE` in `.env`
  ([docs/operations.md](operations.md#two-source-installs-on-one-machine)).
- **pi and Hermes Agent are no longer in the image**, and Claude Code is no longer pinned (the core
  image keeps its own copy as a fallback). `./update.sh` shows which harnesses your agents use, and right
  after the restart offers to install any the new image lacks (`kyoube harness install pi`, `hermes`,
  `claude`); you can also run those from the Terminal. `kyoube doctor` fails `harnesses in use` for each
  harness an agent needs that is missing, and names the command. Hermes' settings, sessions and memory in
  `~/.hermes` are reused.
- **Claude subscription connections made before 1.1 hold an 8-hour token.** Connect each one again
  (README → Harnesses → [Claude Code](../README.md#claude-code)).
- **Keep local compose wiring in an untracked `docker-compose.override.yml`.** It is now in
  `.gitignore`. `./update.sh`, and `./install.sh` without `--edge`, refuse to run while a tracked file
  has local changes, so move edits you made to `docker-compose.yml` there first.
- **`./update.sh` keeps `KYOUBE_CORE_VERSION` in `.env` in step with `.env.example`**, with or without
  `--edge`, so you no longer copy the core pin by hand. `--edge` also fast-forwards the branch.
- **Public instances get the trusted runtime host.** `KYOUBE_TRUSTED_RUNTIME_HOST=auto`, the new default,
  turns on server-host sign-in for subscription connections in Connections and local stdio MCP tools on
  an instance with `KYOUBE_DEPLOYMENT_EXPOSURE=public`; a private instance is unaffected.
  [SECURITY.md](../SECURITY.md) ("Trusted runtime host") says what that trusts. To turn it off, set
  `KYOUBE_TRUSTED_RUNTIME_HOST=` (empty) in `.env` and run `docker compose up -d`.

## Moving to typed decisions

`kyoube.apps` 0.5.0 to 0.8.0 adds typed decisions ([`decisions.md`](decisions.md)) and with them
new capabilities: `http.outbound` and `secrets.read-ref` (0.5.0), then `issues.read`,
`issue.interactions.create` and `issue.interactions.read` (0.8.0). `kyoube ensure-plugins` grants
them on upgrade without asking (it reinstalls the plugin and keeps its data), so no board approval
appears. Nothing is sent anywhere until an instance admin sets a provider and key for a company and
a company admin switches a use on; until then every use answers `disabled`. `kyoube.apps` never
gets the capability to answer a card or an approval (`issue.interactions.respond`,
`approvals.respond`).

## Moving an install from core 2026.1005.0

This release moves from core 2026.1005.0 to 2026.1012.0. Read this before you rebuild.

- **Check `KYOUBE_CORE_VERSION=2026.1012.0` in `.env`.** `./update.sh` keeps it in step with
  `.env.example`; a hand-run `docker compose up -d --build` uses whatever `.env` says.
- **Back up first.** The core adds 12 database migrations (`0294` to `0305`). They run on the first
  start and cannot be undone: `bash scripts/backup.sh`. One of them (`0298`) fills in default usage
  instructions for existing Honcho, Mem0, Zep, Supermemory and Cognee connections.
- **Workspace restore locks changed format.** The core now keeps them as SQLite files in
  `/kyoubeai/instances/default/locks/directory-merge/`, and the old and new core must never write to
  the same home volume at once. `docker compose up -d` stops the old container before it starts the
  new one, so a normal update is safe. A `<hash>.lock` directory the old core left behind (after a
  crash, say) keeps blocking that workspace. After the update, run
  `docker compose exec app sh -c 'ls -d /kyoubeai/instances/default/locks/directory-merge/*.lock 2>/dev/null'`.
  If it lists anything, move those directories out of the folder. Never move or delete a
  `.lock.sqlite` file.
- **New agents can change other agents.** The core now gives every newly hired standard agent 14
  grants: changing agents and skills (`agents:configure`, `skills:create` and their suggest-changes
  pair), tool connections, profiles, runtime and audit, its responsible person's inbox, task
  assignment and active checkouts. Agents you already have keep what they had. A new hire's profile
  therefore shows **Can change agents** on; switch it off there for an agent that should not. Agents
  still cannot set the command or environment another agent runs. The agent working rules still take
  the broad "assign to anyone" grant from every agent and give each manager its own-team grant, which
  is the same grant the core now gives new agents.
- **Low-trust managers are protected.** The core now evaluates a low-trust agent's trust policy
  together with its assignment policy, so the agent working rules protect such a manager instead of
  reporting it under `agent rules skipped`.
- **Custom tool grants are enforced as written.** A grant whose `scope.allow` matches no tool,
  connection or app no longer falls back to a broader policy, and a grant with an unknown or
  malformed selector denies. KyoubeAI writes no such grants; if an agent loses a tool after the
  update, review the grants someone set by hand.
- **Email inboxes are no longer experimental.** An agent can get an AgentMail inbox without the Chat
  connectors setting, and each new email thread becomes a task assigned to it. User groups do not
  cover this ([groups.md](groups.md)).
- **Assistant connections (MCP)** let Claude Code, Codex and other MCP clients sign in as a person
  and work with tasks. They are off by default (Settings → Experimental) and need an `https://`
  `KYOUBE_PUBLIC_URL`.
- **Shorter default instructions.** New companies and new hires get short role descriptions instead
  of long manuals. Saved instructions are unchanged, and the agent working rules block is added as
  before.
- **The core image's own CLIs moved** to Claude Code 2.1.296, Codex 0.162.1 and OpenCode 1.19.0. They
  are fallbacks: a harness installed from the Terminal still comes first.

## Moving an install from core 2026.916.1

This release moves from core 2026.916.1 to 2026.1005.0 (upstream releases 2026.1001.0 and
2026.1005.0). Read this before you rebuild.

- **Check `KYOUBE_CORE_VERSION=2026.1005.0` in `.env`.** `./update.sh` keeps it in step with
  `.env.example`; a hand-run `docker compose up -d --build` uses whatever `.env` says.
- **Back up first.** The core adds 14 database migrations (`0280` to `0293`). They run on the first
  start and cannot be undone: `bash scripts/backup.sh`.
- **Harnesses no longer stop to ask permission.** The core now starts Claude Code with every tool
  allowed, Codex without its approval prompts and sandbox, OpenCode with `allow` and Gemini CLI in YOLO
  mode, unless an agent's settings say otherwise. On KyoubeAI little changes: Claude agents already
  skipped permissions and Codex's sandbox cannot run in a container. The core's own checks (company,
  task, approvals, the agent working rules' grants) still apply to everything an agent does through it.
- **@-mentioning an agent no longer starts a run.** A mention is context only. To hand an agent work,
  assign the task or ask it for a review; a comment still wakes the task's assignee.
- **Agent Chat has its own page** (`/chats`), with a model and effort picker on each message. It is
  still experimental and off by default: turn on Settings → Experimental → Agent Chat, and a **Chat**
  link appears under Inbox in the sidebar.
- **Keyboard-shortcut settings are gone** from the core (and its `/api/auth/preferences` route).
- **The Composio connector broker is gone.** Connectors made through it stop working; nothing in
  KyoubeAI used it.
- **Native-runner agents get two new tools**, `reassign_task` and `hire_agent`. Reassigning needs
  the agent's "can assign tasks" grant, the one the agent working rules manage, and hiring goes
  through the same approvals as before.

## Moving an install from core 2026.831.1

Builds of KyoubeAI made before 1.0.0 ran on core 2026.831.1; 1.0.0 runs on core 2026.916.1, a large
upstream release. Read this before you rebuild an install made from one of those builds.

- **Set `KYOUBE_CORE_VERSION=2026.916.1` in `.env`.** An install from an earlier build still pins
  2026.831.1 there, and the build then fails at the core-patches step
  ([Upgrading KyoubeAI](#upgrading-kyoubeai)).
- **Back up first.** The core adds 49 database migrations (`0231` to `0279`). They run on the first
  start and cannot be undone: `bash scripts/backup.sh`.
- **Behind a reverse proxy or tunnel, set `TRUST_PROXY`.** The core now believes `X-Forwarded-Host`
  only from a proxy it trusts. If sign-in or saving fails with an origin error behind Caddy, Traefik,
  nginx or a Cloudflare tunnel, set `TRUST_PROXY` in `.env`: `uniquelocal` trusts a proxy container
  on the same Docker network, and also a proxy on the host that reaches the container over a Docker
  bridge. Leave it empty when people reach the app directly.
- **The streamlined shell is the default.** The core's new sidebar replaces the old one, and Studio
  is built for it. Settings → Experimental → **Streamlined UI** switches back, but the Studio sidebar
  then shows the legacy Agents and Organization sections.
- **Some pages moved.** The org chart is a view on All agents; Timeline, Costs and an agent's runs are
  under Audit (`/activity/timeline`, `/activity/costs`, `/activity/runs`). Old URLs redirect, and the
  Workspace page links the new places.
- **Onboarding changed.** The first-run wizard's **Connect a model** step offers a Claude or OpenAI
  subscription or an API key. A subscription cannot be signed in from the wizard on a KyoubeAI server;
  use **Skip for now and connect the harness later from the Terminal page**, then install and connect
  the harness as README → [Harnesses](../README.md#harnesses) describes.
- **Announcements stay off.** The core now shows Paperclip's hosted announcement cards by default;
  KyoubeAI's `docker-compose.yml` turns them off (`PAPERCLIP_ANNOUNCEMENTS_ENABLED: "false"`).
- **Agent credentials are no longer echoed.** Agent API responses redact plaintext `env` values.
  Nothing in KyoubeAI reads them; a script of your own might.
- **The native runner gate is open.** `enableNativeRunner` now defaults to on for self-hosted
  instances. Nothing switches automatically, and existing agents keep their adapters.
- **Harnesses.** Since 1.1 the image ships none of its own; you install the ones you want from the
  Terminal ([Moving to 1.1](#moving-to-11)). Their logins on the `kyoubeai-home` volume carry over.

## Upgrading from 0.1.x

0.2.0 renamed what the container and the database are called: the home volume is `kyoubeai-home` mounted at `/kyoubeai`, the core role and database are `kyoubeai`,
and `.env` uses `KYOUBE_PUBLIC_URL`, `KYOUBE_DEPLOYMENT_EXPOSURE` and `KYOUBE_CORE_VERSION`. One script
moves an existing install across, and it is safe to re-run:

```bash
bash scripts/backup.sh                 # with the 0.1.x checkout, before pulling
git pull
bash scripts/migrate-from-0.1.sh       # stops app, renames the role/database, copies the home volume, starts 0.2.x
docker compose exec app kyoube doctor
```

What it does, in order: stops `app`; snapshots the cluster and the old volume under
`backups/pre-0.2-migration-…` (skip with `--no-backup`); renames the three keys in `.env` (a
`.env.bak` is kept); renames the Postgres role and database in place through a temporary superuser;
builds or pulls the 0.2.x image; lets compose create `kyoubeai-home` and copies `paperclip-home`
into it; starts the stack and runs `kyoube doctor`.

**The compatibility link.** A 0.1.x database can hold absolute `/paperclip/…` paths — agents'
workspace directories, execution workspaces — and so can harness state on the volume. The script
leaves a marker (`/kyoubeai/.migrated-from-paperclip-home`); while it exists the entrypoint keeps
`/paperclip` as a symlink to `/kyoubeai`, so those paths keep working. `bash scripts/migrate-from-0.1.sh --check`
counts what still points at the old path; when it says `0`, delete the marker
(`docker compose exec app rm -f /kyoubeai/.migrated-from-paperclip-home`) and the link is gone at the
next start. `kyoube doctor` reports the link under `legacy home link` until then.

**The old volume** (`<project>_paperclip-home`) is left in place; remove it with `docker volume rm`
once you are satisfied. A 0.1.x backup still restores with `scripts/restore.sh`: it recognises the old
file names, restores into the new layout and leaves the marker for you.

**If you ran `docker compose up -d --build` before the migration** — the natural thing to do after a
`git pull` — the 0.2.x app starts, creates and fills `<project>_kyoubeai-home`, and then crash-loops
on `role "kyoubeai" does not exist`, because the cluster is still the 0.1.x one. The migration
refuses to overwrite that half-populated volume, and a bare `docker volume rm` fails with *volume is
in use* while the stopped container still references it. Remove the container first, then the volume,
then migrate:

```bash
docker compose rm -sf app
docker volume rm <project>_kyoubeai-home
bash scripts/migrate-from-0.1.sh
```

**Rolling back to 0.1.x** is a restore of the pre-upgrade backup on the 0.1.x checkout, as in
[Rolling back](#rolling-back); the renamed cluster is not usable by a 0.1.x image.

## Upgrading the core

### Read these first

1. **The core's (Paperclip's) release notes** for every version between yours and the target. Breaking changes to
   the plugin host, the board API, or the database schema land there.
2. **`doc/plugins/PLUGIN_AUTHORING_GUIDE.md`** in the core repository, diffed against the
   version you are on. The plugins in `plugins/` are written against that contract — manifest
   fields, capability names, the action/data bridge, the tool gateway, the UI slot host. A change
   there is the most likely reason a bump needs code and not just a pin.
3. The `@paperclipai/plugin-sdk` changelog for the same range: the SDK version and the image version
   are pinned together on purpose.

### Do the bump

```bash
bash scripts/bump-core.sh 2026.914.1
```

That rewrites every pin in one go — `ARG KYOUBE_CORE_VERSION` in `docker/Dockerfile`,
`KYOUBE_CORE_VERSION` in `.env.example` and `scripts/smoke.env`, the default in `docker-compose.yml`,
`CORE_VERSION` in `docker/core-patches/patches.mjs` and the `@paperclipai/plugin-sdk` dependency of
every plugin — then reinstalls and runs
`scripts/check-pins.sh`, which fails if any of them disagree.

Then, in order:

```bash
pnpm test           # unit suites for the bootstrap CLI and every plugin
pnpm build          # every package builds against the new SDK
bash scripts/smoke.sh   # the full docker end-to-end, 12-25 minutes
```

How long the smoke takes is dominated by the image build: about 12 minutes when the build cache is
warm, roughly twice that when a new `KYOUBE_CORE_VERSION` invalidates it.

The smoke is the real gate: it builds the image, claims a fresh instance, installs both plugins,
rehearses a version bump and a capability escalation, exercises the terminal, data and apps paths,
and finishes with a full backup/restore round trip. If it passes, commit:

```bash
git commit -am "chore: bump core to 2026.914.1"
```

Finally, roll it out: copy the new `KYOUBE_CORE_VERSION` into your deployment's own `.env` (it is not
tracked, so `bump-core.sh` cannot touch it) and `docker compose up -d --build`.

### What can break

- **The image build stops at the `core-patches` step** with a line like
  `core patch "<id>" matched 0 time(s) … expected 1`. Most entries in `docker/core-patches/patches.mjs`
  are a fix to an upstream bug that shipped here first; the new core either carries the upstream fix
  (delete the entry — that is the intended outcome) or changed the code's shape (check the upstream
  file the entry names; redo the pattern only if the bug is still there). The `standing` entries
  (licensing, user groups, agent questions, work-object visibility, company deletion, feedback
  sharing, agent tools and keys, operators' agent setup, the MCP connector,
  `new-task-files-message`, which posts the files added in the New
  task dialog as the task's first message, and `new-agents-default-to-cli-adapters`, which keeps new
  agents on the CLI adapters) are never deleted: when one fails, redo it for the new
  core, as `CONTRIBUTING.md` ("Never patch the core") describes. Never loosen a pattern to make the
  build pass. An entry that declares its upstream fix (`upstreamFix`) does not stop the build
  on a core that carries that fix: the log says `<id>: already fixed upstream`, and the entry is
  deleted at the bump all the same.
- **A new core gives operators agent-setup permissions, and the build does not stop.** 1.21's
  one-time cleanup does not run again, so a migration or a start-up backfill of a newer core that
  gives operators any of the eight agent-setup permissions would give them back for good. Read each
  new core's migrations and start-up backfills for grants to operators before the bump, as
  `CONTRIBUTING.md` ("Never patch the core", the tenth part) describes.
- **The image build stops at the `theme` step** with a line naming a text rule, an anchor, a sidebar
  section or a token (for example `text rule "home-sidebar-label" matched 0 time(s)` or
  `sidebar section "organization" changed: added [/reports]`). The core moved something the Studio
  design relies on; nothing was written. `docs/theme.md` ("After a core bump") says what to change for
  each message. Never relax a rule's `expect` to make the build pass. When it passes, look at the
  `studio-screenshots` the smoke leaves (CI artifact, or `STUDIO_SHOTS_DIR` locally).
- **The image build stops at the `rebrand` step** with `rebrand verification failed:` and one or more
  lines: a sweep row that is not allowlisted, an anchor that matched other than once, a text file that
  sniffs as binary, a dangling asset reference, a `paperclip.ing` host on neither the host allowlist
  nor the known residuals. The core changed something the brand transform relies on.
  `docs/branding.md` ("After a core bump") says how to read the `rebrand:` block and what to change
  for each. Verification is the transform's default; never pass `--no-verify`, and never add an
  allowlist entry without a reason that holds, to make the build pass.
  Every new `paperclip.ing` host must be classified at the bump: allowlisted only if no user sees it,
  otherwise rewritten or, when that would change what the core does, a known residual marked "owner
  decision pending". Four such decisions are open (`docs/branding.md`, "Brand leaks left in place"):
  the agents' default git identity `noreply@paperclip.ing` (`github-launcher.ts`), the workspace
  sync's commit identity (`git-workspace-sync.ts`), the core skill's `Co-Authored-By` line
  (`skills/paperclip` and its two releases), and the installer in `doc/CLI.md` that the core skill
  sends agents to (upstream's `paperclip.ing/install.sh`).
- **The image build stops at the `pwa` step** with `pwa verification failed:` and one or more lines.
  The core changed something the installable app and push notifications rely on; nothing was written.
  Each line names the file; read the new one in the core before changing anything:
  - `ui/dist/sw.js is missing` or `core sw.js changed: expected one fetch listener, found N`: the core's
    service worker moved or was rewritten. Read the new `sw.js` and decide whether
    `importScripts("/kyoube-push-sw.js")` still belongs at its end.
  - `core sw.js now handles push itself`: the core added its own push handler. Delete the import
    (`docker/pwa`) rather than run two push handlers, and check what the core's push does.
  - `site.webmanifest is not valid JSON` or `is not a JSON object`: the core's manifest changed form.
    Look at the new file.
  - `<meta name="apple-mobile-web-app-title" matched N time(s)`: the core's `index.html` changed
    its iOS tags. Look at the new `index.html` and move the anchor.
  - `sw.js already imports kyoube-push-sw.js`: the step ran twice on the same core layer. Rebuild from
    a clean core layer.

  A warning that the bundle no longer calls `register("/sw.js")` does not stop the build:
  **Turn on** (Home card and Notifications page) registers the worker itself. See
  [`mobile.md`](mobile.md), and never relax a check to make the build pass.
- **The image build stops at the visibility handle check** with a line beginning
  `visibility handle check:` that names a handle (the database, a transaction or a savepoint) and a
  property. The need-to-know decision leaves a read running after it has answered only on the core's
  pooled database, never on a transaction its caller may already have ended, and it tells the two
  apart by drizzle's shapes: `$client` on the database alone, `rollback` on a transaction alone
  (`outsideTransaction` in `packages/visibility/src/core-entry.ts`).
  `docker/visibility/handle-shape.mjs` makes the new core's own database with its `createDb`, and a
  transaction and a savepoint through it, without a network or a database, and checks both shapes;
  `visibility handle shapes ok` in the build log is the check passing. When it fails, read the new
  core's `createDb` (`packages/db/src/client.ts`) and drizzle's `postgres-js/driver.js` and
  `pg-core/session.js`, change `outsideTransaction` so that it again takes nothing but the database
  for the database, and change the check's expectations with it
  (`scripts/tests/visibility-handle-shape.test.mjs` tests the check). Never weaken the check to make
  the build pass: a transaction taken for the database lets a read outlive its transaction.
- **The visibility suite fails `core route classes`** (`core-routes-<version>.json is missing`). Every
  route the core serves needs a need-to-know class (`packages/visibility/tests/core-routes.spec.ts`):
  1. Unpack the new core and write `tests/fixtures/core-routes-<version>.json` with `scripts/extract-core-routes.mjs` (its header has the commands); when it fails, fix the script, never the fixture.
  2. Diff the new inventory against the old one, and copy `core-route-classes-<old>.json` to the new version with `coreVersion` changed.
  3. Read the handler of every route added, and of every route in a file that changed, and give it one class with evidence (file and line in the core's `server/dist`); a `decision` names the covered action it asks.
  4. Leave `gate` to the test: a route a `ROUTE_GATE_PATHS` entry judges (its path naming the ref the kind reads) must be `gate`, and nothing else may be.
  5. Close each `finding` (a gate entry or a `visibility-*` patch, failing test first) or make it a `residual` quoting a full clause of `SECURITY.md`'s Visibility section; the spec pins `OPEN_FINDINGS` empty, so no finding may stay.
  6. Change the one test that names `core-routes-<old>.json` itself (the method test in `core-routes.spec.ts`) to the new file, delete the old fixtures and run `pnpm --filter @kyoube/visibility test`.
- **The visibility suite fails for `core-actions-<version>.json` or `core-search-scores-<version>.json`**,
  which it also reads for the pinned version. Write the first with
  `packages/visibility/scripts/extract-core-actions.mjs` (its header has the commands) and judge every
  action name `tests/decide.spec.ts` reports; record the second by hand from the sources that header
  names (`taskSearchScore` in `server/dist/services/task-search.js`, `COMPANY_SEARCH_MAX_TOKENS` in
  `packages/shared/dist/validators/search.js`). Delete the old ones.
- **The other fixtures that carry the core version in their name still pass on the old core.**
  `packages/visibility/tests/fixtures/core-attention-<version>.js` and the twenty-three
  `*-<version>.*` fixtures in `docker/core-patches/tests/fixtures` are read by their literal names, so after a bump
  their tests still run on the old core's code. Copy each again from the new image, rename it, change
  the name (and the offsets, lines or sha256 the test records) in the test that reads it, run the
  suite, and delete the old one. The comment above each read says which of three kinds it is:
  - a whole file, byte for byte (`docker run --rm --entrypoint cat ghcr.io/paperclipai/paperclip:<version> /app/<path>`):
    `core-attention`, `visibility-attention-routes`, `visibility-import-routes`, `live-event-delivery`,
    `local-ai-browser-login`, `login-runner-lifecycle`, `setup-token-parse`, `setup-token-runner`,
    `feedback`, `feedback-share-client`,
    `onboarding-wizard` (a UI chunk, whose hashed name the test records) and every file under
    `mcp-<version>/`, at its path under `/app`;
  - a range of lines (`sed -n '<from>,<to>p'`): `visibility-authorization-board`, from
    `server/dist/services/authorization.js`, and `visibility-live-events-ws`, from
    `server/dist/realtime/live-events-ws.js`;
  - a byte slice (`dd … skip=<offset> count=<length>`, the command in the test's comment, which also
    checks each slice's sha256): the five `company-delete-*`, `new-task-dialog` and `issues-api`
    from the main UI bundle, and the three `feedback-buttons-*` from the issue page's UI chunk
    (`ui/dist/assets/issue-detail-<hash>.js`, whose hashed name the test records).

  The `*-upstream-*` fixtures are the core's files with upstream pull requests applied, not a core
  version, and stay as they are.
- **A capability was renamed or removed upstream.** The plugin install fails outright. Fix the
  manifest in `plugins/*/src/manifest.ts`.
- **The plugin host changed a bridge or route shape.** Usually surfaces as a plugin that installs
  but never reaches `ready`; the plugin's own log names the throw.
- **The smoke's `agent rules` section fails, or `kyoube doctor` fails `agent rules` after the bump.**
  The core changed a call the agent working rules rely on: resolver governance, agent authorization
  policies and grants, instructions bundles or decisions. The failure names the call. See
  [`agent-rules.md`](agent-rules.md), "After a core update". Never loosen the smoke's assertions to
  make the bump pass. If the post-restart doctors in the smoke show `agent rules` failing with a 503
  from `kyoube.agent-rules`, the core changed how it answers a plugin route before the worker runs;
  see `pluginReady` in `docker/bootstrap/src/agent-rules/api.ts`.
- **The smoke's `decisions` or `guardrail` step fails.** Typed decisions rely on three core
  conventions the plugin SDK does not type: a `format: "secret-ref"` field in plugin config (the
  secret picker, and the stored `{ type: "secret_ref", secretId, version }` binding that
  `ctx.secrets.resolve` accepts); `resolverPolicy: "human_only"` on a confirmation card a plugin
  raises, with `resolvedByUserId` set when a person answers and an agent's answer refused
  (`interaction_human_only`); and `kyoube ensure-plugins` turning a capability escalation into a
  reinstall. The failing assertion names which one. See [`decisions.md`](decisions.md). Never
  loosen the smoke's assertions to make the bump pass.
- **The core's own migrations run on first start** against the `kyoubeai` database, before the app
  serves anything. Give it time — the compose healthcheck allows a 600-second start period for
  exactly this, and `./update.sh` and `./install.sh` wait that long. On a very large database put
  `KYOUBE_START_TIMEOUT=1200` (20 minutes) in `.env`: it sets both the healthcheck's start period
  and how long the scripts wait. Set it in `.env`, not only in the shell, or a later plain
  `docker compose up -d` reads a different start period and recreates the app (the scripts say so
  when the two differ). If the wait runs out, read
  `docker compose logs -f app` and run `./update.sh` again rather than restarting into a half-migrated
  database; roll back only when the log shows an error.

## Rolling back

Reverting the code is easy; reverting a database is not.

After `./update.sh`, `./update.sh --rollback` does it for you. It checks the update's backup against its
`SHA256SUMS` before anything stops, then stops the app, puts the checkout and `.env` back as they were
before that update, restores the backup, starts the stack and runs `kyoube doctor`. It undoes the last
update only, and everything written since that backup is replaced. The `.env` it replaces is kept as
`.kyoube/env.before-rollback`, so a setting you changed after the update can be copied back. Without a
terminal it needs `--yes`.

After an `--edge` update, a branch the update fast-forwarded goes back to where it stood, keeping the
commits it had before. A branch with commits made after the update is left where it is. The code the
stack ran is checked out, detached when it is not the branch's tip, and the command says where the
branch and the checkout are and how to return to the branch.

A rollback that stops part way (a failed restore, for one) is finished by running
`./update.sh --rollback` again; until then every other `./update.sh` refuses, so nothing backs up or
starts on the half-restored data. The steps below are for everything else. They are the ones
`./update.sh --rollback` takes, in its order: the older image is put in place without starting, the
backup from before the bump is restored, and only then does the app start, so the older image never
meets the data the newer one migrated.

```bash
docker compose stop app
git checkout <previous tag>        # or: git revert <the bump commit>
# On a published image, set KYOUBE_VERSION in .env back to that release, then:
docker compose pull app            # on a source build: docker compose build app
docker compose up -d --no-build --no-deps --wait db
docker compose up -d --no-build --no-deps --no-start app
bash scripts/restore.sh backups/<the one from before the bump>   # restores, then starts the app
docker compose up -d --no-build --wait
```

**Databases migrate forward only.** Neither the core's migrations nor Kyoube's have a `down` step.
An older image against a database a newer image has already migrated is unsupported: it may start
and then fail in obscure ways, or refuse to start at all. That is why the restore comes before the
start: the backup you took before the upgrade is the supported way back. On a release older than
1.19.0, never restore a backup taken on 1.19.0 or later: read
[1.19.0 is a rollback floor](#1190-is-a-rollback-floor) first.

Restore replaces both databases and the home volume wholesale, so everything written since that
backup is lost — which is the argument for taking one immediately before every bump, not nightly
only.

Restoring onto the older image also keeps the plugin rows in step with it, without you doing
anything: the backup lists the plugin versions of the image it was taken under, the core loads each
Kyoube plugin from the image it runs, and `ensure-plugins` compares each installed version against the
one on disk for **difference, not newness**. That is what you want here — but it is also why running
an older image against a database you have *not* restored is not a rollback: the plugins would be
downgraded while the schema stayed migrated forward.

### 1.19.0 is a rollback floor

KyoubeAI 1.19.0 runs core 2026.1117.0, which keeps the files of skill versions in the core's file
storage (`instances/default/data/storage/<companyId>/skill-packages/` in the home volume) instead of
PostgreSQL. Migration `0415` leaves every skill's files where they are and drops nothing but three
triggers it creates again. It adds columns to `company_skill_versions` and
`company_skill_repository_snapshots`, a `skill_package_deletions` table, indexes, a foreign key, and
two functions with their triggers on `company_skills`, `company_skill_versions` and
`company_skill_repository_snapshots`, and it makes an empty list the default of
`company_skill_repository_snapshots.file_inventory`. Its new `migration_at` columns default to the
time it runs, which queues every existing row for the core's background job; the job clears that
mark on each row it has dealt with, the bundled skill versions it leaves as they are included, and
tries a row it could not convert again later, with its files still in the database. The point of no
return for skills is the first start that gets as far as that job: it copies the files of each skill
version that did not come with the core into storage, reads them back to check them, and only then
empties that version's files in the database.
The versions of the core's bundled skills keep their files in the database, and each skill's current
text stays there too. From then on a **1.18.x or older image finds those skill versions with no
files** and cannot read the storage.

What that means in practice:

- **`./update.sh --rollback` still works after 1.19.0 has run**, because it does not put an older
  image on the new data. It restores the backup the update took before it switched, which holds the
  skill files in the database, and starts the older image on that. Everything written since the
  backup is lost, as for any rollback. It stops, before it changes anything, only if the backup
  itself was written at or after 1.19.0 (by an instance that was already on it), as its `MANIFEST`
  says. A backup with no `MANIFEST` (written by 1.18.2 or earlier) counts as from before 1.19.0.
- **1.19's scripts refuse an older image on the current data.** `./update.sh --version 1.18.2` on a
  stack that runs 1.19.0 says why and does nothing. The `scripts/restore.sh` of 1.19.0 and later
  refuses a backup written by 1.19.0 or later when the image here is older, naming the skill
  packages; 1.18.3's refuses it too, without naming them. `--force-version` overrides that check; it
  leaves skill versions whose files cannot be read, so use it only to get at the other data.
- **After a rollback to 1.18.2, nothing checks.** `--rollback` puts the checkout back on 1.18.2, so
  the `scripts/restore.sh` you run after it is 1.18.2's, and that one checks no version: it restores
  a backup taken on 1.19 and starts 1.18.2 on it, with skill versions that have no files. Never
  restore a backup taken on 1.19 or later there; `./update.sh --rollback` says so too when it
  finishes. To get one back, run `./update.sh` to return to 1.19 or later first, then restore it.
- **Setting `KYOUBE_VERSION` in `.env` back by hand and running `docker compose up` is not a
  rollback.** Nothing stops it, and skill versions come up without their files, on a database the
  newer core has migrated. Restore the pre-update backup first.
- **A backup from before 1.19.0 restores onto a 1.19.0 image** (the image is the newer one, so
  `restore.sh` allows it). The core then converts the skills again in the background; nothing else
  is needed.
- `PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED=false` is not a way back. It stops the conversion and
  makes new skills be written to the database again, for the case of old and new servers running at
  once against one database; a single compose stack never does that.

The skill storage is part of the home backup (`docs/operations.md`, "Volumes and what lives
where"); if you moved the core's storage to S3, back the bucket up with the database.

### The 0.1.x migration's own snapshot

`scripts/migrate-from-0.1.sh` writes `backups/pre-0.2-migration-<timestamp>/` containing
`cluster.sql` (a `pg_dumpall --no-role-passwords` of the whole cluster) and `paperclip-home.tgz`.
That is **not** a `scripts/backup.sh` archive and `scripts/restore.sh` cannot read it: at that point
in the migration the `kyoubeai` role and database do not exist yet — the cluster is still
`paperclip` — so `backup.sh`, which dumps the `kyoubeai` database as the `kyoubeai` role, cannot run.
It is a last resort behind the backup you took with the 0.1.x checkout; restore it by hand, onto an
**empty** cluster:

```bash
SNAP=backups/pre-0.2-migration-<timestamp>
docker compose down                    # stop everything
docker volume rm <project>_pgdata      # the cluster must be empty; postgres-init re-bootstraps it
docker compose up -d --wait db
docker compose exec -T db psql -U kyoubeai -d postgres -f - < "$SNAP/cluster.sql"
```

`psql` is deliberately run without `ON_ERROR_STOP`: `pg_dumpall` output recreates roles and databases
the freshly bootstrapped cluster already has, and those "already exists" errors are expected.

`cluster.sql` carries no passwords (that is what `--no-role-passwords` buys: no role password hashes
sitting in `./backups`), so re-set the two the deployment uses. Read them inside the container from
its own environment, exactly as `scripts/restore.sh` does, so they never reach your shell history:

```bash
docker compose exec -T db sh -c 'psql -U kyoubeai -d postgres -q -v ON_ERROR_STOP=1 -f -' <<'SQL'
\set pw `echo "$POSTGRES_PASSWORD"`
ALTER ROLE paperclip PASSWORD :'pw';
SQL
docker compose exec -T db sh -c 'psql -U kyoubeai -d postgres -q -v ON_ERROR_STOP=1 -f -' <<'SQL'
\set pw `echo "$KYOUBE_DB_PASSWORD"`
ALTER ROLE kyoube PASSWORD :'pw';
SQL
```

(The first role is `paperclip` if you are restoring to the pre-migration state, `kyoubeai` if the
rename had already happened; adjust the `-U` user the same way.) Then put the home volume back and
start the app:

```bash
docker run --rm -i -v <project>_paperclip-home:/to alpine:3.20 \
  sh -c 'rm -rf /to/..?* /to/.[!.]* /to/* 2>/dev/null; exec tar xzf - -C /to' \
  < "$SNAP/paperclip-home.tgz"
docker compose up -d
```

The Kyoube plugin's own `kyoube_meta` migrations are **checksummed** as well as forward-only. Each
file's SHA-256 is recorded in `kyoube_meta.migrations` when it is applied, and the worker refuses to
start if an already-applied file has changed:
`migration 0001_meta.sql was modified after being applied`. So:

- Never edit a migration that has shipped. Add a new numbered file instead.
- If you hit that error after switching branches or rolling back, the database is ahead of the code.
  Go back to the newer code, or restore a backup taken before the migration ran. Editing the
  checksum row to make the error go away leaves the schema and the code disagreeing silently.
