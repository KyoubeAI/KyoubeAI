# Architecture

KyoubeAI is a Docker overlay on top of the upstream core (Paperclip, https://github.com/paperclipai/paperclip)
image. This document describes the system as built: the trust zones, how a request actually gets from a
browser or an agent run down to the `kyoube` database, the data model, and the contract that keeps
Kyoube's plugins working across a core upgrade. Where this document and the code disagree, the code
wins.

## Trust zones

KyoubeAI's design rests on three zones of trust, each with a different guarantee (see `SECURITY.md` for
the full security model built on top of them):

1. **The core.** Upstream, pinned by exact version, and changed only at image build time by the rebrand,
   the theme and a short list of fixes (see "Core patches" below). It provides authentication,
   sessions, company membership and roles, the activity log, the board API, and the plugin host.
2. **Kyoube plugins — trusted code.** `kyoube.terminal`, `kyoube.apps` and `kyoube.files` are first-party
   code, reviewed and shipped with the image, running as core plugin worker processes. The apps plugin
   holds its own database credential (the `kyoube` Postgres login role) and has no privilege on the
   `kyoubeai` database at all; the files plugin holds no credential and touches only project folders.
3. **Apps — untrusted, sandboxed code.** An app is one HTML document, typically written by an agent,
   that a person with schema access chooses to publish. It runs in a browser iframe with an opaque
   origin and a restrictive Content-Security-Policy, and every data call it makes is re-authorised under
   the identity of the person *viewing* the app, never the app's own.

## System diagram

```
docker compose
├── app   (this repo's image; FROM ghcr.io/paperclipai/paperclip:<KYOUBE_CORE_VERSION>)
│   │
│   ├─ core server + UI  (upstream; rebranded, themed and patched at build time, see "Core patches")
│   │    ├─ adapters: claude_local · pi_local · hermes_local … (core) · paperclip_runner (core's native runner: Google Antigravity)
│   │    ├─ plugin runtime
│   │    │     ├─ worker  kyoube.terminal   — node-pty PTY sessions
│   │    │     ├─ worker  kyoube.apps       — DataService + AppService + user groups (docs/groups.md)
│   │    │     ├─ worker  kyoube.files      — WorkspaceFiles over each project's folder
│   │    │     ├─ worker  kyoube.agent-rules — protected manager agents (docs/agent-rules.md)
│   │    │     ├─ worker  kyoube.license    — the Licence page (docs/licensing.md); reads files on the home volume, never the core database
│   │    │     └─ worker  kyoube.notify     — Web Push (docs/mobile.md); reads events, never writes core data
│   │    └─ plugin API routes  ◀── agent runs (Claude Code, pi, Hermes) over REST
│   │
│   ├─ CLIs on PATH: yours in /kyoubeai/.local/bin, then the core image's claude, codex, gemini, kimi, opencode
│   ├─ kyoube-entrypoint.sh → background: `kyoube ensure-plugins --watch`
│   │                                     `kyoube agent-rules --watch` (docs/agent-rules.md)
│   │                                     `kyoube license --watch` (docs/licensing.md)
│   ├─ DATABASE_URL         ───────────▶ db: `kyoubeai` database
│   ├─ KYOUBE_DATABASE_URL  ───────────▶ db: `kyoube` database
│   └─ volume kyoubeai-home:/kyoubeai (board key, ~/.claude ~/.codex ~/.pi ~/.hermes, ~/.local, ~/.kyoube, project folders)
│
└── db    (postgres:17-alpine)
      ├─ database `kyoubeai`  — owned by the `kyoubeai` superuser (upstream's own data)
      ├─ database `kyoube`     — owned by the `kyoube` role (Kyoube's own data; see below)
      └─ volume pgdata:/var/lib/postgresql/data

        ▲ :3100 (KYOUBE_PORT) — browser: KyoubeAI UI (core pages + Terminal, Data, Apps, project Files tab)
```

Seven plugins ship in the image: `@kyoube/plugin-terminal` (`plugins/kyoube-terminal`),
`@kyoube/plugin-apps` (`plugins/kyoube-apps`), which carries the Data layer, the Apps module and typed
decisions (`docs/decisions.md`) in one worker because apps need in-process access to the data service and
plugins cannot call each other, `@kyoube/plugin-files` (`plugins/kyoube-files`), the Files tab on project
pages, `@kyoube/plugin-studio` (`plugins/kyoube-studio`), the Studio layout (it also keeps each agent's
ask level and serves it on one board-only route, `POST /ask-levels`; `docs/agent-rules.md`),
`@kyoube/plugin-agent-rules` (`plugins/kyoube-agent-rules`), described below, and
`@kyoube/plugin-license` (`plugins/kyoube-license`), the Licence page (`kyoube.license`: it reads files on
the home volume and never the core database) and `@kyoube/plugin-notify` (`plugins/kyoube-notify`), which
sends Web Push notifications to people's phones and computers (`docs/mobile.md`). The apps plugin calls
out of the server through `ctx.http.fetch`, to the company's chosen `/v1/systemone` provider, with the key
read through `ctx.secrets`; the notify plugin calls out only to browsers' push services, through Node's
own `fetch` (see "Core event → push"). Everything Kyoube adds
is one of these plugins, the `@kyoube/app-sdk` package the apps plugin injects into apps
(`packages/kyoube-app-sdk`), and the `kyoube` bootstrap CLI (`docker/bootstrap`) that installs them. The plugins and the
CLI share their common helpers through `@kyoube/plugin-kit` (`packages/plugin-kit`), which each of them
bundles at build time; nothing loads it at run time.

`@kyoube/plugin-agent-rules` (`plugins/kyoube-agent-rules`) has no UI and no tools. It holds the one
part of the agent working rules the core lets only a plugin do: setting a manager agent's assignment
policy and its own-team grant through the SDK's `ctx.authorization`. `kyoube agent-rules` calls its two
board-only routes once a minute (`docs/agent-rules.md`), plus a third, `POST /groups/apply`, that applies
which people may assign which agents (`docs/groups.md`). It reads company members through the
`access.members.read` capability, added for that.

User groups live in `kyoube.apps` (`plugins/kyoube-apps/src/groups/`, migration `0006_groups.sql`): the
group store and service, the licence check, and the Groups settings page (a `companySettingsPage`
slot, the only place group membership and agent restrictions are shown). Data levels
(`DataService.levelFor`) and the apps gallery and runtime (`AppService`) consult the groups on every
call. Agents cannot be restricted from inside `kyoube.apps`: plugins cannot call each other, and only
agent-rules holds the `authorization.*` capabilities. So `kyoube.apps` serves two board-only routes,
`POST /groups/agent-access` (which agents may be assigned by whom) and `POST /groups/sync-report` (the
watcher's result, shown on the Groups page), and the watcher carries the data across (below).
The core's "board" check admits every signed-in person, so these routes (and the agent-rules ones
above, and Studio's `POST /ask-levels`) also require the kyoube CLI's rules token in the request body
(`/kyoubeai/kyoube/rules-token`, created by `kyoube agent-rules`) or a caller who is an owner or admin
of the company, read fresh from the core's members list (`SECURITY.md`, Groups).

Need-to-know visibility (`docs/groups.md`, "Visibility") reaches the core through files, not calls. The
groups plugin writes each company's mode and, for a need-to-know company, who sees what, to
`/kyoubeai/kyoube/visibility/` on the home volume (`index.json` and `<companyId>.json`), on every
change, at worker start and from the `write-visibility` job every five minutes. `packages/visibility`
builds into the decision module `/opt/kyoube/visibility/decide.mjs`, which the ten standing core
patches `visibility-*` apply: five call it directly (the authorization decision, live events, the
search filter, the route gate and the Inbox filter), four ask the core's patched decision where the
core asks none (task creation and company import), and one, which calls nothing, lets the company
search run for a person refused company scope on visibility grounds, so the filter can cut it down.
It reads the files with a two-second check, and the Files and notify plugins read them through the
same package.

## Request paths

### Browser → mutation

A person's action in a Kyoube page (`DataPage`, `AppsPage`, `DataAccessSettingsPage`, the terminal page)
calls a core UI hook (`usePluginAction`), which the host routes to the plugin worker's matching
`ctx.actions.register` handler — for example `data.create_table`, `data.insert`, `apps.publish`,
`terminal.open` (see the `register*Actions` modules in `plugins/kyoube-apps/src/` — `data/actions.ts`,
`apps/actions.ts` and their siblings, registered through `actionRegistrar` in `action-runtime.ts` — and the
`ctx.actions.register(...)` calls in `plugins/kyoube-terminal/src/plugin.ts`). The host resolves the actor
(`{type: user|agent, userId, agentId, runId, companyId}`) from the signed-in session *before* the call
reaches the plugin; `actorFromAction` narrows it to `{kind: "user"|"agent", id, runId}` and never trusts a
`companyId`/`kind` supplied in the request body over the host's own. The handler then calls
`DataService`/`AppService`, which run every statement through `withCompany`
(`plugins/kyoube-apps/src/db/company-scope.ts`): `SET LOCAL ROLE kyoube_c_<hex>`, `search_path` set to
that company's own schema, and a statement timeout (10 s by default), against the `kyoube` database.
Read-only SQL is the exception: since 1.19.0 it runs in a session of its own, logged in as the company's
reader role `kyoube_r_<hex>` (`plugins/kyoube-apps/src/db/sql-reader.ts`), with a 5 s timeout. Inside
that session's transaction it locks the company tables the statement names (`ACCESS SHARE`), reads
their columns and validates the statement again against them. Then Postgres analyses the statement
there (as a temporary function that is rolled back, `src/db/sql-probe.ts`), and the plugin judges
what Postgres says it refers to (`src/data/sql-judge.ts`); only then is the transaction made
read-only and the statement run. One deadline covers the whole call
([SECURITY.md](../SECURITY.md#data)).

### Browser → read

The same pages' list and detail views call `usePluginData`, routed to a `ctx.data.register` handler
(`data.tables`, `data.table`, `data.rows`, `data.count`, `data.access`, plus the terminal plugin's
`terminal.can_open`). The core's plugin data-provider bridge does not carry a host-authenticated actor
the way the action bridge does — it passes the client-supplied `params.userId` straight through — so
these reads build an actor from that id. This is safe only because a read never needs more than
`read`-level access (which every company member already holds) and because the core's own
company-membership check gates the read before it ever reaches the plugin worker; every mutation and
schema change instead uses the host-authenticated action actor described above. Full reasoning and the
exact residual this leaves: `SECURITY.md`.

### Agent run → Kyoube

A local adapter run (`claude_local`, `pi_local`, `hermes_local`) reaches Kyoube over REST: every run is
started with `PAPERCLIP_API_URL`, `PAPERCLIP_API_KEY` (a run-scoped agent token) and `PAPERCLIP_COMPANY_ID`
in its environment, and the managed skills tell the agent to call the plugin's API routes (next section)
with them. That is the primary path because of how the core (2026.831.1 through 2026.1012.0) delivers plugin tools: they are
listed by its tool gateway, but a run only receives a gateway MCP server (`/mcp/gateways/<id>`) when the
agent's effective tool profile permits at least one installed `mcp_remote`/`local_stdio` connection (from
2026.1005.0, also a Browser Use Cloud connection or the chat's GitHub bot connection) —
`buildPaperclipRuntimeMcpServers` in upstream's `heartbeat.ts` returns nothing otherwise, and the
`/mcp/runtime-tools` endpoint serves only the two connection-request tools. On a fresh instance no agent
has such a connection, so the tools never reach the model. Where a gateway does exist, the same
operations are available as 30 `kyoube.apps:<tool>` tools: 18 `data_*` tools (`plugins/kyoube-apps/src/tools.ts`, from
`data_list_tables` through `data_my_access`, including `data_list_review`), 8 `apps_*` tools
(`plugins/kyoube-apps/src/apps/tools.ts`, `apps_list` through `apps_archive`, including `apps_set_category`),
2 `decisions_*` tools (`plugins/kyoube-apps/src/decisions/tools.ts`) and 2 `connections_*` tools
(`plugins/kyoube-apps/src/connections/tools.ts`). Every tool call is dispatched through the shared runtime in
`plugins/kyoube-apps/src/tool-runtime.ts`, which validates the params against the tool's own Zod schema,
builds the actor from the host-authenticated run context alone (`runCtx.agentId`, `runCtx.companyId` —
never from the model's own arguments), and calls the same `DataService`/`AppService` the browser path
uses. A tool failure never echoes a raw driver/JS error back to the agent; only a `DataError`'s own
(already caller-safe) message is returned, and the real error goes to the operator log.

### REST → API route

`POST`/`GET` requests under `/api/plugins/kyoube.apps/api/*` (for example
`POST …/api/apps`, `POST …/api/sql`) are the core's own `apiRoutes` bridge
(`auth: "board-or-agent"`, so either a board API key or an agent run's own `PAPERCLIP_API_KEY` works),
dispatched in-process from `onApiRequest` in `plugins/kyoube-apps/src/plugin.ts` to
`handleApiRequest` (`src/api-routes.ts` — the `access.*`/`tables.*`/`fields.*`/`indexes.*`/`rows.*`/`sql.*`
routes) or `handleAppsApiRequest` (`src/apps/api-routes.ts` — the `apps.*` routes). The apps dispatcher is
tried first and returns `null` for a route it does not own, so a data route falls through to the other
one; every route key is answered by exactly one of the two.

### Connection call → outside service

A call to a configured connection comes from one of three doors and ends in one function. A running
app sends `connections.call` over the bridge (`apps.connection_call`); an agent or a person posts to
`POST /api/plugins/kyoube.apps/api/connections/{name}/call` or uses the `connections_call` tool.
`GET …/connections` and `connections_list` list what exists. The routes are dispatched in `plugin.ts`
to `handleConnectionsApiRequest` (`src/connections/api-routes.ts`), the tools are in
`src/connections/tools.ts` and go through `tool-runtime.ts` like the others (two more tools beside the
`data_*` and `apps_*` ones), and all three reach `ConnectionService.call` (`src/connections/service.ts`):

1. Load the company's connections from the plugin config (the per-company `connections` list, with a
   `secret-ref` in each item).
2. Authorise: for an app, the viewer's level, the published manifest's declaration and the
   connection's methods; for an agent, its grant in `kyoube_meta.connection_grants`; for a person,
   their data level or owner/admin role.
3. Build the request (`src/connections/request.ts`, pure): join and contain the path, encode the
   query, keep only allowed request headers, add the auth header from the secret (resolved with
   `ctx.secrets.resolve` and cached 60 seconds per company and connection), serialise the body.
4. For an agent's non-GET call, run the guardrail (`connection_write`); a held call returns `held`.
5. `ctx.http.fetch`, under a 25 second deadline. The core refuses private addresses, pins the
   connection to the resolved address and never follows redirects.
6. Shape the response: filtered headers, text body capped at 2 MiB.
7. Write one `kyoube_meta.audit` row (`connection_call`) with no bodies or query values.

An app's calls run on the same bridge budget as data calls, with a ceiling of 30 connection calls per
10 seconds. See [`connections.md`](connections.md).

### Assistant → MCP

A person's assistant (Claude, Claude Code, Codex, OpenCode) calls the core's MCP endpoint, which the
MCP connector's core patches (the `mcp-*` entries but `mcp-skill-review-needs-skills-create`) serve at
`/mcp/kyoubeai`, with an OAuth token bound to one person and one company.

1. **Claude → `/mcp/kyoubeai`.** The core's route (`server/dist/routes/public-mcp.js`) answers
   `tools/list` with the core's own tools, renamed `kyoubeai_*` and titled, followed by KyoubeAI's 38
   from the bridge. The bridge, `/opt/kyoube/core-patches/mcp-bridge.mjs`, reaches two plugins, and a
   tool's name prefix says which: `kyoubeai_data_*` and `kyoubeai_apps_*` are `kyoube.apps`,
   `kyoubeai_files_*` is `kyoube.files`. It fetches each plugin's tools through the core's internal
   dispatch as the person, from `GET /api/plugins/<plugin>/api/mcp/tools`, and keeps a good answer for
   60 seconds per company. A failed fetch is not kept, so the next listing asks again, and a plugin
   that is down drops only its own tools.
2. **The executor.** `tools/call` goes to the core's executor (`createPublicMcpExecutor` in
   `services/public-mcp/capabilities.js`). A name the core does not know is looked up in the bridge,
   on `/mcp/kyoubeai` only. From there a Kyoube tool takes the core's path: token re-check, company
   check, the `paperclip:read`, `paperclip:write` or `paperclip:configure` scope its tier needs, the
   viewer refusal, the receipt keyed by `requestId`, and an `mcp.tool_called` activity entry for a
   write.
3. **Internal dispatch.** The bridge's `run` replays the call into the core's `/api` router as the
   person (`req.actor` is the connection's principal), as
   `POST /api/plugins/<owning plugin>/api/mcp/call` with `{ companyId, tool, arguments }`. The company is
   the connection's.
4. **The plugin's `/mcp/call`.** The file tools are `plugins/kyoube-files/src/mcp/catalogue.ts`, run
   against the project's folder under the person's role. For `kyoube.apps`: `handleMcpApiRequest` (`plugins/kyoube-apps/src/mcp/api-routes.ts`)
   refuses an agent actor with 403, finds the tool in the catalogue (`src/mcp/catalogue.ts`, built from
   the agent tool definitions plus `MCP_SETTINGS`), drops `requestId` and `companyId` from the
   arguments, and runs the agent definition through `runTool` (`src/tool-runtime.ts`) with the actor
   `{ kind: "user", id }` taken from the host-authenticated `input.actor`.
5. **`DataService` / `AppService`.** The same services as every other path, so the person's data level,
   groups and app checks decide.

The answer is shaped for the core's executor. Success is `{ outcome: "completed", data }`, or
`{ outcome: "completed", truncated: true, content }` past 20,000 characters. A `DataError` below 500 is
a 200 `{ outcome: "rejected", status, code, message }`, because the internal dispatch replaces a 4xx
body with a generic message. Anything else is a 500, which the executor reports as `outcome: unknown`
for a write or configure call; for a read it returns its generic "rejected the operation (HTTP 500)" text.
See [`mcp.md`](mcp.md).

### App task → agent

A running app sends `tasks.start` over the bridge (`apps.task_start`; `get`, `list` and `cancel` are
`apps.task_get`, `apps.task_list` and `apps.task_cancel`, and the host page polls `get` for `watch`,
not while the page is in a background tab; `docs/app-tasks.md`).
There is no REST route: only a person using an app starts a task. `AppService` hands it to
`TaskService.start` (`src/tasks/service.ts`) under the viewer's identity:

1. Check the app is open to the viewer, the template is in the published version, the row, the
   writes level, the inputs and the agent (`disabled` if it is gone or paused; `forbidden` if `writes`
   needs write access it lacks).
2. Ask the core whether this person may assign this agent (`ctx.authorization.policies.previewAssignment`).
3. Check the per-person and per-app limits.
4. Build the title and description (`src/tasks/template.ts`, pure): placeholders filled, the data block
   fenced and bounded.
5. `ctx.issues.create` in `todo` for the agent, as the viewer.
6. In one transaction write the `kyoube_meta.app_tasks` row and the `app_task_start` audit row; if that
   fails, the issue is set `cancelled` and the start fails.
7. Only then `ctx.issues.requestWakeup`. A refusal (an over-budget agent, one paused since the check)
   cancels the issue as the person, closes the row, writes an `app_task_cancel` audit row
   (`reason: "wake_refused"`) and fails the start with `disabled`; the core would otherwise move the
   task to `blocked` and never resume it. A soft skip (`queued: false`) keeps it `waiting` with its
   reason for the core's scheduling.

`get` reads the issue live (status mapped to `waiting`, `working`, `needs_review`, `blocked`, `done`,
`cancelled`) and, for `done` and `needs_review`, the assigned agent's newest comment as `result`. The
agent works under its own grant, so its writes go through the normal Data path and the guardrail. See
[`app-tasks.md`](app-tasks.md).

### App runtime → data

A published app opens as a sandboxed `<iframe sandbox="allow-scripts allow-forms allow-modals allow-downloads">` with an
opaque origin (no cookies, no storage, no host DOM). Its only channel to the host is `postMessage`,
guarded by a per-mount handshake nonce (16 random bytes, readable by the SDK exactly once and then
removed from both `window` and the DOM) and a call budget (60 requests per rolling 10 seconds, of which at
most 5 may be toasts). The runner forwards a data call as the `apps.data` action, which calls
`AppService.runtimeData` → the same `DataService`, tagged with **the viewer's own identity**, never the
app's, and narrowed to the app manifest's declared tables intersected with the viewer's own access level
— so an app can never do more than the person using it could already do on the Data page. Full detail,
including the residuals this sandbox knowingly accepts: `apps.md` and `../SECURITY.md`.

### Core event → push

The core raises a plugin event from its activity log: `approval.created`, `issue.updated`,
`issue.comment.created`, `agent.run.finished` or `agent.run.failed`. `kyoube.notify` treats the event
only as a trigger. It re-reads the approval, issue or interactions through the SDK clients
(`ctx.approvals`, `ctx.issues`), because the clients are the documented contract and event payloads are
looser. An agent's question has no plugin event of its own, so the worker lists the task's interactions
when a run ends or a comment lands and notifies each open one it has not seen. Routing checks active
membership through `ctx.access.members` on every send (`plugins/kyoube-notify/src/routing.ts`). The
message is encrypted (`aes128gcm`, RFC 8291) and signed with the instance's VAPID key (RFC 8292), both
with `node:crypto`, and posted to the device's push endpoint, which must be on the allowlist of push
services (`src/webpush/endpoints.ts`).

The post uses Node's own `fetch` with `redirect: "manual"`, not `ctx.http.fetch`. The SDK's worker
bridge sends a request body to the host as `String(body)` and drops every option but method, headers and
body, so a binary encrypted body cannot pass through it and a no-redirect rule cannot be enforced. The
endpoint allowlist is the only gate. The manifest therefore does not declare `http.outbound`. See
`SECURITY.md`, "Push notifications".

### Terminal → PTY

The Terminal page drives the `terminal.open` / `attach` / `wait` / `input` / `resize` / `close` /
`list` / `kill` actions (`plugins/kyoube-terminal/src/plugin.ts`), each re-deriving the caller's
identity from the host-supplied actor and re-checking their company role against the plugin's
configured `allowedRoles` on every call. Each session drives a `node-pty` (`@lydell/node-pty`) process
spawned with `HOME=/kyoubeai`, and its id is `term-<24 random bytes, base64url>`. The worker numbers the
session's output and keeps it in a scrollback buffer, and the page polls for it: it sends back-to-back
`terminal.wait` long-polls, one at a time, each from the highest number it has applied, and the worker
answers as soon as there is output, or after 10 seconds (at most 20, inside the core's 30-second
action timeout) with none (`src/ui/output-loop.ts`). The core's plugin SSE bridge is not used: upstream
never wired it (`/bridge/stream` answers 501, and the host drops a worker's asynchronous emits). When the
page falls behind what the buffer still holds, it shows that output was lost. `attach`, `wait`,
`input`, `resize` and `close` act only for the person who opened the session, in its company; `list`
shows every session of the company, and `kill` ends any of them.

### Files tab → project folder

The **Files** tab on a project page (a `detailTab` slot on `project` entities, plus a `projectSidebarItem`
link under each project in the sidebar) and the folder icon at the right end of the top bar on a task page (a
`globalToolbarButton` slot, whose component reads the task reference from the route and resolves its
project through the `files.locate` action and `ctx.issues.get`, then docks the same browser in a
fixed panel on the right) both drive the `files.workspaces` / `list` / `stat` / `read` / `write` /
`create` / `upload` / `rename` / `delete` actions (`plugins/kyoube-files/src/plugin.ts`). Every one — reads
included, unlike the apps plugin's data reads — is a `ctx.actions.register` handler, so the caller is the
host-authenticated actor, never a client-supplied id: it must be a signed-in user whose company role is in
the plugin's `readRoles` (`writeRoles` for a mutation, checked against a fresh read of the members API).
The folder itself comes from `ctx.projects.getPrimaryWorkspace(projectId, companyId)`, which the host
answers with the project's *effective* local folder — the configured primary workspace's path when the
project has one, otherwise the managed folder the core creates for it
(`<instance>/projects/<companyId>/<projectId>/_default`) — the same resolution upstream's run scheduler
uses to choose an agent's working directory, and `null` for a project outside the company scope. Further
configured workspaces of the project are offered as well. The core's answers about a project's folders
(`getPrimaryWorkspace`, and `listWorkspaces` for the others) are kept for 3 seconds, keyed by company and
project and shared by every request about that project; the role, need-to-know and folder checks still run on
every request (SECURITY.md, "Files"). `WorkspaceFiles` (`src/fs-service.ts`) then
performs the operation under two invariants: nothing outside the folder's resolved location is ever
touched (paths are normalised before the disk is consulted, and the resolved path is checked against the
resolved root, so a symlink inside the folder cannot lead out of it), and symbolic links are never
followed (listed, deletable, renameable — never read or written through; a file is opened with
`O_NOFOLLOW`, so one swapped for a link after the checks is refused too). A save carries the mtime the
file had when it was read and is refused with `conflict` if the file changed since. New files are created
exclusively (`wx`), so of two creates of one name exactly one succeeds and the other is told `exists`.
A save of an existing file writes a complete copy next to it (a `.kyoube-save-<random>` file, created
`wx`, given the old file's permission bits) and renames it over the file after checking the mtime once
more, so a reader never sees half a file and a change that lands during the save is refused as
`conflict`; only the instant between that last check and the rename stays open. Listings never show a
`.kyoube-save-` name and no one may give a file or folder one, and a save first removes copies in its
folder that a crash left more than an hour ago. A save therefore
**replaces the file's inode**: a hard link to the file, or a process holding it open, keeps the old
content, and the new file belongs to the server's user. A move claims the target name first (an empty
file or folder, created exclusively) and renames over the claim, so it never overwrites a name taken in
the meantime. Every mutation goes to the company's activity log as one line with the operation and path
— never content.

## Data model

### `kyoube_meta` (shared metadata)

The `kyoube` database is separate from the core's own `kyoubeai` database — a runtime plugin cannot run
DDL through the core's plugin database API, so Kyoube connects to its own database directly. Its
`kyoube_meta` schema is built by the numbered migrations in `plugins/kyoube-apps/migrations/`, applied
in order. The data layer's and the apps' tables, from `0001_meta.sql`, `0002_apps.sql`,
`0008_app_tasks.sql` and `0010_app_store.sql`, are below; the other migrations add the tables for
decisions, guardrail holds, user groups, connection grants and visibility.

| Table | What it is |
|---|---|
| `migrations` | One row per applied migration file, with its SHA-256 checksum (see below). |
| `companies` | One row per provisioned company: its `company_id`, `schema_name` (`c_<hex>`), `role_name` (`kyoube_c_<hex>`). |
| `company_settings` | Per-company `default_agent_level` and `hard_delete` flag. |
| `agent_grants` | Per-agent, per-company access level (`none`/`read`/`write`/`schema`). |
| `tables` / `fields` | Metadata for every user table and column: display name, description, field kind, status (`active`/`trashed`), trash bookkeeping. |
| `apps` / `app_versions` | App records (slug, status, current/latest version) and every saved version's manifest, source, and notes. |
| `apps.category` | An app's category, or null for none. It is on the app row, not in a version, so changing it needs no publish. |
| `app_open_marks` | Who opened which app in which hour (app, user id, hour), so a person's opens count once an hour. Marks from earlier hours are deleted at the next open of any app. |
| `app_open_days` | Opens per app per UTC day, with no person in them. The app list sums an app's last 30 days, and its older days are deleted at its next open. |
| `app_tasks` | One row per task an app handed to an agent: the issue id, app, version, template, agent, row, who started it and the reason the core put off its wake-up. Status and result are read live from the issue. |
| `audit` | One row per mutation, schema change, grant change, or app lifecycle change. |

(There is no separate `indexes` metadata table — a company's indexes are created directly as ordinary
Postgres indexes via `data_create_index`/`createIndex` and are not tracked in their own `kyoube_meta`
table; only tables and fields get metadata rows.)

### Per-company schemas and roles

Every company gets its own Postgres schema, `c_<hex>` (the company UUID without dashes), and its own
`NOLOGIN` role, `kyoube_c_<hex>`, that owns that schema and nothing else (`ensureCompany` in
`plugins/kyoube-apps/src/db/company-scope.ts` provisions both on first use, under an advisory lock so
concurrent requests can't race). Every operation on a company's rows — through the tools, the REST
routes, or an app's runtime calls — runs inside a transaction that sets `search_path` to that schema
(then `pg_temp`), sets a statement timeout, and `SET LOCAL ROLE`s into the company's own role before
touching anything (`withCompany`). No other company's role holds any privilege on a schema that isn't
its own. Those sessions log in as the plugin's login role, which can take any company's role, so for
the statements the plugin builds itself (from checked names and bound values) the isolation rests on
the plugin writing them correctly. Read-only SQL, where the caller writes the statement, runs in a
session logged in as the company's reader, which can take no other company's role
([SECURITY.md](../SECURITY.md#data)).

### Soft deletes and the purge job

Dropping a table or removing a field renames/marks it (`status = 'trashed'`) rather than deleting it
outright, unless the company has enabled hard deletes. A scheduled job (`ctx.jobs.register`, key
`purge-trash`, cron `0 3 * * *`) sweeps every company nightly and permanently drops anything trashed more
than 30 days ago; one company's failure is caught and logged without cancelling the sweep for the rest.

### Audit

Every schema change, row mutation, agent-grant change, company-settings change, and app lifecycle change
(`create`, `publish`, `rollback`, `archive`) writes one row to `kyoube_meta.audit` **inside the same
database transaction as the change itself** (`withCompany`'s `audit` option), so a change is never
committed unrecorded and an audit row is never left behind for a change that rolled back. Rows record the
actor, the operation, and identifying metadata — never row contents.

## The upgrade contract

### Pins

`KYOUBE_CORE_VERSION` (the upstream image tag) is the single source of truth, repeated in five files plus
each plugin's own dependency:

- `ARG KYOUBE_CORE_VERSION` in `docker/Dockerfile`
- `KYOUBE_CORE_VERSION=` in `.env.example`
- `KYOUBE_CORE_VERSION=` in `scripts/smoke.env`
- the `KYOUBE_CORE_VERSION:-<value>` default in `docker-compose.yml`
- `CORE_VERSION` in `docker/core-patches/patches.mjs` (the core the patches are written for)
- `dependencies["@paperclipai/plugin-sdk"]` in every `plugins/*/package.json`

`scripts/check-pins.sh` fails (and runs first in CI) if any of these disagree.
`scripts/bump-core.sh <version>` rewrites all six in one pass, reinstalls, and re-runs the check.

### Core patches

The image is the pinned core, rebranded and themed, with a short, bounded list of behaviour fixes.
The register, [`core-patches.md`](core-patches.md), lists every entry.
Besides the work-object visibility entries described above, the standing behaviour changes in the
core are these. The first is the licensing hook
(`docs/licensing.md`): a Better Auth `user.create.before` hook that calls `/opt/kyoube/license/enforce.mjs`.
The second is for user groups (`docs/groups.md`): `groups-chat-open-assign-check` and
`groups-chat-message-assign-check` add the core's own assignment check to the Agent Chat routes, for
protected agents only, because those routes otherwise skip it.
The third is for agent questions (`docs/agent-rules.md`): `agent-questions-ask-level` calls
`/opt/kyoube/core-patches/ask-level.mjs` when the core creates a question card an agent addresses to
another agent, which refuses it or makes it answerable by that agent, depending on the asker's ask
level.
The fourth is who may delete a company (`SECURITY.md`, "Who can delete a company"):
`company-delete-owner-only` makes `DELETE /api/companies/:companyId` ask what the core asks before
member and policy administration, the `users:manage_permissions` grant (owners by default) or an
instance admin who is a member of the company, where the core lets any member but a viewer delete the
whole company.
The fifth keeps feedback votes on the instance (`SECURITY.md`, "Feedback votes stay on the
instance"): `feedback-share-off-vote`, `feedback-share-off-upload` and `feedback-share-off-ui` make
a vote's one sharing decision no, never build the core's upload client, and stop the vote buttons
asking to share, where the core can upload a vote with the agent's run log and session transcript
to its vendor.
The sixth is who may run an agent's tools (`SECURITY.md`, "Who can run an agent's tools"):
`tool-execute-agents-only` and `tool-session-agents-only` make `POST /api/plugins/tools/execute` and
`POST /api/tool-gateway/sessions` refuse every person, where the core lets any member but a viewer
run a plugin tool, or open a tool session for a running run, as any agent of their company; an
agent's own calls and sessions are unchanged. `agent-key-admins-only` lets only an owner or admin of
the agent's company, or an instance admin who is a member of it, create an agent's API key
(`POST /api/agents/:id/keys`),
where the core lets anyone who may manage agents create one; `agent-key-connect-admins-only` does the
same where core 2026.1207.0 makes a key by connecting an agent through the headless API
(`POST /api/companies/:companyId/agents/connect`) or by approving a CLI sign-in that asked for one
(`POST /api/cli-auth/challenges/:challengeId/approve`).
The seventh is who sets up agents (`SECURITY.md`, "Who sets up agents"): sixteen entries keep the
eight agent-setup permissions (`agents:create`, `agents:configure`, `skills:create`,
`environments:manage` and four `tools:*`) from the core's Operator role, which holds them by default
since core 2026.1023.0. `operator-defaults-no-agent-setup` and `operator-invite-no-agent-setup` take
them out of the operator's defaults and of what an invitation gives an operator;
`operator-role-change-grants` makes a role change to operator remove what operators lack and a
change to admin or owner give that role's permissions at once. Where the core asks for none of them,
`hire-decision-agent-setup` and `plugin-hire-decision-agent-setup` make deciding an agent's hire,
and `agent-join-approval-agent-setup` approving an agent's join request, need `agents:create`;
`agent-join-grants-within-inviter` gives an agent joining through an invitation only the named
permissions its sender could give; `agent-invite-needs-agents-create` makes a person's invitation
that lets an agent join need `agents:create`; `import-agent-setup`, `import-agent-update-hook` and
`safe-import-agent-setup` make a person's company import, by either import route, need
`agents:create` to create agents (and `agents:configure` to replace them, on the route that allows
replacing) and, for a new company, an instance admin, and with
`import-skill-changes-need-skills-create` need `skills:create` to write company skills;
`skill-changes-need-skills-create` makes creating or changing company skills need `skills:create`;
`mcp-skill-review-needs-skills-create` makes approving or declining a connected app's skill need it
too; and `onboarding-seed-agent-setup` makes the onboarding seed's agent need `agents:create`.
`operator-setup-cleanup` calls
`/opt/kyoube/core-patches/operator-setup.mjs` at start, which leaves existing operators only the
operator role's six permissions, once, recorded in the core's database (table `kyoube_once`).
The MCP connector's entries, the other `mcp-*` ones, serve the core's assistant MCP endpoint as `/mcp/kyoubeai`
(`docs/mcp.md`): they name it in the OAuth discovery documents, rename its tools `kyoubeai_*`, title them, drop the two
generic API tools, rewrite the setup page, and
wire in `docker/core-patches/mcp-bridge.mjs`, which adds the `kyoube.apps` table, app and app-task tools and the `kyoube.files` file tools
([Assistant → MCP](#assistant--mcp)).
`new-task-files-message` is KyoubeAI's own behaviour rather than a wait for upstream: it
posts the files added in the New task dialog as the task's first message, so they show in its
conversation; core 2026.1117.0 also lists them in the task's Artifacts tab.
The last, `new-agents-default-to-cli-adapters`, keeps new agents on the CLI adapters
(`docs/operations.md`, "New agents use the CLI adapters"): it makes the core's
`agentRunnerAvailability` answer the CLI adapter as the default runner for every harness that has
one, while still offering the native runner, which KyoubeAI keeps on for upstream's Antigravity and
the core's other runner-only harnesses. Without it core 2026.1207.0 creates every new Claude or Codex
agent, and on x64 every new Pi, OpenCode or Grok one, on the runner.
`docker/core-patches/patches.mjs` carries those standing entries and the fixes to upstream bugs that
had to ship here first. For core 2026.1207.0 the temporary fixes are nineteen: ten in the served UI
(the first-run wizard's "Skip for now", five `onboarding-skip-harness-*` entries; the pi task-chat
transcript, four `pi-transcript-*` entries; the Hermes one, `hermes-transcript-one-message`), one in
the Hermes adapter's server source (`hermes-quiet-default`, upstream PR #12016, in
`packages/adapters/hermes/src/server/execute.ts`), one in the agents' MCP gateway
(`mcp-tool-result-structured-content`, upstream PR #23577, in `server/dist/routes/tool-gateway.js`:
a tool that answers no structured data no longer reports a failed call), one in the core's look at the
machine as it starts (`runner-start-probe-waits`, upstream PR #22176, in
`server/dist/lib/agent-runner-platform.js`: a slow start no longer hides the native runner), and six that make the core's own Claude
subscription sign-in work with the Claude Code the image ships (`setup-token-*`, upstream PR #17276):
five in
`packages/adapters/claude-local/src/server/setup-token-parse.ts` and `setup-token-runner.ts` (read the
token from the drawn screen, rendered by `docker/core-patches/setup-token-screen.mjs`, when the raw
stream holds none) and one in `server/dist/services/local-ai-browser-login.js` (a 50×1000 window for
the sign-in terminal). The server runs the patched TypeScript sources through tsx. Core 2026.1117.0
carries two earlier fixes itself, so their entries are gone:
`child-stdin-closed-early` (upstream PR #14057: an `EPIPE` on a harness CLI's input no longer crashes
the server) and `setup-token-copy-hint` (upstream PR #15550). The two Claude sign-in fixes of 1.1–1.14
went in 1.15: core 2026.1023.0 runs `claude setup-token` itself and takes the pasted code in the
browser. They are applied to the pristine core layer by
`docker/core-patches/apply.mjs` in the Dockerfile step right before the rebrand, while the same fix is
on its way upstream (each entry names its issue or PR). A
pattern anchors on the compiled bundle's string literals and code shape (never a minifier's
identifier names) and must match exactly the declared number of times, so a core bump that changes
that code or already carries the fix fails the build with the patch's id — the cue to delete the
entry. The one exception: an entry may also declare the shape of the upstream fix (`upstreamFix`), and
on a core that carries it exactly once the entry is skipped with `<id>: already fixed upstream` in the
build log, so the weekly build against the core's pre-releases keeps working; the entry is still deleted
at the first stable core that carries the fix. The temporary entries are meant to go away, the standing ones (licensing, user groups, agent questions, work-object visibility, company deletion, feedback sharing, agent tools and keys, operators' agent setup, the MCP connector, `new-task-files-message` and the agent runner default) stay; `CONTRIBUTING.md` ("Never patch the core") has the rules, and
`docs/upgrading.md` what to do when the step fails at a bump.

**Where the server starts.** The container starts the server from `server/dist/index.js` through tsx
(the Dockerfile's `CMD`), not from the precompiled `server/dist-runtime/index.mjs` the upstream image
starts. Every server-side patch is written to `server/dist`, so that is the server that has to run.
The build checks it: `docker/check-start-path.sh` fails the build when the `CMD` is not an exec-form
array naming `server/dist/index.js`, or when the `ENTRYPOINT` or `CMD`, `docker/entrypoint.sh` or
`docker-compose.yml` names `dist-runtime`. `kyoube doctor`'s `server entry` line checks the running
server the same way.

### Plugin hot reload

Kyoube's plugins are installed from a local path, so the core's plugin watcher restarts a plugin's
worker when files in its folder change, without a server restart, and the core reads each plugin's
manifest from its folder again when it activates it at start. After an update the plugins therefore
come up at the versions the new image ships without anything calling the core. The entrypoint also
starts `kyoube ensure-plugins --watch` in the background
(`docker/bootstrap/src/commands/ensure-plugins.ts`), which compares the plugin versions installed in
the core against the versions on disk in the running image. After an update it usually finds every
plugin current and skips it (`plugins ok (installed 0, upgraded 0, skipped 7)`). It installs a plugin
the image adds, and upgrades one the core has not loaded at the image's version: a plain version bump
goes through `POST /api/plugins/:id/upgrade`; a manifest that adds a new **capability** cannot be
upgraded that way (upstream requires board approval for a capability escalation), so for Kyoube's own
bundled plugins the bootstrap instead soft-uninstalls (`DELETE`, no `purge`, so plugin-scoped data
survives) and re-installs the same path, which reactivates the same row under the new manifest.
The core's uninstall archives every connection made from the plugin's connectors in every company, so
before it re-installs `kyoube.apps` the bootstrap keeps each company's Kyoube tools connection that is
not archived (its status, the tools it turns on and asks first about, by name, and who it is for) in
`/kyoubeai/.kyoube/kyoube-tools-kept.json`. The next agent-rules pass connects it again and finishes it
the same way, paused or disabled again if it was (`docker/bootstrap/src/plugin-tools.ts`). Agents the
company no longer has are left out of who it is for, at the keep and again at the restore: purging an
agent leaves its installs behind, and the core refuses a finish that names one. A connection for named
agents none of whom is left comes back for no agent, as the core leaves such a connection. A connection
that was already archived stays removed, and so does one the restore made that someone removes before
the restore is done. `kyoube doctor`'s `kyoube tools` line names a company whose only Kyoube tools
connections are archived.
The pass then saves a version of each skill that has none (`docker/bootstrap/src/skill-versions.ts`), and
asks `kyoube.apps` to install the Kyoube skills in every company and bring their texts up to date. Core 2026.1117.0 gives
an agent a skill installed from its catalog (the Kyoube skills among them), GitHub, skills.sh or a URL
only from a saved version, and leaves one without out of the run. A skill installed before KyoubeAI 1.19
and never edited since has none: the core converts such skills only on a hosting migration, never on a
Docker upgrade. The save goes through the core's own `POST /api/companies/:companyId/skills/:skillId/versions`,
labelled `Saved by KyoubeAI at start`, and keeps the skill's files as they are. A skill it cannot save
is logged and tried again at the next start, and `kyoube doctor`'s `skill versions` line names it.
The core installs a plugin's skill once and never changes a company's copy afterwards, so a company made
before a Kyoube skill's text changed kept the old text. The install route therefore compares each copy
with the fingerprints of every text the plugin has shipped (`plugins/kyoube-apps/src/skills/refresh.ts`,
`shipped-texts.ts`, the front matter fields the core writes left out): a copy with an older shipped text
is reset to the current one through `ctx.skills.managed.reset`, the core's own reset to the plugin's
text, which keeps the skill and publishes the text as its next version; a copy whose text the plugin
never shipped was edited in the company and is left as it is. The versions saved just before keep the
old text.
Last, the pass removes a harness's leftover link to a company skill (`docker/bootstrap/src/skill-links.ts`).
Antigravity and pi keep skills in a folder of their own, link each skill there under the core's runtime
name, `<slug>--<hash of its key>`, and unlink only a name they still know; a skill whose slug changed
(the reset above gives a Kyoube skill installed before 1.19 its newer slug) leaves its old link behind,
still pointing at the old text. In every harness skills folder under KyoubeAI's home
(`harnessSkillFolders`), a link that points at a company's `__catalog__` folder which no skill of that
company uses any more (`sourceLocator` in the skill list) is removed; the folder itself, and every
other link, folder and file, stay.

The entrypoint also starts `kyoube agent-rules --watch` in the background
(`docker/bootstrap/src/commands/agent-rules.ts`), which keeps the agent working rules in force
(`docs/agent-rules.md`). Its pass ends with a group step (`groupsStep` in
`docker/bootstrap/src/agent-rules/pass.ts`): per company it reads `POST /groups/agent-access` from `kyoube.apps`, posts the result to
`POST /groups/apply` on `kyoube.agent-rules`, and reports the outcome to `POST /groups/sync-report`. A
failed read skips the step for that company and is never applied as "no groups".

### Bundled adapters

The core loads external agent adapters from the records in `adapter-plugins.json` in its home
(`/kyoubeai/adapter-plugins.json`, not per instance). Up to 1.22 the image carried one,
`antigravity_local` (`packages/adapter-antigravity`), which ran Google's Antigravity CLI (`agy`). Since
1.23 it carries none: the core's own Antigravity, which runs on its native runner, replaces it. Before
the core starts, `kyoube write-config` removes that adapter's record from the store and keeps every
other record; a store it cannot read is left alone. Each agent-rules pass, with the rules on or off,
moves the agents still on `antigravity_local`, terminated ones included, to the core's Antigravity
through `PATCH /api/agents/:id` (`docker/bootstrap/src/antigravity-move.ts`). Each keeps its name,
instructions and reporting line, and its model when the core lists the same id; otherwise it gets
`gemini-3.1-pro-low`, and the pass's log line names the change. The first pass that finds an agent on
the core's Antigravity installs the runtime the core pins, in the background, under the home volume
(`docker/bootstrap/src/antigravity-runtime.ts`). The seeding and the `ensure-plugins` re-registration
(`GET /api/adapters`, then `POST /api/adapters/install` for a bundle that is missing, registered from
npm or at another version) stay for any adapter a later image bundles under `/opt/kyoube/adapters`.

### SDK `apiVersion` and the stable-contract rule

Both manifests (`plugins/kyoube-apps/src/manifest.ts`, `plugins/kyoube-terminal/src/manifest.ts`) declare
`apiVersion: 1` — the plugin manifest schema version the pinned `@paperclipai/plugin-sdk` understands.
Neither plugin imports anything from the core's own `server/`/`ui/` source or calls an undocumented HTTP
route; the only contracts used are `@paperclipai/plugin-sdk` and `@paperclipai/plugin-sdk/ui`. Neither
manifest sets `minimumHostVersion`. Cores up to 2026.1005.0 compared it against a host version the
server never set, so any minimum rejected the install outright. Core 2026.1012.0 passes its own
version, but the image pins the core the plugins are built for, so a minimum would add nothing.

### Forward-only, checksummed migrations

`runMetaMigrations` (`plugins/kyoube-apps/src/db/migrate.ts`) applies `migrations/*.sql` in filename order
exactly once, recording each file's SHA-256 in `kyoube_meta.migrations`. If an already-applied file's
contents ever change, the worker refuses to start rather than silently reapplying or skipping it. There is
no `down` migration for either the core or Kyoube — rolling back a schema change means restoring a
backup taken before it ran (`docs/upgrading.md`).

### The upstream canary

A weekly workflow (`.github/workflows/upstream-beta.yml`) points `scripts/smoke.env` at
`ghcr.io/paperclipai/paperclip:beta`, runs the full Docker smoke test against it, and opens (or leaves
open) a single tracking issue on failure — catching a breaking upstream change before it reaches a stable
`KYOUBE_CORE_VERSION` bump.

## Branding

The core image is rebranded at build time: `docker/rebrand/rebrand.mjs` runs inside `docker/Dockerfile`
right after the core layer and rewrites its served UI, server messages, skills and artwork to KyoubeAI in
place, on every build. See [`branding.md`](branding.md) for the mechanism and what it deliberately leaves
alone.

## Theme

The Studio design is applied the same way, one step earlier: `docker/theme/theme.mjs` runs before the
rebrand, links a stylesheet of brand tokens and a skin after the core's, inlines a boot flag, and
renames a few labels. It checks every rule, hook and token against the core before writing anything.
The `kyoube.studio` plugin draws Home, the sidebar's Build group and Team roster, the agent profiles and
the Workspace page through the public SDK (and keeps each agent's ask level, `docs/agent-rules.md`),
and every skin rule that hides or moves core UI is gated on that plugin
being present, so without it the stock layout shows. See [`theme.md`](theme.md).

`docker/pwa/pwa.mjs` runs after the rebrand. It makes the web manifest standalone, adds the iOS meta tags
and appends one `importScripts` line to the core's service worker so KyoubeAI's push handlers run
beside the core's. Like the theme, it checks every anchor first. See [`mobile.md`](mobile.md).

## Further reading

- [`apps.md`](apps.md) — app authoring guide: the manifest, `window.kyoube`, the sandbox in full detail.
- [`connections.md`](connections.md) — connections to outside services: setup, who may call, limits, audit.
- [`app-tasks.md`](app-tasks.md) — apps handing work to agents: templates, what the agent receives, who may start, limits, audit.
- [`operations.md`](operations.md) — volumes, backups/restore, logs, health, key rotation, resource limits.
- [`upgrading.md`](upgrading.md) — upgrading KyoubeAI and the core, and rolling back.
- [`governance.md`](governance.md) — Kyoube's grant levels alongside the core's tool profiles/policies.
- [`branding.md`](branding.md) — the build-time branding transform: what it changes and what it leaves alone.
- [`theme.md`](theme.md) — the Studio design: the build-time theme, the Studio plugin, and what to do after a core bump.
- [`mobile.md`](mobile.md) — installing KyoubeAI as a phone app, push notifications, and what to do after a core bump.
- [`core-patches.md`](core-patches.md) — the register of every change to the core: each feature's patches, files, tests and smoke steps.
- [`../SECURITY.md`](../SECURITY.md) — the full security model built on the trust zones above.
- [`../CONTRIBUTING.md`](../CONTRIBUTING.md) — local setup, conventions, and how to add a tool.
